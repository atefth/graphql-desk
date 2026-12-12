"""Fail-closed typing quarantine for generated document declarations."""

import ast
from collections.abc import Mapping
from typing import cast

from .factory_generation import (
    NAMED_TYPE_SUFFIXES,
    GeneratedFile,
    binding_label,
    source_export_line,
)
from .source_graph import DocumentIdentity

# A wildcard schema import can expose a GraphQL type named object.
_OBJECT = "__graphql_desk_Q"
_OBJECT_IMPORT = f"from builtins import object as {_OBJECT}\n"
_MAPPING = "__graphql_desk_QuarantineMapping"
_MAPPING_IMPORT = f"from collections.abc import Mapping as {_MAPPING}\n"


def _identity_key(value: object) -> tuple[str, str, str, int, int, int]:
    if isinstance(value, DocumentIdentity):
        module = value.module
        span = value.call_range
        return (
            module.project,
            module.module,
            module.uri,
            module.version,
            span.start,
            span.end,
        )
    if not isinstance(value, Mapping):
        raise ValueError("Invalid operation owner identity")
    identity = cast(Mapping[str, object], value)
    module_data = identity.get("module")
    span_data = identity.get("codepoint", identity.get("call_range"))
    if not isinstance(module_data, Mapping) or not isinstance(span_data, Mapping):
        raise ValueError("Invalid operation owner identity")
    module_mapping = cast(Mapping[str, object], module_data)
    location_mapping = cast(Mapping[str, object], span_data)
    project, name, uri, version = (
        module_mapping.get("project"),
        module_mapping.get("module"),
        module_mapping.get("uri"),
        module_mapping.get("version"),
    )
    start, end = location_mapping.get("start"), location_mapping.get("end")
    if (
        not all(isinstance(item, str) and item for item in (project, name, uri))
        or type(version) is not int
        or type(start) is not int
        or type(end) is not int
        or start < 0
        or end < start
    ):
        raise ValueError("Invalid operation owner identity")
    return cast(str, project), cast(str, name), cast(str, uri), version, start, end


def _offset(source: str, node: ast.AST, *, end: bool = False) -> int:
    line_number = getattr(node, "end_lineno" if end else "lineno", None)
    column = getattr(node, "end_col_offset" if end else "col_offset", None)
    if not isinstance(line_number, int) or not isinstance(column, int):
        raise ValueError("Generated declaration has no source range")
    lines = source.splitlines(keepends=True)
    if not 1 <= line_number <= len(lines):
        raise ValueError("Generated declaration range is invalid")
    prefix = sum(len(line) for line in lines[: line_number - 1])
    try:
        prefix += len(lines[line_number - 1].encode("utf-8")[:column].decode("utf-8"))
    except UnicodeDecodeError:
        raise ValueError("Generated declaration range is invalid") from None
    return prefix


def _base_name(node: ast.expr) -> str | None:
    value = node.value if isinstance(node, ast.Subscript) else node
    return value.id if isinstance(value, ast.Name) else None


def _generic_arguments(node: ast.expr, expected: int) -> list[ast.expr]:
    if not isinstance(node, ast.Subscript):
        raise ValueError("Unsupported generated document base")
    arguments = (
        list(node.slice.elts) if isinstance(node.slice, ast.Tuple) else [node.slice]
    )
    if len(arguments) != expected:
        raise ValueError("Unsupported generated document type parameters")
    return arguments


