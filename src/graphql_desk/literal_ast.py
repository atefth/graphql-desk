"""Render annotation-only refinements of literal executable GraphQL ASTs."""

import keyword
import unicodedata
from collections import ChainMap
from collections.abc import Iterable, MutableMapping
from dataclasses import dataclass, fields
from typing import cast

from graphql import (
    DocumentNode,
    FragmentDefinitionNode,
    NameNode,
    Node,
    OperationDefinitionNode,
    OperationType,
    VariableDefinitionNode,
    parse,
)
from graphql.language.ast import Location

from ._editor_symbols import symbol_key


def _header(class_var: str, literal: str, ast: str) -> str:
    return (
        '"""Checker-only literal AST declarations; no runtime class identity."""\n\n'
        f"from typing import ClassVar as {class_var}, Literal as {literal}\n"
        f"from graphql.language import ast as {ast}\n\n"
    )


_HEADER = _header("_ClassVar", "_Literal", "_ast")
_EDITOR_HEADER = _header("C", "L", "A")
_FragmentSymbols = MutableMapping[int, tuple[FragmentDefinitionNode, str]]
# Pyright rejects dense 1 MiB AST modules as too complex to analyze.
_EDITOR_AST_TARGET_BYTES = 128 * 1024


def render_literal_ast_types(
    source: str, *, name: str, no_location: bool = False
) -> str:
    """Return .pyi declarations exposing ``<name>Document``.

    These are checker-only refinements, not runtime classes or parse overloads.
    Locations retain ordinary mutable metadata; their presence alone is refined.
    Parsing does not imply schema validity. Type-system definitions are unsupported.
    """
    try:
        document = parse(source, no_location=no_location)
    except RecursionError:
        raise ValueError("Literal AST exceeds declaration nesting limits") from None
    return render_document_ast_types(document, name=name)


def render_document_ast_types(document: DocumentNode, *, name: str) -> str:
    """Refine an existing executable AST without reparsing or normalizing it.

    These declarations describe the supplied nodes and location presence exactly;
    they do not construct runtime subclasses or change mutable location metadata.
    """
    if (
        not name.isidentifier()
        or keyword.iskeyword(name)
        or name.startswith("__")
        or unicodedata.normalize("NFKC", name) != name
    ):
        raise ValueError(f"Unsafe Python declaration name: {name!r}")
    declarations: list[str] = []
    _append_document(document, name + "Document", "_" + name + "Node", declarations, {})
    return _HEADER + "\n\n".join(declarations) + "\n"


