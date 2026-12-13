"""Resolve module-level source facts from explicit snapshots, without imports.

General local binding resolution, nested scopes and decoded-character maps
belong to later slices. This graph never discovers files or executes project
Python.
"""

import ast
import keyword
import re
import unicodedata
from dataclasses import dataclass, field, replace
from functools import cached_property
from typing import Literal

from graphql import GraphQLError, parse
from graphql.language.ast import FragmentDefinitionNode

from .source import Span, python_line_starts, python_span

_REFLECTION = frozenset(
    f"builtins.{name}" for name in ("globals", "locals", "vars", "exec", "eval")
)
_SETTERS = frozenset({"builtins.setattr", "builtins.delattr"})
_CLASS_DECORATORS = frozenset({"dataclasses.dataclass", "enum.unique", "typing.final"})
_CLASS_DECORATOR_NAMESPACES = {
    identity + suffix: identity.rsplit(".", 1)[0]
    for identity in _CLASS_DECORATORS
    for suffix in ("", ".__setattr__", ".__delattr__")
}
_TYPE_BASES = frozenset(
    {
        "builtins.object",
        "builtins.str",
        "builtins.int",
        "builtins.float",
        "builtins.bytes",
        "typing.Protocol",
        "typing_extensions.Protocol",
        "typing.TypedDict",
        "typing_extensions.TypedDict",
        "enum.Enum",
        "enum.IntEnum",
        "enum.Flag",
        "enum.IntFlag",
    }
)

_BUILTIN_TYPES = frozenset(
    {"builtins.bool"} | {name for name in _TYPE_BASES if name.startswith("builtins.")}
)


@dataclass(frozen=True)
class ModuleSnapshot:
    project: str
    module: str
    uri: str
    version: int
    source: str
    is_package: bool = False
    source_format: Literal["python", "graphql"] = field(default="python", kw_only=True)


@dataclass(frozen=True)
class ModuleDependency:
    project: str
    module: str
    uri: str
    version: int


@dataclass(frozen=True)
class StringContribution:
    module: ModuleDependency
    range: Span
    text: str


@dataclass(frozen=True)
class FactoryBinding:
    module: str
    export: str
    schema_name: str | None = None
    fragment_composition: bool = False


@dataclass(frozen=True)
class ProjectBindings:
    project: str
    schemas: tuple[str, ...]
    default_schema: str | None = None
    factories: tuple[FactoryBinding, ...] = ()
    standalone_operations: tuple["StandaloneOperationBinding", ...] = field(
        default=(), kw_only=True
    )


@dataclass(frozen=True)
class DocumentIdentity:
    module: ModuleDependency
    call_range: Span


@dataclass(frozen=True)
class FragmentReference:
    target: DocumentIdentity
    reference_module: ModuleDependency
    range: Span


@dataclass(frozen=True)
class DocumentImport:
    module: ModuleDependency
    document: DocumentIdentity
    symbol: str
    range: Span


@dataclass(frozen=True)
class ModuleImport:
    """A statically named import edge between supplied project modules."""

    importer: ModuleDependency
    imported: ModuleDependency


@dataclass(frozen=True)
class ResolvedCall:
    module: ModuleDependency
    range: Span
    source: str
    contributions: tuple[StringContribution, ...]
    dependencies: tuple[ModuleDependency, ...]
    operation: str | None = None
    binding: str | None = None
    schema_name: str | None = field(default=None, kw_only=True)
    fragments: tuple[FragmentReference, ...] = field(default=(), kw_only=True)
    operation_range: Span | None = field(default=None, kw_only=True)
    source_format: Literal["python", "graphql"] = field(default="python", kw_only=True)


@dataclass(frozen=True)
class StandaloneOperationBinding:
    """A trusted generated import for one exact configured GraphQL operation."""

    module: str
    export: str
    call: ResolvedCall


@dataclass(frozen=True)
class PersistedDeclaration:
    module: ModuleDependency
    range: Span
    id: str
    id_range: Span
    document: DocumentIdentity
    schema_name: str | None
    binding: str | None = None
    id_is_literal: bool = field(default=False, kw_only=True)


@dataclass(frozen=True)
class PersistedIdInsertion:
    module: ModuleDependency
    range: Span
    insertion: Span
    document: DocumentIdentity
    positional: bool = False


@dataclass(frozen=True)
class GraphDiagnostic:
    module: ModuleDependency
    code: str
    message: str
    range: Span


@dataclass(frozen=True)
class RejectedCall:
    """Recognized document call ownership without resolved semantic facts."""

    module: ModuleDependency
    range: Span
    binding: str | None
    diagnostics: tuple[GraphDiagnostic, ...]
    source_failure: bool = field(default=False, kw_only=True)


@dataclass(frozen=True)
class ProjectSources:
    calls: tuple[ResolvedCall, ...]
    diagnostics: tuple[GraphDiagnostic, ...]
    unavailable: tuple[RejectedCall, ...] = ()
    persisted: tuple[PersistedDeclaration, ...] = ()
    persisted_id_insertions: tuple[PersistedIdInsertion, ...] = ()
    document_imports: tuple[DocumentImport, ...] = ()


@dataclass(frozen=True)
class ResolvedParseCall:
    module: ModuleDependency
    range: Span
    source: str
    contributions: tuple[StringContribution, ...]
    dependencies: tuple[ModuleDependency, ...]
    binding: str | None


@dataclass(frozen=True)
class ParseSources:
    calls: tuple[ResolvedParseCall, ...]
    diagnostics: tuple[GraphDiagnostic, ...]


@dataclass(frozen=True)
class TypeSymbolResolution:
    symbol: str
    status: Literal["resolved", "external", "unresolved", "missing", "not-type"]
    target: str | None
    dependencies: tuple[ModuleDependency, ...]
    message: str | None = None


@dataclass(frozen=True)
class _Value:
    kind: str
    text: str
    contributions: tuple[StringContribution, ...] = ()
    dependencies: frozenset[ModuleDependency] = frozenset()
    schema_name: str | None = None
    document: DocumentIdentity | None = None
    typed_dict: bool = False
    class_base: bool = True
    enum_class: bool = False


class _Unresolved(Exception):
    pass


class _DynamicExpression(_Unresolved):
    pass


class _SourceFailure(_Unresolved):
    def __init__(self, owner: DocumentIdentity, message: str) -> None:
        super().__init__(message)
        self.owner = owner


class _PersistedFailure(_Unresolved):
    def __init__(self, message: str, range_: Span) -> None:
        super().__init__(message)
        self.range = range_


class _MissingType(_Unresolved):
    pass


@dataclass(frozen=True)
class _Parsed:
    # Private syntax is read-only; all per-run binding/mutation state lives in _Module.
    tree: ast.Module | None
    error: str | None = None


def _pep695_alias(statement: ast.stmt) -> tuple[str, ast.expr, bool] | None:
    alias_type = getattr(ast, "TypeAlias", None)
    if alias_type is None or not isinstance(statement, alias_type):
        return None
    name = getattr(statement, "name", None)
    value = getattr(statement, "value", None)
    type_params = getattr(statement, "type_params", None)
    if not isinstance(name, ast.Name) or not isinstance(value, ast.expr):
        return None
    return name.id, value, bool(type_params)


def _parse(snapshot: ModuleSnapshot) -> _Parsed:
    try:
        tree = ast.parse(snapshot.source)
        compile(tree, snapshot.uri, "exec")
    except (SyntaxError, ValueError, UnicodeError, RecursionError) as error:
        return _Parsed(None, str(error))
    return _Parsed(tree)


class _Module:
    def __init__(
        self, snapshot: ModuleSnapshot, parsed: _Parsed, *, type_symbols: bool = False
    ) -> None:
        self.snapshot = snapshot
        self.identity = ModuleDependency(
            snapshot.project, snapshot.module, snapshot.uri, snapshot.version
        )
        if parsed.tree is None:
            raise ValueError(parsed.error)
        self.tree = parsed.tree
        self.bindings: dict[
            str, list[tuple[tuple[int, int], ast.expr | tuple[str, str] | _Value]]
        ] = {}
        self.types: dict[str, ast.ClassDef] = {}
        self.annotated_types: dict[str, ast.AnnAssign] = {}
        self.pep695_types: dict[str, tuple[ast.stmt, ast.expr, bool]] = {}
        self.blocked: set[str] = set()
        self.star = False
        self.call_bindings: dict[int, str] = {}
        for statement in self.tree.body:
            if isinstance(statement, ast.Import):
                for alias in statement.names:
                    name = alias.asname or alias.name.split(".")[0]
                    module = alias.name if alias.asname else alias.name.split(".")[0]
                    self.add(name, statement, (module, ""))
            elif isinstance(statement, ast.ImportFrom):
                module = self.import_module(statement)
                for alias in statement.names:
                    if alias.name == "*":
                        self.star = True
                    else:
                        self.add(
                            alias.asname or alias.name,
                            statement,
                            (module, alias.name),
                        )
            elif type_symbols and isinstance(statement, ast.ClassDef):
                self.types[statement.name] = statement
                self.add(
                    statement.name,
                    statement,
                    _Value("type", f"{snapshot.module}.{statement.name}"),
                )
            elif type_symbols and (pep695 := _pep695_alias(statement)) is not None:
                name, pep695_target, generic = pep695
                self.pep695_types[name] = (statement, pep695_target, generic)
                self.add(
                    name,
                    statement,
                    _Value("unsupported", name),
                )
            elif isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.add(statement.name, statement, _Value("opaque", statement.name))
                if statement.decorator_list:
                    self.blocked.add(statement.name)
            elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
                targets = (
                    statement.targets
                    if isinstance(statement, ast.Assign)
                    else [statement.target]
                )
                if (
                    len(targets) == 1
                    and isinstance(targets[0], ast.Name)
                    and statement.value is not None
                ):
                    value: ast.expr | _Value = statement.value
                    if type_symbols and isinstance(statement, ast.AnnAssign):
                        self.annotated_types[targets[0].id] = statement
                        value = _Value("unsupported", targets[0].id)
                    self.add(targets[0].id, statement, value)
                    if isinstance(statement.value, ast.Call):
                        self.call_bindings[id(statement.value)] = targets[0].id
                else:
                    self.blocked.update(self.writes(statement))
            else:
                self.blocked.update(self.writes(statement))
        # Global writes inside deferred code can invalidate module-level facts.
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.Global, ast.Nonlocal)):
                self.blocked.update(node.names)
            elif isinstance(node, ast.NamedExpr):
                self.blocked.update(self.writes(node.target))
            elif isinstance(node, ast.ImportFrom) and any(
                alias.name == "*" for alias in node.names
            ):
                self.star = True

    def add(
        self, name: str, statement: ast.stmt, value: ast.expr | tuple[str, str] | _Value
    ) -> None:
        self.bindings.setdefault(name, []).append(
            ((statement.lineno, statement.col_offset), value)
        )

    def import_module(self, node: ast.ImportFrom) -> str:
        if not node.level:
            return node.module or ""
        package = self.snapshot.module.split(".")
        if not self.snapshot.is_package:
            package.pop()
        if node.level > len(package):
            return ""
        base = package[: len(package) - node.level + 1]
        return ".".join([*base, *([node.module] if node.module else [])])

    @staticmethod
    def writes(node: ast.AST) -> set[str]:
        class Writes(ast.NodeVisitor):
            def __init__(self) -> None:
                self.names: set[str] = set()

            def visit_Import(self, node: ast.Import) -> None:
                self.names.update(
                    alias.asname or alias.name.split(".")[0] for alias in node.names
                )

            def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
                self.names.update(alias.asname or alias.name for alias in node.names)

            def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
                if node.name:
                    self.names.add(node.name)
                self.generic_visit(node)

            def visit_MatchAs(self, node: ast.MatchAs) -> None:
                if node.name:
                    self.names.add(node.name)
                self.generic_visit(node)

            def visit_MatchStar(self, node: ast.MatchStar) -> None:
                if node.name:
                    self.names.add(node.name)

            def visit_MatchMapping(self, node: ast.MatchMapping) -> None:
                if node.rest:
                    self.names.add(node.rest)
                self.generic_visit(node)

            def visit_Name(self, node: ast.Name) -> None:
                if isinstance(node.ctx, (ast.Store, ast.Del)):
                    self.names.add(node.id)

            def visit_FunctionDef(
                self, node: ast.FunctionDef | ast.AsyncFunctionDef
            ) -> None:
                self.names.add(node.name)
                for expression in [*node.decorator_list, *node.args.defaults]:
                    self.visit(expression)
                for default in node.args.kw_defaults:
                    if default is not None:
                        self.visit(default)

            visit_AsyncFunctionDef = visit_FunctionDef

            def visit_ClassDef(self, node: ast.ClassDef) -> None:
                self.names.add(node.name)
                for expression in [*node.bases, *node.decorator_list]:
                    self.visit(expression)

        visitor = Writes()
        visitor.visit(node)
        return visitor.names

    @cached_property
    def _line_starts(self) -> list[int]:
        return python_line_starts(self.snapshot.source)

    def span(self, node: ast.AST) -> Span:
        return python_span(self.snapshot.source, self._line_starts, node)