def _quarantine_class(
    source: str, tree: ast.Module, symbol: str, *, named_exports: bool
) -> str:
    matches = [
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == symbol
    ]
    if len(matches) != 1:
        raise ValueError("Generated document declaration is missing or ambiguous")
    declaration = matches[0]
    fixture = [
        base
        for base in declaration.bases
        if _base_name(base) == "__graphql_desk_FixtureDocument"
    ]
    fragment = [
        base
        for base in declaration.bases
        if _base_name(base) == "__graphql_desk_FragmentDocument"
    ]
    if (
        len(fixture) != 1
        or len(fragment) > 1
        or len(declaration.bases) != 1 + len(fragment)
    ):
        raise ValueError("Unsupported generated document declaration bases")

    fixture_args = _generic_arguments(fixture[0], 3)
    fragment_args = _generic_arguments(fragment[0], 4) if fragment else []
    replacements: list[tuple[int, int, str]] = []
    unknown = (_OBJECT, _OBJECT, f"{_MAPPING}[str, {_OBJECT}]")
    for arguments in (fixture_args, fragment_args[1:]):
        for argument, annotation in zip(arguments, unknown):
            if ast.unparse(argument) != annotation:
                replacements.append(
                    (
                        _offset(source, argument),
                        _offset(source, argument, end=True),
                        annotation,
                    )
                )
    if named_exports:
        if not symbol.endswith("Document"):
            raise ValueError("Invalid generated named document declaration")
        name = symbol.removesuffix("Document")
        for suffix in NAMED_TYPE_SUFFIXES:
            assignments = [
                node.value
                for node in tree.body
                if isinstance(node, ast.Assign)
                and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
                and node.targets[0].id == f"{name}Public{suffix}"
            ]
            if (
                len(assignments) != 1
                or not isinstance(assignments[0], ast.Name)
                or assignments[0].id not in {f"{name}{suffix}", _OBJECT}
            ):
                raise ValueError(
                    "Generated named document export is missing or unsupported"
                )
            value = assignments[0]
            if value.id != _OBJECT:
                replacements.append(
                    (_offset(source, value), _offset(source, value, end=True), _OBJECT)
                )
    if fragment:
        readers = [
            node
            for node in declaration.body
            if isinstance(node, ast.FunctionDef) and node.name == "_graphql_desk_reader"
        ]
        if readers:
            reader = readers[0]
            if len(readers) != 1 or [
                ast.unparse(node) for node in reader.decorator_list
            ] != ["property"]:
                raise ValueError("Unsupported generated fragment reader")
            # The precise reader overload wins over the widened base.
            start = source.rfind("\n", 0, _offset(source, reader.decorator_list[0]))
            end = source.find("\n", _offset(source, reader, end=True))
            replacements.append((start + 1, len(source) if end < 0 else end + 1, ""))
    if not replacements:
        return source
    if _MAPPING_IMPORT not in source.splitlines(keepends=True):
        anchor = next(
            (
                node
                for node in tree.body
                if isinstance(node, ast.ImportFrom)
                and node.module == "graphql_desk.fragment_refs"
                and any(
                    alias.asname == "__graphql_desk_FixtureDocument"
                    for alias in node.names
                )
            ),
            None,
        )
        if anchor is None:
            raise ValueError("Generated fixture declaration has no import")
        start = _offset(source, anchor)
        replacements.append((start, start, _MAPPING_IMPORT))
    for start, end, replacement in sorted(replacements, reverse=True):
        source = source[:start] + replacement + source[end:]
    return source


def _quarantine_exports(source: str, exports: dict[str, str]) -> str:
    # Source companions re-export private types directly, bypassing the
    # document bases. Packed companions use local assignments instead.
    lines = source.split("\n")
    seen: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.alias):
            alias = node.asname or node.name.split(".")[0]
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            alias = node.id
        elif isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            alias = node.name
        else:
            continue
        if alias not in exports:
            continue
        helper = alias.startswith(("read_", "unsafe_read_"))
        replacement = f"{alias}: {_OBJECT}" if helper else f"{alias} = {_OBJECT}"
        line = lines[node.lineno - 1]
        if alias in seen or line not in (exports[alias], replacement):
            raise ValueError("Unexpected generated companion export")
        lines[node.lineno - 1] = replacement
        seen.add(alias)
    if seen != exports.keys():
        raise ValueError("Generated companion export is missing")
    return "\n".join(lines)


