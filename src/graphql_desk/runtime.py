"""Untyped runtime construction; generated factories supply precise inference."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, replace
from graphlib import CycleError, TopologicalSorter
from typing import TYPE_CHECKING, Any, Generic, Protocol, TypeVar, cast

from graphql import (
    DocumentNode,
    FieldNode,
    FragmentDefinitionNode,
    FragmentSpreadNode,
    InlineFragmentNode,
    OperationDefinitionNode,
    parse,
    print_ast,
)

if TYPE_CHECKING:
    from . import TypedDocument

_Value = TypeVar("_Value")
_Result = TypeVar("_Result")
_Variables = TypeVar("_Variables")
_PersistedDocument = TypeVar("_PersistedDocument", bound="TypedDocument[Any, Any]")


@dataclass(frozen=True)
class PersistedDocument(Generic[_Result, _Variables]):
    """ID-only reference whose generated companion supplies result and variables."""

    persisted_id: str


def persisted_id(id: str) -> PersistedDocument[Any, Any]:
    """Construct an ID-only document reference without retaining query text."""
    # Keep runtime validation for callers that bypass the static signature.
    if not isinstance(cast(object, id), str):
        raise TypeError("Persisted ID must be a string")
    return PersistedDocument(id)


def persisted(id: object, document: _PersistedDocument) -> _PersistedDocument:
    """Return the same typed document with its caller-supplied persisted ID."""
    if not isinstance(id, str):
        raise TypeError("Persisted ID must be a string")
    return replace(document, persisted_id=id)


def scalar(name: str, value: _Value) -> _Value:
    """Return the exact value; generated signatures supply schema input checks."""
    return value


class _DocumentConstructor(Protocol):
    def __call__(
        self,
        source: str,
        fragments: Iterable[TypedDocument[Any, Any]] = (),
        *,
        operation: str | None = None,
    ) -> TypedDocument[Any, Any]: ...


class _RootGraphQL(_DocumentConstructor, Protocol):
    def scalar(self, name: str, value: _Value) -> _Value: ...

    def persisted(
        self, id: str, document: _PersistedDocument
    ) -> _PersistedDocument: ...


def _attach_methods(function: _DocumentConstructor) -> _RootGraphQL:
    setattr(function, "scalar", scalar)
    setattr(function, "persisted", persisted)
    return cast(_RootGraphQL, function)


def _spreads(node: OperationDefinitionNode | FragmentDefinitionNode) -> set[str]:
    names: set[str] = set()
    pending = [node.selection_set]
    while pending:
        for selection in pending.pop().selections:
            if isinstance(selection, FragmentSpreadNode):
                names.add(selection.name.value)
            elif (
                isinstance(selection, (FieldNode, InlineFragmentNode))
                and selection.selection_set
            ):
                pending.append(selection.selection_set)
    return names


def _construct(
    source: str,
    fragments: Iterable[TypedDocument[Any, Any]],
    *,
    operation: str | None,
    schema_name: str | None,
) -> TypedDocument[Any, Any]:
    from . import TypedDocument

    parsed = parse(source)
    definitions = list(parsed.definitions)
    primary = definitions[0]
    if isinstance(primary, FragmentDefinitionNode) and primary.directives:
        directives = tuple(
            directive
            for directive in primary.directives
            if directive.name.value != "_unmask"
        )
        if directives != primary.directives:
            definitions[0] = replace(primary, directives=directives)
    operations: list[OperationDefinitionNode] = []
    by_name: dict[str, FragmentDefinitionNode] = {}
    operation_names: set[str] = set()
    for definition in definitions:
        if isinstance(definition, OperationDefinitionNode):
            if definition.name is not None:
                name = definition.name.value
                if name in operation_names:
                    raise ValueError(f"Duplicate operation name: {name!r}")
                operation_names.add(name)
            operations.append(definition)
        elif isinstance(definition, FragmentDefinitionNode):
            name = definition.name.value
            if name in by_name:
                raise ValueError(f"Duplicate fragment name: {name!r}")
            by_name[name] = definition
        else:
            raise ValueError("Only operation and fragment definitions are supported")
    known_schemas: set[str] = {schema_name} if schema_name is not None else set()
    for fragment in fragments:
        if fragment.schema_name is not None:
            known_schemas.add(fragment.schema_name)
        if len(known_schemas) > 1:
            raise ValueError("Fragments belong to different schema bindings")
        for definition in fragment.ast.definitions:
            if not isinstance(definition, FragmentDefinitionNode):
                raise ValueError(
                    "Supplied fragment documents cannot contain operations"
                )
            name = definition.name.value
            previous = by_name.get(name)
            if previous is definition:
                continue
            if previous is not None:
                if print_ast(previous) != print_ast(definition):
                    raise ValueError(f"Conflicting fragment definitions: {name!r}")
            else:
                by_name[name] = definition
                definitions.append(definition)
    ast = DocumentNode(definitions=tuple(definitions), loc=parsed.loc)
    referenced: set[str] = set()
    for item in operations:
        referenced.update(_spreads(item))
    dependencies: dict[str, list[str]] = {}
    for name, fragment_node in by_name.items():
        spreads = _spreads(fragment_node)
        referenced.update(spreads)
        dependencies[name] = sorted(spreads)
    unknown = referenced - by_name.keys()
    if unknown:
        raise ValueError(f"Unknown fragment spreads: {', '.join(sorted(unknown))}")
    if by_name:
        graph = TopologicalSorter(dependencies)
        try:
            graph.prepare()
        except CycleError as exc:
            raise ValueError(f"Fragment cycle includes {exc.args[1][0]!r}") from exc
    if operations:
        if len(operations) > 1 and any(item.name is None for item in operations):
            raise ValueError("An anonymous operation must be the only operation")
        if operation is None:
            if len(operations) != 1:
                raise ValueError("Multiple operations require an explicit selection")
            selected = operations[0]
        else:
            matches = [
                item
                for item in operations
                if item.name and item.name.value == operation
            ]
            if not matches:
                raise ValueError(f"Unknown selected operation: {operation!r}")
            selected = matches[0]
        operation_name = selected.name.value if selected.name else None
    else:
        if operation is not None:
            raise ValueError("Fragment-only documents cannot select an operation")
        if not isinstance(parsed.definitions[0], FragmentDefinitionNode):
            raise ValueError("Fragment-only documents require a primary fragment")
        operation_name = None
    return TypedDocument(
        ast, operation_name, schema_name=next(iter(known_schemas), None)
    )


@_attach_methods
def graphql(
    source: str,
    fragments: Iterable[TypedDocument[Any, Any]] = (),
    *,
    operation: str | None = None,
) -> TypedDocument[Any, Any]:
    """Build an untyped document; no schema validation or result coercion occurs."""
    return _construct(source, fragments, operation=operation, schema_name=None)


gql = graphql


@dataclass(frozen=True)
class GraphQLFactory:
    """A schema-name binding; it does not resolve configuration or load a schema."""

    schema_name: str

    def __post_init__(self) -> None:
        if re.fullmatch(r"[_A-Za-z][_0-9A-Za-z]*", self.schema_name) is None:
            raise ValueError(f"Invalid schema binding name: {self.schema_name!r}")

    def __call__(
        self,
        source: str,
        fragments: Iterable[TypedDocument[Any, Any]] = (),
        *,
        operation: str | None = None,
    ) -> TypedDocument[Any, Any]:
        return _construct(
            source, fragments, operation=operation, schema_name=self.schema_name
        )

    def scalar(self, name: str, value: _Value) -> _Value:
        """Use this binding's generated scalar types without runtime conversion."""
        return scalar(name, value)

    def persisted(self, id: str, document: _PersistedDocument) -> _PersistedDocument:
        if document.schema_name not in (None, self.schema_name):
            raise ValueError("Persisted documents belong to a different schema")
        return persisted(id, document)


def init_graphql(schema: str) -> GraphQLFactory:
    """Bind a syntactically valid schema name, without reading project config."""
    return GraphQLFactory(schema)