def _validate_request(
    snapshots: tuple[ModuleSnapshot, ...], bindings: tuple[ProjectBindings, ...]
) -> tuple[dict[str, ProjectBindings], dict[tuple[str, str, str], FactoryBinding]]:
    projects: dict[str, ProjectBindings] = {}
    factories: dict[tuple[str, str, str], FactoryBinding] = {}
    for project in bindings:
        if not project.project or project.project in projects:
            raise ValueError("Project binding identities must be nonempty and unique")
        if not project.schemas or len(set(project.schemas)) != len(project.schemas):
            raise ValueError("Project schemas must be nonempty and unique")
        if any(
            re.fullmatch(r"[_A-Za-z][_0-9A-Za-z]*", name) is None
            or keyword.iskeyword(name)
            for name in project.schemas
        ):
            raise ValueError("Schema names must be valid configured binding names")
        if (
            project.default_schema is not None
            and project.default_schema not in project.schemas
        ):
            raise ValueError("Default schema must name a configured schema")
        projects[project.project] = project
        for factory in project.factories:
            if (
                not factory.module
                or any(
                    not part.isidentifier() or keyword.iskeyword(part)
                    for part in factory.module.split(".")
                )
                or unicodedata.normalize("NFKC", factory.module) != factory.module
                or not factory.export.isidentifier()
                or keyword.iskeyword(factory.export)
                or unicodedata.normalize("NFKC", factory.export) != factory.export
            ):
                raise ValueError(
                    "Factory identities must use canonical module/export names"
                )
            if (
                factory.schema_name is not None
                and factory.schema_name not in project.schemas
            ):
                raise ValueError("Factory schema must name a configured schema")
            factory_key = (project.project, factory.module, factory.export)
            if factory_key in factories or factory_key[1:] == (
                "graphql_desk",
                "init_graphql",
            ):
                raise ValueError("Duplicate or reserved factory identity")
            factories[factory_key] = factory
        exports: set[tuple[str, str, str]] = set()
        for binding in project.standalone_operations:
            call = binding.call
            binding_key = (project.project, binding.module, binding.export)
            if (
                call.module.project != project.project
                or call.source_format != "graphql"
                or call.schema_name not in project.schemas
                or not binding.module.endswith(f".documents.{call.schema_name}")
                or any(
                    not part.isidentifier() or keyword.iskeyword(part)
                    for part in binding.module.split(".")
                )
                or re.fullmatch(r"operation_[_A-Za-z][_0-9A-Za-z]*", binding.export)
                is None
                or binding_key in exports
                or binding_key in factories
            ):
                raise ValueError("Invalid or duplicate standalone operation binding")
            exports.add(binding_key)
    uris: set[tuple[str, str]] = set()
    keys: set[tuple[str, str]] = set()
    for snapshot in snapshots:
        key = (snapshot.project, snapshot.module)
        if (
            not snapshot.project
            or not snapshot.uri
            or not snapshot.module
            or unicodedata.normalize("NFKC", snapshot.module) != snapshot.module
            or any(
                not part.isidentifier() or keyword.iskeyword(part)
                for part in snapshot.module.split(".")
            )
        ):
            raise ValueError(
                "Snapshots require project, URI and a valid dotted module name"
            )
        if key in keys or (snapshot.project, snapshot.uri) in uris:
            raise ValueError("Duplicate project module or URI identity")
        uris.add((snapshot.project, snapshot.uri))
        keys.add(key)
    return projects, factories