def _append_document(
    document: DocumentNode,
    root_name: str,
    node_prefix: str,
    declarations: list[str],
    projections: MutableMapping[str, str],
    children: dict[str, set[str]] | None = None,
    fragments: _FragmentSymbols | None = None,
) -> str:
    if any(
        not isinstance(definition, (OperationDefinitionNode, FragmentDefinitionNode))
        for definition in document.definitions
    ):
        raise ValueError("Only executable GraphQL definitions are supported")
    names: dict[tuple[int | str, bool], str] = {}
    attributes_by_type: dict[type[Node], tuple[str, ...]] = {}
    editor = children is not None
    indent, colon, class_var, literal, ast = (
        (" ", ":", "C", "L", "A")
        if editor
        else ("    ", ": ", "_ClassVar", "_Literal", "_ast")
    )

    def definition_symbols(shared: _FragmentSymbols) -> list[str]:
        symbols: list[str] = []
        for definition in document.definitions:
            cached = shared.get(id(definition))
            if cached is not None:
                symbols.append(cached[1])
                continue
            symbol = declaration(definition)
            symbols.append(symbol)
            if isinstance(definition, FragmentDefinitionNode):
                # Keep the frozen node alive so its ID cannot be recycled.
                shared[id(definition)] = (definition, symbol)
        return symbols

    def annotation(
        value: object, dependencies: set[str] | None, *, constant: bool = False
    ) -> str:
        if isinstance(value, Node):
            symbol = declaration(value, constant=constant)
            if dependencies is not None:
                dependencies.add(symbol)
            return symbol
        if isinstance(value, Location):
            return f"{ast}.Location"
        if isinstance(value, OperationType):
            return f"{literal}[{ast}.OperationType.{value.name}]"
        if value is None:
            return "None"
        if isinstance(value, (str, bool, int)):
            return f"{literal}[{value!r}]"
        if isinstance(value, tuple):
            if (
                fragments is not None
                and dependencies is not None
                and value is document.definitions
                and value
            ):
                symbols = definition_symbols(fragments)
                dependencies.update(symbols)
                return "tuple[" + ", ".join(symbols) + "]"
            items = cast(tuple[object, ...], value)
            return (
                "tuple["
                + ", ".join(
                    annotation(item, dependencies, constant=constant) for item in items
                )
                + "]"
                if items
                else "tuple[()]"
            )
        raise ValueError(f"Unsupported AST attribute type: {type(value).__name__}")

    def declaration(node: Node, *, constant: bool = False) -> str:
        # A name projects only its spelling and location presence. Keep the
        # standalone renderer's node count intact for ordinal class names.
        identity = (
            (node.value, node.loc is not None)
            if editor and type(node) is NameNode
            else (id(node), constant)
        )
        if identity in names:
            return names[identity]
        root = isinstance(node, DocumentNode)
        if not editor:
            names[identity] = root_name if root else f"{node_prefix}{len(names)}"
        dependencies: set[str] | None = set() if children is not None else None
        attributes = [f"{indent}kind{colon}{class_var}[{literal}[{node.kind!r}]]"]
        keys = attributes_by_type.get(type(node))
        if keys is None:
            keys = attributes_by_type[type(node)] = tuple(f.name for f in fields(node))
        for attribute in keys:
            value: object = getattr(node, attribute)
            const_attribute = constant or (
                isinstance(node, VariableDefinitionNode)
                and attribute in ("default_value", "directives")
            )
            annotation_text = annotation(value, dependencies, constant=const_attribute)
            attributes.append(f"{indent}{attribute}{colon}{annotation_text}")
        base = type(node).__name__
        # The parser uses ordinary node classes even in const-annotated positions.
        if constant and base in {
            "ListValueNode",
            "ObjectValueNode",
            "ObjectFieldNode",
            "DirectiveNode",
            "ArgumentNode",
        }:
            base = f"Const{base}"
        projection = f"({ast}.{base}):\n" + "\n".join(attributes)
        if not root and projection in projections:
            names[identity] = projections[projection]
            return names[identity]
        if children is not None:
            # Child names already identify their projections, including const views.
            names[identity] = (root_name if root else node_prefix) + symbol_key(
                projection.encode()
            )
            if names[identity] in children:
                raise ValueError("Editor AST symbol collision")
        class_name = names[identity]
        if not root:
            projections[projection] = class_name
        if children is not None and dependencies is not None:
            children[class_name] = dependencies
        declarations.append(f"class {class_name}{projection}")
        return class_name

    try:
        return declaration(document)
    except RecursionError:
        raise ValueError("Literal AST exceeds declaration nesting limits") from None


@dataclass(frozen=True)
class EditorAstRecord:
    """One packed document's declarations, without parser nodes or locations."""

    number: int
    projections: dict[str, str]
    external: tuple[str, ...]
    root: str
    symbol: str


