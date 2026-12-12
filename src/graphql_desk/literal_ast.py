"""Render annotation-only refinements of literal executable GraphQL ASTs."""

import keyword
import unicodedata
from collections import ChainMap
from collections.abc import MutableMapping
from dataclasses import fields
from typing import cast

from graphql import (
    DocumentNode,
    FragmentDefinitionNode,
    Node,
    OperationDefinitionNode,
    OperationType,
    VariableDefinitionNode,
    parse,
)
from graphql.language.ast import Location

_HEADER = (
    '"""Checker-only literal AST declarations; no runtime class identity."""\n\n'
    "from typing import ClassVar as _ClassVar, Literal as _Literal\n"
    "from graphql.language import ast as _ast\n\n"
)
_Projection = tuple[str, tuple[str, ...]]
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
    projections: MutableMapping[_Projection, str],
    referenced: set[str] | None = None,
    fragments: _FragmentSymbols | None = None,
) -> str:
    if any(
        not isinstance(definition, (OperationDefinitionNode, FragmentDefinitionNode))
        for definition in document.definitions
    ):
        raise ValueError("Only executable GraphQL definitions are supported")
    names: dict[tuple[int, bool], str] = {}
    attributes_by_type: dict[type[Node], tuple[str, ...]] = {}

    def definition_symbols(shared: _FragmentSymbols) -> list[str]:
        # Skip only a known suffix. Earlier nodes count toward the names of
        # later declarations, even when their projections have already appeared.
        suffix: list[str] = []
        for definition in reversed(document.definitions):
            cached = shared.get(id(definition))
            if cached is None:
                break
            suffix.append(cached[1])
        symbols: list[str] = []
        prefix_length = len(document.definitions) - len(suffix)
        for definition in document.definitions[:prefix_length]:
            symbol = declaration(definition)
            symbols.append(symbol)
            if isinstance(definition, FragmentDefinitionNode):
                # Keep the frozen node alive so its ID cannot be recycled.
                shared[id(definition)] = (definition, symbol)
        symbols.extend(reversed(suffix))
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
            return "_ast.Location"
        if isinstance(value, OperationType):
            return f"_Literal[_ast.OperationType.{value.name}]"
        if value is None:
            return "None"
        if isinstance(value, (str, bool, int)):
            return f"_Literal[{value!r}]"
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
        identity = (id(node), constant)
        if identity in names:
            return names[identity]
        class_name = (
            root_name
            if isinstance(node, DocumentNode)
            else f"{node_prefix}{len(names)}"
        )
        names[identity] = class_name
        dependencies: set[str] | None = set() if referenced is not None else None
        attributes = [f"    kind: _ClassVar[_Literal[{node.kind!r}]]"]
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
            attributes.append(f"    {attribute}: {annotation_text}")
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
        projection = (base, tuple(attributes))
        if not isinstance(node, DocumentNode):
            if projection in projections:
                names[identity] = projections[projection]
                return names[identity]
            projections[projection] = class_name
        if referenced is not None and dependencies is not None:
            referenced.update(dependencies)
        declarations.append(
            f"class {class_name}(_ast.{base}):\n" + "\n".join(attributes)
        )
        return class_name

    try:
        return declaration(document)
    except RecursionError:
        raise ValueError("Literal AST exceeds declaration nesting limits") from None


class EditorAstStubs:
    """Pack exact AST declarations into size-bounded modules for one editor schema."""

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = min(max_bytes, _EDITOR_AST_TARGET_BYTES)
        self._modules: dict[int, str] = {}
        self._first: int | None = None
        self._declarations: list[str] = []
        self._projections: dict[_Projection, str] = {}
        self._fragments: dict[int, tuple[FragmentDefinitionNode, str]] = {}
        self._owners: dict[str, int] = {}
        self._imports: set[str] = set()
        self._bytes = len(_HEADER) - 1

    def _finish_module(self) -> None:
        if self._first is not None:
            self._modules[self._first] = (
                _HEADER
                + "".join(sorted(self._imports))
                + "\n\n".join(self._declarations)
                + "\n"
            )
        self._first = None
        self._declarations.clear()
        self._imports.clear()
        self._bytes = len(_HEADER) - 1

    def add(self, number: int, document: DocumentNode) -> tuple[int, str]:
        first = number if self._first is None else self._first
        declarations: list[str] = []
        added: dict[_Projection, str] = {}
        fragments: dict[int, tuple[FragmentDefinitionNode, str]] = {}
        referenced: set[str] = set()
        root = _append_document(
            document,
            f"D{number}",
            f"N{number}_",
            declarations,
            ChainMap(added, self._projections),
            referenced,
            ChainMap(fragments, self._fragments),
        )
        imports = {
            f"from .d{owner}_ast import {name}\n"
            for name in referenced
            if (owner := self._owners.get(name)) is not None and owner != first
        } - self._imports
        size = sum(len(line.encode("utf-8")) + 2 for line in declarations) + sum(
            map(len, imports)
        )
        if self._bytes + size > self.max_bytes:
            if self._first is not None:
                self._finish_module()
                return self.add(number, document)
            # Preserve the standalone representation at its exact size boundary.
            self._finish_module()
            self._modules[number] = render_document_ast_types(document, name="Exact")
            return number, "ExactDocument"
        self._first = first
        self._projections.update(added)
        self._fragments.update(fragments)
        self._owners.update(dict.fromkeys(added.values(), first))
        self._imports.update(imports)
        self._declarations.extend(declarations)
        self._bytes += size
        return first, root

    def finish(self) -> dict[int, str]:
        self._finish_module()
        return self._modules