class _Graph:
    def __init__(
        self,
        snapshots: tuple[ModuleSnapshot, ...],
        bindings: tuple[ProjectBindings, ...],
        parses: dict[tuple[str, str], _Parsed] | None = None,
        *,
        type_symbols: bool = False,
        parsers: bool = False,
        generated_parser_package: str | None = None,
    ) -> None:
        self.parsers = parsers
        self.generated_parser_package = generated_parser_package
        self.used_generated_parser = False
        self.type_symbols = type_symbols
        self.reflected_type_projects: set[str] = set()
        self.documents: dict[DocumentIdentity, ResolvedCall] = {}
        self.local_documents: dict[str, _Value] = {}
        self.active_documents: set[DocumentIdentity] = set()
        self.failed_modules: set[ModuleDependency] = set()
        self.ready = False
        self.bindings, self.factories = _validate_request(snapshots, bindings)
        self.standalone_exports: dict[tuple[str, str], dict[str, ResolvedCall]] = {}
        self.standalone_namespaces: set[tuple[str, str]] = set()
        for project in bindings:
            for binding in project.standalone_operations:
                self.standalone_exports.setdefault(
                    (project.project, binding.module), {}
                )[binding.export] = binding.call
                parts = binding.module.split(".")
                self.standalone_namespaces.update(
                    (project.project, ".".join(parts[:index]))
                    for index in range(1, len(parts) + 1)
                )
                call = binding.call
                self.documents[DocumentIdentity(call.module, call.range)] = call
        self.modules: dict[tuple[str, str], _Module] = {}
        self.diagnostics: list[GraphDiagnostic] = []
        self.mutated: set[tuple[str, str]] = set()
        self.supplied = {(item.project, item.module) for item in snapshots}
        for snapshot in snapshots:
            key = (snapshot.project, snapshot.module)
            try:
                parsed = parses.get((snapshot.uri, snapshot.source)) if parses else None
                self.modules[key] = _Module(
                    snapshot, parsed or _parse(snapshot), type_symbols=type_symbols
                )
            except (SyntaxError, ValueError, UnicodeError, RecursionError) as error:
                identity = ModuleDependency(
                    snapshot.project, snapshot.module, snapshot.uri, snapshot.version
                )
                self.diagnostics.append(
                    GraphDiagnostic(
                        identity,
                        "invalid-python",
                        str(error),
                        Span(0, len(snapshot.source)),
                    )
                )
        for module in self.modules.values():
            if type_symbols and (
                "__builtins__" in module.bindings or "__builtins__" in module.blocked
            ):
                self.reflected_type_projects.add(module.snapshot.project)
            for node in ast.walk(module.tree):
                if type_symbols and (
                    (isinstance(node, ast.Name) and node.id == "__builtins__")
                    or (isinstance(node, ast.Attribute) and node.attr == "__builtins__")
                ):
                    # shortcut: implicit builtins may be a dict/module or escape;
                    # refine per-name availability only when that precision is needed.
                    self.reflected_type_projects.add(module.snapshot.project)
                if type_symbols and isinstance(node, (ast.Attribute, ast.Name)):
                    try:
                        registry = self.expression(
                            module,
                            node,
                            (node.lineno, node.col_offset),
                            set(),
                            probe=True,
                        )
                        if (
                            registry.kind == "external"
                            and registry.text == "sys.modules"
                        ):
                            # shortcut: registry access invalidates all project types;
                            # track literal keys when module-level precision is needed.
                            self.reflected_type_projects.add(module.snapshot.project)
                    except (_Unresolved, RecursionError):
                        pass
                roots: list[tuple[ast.expr, bool, bool]] = []
                if isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(
                    node.ctx, (ast.Store, ast.Del)
                ):
                    root = node.value
                    while isinstance(root, (ast.Attribute, ast.Subscript)):
                        root = root.value
                    roots.append((root, True, False))
                elif isinstance(node, ast.Call):
                    if node.args and self.namespace_reflection(
                        module, node.func, set(), identities=_SETTERS
                    ):
                        root = node.args[0]
                        while isinstance(root, (ast.Attribute, ast.Subscript)):
                            root = root.value
                        roots.append((root, True, False))
                    if self.namespace_reflection(module, node.func, set()):
                        module.star = True
                    try:
                        callee = self.expression(
                            module,
                            node.func,
                            (node.lineno, node.col_offset),
                            set(),
                        )
                        trusted = callee.kind in {
                            "callable",
                            "initializer",
                            "parser",
                            "persisted-callable",
                        }
                        if (
                            type_symbols
                            and callee.kind == "external"
                            and callee.text in _CLASS_DECORATOR_NAMESPACES
                            and callee.text not in _CLASS_DECORATORS
                        ):
                            self.mutated.add(
                                (
                                    module.snapshot.project,
                                    _CLASS_DECORATOR_NAMESPACES[callee.text],
                                )
                            )
                    except (_Unresolved, RecursionError):
                        trusted = False
                    if not trusted:
                        if isinstance(node.func, ast.Attribute):
                            roots.append((node.func.value, False, True))
                        pending = [*node.args, *(item.value for item in node.keywords)]
                        while pending:
                            argument = pending.pop()
                            roots.append((argument, False, False))
                            if isinstance(argument, (ast.List, ast.Tuple, ast.Set)):
                                pending.extend(argument.elts)
                            elif isinstance(argument, ast.Dict):
                                pending.extend(
                                    item for item in argument.keys if item is not None
                                )
                                pending.extend(argument.values)
                for root, mutates, dict_receiver in roots:
                    # Opaque code can expose or write namespace capabilities.
                    if self.namespace_reflection(module, root, set()):
                        module.star = True
                    if mutates:
                        values = self.mutation_origins(module, root)
                    else:
                        values = self.mutation_origins(
                            module, root, escape_only=True, dict_only=dict_receiver
                        )
                    for value in values:
                        if value.kind == "module":
                            self.mutated.add((module.snapshot.project, value.text))
                            if value.text == "builtins":
                                module.star = True
                        elif value.kind in {
                            "callable",
                            "initializer",
                            "parser",
                            "persisted-callable",
                        } or (
                            self.type_symbols
                            and value.kind == "external"
                            and value.text in _CLASS_DECORATOR_NAMESPACES
                        ):
                            self.mutated.add(
                                (
                                    module.snapshot.project,
                                    _CLASS_DECORATOR_NAMESPACES.get(
                                        value.text, value.text.rsplit(".", 1)[0]
                                    ),
                                )
                            )
                        elif value.kind == "standalone-operation-candidate":
                            self.mutated.add((module.snapshot.project, value.text))
                        elif value.kind == "document-candidate" and mutates:
                            target = self.modules.get(
                                (module.snapshot.project, value.text)
                            )
                            if target is not None:
                                target.star = True
        self.ready = True

    def mutation_origins(
        self,
        module: _Module,
        node: ast.expr,
        *,
        escape_only: bool = False,
        dict_only: bool = False,
    ) -> list[_Value]:
        """Trace write/escape capabilities; method receivers require __dict__."""
        pending = [(module, node, not dict_only)]
        seen: set[tuple[ModuleDependency, str, bool]] = set()
        origins: list[_Value] = []
        while pending:
            owner, expression, capability = pending.pop()
            try:
                value = self.expression(
                    owner,
                    expression,
                    (len(owner.snapshot.source) + 2, 0),
                    set(),
                    probe=True,
                )
                if capability and (
                    value.kind
                    in {
                        "module",
                        "callable",
                        "initializer",
                        "document-candidate",
                        "standalone-operation-candidate",
                        "persisted-callable",
                        "persisted-candidate",
                        "parser",
                    }
                    or self.type_symbols
                    and value.kind == "external"
                    and value.text in _CLASS_DECORATOR_NAMESPACES
                ):
                    origins.append(value)
                    continue
            except (_Unresolved, RecursionError):
                pass
            if isinstance(expression, ast.Name):
                key = (owner.identity, expression.id, capability)
                if key in seen:
                    continue
                seen.add(key)
                for _, definition in owner.bindings.get(expression.id, []):
                    if isinstance(definition, ast.expr):
                        pending.append((owner, definition, capability))
                    elif isinstance(definition, tuple) and definition[1]:
                        target = self.modules.get(
                            (owner.snapshot.project, definition[0])
                        )
                        if target is not None:
                            pending.append(
                                (
                                    target,
                                    ast.Name(id=definition[1], ctx=ast.Load()),
                                    capability,
                                )
                            )
            elif isinstance(expression, (ast.Attribute, ast.Subscript)):
                if escape_only:
                    if (
                        isinstance(expression, ast.Attribute)
                        and expression.attr == "__dict__"
                    ):
                        pending.append((owner, expression.value, True))
                    elif dict_only and isinstance(expression, ast.Subscript):
                        pending.append((owner, expression.value, capability))
                    continue
                if isinstance(expression, ast.Attribute):
                    try:
                        parent = self.expression(
                            owner,
                            expression.value,
                            (len(owner.snapshot.source) + 2, 0),
                            set(),
                            probe=True,
                        )
                        target = (
                            self.modules.get((owner.snapshot.project, parent.text))
                            if parent.kind == "module"
                            else None
                        )
                        if target is not None:
                            pending.append(
                                (
                                    target,
                                    ast.Name(id=expression.attr, ctx=ast.Load()),
                                    capability,
                                )
                            )
                    except (_Unresolved, RecursionError):
                        pass
                pending.append((owner, expression.value, capability))
            elif isinstance(expression, ast.Starred):
                pending.append((owner, expression.value, capability))
            elif isinstance(expression, (ast.List, ast.Tuple, ast.Set)):
                pending.extend(
                    (owner, element, capability) for element in expression.elts
                )
            elif isinstance(expression, ast.Dict):
                pending.extend(
                    (owner, value, capability) for value in expression.values
                )
        return origins

    def namespace_reflection(
        self,
        module: _Module,
        node: ast.expr,
        seen: set[str],
        *,
        identities: frozenset[str] = _REFLECTION,
    ) -> bool:
        try:
            value = self.expression(
                module, node, (len(module.snapshot.source) + 2, 0), set(), probe=True
            )
            if value.kind == "external" and value.text in identities:
                return True
        except (_Unresolved, RecursionError):
            pass
        pending = [node]
        while pending:
            current = pending.pop()
            if not isinstance(current, ast.Name) or current.id in seen:
                continue
            if f"builtins.{current.id}" in identities:
                return True
            seen.add(current.id)
            pending.extend(
                definition
                for _, definition in module.bindings.get(current.id, [])
                if isinstance(definition, ast.expr)
            )
        return False

    def name(
        self,
        module: _Module,
        name: str,
        before: tuple[int, int],
        active: set[tuple[str, str, str]],
        *,
        probe: bool = False,
    ) -> _Value:
        if not probe and name in self.local_documents:
            return self.local_documents[name]
        factory = self.factories.get(
            (module.snapshot.project, module.snapshot.module, name)
        )
        if probe and factory is not None:
            return _Value("callable", f"{factory.module}.{factory.export}")
        if (
            not probe
            and factory is not None
            and (module.snapshot.project, module.snapshot.module) in self.mutated
        ):
            raise _Unresolved(
                "Configured factory namespace is mutated in the supplied project"
            )
        if not probe and (module.star or name in module.blocked):
            raise _Unresolved(f"Binding {name!r} is shadowed or mutation-dependent")
        if (
            self.type_symbols
            and name not in module.bindings
            and f"builtins.{name}" in _BUILTIN_TYPES
        ):
            if not probe and (module.snapshot.project, "builtins") in self.mutated:
                raise _Unresolved("Builtin type depends on a mutated namespace")
            return _Value("type", f"builtins.{name}")
        definitions = module.bindings.get(name, [])
        if not definitions or (
            not probe and (len(definitions) != 1 or definitions[0][0] >= before)
        ):
            raise _Unresolved(
                f"Binding {name!r} is missing, rebound or not yet defined"
            )
        key = (module.snapshot.project, module.snapshot.module, name)
        if key in active:
            raise _Unresolved(f"Import or value cycle includes {name!r}")
        active = active | {key}
        fallback: _Value | None = None
        for _, definition in definitions:
            try:
                if isinstance(definition, _Value):
                    value = definition
                    if self.type_symbols and name in module.annotated_types:
                        alias = module.annotated_types[name]
                        marker = self.expression(
                            module,
                            alias.annotation,
                            (alias.lineno, alias.col_offset),
                            active,
                        )
                        if not (
                            marker.kind == "external"
                            and marker.text
                            in {"typing.TypeAlias", "typing_extensions.TypeAlias"}
                            and isinstance(
                                alias.value,
                                (ast.Name, ast.Attribute, ast.Subscript, ast.BinOp),
                            )
                        ):
                            raise _Unresolved(
                                "Annotated type aliases require an external TypeAlias "
                                "marker and a supported target"
                            )
                        value = self.alias_target(
                            module,
                            name,
                            alias.value,
                            (alias.lineno, alias.col_offset),
                            active,
                        )
                        if value.kind not in {"type", "external"}:
                            raise _Unresolved(
                                "Explicit type alias target is not a supported "
                                "type declaration"
                            )
                    elif self.type_symbols and name in module.pep695_types:
                        declaration, target, generic = module.pep695_types[name]
                        if generic:
                            raise _Unresolved(
                                "Generic PEP 695 aliases are not supported"
                            )
                        value = self.alias_target(
                            module,
                            name,
                            target,
                            (declaration.lineno, declaration.col_offset),
                            active,
                        )
                        if value.kind not in {"type", "external"}:
                            raise _Unresolved(
                                "PEP 695 alias target is not a supported type"
                            )
                    elif self.type_symbols and value.kind == "type":
                        declaration = module.types[name]
                        bases = [
                            self.expression(
                                module,
                                base,
                                (declaration.lineno, declaration.col_offset),
                                active,
                            )
                            for base in declaration.bases
                        ]
                        if any(
                            not base.class_base
                            or not (
                                base.kind == "type"
                                and (
                                    base.text not in _BUILTIN_TYPES
                                    or base.text in _TYPE_BASES
                                )
                                or base.kind == "external"
                                and base.text in _TYPE_BASES
                            )
                            for base in bases
                        ):
                            raise _Unresolved(
                                "Class bases are not statically established types"
                            )
                        decorators: set[str] = set()
                        decorator_dependencies = frozenset[ModuleDependency]()
                        for decorator in declaration.decorator_list:
                            target = (
                                decorator.func
                                if isinstance(decorator, ast.Call)
                                else decorator
                            )
                            if not isinstance(target, (ast.Name, ast.Attribute)):
                                raise _Unresolved(
                                    "Class decorator is not a supported name"
                                )
                            resolved = self.expression(
                                module,
                                target,
                                (declaration.lineno, declaration.col_offset),
                                active,
                            )
                            if (
                                not self.trusted_external(module, resolved)
                                or resolved.text not in _CLASS_DECORATORS
                                or resolved.text in decorators
                            ):
                                raise _Unresolved(
                                    "Class decorator is not trusted or distinct"
                                )
                            if isinstance(decorator, ast.Call) and not (
                                resolved.text == "dataclasses.dataclass"
                                and not decorator.args
                                and len({item.arg for item in decorator.keywords})
                                == len(decorator.keywords)
                                and all(
                                    item.arg in {"frozen", "slots"}
                                    and isinstance(item.value, ast.Constant)
                                    and type(item.value.value) is bool
                                    for item in decorator.keywords
                                )
                            ):
                                raise _Unresolved(
                                    "Class decorator arguments are unsupported"
                                )
                            decorators.add(resolved.text)
                            decorator_dependencies |= resolved.dependencies
                        enum_class = any(
                            base.enum_class
                            or base.kind == "external"
                            and base.text
                            in {
                                "enum.Enum",
                                "enum.IntEnum",
                                "enum.Flag",
                                "enum.IntFlag",
                            }
                            for base in bases
                        )
                        typed_dict_bases = [
                            base.typed_dict
                            or base.kind == "external"
                            and base.text
                            in {"typing.TypedDict", "typing_extensions.TypedDict"}
                            for base in bases
                        ]
                        typed_dict = any(typed_dict_bases)
                        if typed_dict and not all(typed_dict_bases):
                            raise _Unresolved(
                                "TypedDict bases cannot mix with ordinary class bases"
                            )
                        if (typed_dict and decorators) or (
                            enum_class and decorators and decorators != {"enum.unique"}
                        ):
                            raise _Unresolved(
                                "Decorated special classes are unsupported"
                            )
                        if "enum.unique" in decorators and not enum_class:
                            raise _Unresolved("enum.unique requires an enum class")
                        # shortcut: inherited dataclasses stay blocked until frozen/
                        # mutable base compatibility is proven in both checkers.
                        if "dataclasses.dataclass" in decorators and any(
                            base.text != "builtins.object" for base in bases
                        ):
                            raise _Unresolved(
                                "Inherited dataclass decoration is unsupported"
                            )
                        value = replace(
                            value,
                            typed_dict=typed_dict,
                            enum_class=enum_class,
                            class_base="typing.final" not in decorators,
                            dependencies=value.dependencies | decorator_dependencies,
                        )
                        keywords = {"total"}
                        if any(
                            base.kind == "external"
                            and base.text == "typing_extensions.TypedDict"
                            for base in bases
                        ):
                            keywords.add("closed")
                        if declaration.keywords and not (
                            typed_dict
                            and all(
                                item.arg in keywords
                                and isinstance(item.value, ast.Constant)
                                and isinstance(item.value.value, bool)
                                for item in declaration.keywords
                            )
                        ):
                            raise _Unresolved(
                                "Class metaclass or keyword semantics are unresolved"
                            )
                elif isinstance(definition, tuple):
                    imported, symbol = definition
                    if not imported:
                        raise _Unresolved(
                            "Relative import escapes the supplied package"
                        )
                    value = self.export(module, imported, symbol, active, probe=probe)
                else:
                    value = self.expression(
                        module,
                        definition,
                        (definition.lineno, definition.col_offset),
                        active,
                        probe=probe,
                    )
                    if (
                        self.type_symbols
                        and value.kind == "external"
                        and value.text
                        in {"typing.TypeAlias", "typing_extensions.TypeAlias"}
                    ):
                        raise _Unresolved("TypeAlias markers cannot be ordinary values")
            except _Unresolved:
                if not probe:
                    raise
                continue
            value = _Value(
                value.kind,
                value.text,
                value.contributions,
                value.dependencies | {module.identity},
                schema_name=value.schema_name,
                document=value.document,
                typed_dict=value.typed_dict,
                class_base=value.class_base,
                enum_class=value.enum_class,
            )
            if factory is not None:
                value = self.declared_factory(
                    module.snapshot.project,
                    factory.module,
                    factory.export,
                    factory,
                    value,
                    probe=probe,
                )
            if (
                not probe
                or value.kind
                in {"callable", "initializer", "parser", "persisted-callable"}
                or value.text == "graphql_desk"
            ):
                return value
            fallback = value
        if fallback is not None:
            return fallback
        raise _Unresolved(f"Binding {name!r} cannot be resolved")

    def trusted_external(self, module: _Module, value: _Value) -> bool:
        parts = value.text.split(".")
        return value.kind == "external" and all(
            identity not in self.supplied and identity not in self.mutated
            for identity in (
                (module.snapshot.project, ".".join(parts[:index]))
                for index in range(1, len(parts))
            )
        )

    def flat_union_operands(self, node: ast.BinOp) -> list[ast.expr]:
        if not isinstance(node.op, ast.BitOr):
            raise _Unresolved("Union aliases require the PEP 604 | operator")
        arguments: list[ast.expr] = []
        pending: list[ast.expr] = [node]
        while pending:
            current = pending.pop()
            if isinstance(current, ast.BinOp) and isinstance(current.op, ast.BitOr):
                pending.extend((current.right, current.left))
            else:
                arguments.append(current)
        return arguments

    def alias_target(
        self,
        module: _Module,
        name: str,
        node: ast.expr,
        before: tuple[int, int],
        active: set[tuple[str, str, str]],
    ) -> _Value:
        if isinstance(node, ast.BinOp):
            arguments = self.flat_union_operands(node)
            values: list[_Value] = []
            for argument in arguments:
                if isinstance(argument, ast.Constant) and argument.value is None:
                    continue
                if not isinstance(argument, (ast.Name, ast.Attribute)):
                    raise _Unresolved(
                        "Union alias operands require named types or literal None"
                    )
                value = self.expression(module, argument, before, active)
                if value.kind not in {"type", "external"} or value.text in {
                    "typing.TypeAlias",
                    "typing_extensions.TypeAlias",
                }:
                    raise _Unresolved("Union alias operand is not an established type")
                values.append(value)
            if not values:
                raise _Unresolved("Union aliases require at least one named type")
            return _Value(
                "external"
                if any(value.kind == "external" for value in values)
                else "type",
                f"{module.snapshot.module}.{name}",
                dependencies=frozenset(
                    dependency for value in values for dependency in value.dependencies
                ),
                # shortcut: duplicate union bases stay blocked until mypy accepts them.
                class_base=False,
            )
        if not isinstance(node, ast.Subscript):
            return self.expression(module, node, before, active)
        if (
            isinstance(node.value, ast.Name)
            and node.value.id in {"list", "tuple", "dict", "set", "frozenset"}
            and node.value.id not in module.bindings
            and node.value.id not in module.blocked
            and not module.star
        ):
            constructor = self.export(module, "builtins", node.value.id, active)
        else:
            constructor = self.expression(module, node.value, before, active)
        if not self.trusted_external(module, constructor):
            raise _Unresolved(
                "Type alias constructor namespace is not trusted external"
            )
        if constructor.kind == "external" and constructor.text in {
            "typing.Annotated",
            "typing_extensions.Annotated",
        }:
            arguments = node.slice.elts if isinstance(node.slice, ast.Tuple) else []
            if len(arguments) < 2 or not isinstance(
                arguments[0], (ast.Name, ast.Attribute)
            ):
                raise _Unresolved("Annotated aliases require a named type and metadata")
            target = self.expression(module, arguments[0], before, active)
            if target.kind not in {"type", "external"} or target.text in {
                "typing.TypeAlias",
                "typing_extensions.TypeAlias",
            }:
                raise _Unresolved("Annotated alias target is not an established type")
            return _Value(
                target.kind,
                f"{module.snapshot.module}.{name}",
                dependencies=constructor.dependencies | target.dependencies,
                class_base=False,
            )
        if constructor.kind == "external" and constructor.text in {
            "typing.Literal",
            "typing_extensions.Literal",
        }:
            arguments = (
                node.slice.elts if isinstance(node.slice, ast.Tuple) else [node.slice]
            )
            if not arguments or not all(
                isinstance(argument, ast.Constant)
                and (
                    argument.value is None
                    or type(argument.value) in {str, bytes, int, bool}
                )
                or isinstance(argument, ast.UnaryOp)
                and isinstance(argument.op, ast.USub)
                and isinstance(argument.operand, ast.Constant)
                and type(argument.operand.value) is int
                for argument in arguments
            ):
                raise _Unresolved(
                    "Literal aliases require supported flat literal values"
                )
            return _Value(
                "type",
                f"{module.snapshot.module}.{name}",
                dependencies=constructor.dependencies,
                class_base=False,
            )
        if constructor.kind != "external" or constructor.text not in {
            "builtins.list",
            "builtins.set",
            "builtins.frozenset",
            "typing.List",
            "typing.Iterable",
            "typing.Collection",
            "typing.MutableSequence",
            "typing.MutableSet",
            "typing.Set",
            "typing.FrozenSet",
            "typing.AbstractSet",
            "collections.abc.Iterable",
            "collections.abc.Collection",
            "collections.abc.MutableSequence",
            "collections.abc.MutableSet",
            "collections.abc.Sequence",
            "collections.abc.Set",
            "typing.Dict",
            "builtins.tuple",
            "typing.Tuple",
            "builtins.dict",
            "typing.Mapping",
            "collections.abc.Mapping",
            "typing.MutableMapping",
            "collections.abc.MutableMapping",
            "typing.Sequence",
            "typing.Optional",
            "typing.Union",
            "typing_extensions.Union",
        }:
            raise _Unresolved(
                "Type alias subscriptions require a trusted supported constructor"
            )
        argument = node.slice
        arguments = [argument]
        if constructor.text in {"builtins.tuple", "typing.Tuple"}:
            if isinstance(argument, ast.Tuple):
                arguments = argument.elts
                if (
                    len(arguments) == 2
                    and isinstance(arguments[1], ast.Constant)
                    and arguments[1].value is Ellipsis
                ):
                    arguments = arguments[:1]
            if not arguments:
                raise _Unresolved("Tuple aliases require at least one named type")
        if constructor.text in {
            "builtins.dict",
            "typing.Dict",
            "typing.Mapping",
            "collections.abc.Mapping",
            "typing.MutableMapping",
            "collections.abc.MutableMapping",
        }:
            if not isinstance(argument, ast.Tuple) or len(argument.elts) != 2:
                raise _Unresolved("Mapping aliases require two named types")
            arguments = argument.elts
        if constructor.text in {"typing.Union", "typing_extensions.Union"}:
            if not isinstance(argument, ast.Tuple) or len(argument.elts) < 2:
                raise _Unresolved("Union aliases require at least two type arguments")
            arguments = argument.elts
        union_constructors = {"typing.Union", "typing_extensions.Union"}
        elements: list[_Value] = []
        for argument in arguments:
            operands = [argument]
            if constructor.text not in union_constructors and isinstance(
                argument, ast.Subscript
            ):
                nested_constructor = self.expression(
                    module, argument.value, before, active
                )
                nested_union = (
                    nested_constructor.kind == "external"
                    and nested_constructor.text in union_constructors
                    and self.trusted_external(module, nested_constructor)
                )
                if nested_union:
                    nested_arguments = argument.slice
                    if (
                        not isinstance(nested_arguments, ast.Tuple)
                        or len(nested_arguments.elts) < 2
                    ):
                        raise _Unresolved(
                            "Union aliases require direct named type arguments"
                        )
                    operands = list(nested_arguments.elts)
            flat_operands: list[ast.expr] = []
            for operand in operands:
                if isinstance(operand, ast.BinOp) and isinstance(operand.op, ast.BitOr):
                    flat_operands.extend(self.flat_union_operands(operand))
                else:
                    flat_operands.append(operand)
            operands = flat_operands
            if len(operands) > 1 and not all(
                isinstance(operand, (ast.Name, ast.Attribute))
                or isinstance(operand, ast.Constant)
                and operand.value is None
                for operand in operands
            ):
                raise _Unresolved("Container union needs direct named types or None")
            named = 0
            for operand in operands:
                if isinstance(operand, ast.Constant) and operand.value is None:
                    continue
                if not isinstance(operand, (ast.Name, ast.Attribute)):
                    raise _Unresolved(
                        "Subscribed type aliases require supported named types"
                    )
                element = self.expression(module, operand, before, active)
                if element.kind not in {"type", "external"} or element.text in {
                    "typing.TypeAlias",
                    "typing_extensions.TypeAlias",
                }:
                    raise _Unresolved(
                        "Subscribed type alias argument is not an established type"
                    )
                elements.append(element)
                named += 1
            if named == 0 and constructor.text not in union_constructors:
                raise _Unresolved(
                    "Container union arguments require at least one named type"
                )
        if constructor.text in union_constructors and not elements:
            raise _Unresolved("Union aliases require at least one named type")
        return _Value(
            "external"
            if any(element.kind == "external" for element in elements)
            else "type",
            f"{module.snapshot.module}.{name}",
            dependencies=constructor.dependencies.union(
                *(element.dependencies for element in elements)
            ),
            class_base=constructor.text != "typing.Optional"
            and constructor.text not in union_constructors,
        )

    def export(
        self,
        caller: _Module,
        imported: str,
        symbol: str,
        active: set[tuple[str, str, str]],
        *,
        probe: bool = False,
    ) -> _Value:
        parts = imported.split(".")
        for index in range(1, len(parts) + 1):
            key = (caller.snapshot.project, ".".join(parts[:index]))
            if key in self.supplied and key not in self.modules:
                raise _Unresolved(f"Supplied module {key[1]!r} contains invalid Python")
            parent = self.modules.get(key)
            if (
                index < len(parts)
                and parent is not None
                and not parent.snapshot.is_package
            ):
                raise _Unresolved(f"Supplied module {key[1]!r} is not a package")
        if not probe and (caller.snapshot.project, imported) in self.mutated:
            raise _Unresolved(f"Module {imported!r} is mutated in the supplied project")
        target = self.modules.get((caller.snapshot.project, imported))
        if not symbol:
            dependencies = (
                frozenset({target.identity})
                if target
                else frozenset[ModuleDependency]()
            )
            return _Value("module", imported, dependencies=dependencies)
        standalone = self.standalone_exports.get(
            (caller.snapshot.project, imported), {}
        ).get(symbol)
        if standalone is not None:
            qualified = f"{imported}.{symbol}"
            parents = {
                (caller.snapshot.project, ".".join(parts[:index]))
                for index in range(1, len(parts) + 1)
            }
            if (
                self.supplied.intersection(parents)
                or not probe
                and self.mutated.intersection(
                    {*parents, (caller.snapshot.project, qualified)}
                )
            ):
                raise _Unresolved("Standalone operation import is shadowed or mutated")
            if probe:
                return _Value("standalone-operation-candidate", qualified)
            return _Value(
                "document",
                qualified,
                dependencies=frozenset({standalone.module, *standalone.dependencies}),
                schema_name=standalone.schema_name,
                document=DocumentIdentity(standalone.module, standalone.range),
            )
        factory = self.factories.get((caller.snapshot.project, imported, symbol))
        if (
            self.parsers
            and target is None
            and imported == "graphql_desk"
            and symbol == "parse"
        ):
            return _Value("parser", "graphql_desk.parse")
        if (
            self.parsers
            and target is None
            and symbol == "parse"
            and self.generated_parser_package
            and imported
            == f"{self.generated_parser_package}.parsers.{caller.snapshot.module}"
        ):
            self.used_generated_parser = True
            return _Value("parser", imported + ".parse")
        if target is None and imported == "graphql_desk" and symbol == "init_graphql":
            return _Value("initializer", "graphql_desk.init_graphql")
        builtin = (
            target is None
            and imported == "graphql_desk"
            and symbol in {"graphql", "gql"}
        )
        value: _Value | None = None
        if target is not None and (
            symbol in target.bindings or symbol in target.blocked or target.star
        ):
            try:
                value = self.name(
                    target,
                    symbol,
                    (len(target.snapshot.source) + 2, 0),
                    active,
                    probe=probe,
                )
            except _Unresolved:
                if factory is None or not probe:
                    raise

        if factory is not None or builtin:
            if (
                factory is not None
                and target is not None
                and value is None
                and not probe
            ):
                raise _Unresolved(
                    "Configured factory export is missing or not statically callable"
                )
            return self.declared_factory(
                caller.snapshot.project, imported, symbol, factory, value, probe=probe
            )

        if value is not None:
            return value
        if target is not None and (
            "__getattr__" in target.blocked or "__getattr__" in target.bindings
        ):
            raise _Unresolved(f"Dynamic module exports in {imported!r} are unresolved")
        submodule = f"{imported}.{symbol}"
        if (caller.snapshot.project, submodule) in self.modules or (
            target is None
            and (caller.snapshot.project, submodule) in self.standalone_namespaces
        ):
            if target is not None and not target.snapshot.is_package:
                raise _Unresolved(f"Supplied module {imported!r} is not a package")
            dependencies = (
                frozenset({target.identity})
                if target
                else frozenset[ModuleDependency]()
            )
            return _Value("module", submodule, dependencies=dependencies)
        if self.type_symbols and target is not None:
            raise _MissingType(f"Captured module {imported!r} has no export {symbol!r}")
        return _Value("external", f"{imported}.{symbol}")

    def declared_factory(
        self,
        project: str,
        imported: str,
        symbol: str,
        factory: FactoryBinding | None,
        value: _Value | None,
        *,
        probe: bool,
    ) -> _Value:
        if (
            not probe
            and value is not None
            and value.kind not in {"opaque", "external", "callable"}
        ):
            raise _Unresolved("Configured factory export is not a callable binding")
        schema = None if probe else self.factory_schema(project, factory)
        if (
            value is not None
            and not probe
            and value.schema_name is not None
            and schema != value.schema_name
        ):
            raise _Unresolved(
                "Configured factory conflicts with its resolved schema binding"
            )
        return _Value(
            "callable",
            f"{imported}.{symbol}",
            dependencies=value.dependencies if value else frozenset(),
            schema_name=schema,
        )

    def factory_schema(
        self, project: str, factory: FactoryBinding | None
    ) -> str | None:
        facts = self.bindings.get(project)
        if facts is None:
            return None
        schema = (
            factory.schema_name
            if factory and factory.schema_name
            else facts.default_schema
        )
        if schema is None:
            raise _Unresolved(
                "Schema binding is ambiguous; import an explicitly bound factory"
            )
        return schema

    def initialize(
        self, module: _Module, node: ast.Call, active: set[tuple[str, str, str]]
    ) -> _Value:
        if (
            len(node.args) == 1
            and not node.keywords
            and not isinstance(node.args[0], ast.Starred)
        ):
            argument = node.args[0]
        elif (
            not node.args
            and len(node.keywords) == 1
            and node.keywords[0].arg == "schema"
        ):
            argument = node.keywords[0].value
        else:
            raise _Unresolved("init_graphql requires one static schema argument")
        schema = self.expression(
            module, argument, (node.lineno, node.col_offset), active
        )
        if (
            schema.kind != "string"
            or re.fullmatch(r"[_A-Za-z][_0-9A-Za-z]*", schema.text) is None
        ):
            raise _Unresolved(
                "init_graphql requires a statically resolved valid schema name"
            )
        facts = self.bindings.get(module.snapshot.project)
        if facts is not None and schema.text not in facts.schemas:
            raise _Unresolved(f"Unknown configured schema: {schema.text!r}")
        return _Value(
            "callable",
            "graphql_desk.graphql",
            dependencies=schema.dependencies,
            schema_name=schema.text,
        )

    def expression(
        self,
        module: _Module,
        node: ast.expr,
        before: tuple[int, int],
        active: set[tuple[str, str, str]],
        *,
        probe: bool = False,
    ) -> _Value:
        if self.type_symbols and (
            isinstance(node, (ast.List, ast.Tuple, ast.Dict, ast.Set, ast.Lambda))
            or isinstance(node, ast.Constant)
            and not isinstance(node.value, str)
        ):
            return _Value("value", "")
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            contribution = StringContribution(
                module.identity, module.span(node), node.value
            )
            return _Value(
                "string", node.value, (contribution,), frozenset({module.identity})
            )
        if isinstance(node, ast.Name):
            return self.name(module, node.id, before, active, probe=probe)
        if isinstance(node, ast.Attribute):
            parent = self.expression(module, node.value, before, active, probe=probe)
            if (
                self.type_symbols
                and parent.kind == "external"
                and parent.text in _CLASS_DECORATORS
                and node.attr in {"__setattr__", "__delattr__"}
            ):
                return _Value(
                    "external",
                    f"{parent.text}.{node.attr}",
                    dependencies=parent.dependencies,
                )
            if parent.kind == "callable" and node.attr == "persisted":
                return _Value(
                    "persisted-callable",
                    parent.text + ".persisted",
                    dependencies=parent.dependencies,
                    schema_name=parent.schema_name,
                )
            if parent.kind == "module":
                value = self.export(module, parent.text, node.attr, active, probe=probe)
                return _Value(
                    value.kind,
                    value.text,
                    value.contributions,
                    value.dependencies | parent.dependencies,
                    schema_name=value.schema_name,
                    document=value.document,
                    typed_dict=value.typed_dict,
                    class_base=value.class_base,
                    enum_class=value.enum_class,
                )
        if isinstance(node, ast.Call):
            callee = self.expression(module, node.func, before, active, probe=probe)
            if (
                self.type_symbols
                and callee.kind == "external"
                and callee.text in {"typing.NewType", "typing_extensions.NewType"}
            ):
                binding = module.call_bindings.get(id(node))
                if (
                    not self.trusted_external(module, callee)
                    or binding is None
                    or len(node.args) != 2
                    or node.keywords
                    or not isinstance(node.args[0], ast.Constant)
                    or not isinstance(node.args[0].value, str)
                    or not node.args[0].value
                    or not isinstance(node.args[1], (ast.Name, ast.Attribute))
                ):
                    raise _Unresolved(
                        "NewType requires a literal name and named supertype"
                    )
                supertype = self.expression(module, node.args[1], before, active)
                if (
                    supertype.kind not in {"type", "external"}
                    or not supertype.class_base
                    or supertype.text
                    in {"typing.TypeAlias", "typing_extensions.TypeAlias"}
                ):
                    raise _Unresolved("NewType supertype is not an established class")
                return _Value(
                    "type",
                    f"{module.snapshot.module}.{binding}",
                    dependencies=callee.dependencies | supertype.dependencies,
                    class_base=False,
                )
            if callee.kind == "initializer":
                if probe:
                    return _Value("callable", "graphql_desk.graphql")
                value = self.initialize(module, node, active)
                return _Value(
                    value.kind,
                    value.text,
                    dependencies=value.dependencies | callee.dependencies,
                    schema_name=value.schema_name,
                )
            if callee.kind == "persisted-callable":
                if probe or not self.ready:
                    return _Value("persisted-candidate", module.snapshot.module)
                declaration = self.persisted(module, node, callee)
                if isinstance(declaration, PersistedIdInsertion):
                    raise _Unresolved("Persisted document is missing its ID")
                return _Value(
                    "persisted-document",
                    declaration.id,
                    dependencies=callee.dependencies,
                    schema_name=declaration.schema_name,
                    document=declaration.document,
                )
            if callee.kind == "callable":
                if probe or not self.ready:
                    return _Value("document-candidate", module.snapshot.module)
                document = self.document(module, node, callee)
                return _Value(
                    "document",
                    "",
                    dependencies=frozenset(document.dependencies),
                    schema_name=document.schema_name,
                    document=DocumentIdentity(module.identity, document.range),
                )
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            left = self.expression(module, node.left, before, active, probe=probe)
            right = self.expression(module, node.right, before, active, probe=probe)
            if left.kind == right.kind == "string":
                return _Value(
                    "string",
                    left.text + right.text,
                    left.contributions + right.contributions,
                    left.dependencies | right.dependencies,
                )
        raise _DynamicExpression(
            "Use stable module constants, string literals or literal-only +"
        )

    def document(
        self, module: _Module, node: ast.Call, callable_: _Value
    ) -> ResolvedCall:
        identity = DocumentIdentity(module.identity, module.span(node))
        cached = self.documents.get(identity)
        if cached is not None:
            if self.failed_modules.intersection(cached.dependencies):
                raise _Unresolved(
                    "Document depends on a module that failed source resolution"
                )
            return cached
        if identity in self.active_documents:
            raise _Unresolved("Static document binding cycle cannot be resolved")
        self.active_documents.add(identity)
        try:
            document = self.extract(module, node, callable_)
        finally:
            self.active_documents.remove(identity)
        self.documents[identity] = document
        return document

    def persisted(
        self, module: _Module, node: ast.Call, callable_: _Value
    ) -> PersistedDeclaration | PersistedIdInsertion:
        if any(isinstance(arg, ast.Starred) for arg in node.args) or any(
            item.arg is None for item in node.keywords
        ):
            raise _PersistedFailure(
                "Persisted arguments must be supplied explicitly", module.span(node)
            )
        keywords = {item.arg: item.value for item in node.keywords}
        if len(keywords) != len(node.keywords) or set(keywords) - {"id", "document"}:
            raise _PersistedFailure(
                "Use id and document arguments only", module.span(node)
            )
        if (
            len(node.args) > 2
            or (node.args and "id" in keywords)
            or (len(node.args) == 2 and "document" in keywords)
        ):
            raise _PersistedFailure(
                "Supply id and document once each", module.span(node)
            )
        id_node = node.args[0] if node.args else keywords.get("id")
        document_node = (
            node.args[1] if len(node.args) == 2 else keywords.get("document")
        )
        if len(node.args) == 1 and not keywords:
            try:
                positional_document = self.expression(
                    module, node.args[0], (node.lineno, node.col_offset), set()
                )
            except (_Unresolved, RecursionError):
                positional_document = None
            if (
                positional_document is not None
                and positional_document.kind == "document"
                and positional_document.document is not None
                and (
                    callable_.schema_name is None
                    or positional_document.schema_name is None
                    or callable_.schema_name == positional_document.schema_name
                )
            ):
                call_open = re.match(
                    r"\s*\(", module.snapshot.source[module.span(node.func).end :]
                )
                if call_open is None:
                    raise _PersistedFailure(
                        "Persisted call layout cannot be safely edited",
                        module.span(node),
                    )
                insertion = module.span(node.func).end + call_open.end()
                return PersistedIdInsertion(
                    module.identity,
                    module.span(node),
                    Span(insertion, insertion),
                    positional_document.document,
                    positional=True,
                )
        if id_node is None and document_node is not None:
            document_range = module.span(document_node)
            try:
                document = self.expression(
                    module, document_node, (node.lineno, node.col_offset), set()
                )
            except (_Unresolved, RecursionError):
                raise _PersistedFailure(
                    "Persisted document must resolve to a GraphQL Desk document",
                    document_range,
                ) from None
            if document.kind != "document" or document.document is None:
                raise _PersistedFailure(
                    "Persisted document must resolve to a GraphQL Desk document",
                    document_range,
                )
            if (
                callable_.schema_name is not None
                and document.schema_name is not None
                and callable_.schema_name != document.schema_name
            ):
                raise _PersistedFailure(
                    "Persisted declaration and document use different schemas",
                    document_range,
                )
            document_keyword = next(
                item for item in node.keywords if item.arg == "document"
            )
            keyword_insertion = module.span(document_keyword)
            return PersistedIdInsertion(
                module.identity,
                module.span(node),
                Span(keyword_insertion.start, keyword_insertion.start),
                document.document,
            )
        if id_node is None or document_node is None:
            raise _PersistedFailure(
                "Persisted declarations require a static ID and document",
                module.span(node),
            )
        id_range = module.span(id_node)
        try:
            identifier = self.expression(
                module, id_node, (node.lineno, node.col_offset), set()
            )
        except (_Unresolved, RecursionError):
            raise _PersistedFailure(
                "Persisted ID must resolve to a static string", id_range
            ) from None
        if identifier.kind != "string":
            raise _PersistedFailure(
                "Persisted ID must resolve to a static string", id_range
            )
        document_range = module.span(document_node)
        try:
            document = self.expression(
                module, document_node, (node.lineno, node.col_offset), set()
            )
        except (_Unresolved, RecursionError):
            raise _PersistedFailure(
                "Persisted document must resolve to a GraphQL Desk document",
                document_range,
            ) from None
        if document.kind != "document" or document.document is None:
            raise _PersistedFailure(
                "Persisted document must resolve to a GraphQL Desk document",
                document_range,
            )
        if (
            callable_.schema_name is not None
            and document.schema_name is not None
            and callable_.schema_name != document.schema_name
        ):
            raise _PersistedFailure(
                "Persisted declaration and document use different schemas",
                document_range,
            )
        return PersistedDeclaration(
            module.identity,
            module.span(node),
            identifier.text,
            id_range,
            document.document,
            callable_.schema_name or document.schema_name,
            module.call_bindings.get(id(node)),
            id_is_literal=isinstance(id_node, ast.Constant)
            and isinstance(id_node.value, str),
        )

    def extract(
        self, module: _Module, node: ast.Call, callable_: _Value
    ) -> ResolvedCall:
        if any(isinstance(arg, ast.Starred) for arg in node.args) or any(
            item.arg is None for item in node.keywords
        ):
            raise _Unresolved("Starred arguments are not static")
        keywords = {item.arg: item.value for item in node.keywords}
        if len(node.args) > 2 or set(keywords) - {"source", "fragments", "operation"}:
            raise _Unresolved("Use source, fragments and operation arguments only")
        if (
            len(keywords) != len(node.keywords)
            or (node.args and "source" in keywords)
            or (len(node.args) == 2 and "fragments" in keywords)
        ):
            raise _Unresolved("Each argument must be supplied once")
        source_node = node.args[0] if node.args else keywords.get("source")
        if source_node is None:
            raise _Unresolved("A static source string is required")
        owner = DocumentIdentity(module.identity, module.span(node))
        try:
            source = self.expression(
                module, source_node, (node.lineno, node.col_offset), set()
            )
        except _DynamicExpression as error:
            raise _SourceFailure(owner, str(error)) from None
        if source.kind != "string":
            raise _SourceFailure(owner, "Source must resolve to a static string")
        fragments = node.args[1] if len(node.args) == 2 else keywords.get("fragments")
        references: list[FragmentReference] = []
        reference_dependencies: frozenset[ModuleDependency] = frozenset()
        schemas = (
            {callable_.schema_name} if callable_.schema_name is not None else set[str]()
        )
        if fragments is not None:
            if not isinstance(fragments, (ast.List, ast.Tuple)):
                raise _Unresolved("Fragment arguments require a literal list or tuple")
            for element in fragments.elts:
                if isinstance(element, ast.Starred):
                    raise _Unresolved("Starred fragment references are not static")
                value = self.expression(
                    module, element, (node.lineno, node.col_offset), set()
                )
                if value.kind != "document" or value.document is None:
                    raise _Unresolved(
                        "Fragment arguments require resolved static document bindings"
                    )
                references.append(
                    FragmentReference(
                        value.document, module.identity, module.span(element)
                    )
                )
                reference_dependencies |= value.dependencies
                if value.schema_name is not None:
                    schemas.add(value.schema_name)
            if len(schemas) > 1:
                raise _Unresolved(
                    "Fragment references belong to different schema bindings"
                )
        operation = keywords.get("operation")
        selector_dependencies: frozenset[ModuleDependency] = frozenset()
        if operation is None or (
            isinstance(operation, ast.Constant) and operation.value is None
        ):
            selector = None
        elif isinstance(operation, ast.Constant) and isinstance(operation.value, str):
            selector = operation.value
        else:
            try:
                selected = self.expression(
                    module, operation, (node.lineno, node.col_offset), set()
                )
            except _DynamicExpression:
                raise _Unresolved(
                    "Operation selection must resolve to a static string or None"
                ) from None
            if selected.kind != "string":
                raise _Unresolved(
                    "Operation selection must resolve to a static string or None"
                )
            selector = selected.text
            selector_dependencies = selected.dependencies
        assert isinstance(selector, str) or selector is None
        dependencies = tuple(
            sorted(
                source.dependencies
                | callable_.dependencies
                | reference_dependencies
                | selector_dependencies
                | {module.identity},
                key=lambda item: (item.project, item.module),
            )
        )
        return ResolvedCall(
            module.identity,
            module.span(node),
            source.text,
            source.contributions,
            dependencies,
            selector,
            module.call_bindings.get(id(node)),
            schema_name=next(iter(schemas), None),
            fragments=tuple(references),
            operation_range=(module.span(operation) if operation is not None else None),
        )