class EditorAstStubs:
    """Pack exact AST declarations into size-bounded modules for one editor schema."""

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = min(max_bytes, _EDITOR_AST_TARGET_BYTES)
        self._modules: dict[int, str] = {}
        self._first: int | None = None
        self._declarations: list[str] = []
        self._projections: dict[str, str] = {}
        self._previous: dict[str, str] = {}
        self._unchanged: set[str] = set()
        self.last_record: EditorAstRecord | None = None
        self._fragments: dict[int, tuple[FragmentDefinitionNode, str]] = {}
        self._owners: dict[str, int] = {}
        self._imports: dict[int, set[str]] = {}
        self._bytes = len(_EDITOR_HEADER) - 1

    def reuse_from(self, records: Iterable[EditorAstRecord | None]) -> None:
        """A shared declaration may change owners in the new generation."""
        for record in records:
            if record is not None:
                self._previous[record.symbol] = record.root
                self._previous.update(
                    (name, body) for body, name in record.projections.items()
                )

    def _finish_module(self) -> None:
        if self._first is not None:
            self._modules[self._first] = (
                _EDITOR_HEADER
                + "".join(
                    f"from .d{owner}_ast import {','.join(sorted(names))}\n"
                    for owner, names in sorted(self._imports.items())
                )
                + "\n\n".join(self._declarations)
                + "\n"
            )
        self._first = None
        self._declarations.clear()
        self._imports.clear()
        self._bytes = len(_EDITOR_HEADER) - 1

    def replay(self, number: int, previous: EditorAstRecord) -> tuple[int, str] | None:
        """Caller verifies unchanged inputs and supplies one prior generation."""
        self.last_record = None
        if (
            previous.number != number
            or not self._unchanged.issuperset(previous.external)
            or not self._projections.keys().isdisjoint(previous.projections)
        ):
            return None
        declarations = [
            f"class {name}{body}" for body, name in previous.projections.items()
        ]
        declarations.append(previous.root)
        result = self._pack(previous, declarations)
        if result is not None:
            self._unchanged.update(previous.projections.values())
        return result

    def add(
        self,
        number: int,
        document: DocumentNode,
    ) -> tuple[int, str]:
        self.last_record = None
        declarations: list[str] = []
        added: dict[str, str] = {}
        fragments: dict[int, tuple[FragmentDefinitionNode, str]] = {}
        children: dict[str, set[str]] = {}
        symbol = _append_document(
            document,
            f"D{number}_",
            "N",
            declarations,
            ChainMap(added, self._projections),
            children,
            ChainMap(fragments, self._fragments),
        )
        external = {
            name for refs in children.values() for name in refs if name not in children
        }
        record = EditorAstRecord(
            number, added, tuple(external), declarations[-1], symbol
        )
        if self._previous:
            if self._previous.get(symbol, record.root) != record.root or any(
                self._previous.get(name, body) != body for body, name in added.items()
            ):
                raise ValueError("Editor AST symbol collision with prior generation")
        result = self._pack(record, declarations)
        if result is None:
            # Standalone output cannot supply packed symbols to later documents.
            if external:
                declarations.clear()
                symbol = _append_document(
                    document, f"D{number}_", "N", declarations, {}, {}
                )
            self._modules[number] = _EDITOR_HEADER + "\n\n".join(declarations) + "\n"
            return number, symbol
        self._fragments.update(fragments)
        if self._previous:
            # Children precede their parents. A matching declaration is reusable
            # only if its child symbols still describe the same nodes.
            for body, name in added.items():
                if (
                    self._previous.get(name) == body
                    and children[name] <= self._unchanged
                ):
                    self._unchanged.add(name)
        return result

    def _pack(
        self, record: EditorAstRecord, declarations: list[str]
    ) -> tuple[int, str] | None:
        first = record.number if self._first is None else self._first
        if not self._owners.keys().isdisjoint(record.projections.values()):
            raise ValueError("Editor AST symbol collision")
        imports: dict[int, set[str]] = {}
        size = sum(len(line.encode("utf-8")) + 2 for line in declarations)
        for name in record.external:
            owner = self._owners[name]
            if owner == first or name in self._imports.get(owner, ()):
                continue
            if owner not in self._imports and owner not in imports:
                size += len(f"from .d{owner}_ast import ")
            # Each ASCII name adds one separator, either a comma or the newline.
            size += len(name) + 1
            imports.setdefault(owner, set()).add(name)
        if self._bytes + size > self.max_bytes:
            if self._first is not None:
                self._finish_module()
                return self._pack(record, declarations)
            return None
        self._first = first
        self._projections.update(record.projections)
        self._owners.update(dict.fromkeys(record.projections.values(), first))
        for owner, names in imports.items():
            self._imports.setdefault(owner, set()).update(names)
        self._declarations.extend(declarations)
        self._bytes += size
        self.last_record = record
        return first, record.symbol

    def finish(self) -> dict[int, str]:
        self._finish_module()
        return self._modules