def quarantine_generated_stubs(
    files: tuple[GeneratedFile, ...],
    operations: tuple[dict[str, object], ...],
    invalidated_owners: tuple[object, ...],
) -> tuple[GeneratedFile, ...]:
    """Erase selected result and variable types while preserving input bounds.

    Coalesced constructor declarations are quarantined together through their
    canonical owner. Runtime companions and document identity arguments are
    unchanged; an unsupported or unlocatable declaration raises ``ValueError``.
    """
    if not invalidated_owners:
        return files
    invalidated = {_identity_key(owner) for owner in invalidated_owners}
    selected = [
        operation
        for operation in operations
        if _identity_key(operation.get("owner")) in invalidated
    ]
    if not selected:
        raise ValueError("No operation provenance matches invalidated owners")
    canonical = {
        _identity_key(operation.get("canonical_owner") or operation.get("owner"))
        for operation in selected
    }
    declarations: dict[tuple[str, str], bool] = {}
    companions: dict[str, dict[str, str]] = {}
    for operation in operations:
        if (
            _identity_key(operation.get("canonical_owner") or operation.get("owner"))
            not in canonical
            or operation.get("status") != "precise"
        ):
            continue
        path = operation.get("declaration_path")
        symbol = operation.get("declaration_symbol")
        if not isinstance(path, str) or not isinstance(symbol, str):
            raise ValueError("Precise operation has no generated declaration owner")
        standalone = _identity_key(operation["owner"])[1].startswith("graphql:")
        named = standalone and bool(operation.get("operation_name"))
        declarations[(path, symbol)] = declarations.get((path, symbol), False) or named
        exports = operation.get("source_exports", ())
        if not isinstance(exports, (list, tuple)):
            raise ValueError("Invalid source exports")
        binding = operation.get("binding")
        required: set[str] = set()
        if isinstance(binding, str) and not standalone:
            label = binding_label(binding)
            required.update(
                label + suffix for suffix in (*NAMED_TYPE_SUFFIXES, "FixtureInput")
            )
            required.add(f"unsafe_read_{binding}_result")
            if operation.get("operation_kind") == "fragment":
                required.add(f"read_{binding}")
        for export in cast(list[object] | tuple[object, ...], exports):
            if not isinstance(export, Mapping):
                raise ValueError("Invalid source export")
            entry = cast(Mapping[str, object], export)
            companion = entry.get("relative_path")
            alias, target = entry.get("alias"), entry.get("symbol")
            if (
                not isinstance(companion, str)
                or not isinstance(alias, str)
                or not isinstance(target, str)
            ):
                raise ValueError("Invalid source export")
            if alias.endswith("FragmentRef") and target.endswith("FragmentRef"):
                continue  # Fragment identity survives quarantine.
            aliases = companions.setdefault(companion, {})
            module = companion.removesuffix(".pyi").removesuffix("/__init__")
            line = source_export_line(
                module.replace("/", "."),
                path.removesuffix(".pyi").replace("/", "."),
                target,
                alias,
            )
            required.discard(alias)
            if aliases.setdefault(alias, line) != line:
                raise ValueError("Conflicting source exports")
        if required:
            raise ValueError("Incomplete source companion metadata")
    if not declarations:
        return files

    by_path: dict[str, dict[str, bool]] = {}
    for (path, symbol), named in declarations.items():
        by_path.setdefault(path, {})[symbol] = named
    found: set[str] = set()
    result: list[GeneratedFile] = []
    for file in files:
        symbols = by_path.get(file.relative_path, {})
        aliases = companions.pop(file.relative_path, {})
        if not symbols and not aliases:
            result.append(file)
            continue
        if not file.relative_path.endswith(".pyi"):
            raise ValueError("Quarantine target is not a typing stub")
        text = file.text
        for symbol, named in sorted(symbols.items()):
            text = _quarantine_class(text, ast.parse(text), symbol, named_exports=named)
            found.add(file.relative_path + "\0" + symbol)
        if aliases:
            text = _quarantine_exports(text, aliases)
        if not text.startswith(_OBJECT_IMPORT):
            text = _OBJECT_IMPORT + text
        ast.parse(text)
        result.append(GeneratedFile(file.relative_path, text))
    missing = {path + "\0" + symbol for path, symbol in declarations} - found
    if missing:
        raise ValueError("Generated document declaration file is missing")
    if companions:
        raise ValueError("Generated source companion file is missing")
    return tuple(result)