class _CallScopes(ast.NodeVisitor):
    def __init__(self, module: _Module, graph: _Graph | None = None) -> None:
        self.module = module
        self.graph = graph
        self.scoped = False
        self.function_body: bool = False
        self.class_method: bool = False
        self.class_scope_depth: int = 0
        self.shadowed: set[str] = set()

    def check_scope(self, node: ast.Call) -> None:
        if self.scoped and not self.function_body:
            raise _Unresolved("Nested scopes require a later project resolver slice")
        if self.function_body:
            fragments = (
                node.args[1]
                if len(node.args) == 2
                else next(
                    (item.value for item in node.keywords if item.arg == "fragments"),
                    None,
                )
            )
            local_references: set[int] = set()
            if getattr(self, "straight_line", True):
                for candidate in ast.walk(node):
                    if not isinstance(candidate, ast.Call):
                        continue
                    if candidate is not node:
                        if self.graph is None:
                            continue
                        try:
                            callable_ = self.graph.expression(
                                self.module,
                                candidate.func,
                                (candidate.lineno, candidate.col_offset),
                                set(),
                            )
                        except (_Unresolved, RecursionError):
                            continue
                        if callable_.kind != "callable":
                            continue
                    fragments = (
                        candidate.args[1]
                        if len(candidate.args) == 2
                        else next(
                            (
                                item.value
                                for item in candidate.keywords
                                if item.arg == "fragments"
                            ),
                            None,
                        )
                    )
                    if isinstance(fragments, (ast.List, ast.Tuple)):
                        local_references.update(
                            id(item)
                            for item in fragments.elts
                            if isinstance(item, ast.Name)
                            and item.id in getattr(self, "local_documents", {})
                        )
            if any(
                isinstance(item, ast.Name)
                and isinstance(item.ctx, ast.Load)
                and item.id in self.shadowed
                and id(item) not in local_references
                for item in ast.walk(node)
            ):
                raise _Unresolved(
                    "Function inputs must use stable module globals or literals"
                )

    def begin_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        pass

    def after_function_statement(self, statement: ast.stmt) -> None:
        pass

    def end_function(self) -> None:
        pass

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        nested = self.scoped and self.function_body
        class_method = self.class_method and self.scoped and not self.function_body
        if (
            not nested
            and not class_method
            and (self.scoped or node not in self.module.tree.body)
        ) or getattr(node, "type_params", False):
            self.visit_unsupported_scope(node)
            return
        previous = self.scoped, self.function_body, self.shadowed
        self.scoped = True
        self.function_body = False
        # Defaults, decorators and annotations are not function-body expressions.
        for expression in [*node.decorator_list, node.args, node.returns]:
            if expression is not None:
                self.visit(expression)
        local = {
            name for statement in node.body for name in self.module.writes(statement)
        }
        local.update(
            item.arg for item in ast.walk(node.args) if isinstance(item, ast.arg)
        )
        self.shadowed = self.shadowed | local
        self.function_body = True
        pending: list[ast.AST] = list(node.body)
        while pending:
            item = pending.pop()
            if isinstance(item, (ast.Global, ast.Nonlocal)):
                self.function_body = False
                break
            if isinstance(
                item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
            ):
                continue
            pending.extend(ast.iter_child_nodes(item))
        self.begin_function(node)
        try:
            for statement in node.body:
                self.visit(statement)
                self.after_function_statement(statement)
        finally:
            self.end_function()
            self.scoped, self.function_body, self.shadowed = previous

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        previous = (
            self.scoped,
            self.function_body,
            self.class_method,
            self.shadowed,
            self.class_scope_depth,
        )
        allow_methods = (
            (not self.scoped and node in self.module.tree.body)
            or self.function_body
            or self.class_scope_depth > 0
        )
        if allow_methods:
            self.class_scope_depth += 1
        self.scoped = True
        self.function_body = False
        self.class_method = False
        for expression in (*node.decorator_list, *node.bases):
            self.visit(expression)
        for class_keyword in node.keywords:
            self.visit(class_keyword.value)
        for statement in node.body:
            self.class_method = allow_methods and isinstance(
                statement, (ast.FunctionDef, ast.AsyncFunctionDef)
            )
            self.shadowed = previous[3]
            if not self.class_method:
                self.shadowed = self.shadowed | {
                    item.id
                    for item in ast.walk(statement)
                    if isinstance(item, ast.Name)
                    and isinstance(item.ctx, (ast.Store, ast.Del))
                }
            self.visit(statement)
        (
            self.scoped,
            self.function_body,
            self.class_method,
            self.shadowed,
            self.class_scope_depth,
        ) = previous

    def visit_unsupported_scope(self, node: ast.AST) -> None:
        previous = self.scoped, self.function_body, self.shadowed
        self.scoped = True
        self.function_body = False
        self.shadowed = (
            self.shadowed
            | {
                item.id
                for item in ast.walk(node)
                if isinstance(item, ast.Name)
                and isinstance(item.ctx, (ast.Store, ast.Del))
            }
            | {item.arg for item in ast.walk(node) if isinstance(item, ast.arg)}
        )
        self.generic_visit(node)
        self.scoped, self.function_body, self.shadowed = previous

    visit_Lambda = visit_unsupported_scope
    visit_ListComp = visit_unsupported_scope
    visit_SetComp = visit_unsupported_scope
    visit_DictComp = visit_unsupported_scope
    visit_GeneratorExp = visit_unsupported_scope


def resolve_parse_sources(
    modules: tuple[ModuleSnapshot, ...], *, generated_package: str | None = None
) -> ParseSources:
    """Resolve static parser strings with supported options, without schema facts.

    Other recognized calls retain the ordinary parser fallback with a local
    diagnostic. Normal document resolution and its diagnostics are unchanged.
    """
    return _resolve_parsers(modules, generated_package, None)[0]


def _resolve_parsers(
    modules: tuple[ModuleSnapshot, ...],
    generated_package: str | None,
    parses: dict[tuple[str, str], _Parsed] | None,
) -> tuple[ParseSources, bool]:
    ordered = tuple(sorted(modules, key=lambda item: (item.project, item.module)))
    graph = _Graph(
        ordered,
        (),
        parses,
        parsers=True,
        generated_parser_package=generated_package,
    )
    calls: list[ResolvedParseCall] = []
    for module in graph.modules.values():

        class Calls(_CallScopes):
            def visit_Call(self, node: ast.Call) -> None:
                root = node.func
                while isinstance(root, ast.Attribute):
                    root = root.value
                if isinstance(root, ast.Name) and root.id in self.shadowed:
                    self.generic_visit(node)
                    return
                recognized = False
                try:
                    callee = graph.expression(
                        module, node.func, (node.lineno, node.col_offset), set()
                    )
                    recognized = callee.kind == "parser"
                    if recognized:
                        self.check_scope(node)
                        names = (
                            "source",
                            "no_location",
                            "max_tokens",
                            "experimental_fragment_arguments",
                        )
                        if len(node.args) > len(names) or any(
                            isinstance(item, ast.Starred) for item in node.args
                        ):
                            raise _Unresolved(
                                "Parser arguments are not statically supported"
                            )
                        arguments = dict(zip(names, node.args))
                        for keyword in node.keywords:
                            if keyword.arg not in names or keyword.arg in arguments:
                                raise _Unresolved(
                                    "Parser arguments must be named once "
                                    "without unpacking"
                                )
                            arguments[keyword.arg] = keyword.value
                        if "source" not in arguments:
                            raise _Unresolved("A parser source is required")
                        for name, default in zip(names[1:], (False, None, False)):
                            option = arguments.get(name)
                            supports_no_location = (
                                name == "no_location"
                                and isinstance(option, ast.Constant)
                                and option.value is True
                            )
                            if option is not None and not (
                                (
                                    isinstance(option, ast.Constant)
                                    and option.value is default
                                )
                                or supports_no_location
                            ):
                                raise _Unresolved(
                                    "Nondefault parser options retain the "
                                    "ordinary AST fallback"
                                )
                        source = graph.expression(
                            module,
                            arguments["source"],
                            (node.lineno, node.col_offset),
                            set(),
                        )
                        if source.kind != "string":
                            raise _Unresolved("Parser source is not a static string")
                        calls.append(
                            ResolvedParseCall(
                                module.identity,
                                module.span(node),
                                source.text,
                                source.contributions,
                                tuple(
                                    sorted(
                                        source.dependencies
                                        | callee.dependencies
                                        | {module.identity},
                                        key=lambda item: (item.project, item.module),
                                    )
                                ),
                                module.call_bindings.get(id(node)),
                            )
                        )
                except (_Unresolved, RecursionError) as error:
                    if not recognized:
                        try:
                            recognized = (
                                graph.expression(
                                    module,
                                    node.func,
                                    (node.lineno, node.col_offset),
                                    set(),
                                    probe=True,
                                ).kind
                                == "parser"
                            )
                        except (_Unresolved, RecursionError):
                            pass
                    if recognized:
                        graph.diagnostics.append(
                            GraphDiagnostic(
                                module.identity,
                                "parse-fallback",
                                str(error)
                                if isinstance(error, _Unresolved)
                                else "Parser source exceeds static nesting limits",
                                module.span(node),
                            )
                        )
                self.generic_visit(node)

        start = len(calls)
        try:
            Calls(module).visit(module.tree)
        except RecursionError:
            del calls[start:]
            graph.failed_modules.add(module.identity)
            graph.diagnostics.append(
                GraphDiagnostic(
                    module.identity,
                    "parse-fallback",
                    "Python syntax exceeds parser traversal limits",
                    Span(0, len(module.snapshot.source)),
                )
            )
    current = tuple(
        call
        for call in calls
        if not graph.failed_modules.intersection(call.dependencies)
    )
    return ParseSources(current, tuple(graph.diagnostics)), graph.used_generated_parser


def resolve_module_imports(
    modules: tuple[ModuleSnapshot, ...],
) -> tuple[ModuleImport, ...]:
    """Resolve static import edges to supplied local modules without execution."""
    snapshots: dict[tuple[str, str], ModuleSnapshot] = {}
    for snapshot in modules:
        key = (snapshot.project, snapshot.module)
        if key in snapshots:
            raise ValueError("Duplicate project module identity")
        snapshots[key] = snapshot
    dependencies = {
        key: ModuleDependency(item.project, item.module, item.uri, item.version)
        for key, item in snapshots.items()
    }
    edges: set[ModuleImport] = set()

    def add_chain(
        project: str,
        name: str,
        importer: ModuleDependency,
        *,
        include_self: bool = False,
    ) -> None:
        parts = name.split(".")
        for index in range(1, len(parts) + 1):
            target = ".".join(parts[:index])
            snapshot = snapshots.get((project, target))
            if snapshot is not None and (index == len(parts) or snapshot.is_package):
                imported = dependencies[(project, target)]
                if imported != importer or (include_self and target == name):
                    edges.add(ModuleImport(importer, imported))

    for snapshot in modules:
        parsed = _parse(snapshot)
        if parsed.tree is None:
            continue
        module = _Module(snapshot, parsed)
        for node in ast.walk(module.tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    add_chain(
                        snapshot.project,
                        alias.name,
                        module.identity,
                        include_self=alias.name == snapshot.module,
                    )
            elif isinstance(node, ast.ImportFrom):
                base = module.import_module(node)
                if not base:
                    continue
                add_chain(
                    snapshot.project,
                    base,
                    module.identity,
                    include_self=node.module is not None and base == snapshot.module,
                )
                for alias in node.names:
                    if alias.name != "*":
                        add_chain(
                            snapshot.project,
                            f"{base}.{alias.name}",
                            module.identity,
                            include_self=f"{base}.{alias.name}" == snapshot.module,
                        )
    return tuple(
        sorted(
            edges,
            key=lambda item: (
                item.importer.project,
                item.importer.module,
                item.imported.module,
                item.imported.uri,
                item.imported.version,
            ),
        )
    )


def resolve_project(
    modules: tuple[ModuleSnapshot, ...],
    *,
    bindings: tuple[ProjectBindings, ...] = (),
    collect_document_imports: bool = False,
) -> ProjectSources:
    """Resolve stable module calls in caller-selected snapshots; no discovery."""
    return _resolve(
        modules, bindings, collect_document_imports=collect_document_imports
    )


def _resolve(
    modules: tuple[ModuleSnapshot, ...],
    bindings: tuple[ProjectBindings, ...],
    parses: dict[tuple[str, str], _Parsed] | None = None,
    *,
    collect_document_imports: bool = False,
) -> ProjectSources:
    graph = _Graph(modules, bindings, parses)
    calls: list[ResolvedCall] = []
    unavailable: list[RejectedCall] = []
    persisted: list[PersistedDeclaration] = []
    persisted_id_insertions: list[PersistedIdInsertion] = []
    for module in graph.modules.values():

        class Calls(_CallScopes):
            def __init__(self, module: _Module) -> None:
                super().__init__(module, graph)
                self.local_documents: dict[str, _Value] = {}
                self.local_scopes: list[
                    tuple[dict[str, _Value], dict[str, ast.Call], bool]
                ] = []
                self.local_candidates: dict[str, ast.Call] = {}
                self.straight_line = True

            @staticmethod
            def assigned_name(statement: ast.stmt) -> tuple[str, ast.Call] | None:
                if (
                    isinstance(statement, ast.Assign)
                    and len(statement.targets) == 1
                    and isinstance(statement.targets[0], ast.Name)
                    and isinstance(statement.value, ast.Call)
                ):
                    return statement.targets[0].id, statement.value
                if (
                    isinstance(statement, ast.AnnAssign)
                    and isinstance(statement.target, ast.Name)
                    and isinstance(statement.value, ast.Call)
                ):
                    return statement.target.id, statement.value
                return None

            def begin_function(
                self, node: ast.FunctionDef | ast.AsyncFunctionDef
            ) -> None:
                inherited_documents = self.local_documents
                self.local_scopes.append(
                    (self.local_documents, self.local_candidates, self.straight_line)
                )
                local_names = {
                    name for statement in node.body for name in module.writes(statement)
                }
                local_names.update(
                    item.arg
                    for item in ast.walk(node.args)
                    if isinstance(item, ast.arg)
                )
                self.local_documents = {
                    name: value
                    for name, value in inherited_documents.items()
                    if name not in local_names
                }
                self.local_candidates = {}
                self.straight_line = True
                graph.local_documents = self.local_documents
                if not self.function_body:
                    return
                arguments = {
                    item.arg
                    for item in ast.walk(node.args)
                    if isinstance(item, ast.arg)
                }
                for statement in node.body:
                    assigned = self.assigned_name(statement)
                    if assigned is None:
                        continue
                    name, value = assigned
                    if (
                        sum(name in module.writes(item) for item in node.body) != 1
                        or name in arguments
                        or not self.has_static_fragment_uses(node, name)
                    ):
                        continue
                    self.local_candidates[name] = value

            def has_static_fragment_uses(
                self, function: ast.FunctionDef | ast.AsyncFunctionDef, name: str
            ) -> bool:
                if any(
                    isinstance(item, ast.Nonlocal) and name in item.names
                    for item in ast.walk(function)
                ):
                    return False
                parents = {
                    child: parent
                    for parent in ast.walk(function)
                    for child in ast.iter_child_nodes(parent)
                }
                nested_bindings: dict[
                    ast.FunctionDef | ast.AsyncFunctionDef,
                    tuple[set[str], set[str], set[str]],
                ] = {}

                def bindings(
                    scope: ast.FunctionDef | ast.AsyncFunctionDef,
                ) -> tuple[set[str], set[str], set[str]]:
                    if scope not in nested_bindings:
                        local_names = {
                            local
                            for statement in scope.body
                            for local in module.writes(statement)
                        }
                        local_names.update(
                            item.arg
                            for item in ast.walk(scope.args)
                            if isinstance(item, ast.arg)
                        )
                        globals_, nonlocals_ = self.function_declarations(scope)
                        nested_bindings[scope] = (
                            local_names,
                            globals_,
                            nonlocals_,
                        )
                    return nested_bindings[scope]

                references = [
                    item
                    for item in ast.walk(function)
                    if isinstance(item, ast.Name)
                    and isinstance(item.ctx, ast.Load)
                    and item.id == name
                ]
                if not references:
                    return False
                captures_fragment = False
                for reference in references:
                    scopes: list[ast.FunctionDef | ast.AsyncFunctionDef] = []
                    parent = parents.get(reference)
                    while parent is not function:
                        if parent is None:
                            return False
                        if isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            scopes.append(parent)
                        parent = parents.get(parent)
                    shadowed = False
                    for scope in scopes:
                        local_names, global_names, nonlocal_names = bindings(scope)
                        if name in nonlocal_names:
                            return False
                        if name in local_names:
                            shadowed = True
                            break
                        if name in global_names:
                            shadowed = True
                            break
                    if shadowed:
                        continue
                    captures_fragment = True
                    fragments = parents.get(reference)
                    if not isinstance(fragments, (ast.List, ast.Tuple)):
                        return False
                    holder = parents.get(fragments)
                    if isinstance(holder, ast.keyword):
                        holder = parents.get(holder)
                    call = holder
                    if (
                        not isinstance(call, ast.Call)
                        or reference not in fragments.elts
                    ):
                        return False
                    fragments_argument = (
                        call.args[1]
                        if len(call.args) == 2
                        else next(
                            (
                                item.value
                                for item in call.keywords
                                if item.arg == "fragments"
                            ),
                            None,
                        )
                    )
                    if fragments_argument is not fragments:
                        return False
                    try:
                        callable_ = graph.expression(
                            module, call.func, (call.lineno, call.col_offset), set()
                        )
                    except (_Unresolved, RecursionError):
                        return False
                    if callable_.kind != "callable":
                        return False
                    parent = parents.get(call)
                    nested_functions: list[ast.FunctionDef | ast.AsyncFunctionDef] = []
                    while parent is not function:
                        if parent is None:
                            return False
                        if isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            nested_functions.append(parent)
                        elif type(parent).__name__ == "TryStar" or isinstance(
                            parent,
                            (
                                ast.If,
                                ast.For,
                                ast.AsyncFor,
                                ast.While,
                                ast.Try,
                                ast.With,
                                ast.AsyncWith,
                                ast.Match,
                                ast.Lambda,
                                ast.ClassDef,
                            ),
                        ):
                            return False
                        parent = parents.get(parent)
                    if nested_functions:
                        nested_functions.reverse()
                        enclosing = function
                        for nested_function in nested_functions:
                            if nested_function not in enclosing.body:
                                return False
                            enclosing = nested_function

                        child: ast.AST = call
                        while parents.get(child) is not nested_functions[-1]:
                            next_child = parents.get(child)
                            if next_child is None:
                                return False
                            child = next_child
                        if child not in nested_functions[-1].body:
                            return False
                return captures_fragment

            @staticmethod
            def function_declarations(
                function: ast.FunctionDef | ast.AsyncFunctionDef,
            ) -> tuple[set[str], set[str]]:
                globals_: set[str] = set()
                nonlocals: set[str] = set()
                pending: list[ast.AST] = list(function.body)
                while pending:
                    item = pending.pop()
                    if isinstance(
                        item,
                        (
                            ast.FunctionDef,
                            ast.AsyncFunctionDef,
                            ast.ClassDef,
                            ast.Lambda,
                        ),
                    ):
                        continue
                    if isinstance(item, ast.Global):
                        globals_.update(item.names)
                    elif isinstance(item, ast.Nonlocal):
                        nonlocals.update(item.names)
                    pending.extend(ast.iter_child_nodes(item))
                return globals_, nonlocals

            def after_function_statement(self, statement: ast.stmt) -> None:
                assigned = self.assigned_name(statement)
                if assigned is None:
                    return
                name, value = assigned
                if self.local_candidates.get(name) is not value:
                    return
                identity = DocumentIdentity(module.identity, module.span(value))
                document = graph.documents.get(identity)
                if document is None:
                    return
                try:
                    definitions = parse(document.source).definitions
                except (GraphQLError, RecursionError):
                    return
                if len(definitions) != 1 or not isinstance(
                    definitions[0], FragmentDefinitionNode
                ):
                    return
                self.local_documents[name] = _Value(
                    "document",
                    name,
                    dependencies=frozenset(document.dependencies),
                    schema_name=document.schema_name,
                    document=identity,
                )

            def end_function(self) -> None:
                documents, candidates, straight_line = self.local_scopes.pop()
                self.local_documents = documents
                self.local_candidates = candidates
                self.straight_line = straight_line
                graph.local_documents = self.local_documents

            def visit_control_flow(self, node: ast.AST) -> None:
                previous = self.straight_line
                self.straight_line = False
                try:
                    self.generic_visit(node)
                finally:
                    self.straight_line = previous

            visit_If = visit_control_flow
            visit_For = visit_control_flow
            visit_AsyncFor = visit_control_flow
            visit_While = visit_control_flow
            visit_Try = visit_control_flow
            visit_With = visit_control_flow
            visit_AsyncWith = visit_control_flow
            visit_Match = visit_control_flow

            def visit_Call(self, node: ast.Call) -> None:
                root = node.func
                while isinstance(root, ast.Attribute):
                    root = root.value
                if isinstance(root, ast.Name) and root.id in self.shadowed:
                    self.generic_visit(node)
                    return
                candidate = False
                document_candidate = False
                persisted_candidate = False
                source_failure = False

                def reject(diagnostic: GraphDiagnostic) -> None:
                    graph.diagnostics.append(diagnostic)
                    if document_candidate:
                        unavailable.append(
                            RejectedCall(
                                module.identity,
                                module.span(node),
                                module.call_bindings.get(id(node)),
                                (diagnostic,),
                                source_failure=source_failure,
                            )
                        )

                try:
                    callable_ = graph.expression(
                        module, node.func, (node.lineno, node.col_offset), set()
                    )
                    if callable_.kind in {"callable", "initializer"}:
                        candidate = True
                        document_candidate = callable_.kind == "callable"
                        self.check_scope(node)
                        if callable_.kind == "initializer":
                            graph.expression(
                                module, node, (node.lineno, node.col_offset), set()
                            )
                        else:
                            calls.append(graph.document(module, node, callable_))
                    elif callable_.kind == "persisted-callable":
                        candidate = True
                        persisted_candidate = True
                        self.check_scope(node)
                        declaration = graph.persisted(module, node, callable_)
                        if isinstance(declaration, PersistedIdInsertion):
                            persisted_id_insertions.append(declaration)
                            graph.diagnostics.append(
                                GraphDiagnostic(
                                    module.identity,
                                    "persisted-id-missing",
                                    "Persisted declaration is missing its ID",
                                    declaration.range,
                                )
                            )
                        else:
                            persisted.append(declaration)
                except RecursionError:
                    if candidate:
                        reject(
                            GraphDiagnostic(
                                module.identity,
                                "persisted-not-static"
                                if persisted_candidate
                                else "source-too-complex",
                                "Static binding nesting exceeds the resolver limit",
                                module.span(node),
                            )
                        )
                except _Unresolved as error:
                    source_failure = isinstance(
                        error, _SourceFailure
                    ) and error.owner == DocumentIdentity(
                        module.identity, module.span(node)
                    )
                    if not candidate:
                        try:
                            origin = graph.expression(
                                module,
                                node.func,
                                (node.lineno, node.col_offset),
                                set(),
                                probe=True,
                            )
                            candidate = origin.kind in {
                                "callable",
                                "initializer",
                                "persisted-callable",
                            }
                            document_candidate = origin.kind == "callable"
                            persisted_candidate = origin.kind == "persisted-callable"
                        except (_Unresolved, RecursionError):
                            pass
                    if candidate:
                        persisted_failure = (
                            error if isinstance(error, _PersistedFailure) else None
                        )
                        reject(
                            GraphDiagnostic(
                                module.identity,
                                "persisted-not-static"
                                if persisted_candidate
                                else "source-not-static",
                                str(error),
                                persisted_failure.range
                                if persisted_failure is not None
                                else module.span(node),
                            )
                        )
                self.generic_visit(node)

        start = len(calls)
        rejected_start = len(unavailable)
        persisted_start = len(persisted)
        persisted_id_insertions_start = len(persisted_id_insertions)
        try:
            Calls(module).visit(module.tree)
        except RecursionError:
            del calls[start:]
            del unavailable[rejected_start:]
            del persisted[persisted_start:]
            del persisted_id_insertions[persisted_id_insertions_start:]
            module.star = True
            graph.failed_modules.add(module.identity)
            graph.diagnostics.append(
                GraphDiagnostic(
                    module.identity,
                    "source-too-complex",
                    "Python syntax nesting exceeds the resolver traversal limit",
                    Span(0, len(module.snapshot.source)),
                )
            )
    current = tuple(
        call
        for call in calls
        if not graph.failed_modules.intersection(call.dependencies)
    )
    for call in calls:
        failed = graph.failed_modules.intersection(call.dependencies)
        if failed:
            unavailable.append(
                RejectedCall(
                    call.module,
                    call.range,
                    call.binding,
                    tuple(item for item in graph.diagnostics if item.module in failed),
                )
            )
    order = {(item.project, item.module): index for index, item in enumerate(modules)}
    unavailable.sort(
        key=lambda item: (
            order[(item.module.project, item.module.module)],
            item.range.start,
        )
    )
    current_persisted = tuple(
        item
        for item in persisted
        if item.module not in graph.failed_modules
        and item.document.module not in graph.failed_modules
        and item.document in graph.documents
        and not graph.failed_modules.intersection(
            graph.documents[item.document].dependencies
        )
    )
    current_persisted_id_insertions = tuple(
        item
        for item in persisted_id_insertions
        if item.module not in graph.failed_modules
        and item.document.module not in graph.failed_modules
        and item.document in graph.documents
        and not graph.failed_modules.intersection(
            graph.documents[item.document].dependencies
        )
    )
    document_imports: set[DocumentImport] = set()
    for module in graph.modules.values() if collect_document_imports else ():
        for statement in module.tree.body:
            if isinstance(statement, ast.ImportFrom):
                aliases: list[tuple[str, str, ast.expr]] = [
                    (
                        alias.asname or alias.name,
                        alias.asname or alias.name,
                        ast.Name(id=alias.asname or alias.name, ctx=ast.Load()),
                    )
                    for alias in statement.names
                    if alias.name != "*"
                ]
            elif isinstance(statement, ast.Import):
                aliases = []
                for alias in statement.names:
                    parts = alias.name.split(".")
                    local_name = alias.asname or parts[0]
                    base: ast.expr = ast.Name(id=local_name, ctx=ast.Load())
                    if not alias.asname:
                        for part in parts[1:]:
                            base = ast.Attribute(value=base, attr=part, ctx=ast.Load())
                    aliases.append((local_name, local_name, base))
            else:
                continue
            before = ((statement.end_lineno or statement.lineno) + 1, 0)
            for local_name, symbol, base in aliases:
                try:
                    value = graph.expression(module, base, before, set())
                except (_Unresolved, RecursionError):
                    continue
                if value.kind == "document" and value.document is not None:
                    document_imports.add(
                        DocumentImport(
                            module.identity,
                            value.document,
                            symbol,
                            module.span(statement),
                        )
                    )
                    continue
                if value.kind != "module":
                    continue
                target = graph.modules.get((module.snapshot.project, value.text))
                exported_names = (
                    target.bindings.keys()
                    if target is not None
                    else graph.standalone_exports.get(
                        (module.snapshot.project, value.text), {}
                    ).keys()
                )
                for exported_name in exported_names:
                    try:
                        exported = graph.expression(
                            module,
                            ast.Attribute(
                                value=base,
                                attr=exported_name,
                                ctx=ast.Load(),
                            ),
                            before,
                            set(),
                        )
                    except (_Unresolved, RecursionError):
                        continue
                    if exported.kind == "document" and exported.document is not None:
                        document_imports.add(
                            DocumentImport(
                                module.identity,
                                exported.document,
                                f"{local_name}.{exported_name}",
                                module.span(statement),
                            )
                        )
    return ProjectSources(
        current,
        tuple(graph.diagnostics),
        tuple(unavailable),
        current_persisted,
        current_persisted_id_insertions,
        tuple(
            sorted(
                document_imports,
                key=lambda item: (
                    item.module.project,
                    item.module.module,
                    item.range.start,
                    item.symbol,
                ),
            )
        ),
    )


@dataclass(frozen=True)
class _ProjectResult:
    modules: tuple[ModuleSnapshot, ...]
    bindings: tuple[ProjectBindings, ...]
    collect_document_imports: bool
    result: ProjectSources


class IncrementalResolver:
    """Reuse parsing and unchanged projects across explicit synchronous requests.

    Changed projects rerun all semantic analysis, including failed and namespace
    lookups. The caller still owns freshness and publication authorization.
    """

    def __init__(self) -> None:
        self._parses: dict[tuple[str, str], _Parsed] = {}
        self._projects: dict[str, _ProjectResult] = {}

    def clear(self) -> None:
        """Release all retained inputs and results."""
        self._parses.clear()
        self._projects.clear()

    def type_graph(self, modules: tuple[ModuleSnapshot, ...]) -> _Graph:
        """Rebuild type bindings using only exact syntax matches."""
        return _Graph(modules, (), self._parses, type_symbols=True)

    def resolve_parsers(
        self, modules: tuple[ModuleSnapshot, ...], generated_package: str
    ) -> tuple[ParseSources, set[str]]:
        """Return companion facts and ordinary parser literals for one project."""
        companions, used_generated = _resolve_parsers(
            modules, generated_package, self._parses
        )
        # Only a generated parser lookup can change binding or mutation analysis.
        # Re-resolve in that case, even if the lookup produced no successful call.
        ordinary = companions
        if used_generated:
            ordinary, _ = _resolve_parsers(modules, None, self._parses)
        return companions, {call.source for call in ordinary.calls}

    def validated_tree(self, snapshot: ModuleSnapshot) -> ast.Module | None:
        """Return retained read-only syntax validated for this URI and source."""
        parsed = self._parses.get((snapshot.uri, snapshot.source))
        return parsed.tree if parsed is not None else None

    def resolve(
        self,
        modules: tuple[ModuleSnapshot, ...],
        *,
        bindings: tuple[ProjectBindings, ...] = (),
        collect_document_imports: bool = False,
    ) -> ProjectSources:
        _validate_request(modules, bindings)
        parses: dict[tuple[str, str], _Parsed] = {}
        for snapshot in modules:
            key = (snapshot.uri, snapshot.source)
            if key not in parses:
                parses[key] = (
                    self._parses[key] if key in self._parses else _parse(snapshot)
                )
        grouped: dict[str, list[ModuleSnapshot]] = {}
        for snapshot in modules:
            grouped.setdefault(snapshot.project, []).append(snapshot)
        contexts = {item.project: (item,) for item in bindings}
        projects: dict[str, _ProjectResult] = {}
        for project, snapshots in grouped.items():
            selected = tuple(snapshots)
            context = contexts.get(project, ())
            previous = self._projects.get(project)
            if previous is not None and (
                previous.modules,
                previous.bindings,
                previous.collect_document_imports,
            ) == (selected, context, collect_document_imports):
                projects[project] = previous
            else:
                projects[project] = _ProjectResult(
                    selected,
                    context,
                    collect_document_imports,
                    _resolve(
                        selected,
                        context,
                        parses,
                        collect_document_imports=collect_document_imports,
                    ),
                )
        order = {
            (item.project, item.module): index for index, item in enumerate(modules)
        }
        calls = [call for project in projects.values() for call in project.result.calls]
        diagnostics = [
            diagnostic
            for project in projects.values()
            for diagnostic in project.result.diagnostics
        ]
        calls.sort(key=lambda call: order[(call.module.project, call.module.module)])
        # Cold resolution reports every parse error before any call traversal error.
        diagnostics.sort(
            key=lambda item: (
                item.code != "invalid-python",
                order[(item.module.project, item.module.module)],
            )
        )
        unavailable = [
            item for project in projects.values() for item in project.result.unavailable
        ]
        unavailable.sort(
            key=lambda item: (
                order[(item.module.project, item.module.module)],
                item.range.start,
            )
        )
        persisted = [
            declaration
            for project in projects.values()
            for declaration in project.result.persisted
        ]
        persisted.sort(
            key=lambda item: (
                order[(item.module.project, item.module.module)],
                item.range.start,
            )
        )
        persisted_id_insertions = [
            insertion
            for project in projects.values()
            for insertion in project.result.persisted_id_insertions
        ]
        persisted_id_insertions.sort(
            key=lambda item: (
                order[(item.module.project, item.module.module)],
                item.range.start,
            )
        )
        document_imports = [
            imported
            for project in projects.values()
            for imported in project.result.document_imports
        ]
        document_imports.sort(
            key=lambda item: (
                order[(item.module.project, item.module.module)],
                item.range.start,
                item.symbol,
            )
        )
        result = ProjectSources(
            tuple(calls),
            tuple(diagnostics),
            tuple(unavailable),
            tuple(persisted),
            tuple(persisted_id_insertions),
            tuple(document_imports),
        )
        self._parses = parses
        self._projects = projects
        return result


def resolve_type_symbols(
    symbols: tuple[str, ...],
    *,
    modules: tuple[ModuleSnapshot, ...],
    project_id: str,
    _resolver: IncrementalResolver | None = None,
) -> tuple[TypeSymbolResolution, ...]:
    """Resolve captured local class exports; uncaptured symbols stay external.

    This establishes symbol availability only, not full checker type validity.
    Dependencies conservatively retain the entire supplied project snapshot,
    including negative lookups. No project files or Python objects are loaded.
    """
    if not project_id or any(
        len(symbol.split(".")) < 2
        or any(
            not part.isidentifier()
            or keyword.iskeyword(part)
            or unicodedata.normalize("NFKC", part) != part
            for part in symbol.split(".")
        )
        for symbol in symbols
    ):
        raise ValueError("Type symbols require a project and qualified canonical names")
    graph = (
        _resolver.type_graph(modules)
        if _resolver is not None
        else _Graph(modules, (), type_symbols=True)
    )
    dependencies = tuple(
        sorted(
            (
                ModuleDependency(
                    module.project,
                    module.module,
                    module.uri,
                    module.version,
                )
                for module in modules
                if module.project == project_id
            ),
            key=lambda item: (item.module, item.uri, item.version),
        )
    )
    results: list[TypeSymbolResolution] = []
    for symbol in sorted(set(symbols)):
        imported, _, name = symbol.rpartition(".")
        owner = next(
            (
                module
                for module in graph.modules.values()
                if module.snapshot.project == project_id
            ),
            None,
        )
        status: Literal["resolved", "external", "unresolved", "missing", "not-type"]
        target = None
        message = None
        if owner is None:
            captured = any(
                (project_id, ".".join(imported.split(".")[:length])) in graph.supplied
                for length in range(1, len(imported.split(".")) + 1)
            )
            status = "unresolved" if captured else "external"
            target = None if captured else symbol
            message = (
                "Captured Python source is invalid"
                if captured
                else "Symbol is outside the captured project snapshot"
            )
        else:
            try:
                if project_id in graph.reflected_type_projects:
                    raise _Unresolved(
                        "Namespace reflection prevents static type resolution"
                    )
                value = graph.export(owner, imported, name, set())
                target = value.text if value.kind in {"type", "external"} else None
                if value.kind == "type":
                    status = "resolved"
                elif value.kind == "external":
                    status = "external"
                    message = "Symbol leaves the captured project snapshot"
                elif value.kind in {
                    "opaque",
                    "string",
                    "value",
                    "module",
                    "callable",
                    "initializer",
                    "document",
                    "document-candidate",
                }:
                    status = "not-type"
                    message = "Captured export is not a supported type declaration"
                else:
                    status = "unresolved"
                    message = "Captured export has unsupported static type semantics"
            except _MissingType as error:
                status, message = "missing", str(error)
            except (_Unresolved, RecursionError) as error:
                status = "unresolved"
                message = (
                    str(error)
                    if isinstance(error, _Unresolved)
                    else "Excessive type alias graph"
                )
        results.append(
            TypeSymbolResolution(symbol, status, target, dependencies, message)
        )
    return tuple(results)
