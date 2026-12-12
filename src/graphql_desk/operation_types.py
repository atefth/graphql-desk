"""Render the supported operation subset as static dictionary declarations."""

import base64
import hashlib
import json
import keyword
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass
from functools import cache, lru_cache, partial
from typing import cast

from graphql import (
    DefinitionNode,
    DocumentNode,
    FieldNode,
    FragmentDefinitionNode,
    FragmentSpreadNode,
    GraphQLCompositeType,
    GraphQLEnumType,
    GraphQLInterfaceType,
    GraphQLNonNull,
    GraphQLObjectType,
    GraphQLScalarType,
    GraphQLSchema,
    GraphQLUnionType,
    InlineFragmentNode,
    ListTypeNode,
    NamedTypeNode,
    NameNode,
    Node,
    NonNullTypeNode,
    OperationDefinitionNode,
    SelectionNode,
    TypeNode,
    Visitor,
    parse,
    parse_type,
    print_ast,
    visit,
)

from .config import ScalarMapping
from .document_validation import RegisteredDocumentValidator
from .fragment_refs import fragment_identity_key
from .fragments import DefinitionFact, FragmentIndex, IndexedDocument, SchemaContext
from .schema_types import mapped_type_declarations, render_schema_types
from .source_graph import DocumentIdentity
from .validation import validate_document

_CONDITIONAL = frozenset({"include", "skip", "defer"})
# True marks a conditional occurrence chosen present in a correlated alternative.
_Field = tuple[GraphQLCompositeType, FieldNode, bool]
_TypedDictShape = tuple[bool, tuple[tuple[str, str], ...]]


@dataclass(frozen=True, slots=True)
class EditorLeafUse:
    shape: _TypedDictShape
    body: str
    budget: int
    alias: str
    read_only: str
    reference: str | None


class EditorTypedDicts:
    """Share leaf layouts within the existing private schema module."""

    def __init__(
        self, schema: str, initializer: str, max_bytes: int, exports: Iterable[str] = ()
    ) -> None:
        self._names = set(exports)
        self.alias = "__l" if "_l" in self._names else "_l"
        self.module_import = f"from .. import {schema} as {self.alias}\n"
        self.max_bytes = max_bytes
        self._seen: dict[_TypedDictShape, object] = {}
        self._shared: dict[_TypedDictShape, str] = {}
        schema_bytes = initializer.encode()
        self._schema_digest = hashlib.sha256(schema_bytes).digest()
        self._parts = [initializer]
        self._read_only_imports: set[str] = set()
        self._initial_bytes = self._bytes = len(schema_bytes)
        self._saved_bytes = 0
        self._uses: dict[EditorLeafUse, EditorLeafUse] = {}
        self.recording: list[EditorLeafUse] | None = None

    def replay(self, uses: tuple[EditorLeafUse, ...]) -> bool:
        # A preceding edit may have changed which shapes recur or exhausted the
        # shared module budget. Roll back this document if any decision changed.
        if not uses:
            return True
        owner = object()
        seen, shared, parts = len(self._seen), len(self._shared), len(self._parts)
        size, saved = self._bytes, self._saved_bytes
        imports = self._read_only_imports.copy()
        for use in uses:
            ref = self._share(
                use.shape, owner, use.body, use.budget, use.alias, use.read_only
            )
            if ref != use.reference:
                while len(self._seen) > seen:
                    self._seen.popitem()
                while len(self._shared) > shared:
                    self._names.remove(self._shared.popitem()[1])
                del self._parts[parts:]
                self._bytes, self._saved_bytes = size, saved
                self._read_only_imports = imports
                return False
        return True

    def share(
        self,
        shape: _TypedDictShape,
        owner: object,
        body: str,
        reference_budget: int,
        module_alias: str,
        read_only: str,
    ) -> str | None:
        ref = self._share(shape, owner, body, reference_budget, module_alias, read_only)
        if self.recording is not None:
            use = EditorLeafUse(
                shape, body, reference_budget, module_alias, read_only, ref
            )
            self.recording.append(self._uses.setdefault(use, use))
        return ref

    def _leaf_name(self, shape: _TypedDictShape) -> str:
        # An older owner must not resolve its leaf to a different shape after an edit.
        data = json.dumps(shape, separators=(",", ":")).encode()
        digest = hashlib.sha256(self._schema_digest + data).digest()[:9]
        token = base64.urlsafe_b64encode(digest).decode("ascii")
        return "L" + token.replace("_", "_0").replace("-", "_1")

    def _share(
        self,
        shape: _TypedDictShape,
        owner: object,
        body: str,
        reference_budget: int,
        module_alias: str,
        read_only: str,
    ) -> str | None:
        previous = self._shared.get(shape)
        if previous is None and self._seen.setdefault(shape, owner) is owner:
            return None
        name = previous or self._leaf_name(shape)
        # A schema can serve packed and classic owners with different imports.
        reference = f"{module_alias}.{name}"
        if len(reference) > reference_budget:
            return None
        if previous is not None:
            self._saved_bytes += reference_budget - len(reference)
            return reference
        if name in self._names:
            return None
        ending = ", closed=True" if shape[0] else ""
        text = f"\n{name} = TypedDict({name!r}, {{\n{body}\n}}{ending})\n"
        add_read_only = (
            read_only not in self._read_only_imports and f"{read_only}[" in body
        )
        header = f"from typing_extensions import ReadOnly as {read_only}\n"
        size = len(text.encode()) + (len(header) if add_read_only else 0)
        if self._bytes + size > self.max_bytes:
            return None
        if add_read_only:
            self._parts.append(header)
            self._read_only_imports.add(read_only)
        self._parts.append(text)
        self._bytes += size
        self._saved_bytes += reference_budget - len(reference)
        self._shared[shape] = name
        self._names.add(name)
        return reference

    def initializer(self) -> str:
        return "".join(self._parts)

    def grows_output(self) -> bool:
        return self._bytes - self._initial_bytes > self._saved_bytes


@dataclass(frozen=True)
class FragmentReaderBranch:
    input_name: str
    output_name: str
    typename: str | None
    narrow_input_name: str | None
    accepts_empty: bool


@dataclass(frozen=True)
class FragmentReaderTypes:
    text: str
    input_name: str
    output_name: str
    branches: tuple[FragmentReaderBranch, ...]


def _directives(
    node: FieldNode | InlineFragmentNode | FragmentSpreadNode | FragmentDefinitionNode,
) -> set[str]:
    return {directive.name.value for directive in node.directives or ()}


def _null_override(node: FieldNode) -> bool | None:
    names = _directives(node)
    if names & {"required", "_required"}:
        return False
    if names & {"optional", "_optional"}:
        return True
    return None


def _field_type(
    schema: GraphQLSchema, scope: GraphQLCompositeType, node: FieldNode
) -> object:
    field = schema.get_field(scope, node.name.value)
    assert field is not None  # The document was validated against this schema.
    # Pinned GraphQLOutputType includes bare wrapper generics; only str/isinstance used.
    return cast(object, field.type)  # pyright: ignore[reportUnknownMemberType]


def _outer_nullable(
    schema: GraphQLSchema, scope: GraphQLCompositeType, node: FieldNode
) -> bool:
    if node.name.value == "__typename":
        return False
    override = _null_override(node)
    if override is not None:
        return override
    return not isinstance(_field_type(schema, scope, node), GraphQLNonNull)


class _SupportedSyntax(Visitor):
    def enter(self, node: Node, *_args: object) -> None:
        if isinstance(node, FragmentSpreadNode):
            raise ValueError(
                "Masked fragment spreads are not supported yet; "
                "disable masking explicitly"
            )


def _output_type(
    type_: TypeNode, leaf: str, *, nullable: bool = True, container: str = "list"
) -> str:
    if isinstance(type_, NonNullTypeNode):
        return _output_type(type_.type, leaf, nullable=False, container=container)
    if isinstance(type_, ListTypeNode):
        result = f"{container}[{_output_type(type_.type, leaf, container=container)}]"
    elif isinstance(type_, NamedTypeNode):
        result = leaf
    else:
        raise TypeError(f"Unsupported output type node: {type(type_).__name__}")
    return f"{result} | None" if nullable else result


def _named_type(type_: TypeNode) -> str:
    while isinstance(type_, (ListTypeNode, NonNullTypeNode)):
        type_ = type_.type
    assert isinstance(type_, NamedTypeNode)
    return type_.name.value


def _render_operation_types(
    schema: GraphQLSchema,
    source: str | DocumentNode,
    *,
    name: str,
    operation: str | None = None,
    scalars: tuple[ScalarMapping, ...] = (),
    enums: tuple[tuple[str, str], ...] = (),
    client_directives: tuple[str, ...] = (),
    disable_masking: bool = False,
    fragment_keys: dict[str, str] | None = None,
    unmasked_fragments: frozenset[str] = frozenset(),
    selected_fragment: str | None = None,
    reader_branches: list[FragmentReaderBranch] | None = None,
    fixture_input: bool = False,
    _shared_schema: bool = False,
    _share_result_shapes: bool = False,
    _editor_types: EditorTypedDicts | None = None,
    _companion_headers: dict[str, None] | None = None,
    _companion_ordinal: int | None = None,
    _schema_module: str | None = None,
    _validated: bool = False,
) -> str:
    """Render validated operation declarations, rejecting unsupported semantics.

    Raw fragments require explicit unmasking; indexed callers supply owner keys.
    Conditional expansion is bounded; no execution or inference occurs.
    """
    if (
        not name.isidentifier()
        or keyword.iskeyword(name)
        or name.startswith("__")
        or unicodedata.normalize("NFKC", name) != name
    ):
        raise ValueError(f"Unsafe Python operation name: {name!r}")
    output = (
        "from . import *\n"
        if _shared_schema
        else render_schema_types(schema, scalars=scalars, enums=enums)
    )
    if _companion_headers is not None:
        assert _schema_module is not None and _shared_schema
        _companion_headers[f"from {_schema_module} import *\n"] = None
        output = ""

    packed = _companion_headers is not None
    private = (
        f"D{_companion_ordinal}_" if packed and _companion_ordinal is not None else name
    )
    read_only = "__R" if packed else "__graphql_desk_ReadOnly"
    sequence = "__S" if packed else "__graphql_desk_Sequence"
    callback = "__C" if packed else "__graphql_desk_Callable"
    mapping = "__M" if packed else "__graphql_desk_Mapping"
    never = "__N" if packed else "__graphql_desk_Never"
    assign = "=" if packed else " = "
    union = "|" if packed else " | "
    stub_body = ":..." if packed else ": ..."
    root_result = f"{name}Result"

    def fixture_type(symbol: str) -> str:
        return symbol + ("F" if packed and symbol != root_result else "FixtureInput")

    def prelude(text: str) -> None:
        nonlocal output
        if _companion_headers is None:
            output += text
        else:
            _companion_headers[text.lstrip("\n")] = None

    inputs, outputs, _ = mapped_type_declarations(schema, scalars, enums)

    def introspection_enum(type_name: str) -> None:
        type_ = schema.get_type(type_name)
        if isinstance(type_, GraphQLEnumType) and type_name not in inputs:
            values = ", ".join(repr(value) for value in sorted(type_.values))
            prelude(f"{type_name} = Literal[{values}]\n")

    if _companion_headers is None:
        for type_name in sorted(key for key in schema.type_map if key.startswith("__")):
            introspection_enum(type_name)
    document = source if isinstance(source, DocumentNode) else parse(source)
    if not disable_masking and fragment_keys is None:
        visit(document, _SupportedSyntax())
    if not _validated:
        errors = validate_document(
            schema, document, client_directives=client_directives
        )
        if errors:
            raise ValueError("; ".join(error.message for error in errors))
    fragments = {
        definition.name.value: definition
        for definition in document.definitions
        if isinstance(definition, FragmentDefinitionNode)
    }
    identities: dict[str, str] = {}
    used_identities: set[str] = set()
    if fragment_keys:
        for index, fragment_name in enumerate(sorted(fragment_keys)):
            alias = (
                f"__i{private}{index}"
                if packed
                else f"__graphql_desk_fragment_identity_{index}"
            )
            identities[fragment_name] = alias
    fragment_choices: dict[tuple[str, str, bool], list[list[_Field]]] = {}
    fragments_by_identity = {
        identity: fragments[fragment_name]
        for fragment_name, identity in identities.items()
    }
    operations = [
        definition
        for definition in document.definitions
        if isinstance(definition, OperationDefinitionNode)
    ]
    selected: OperationDefinitionNode | None = None
    if selected_fragment is not None:
        if operations or selected_fragment not in fragments:
            raise ValueError("Select a primary fragment from a fragment-only document")
    elif operation is None:
        if len(operations) != 1:
            raise ValueError("Select an operation explicitly for multiple operations")
        selected = operations[0]
    else:
        matches = [
            item for item in operations if item.name and item.name.value == operation
        ]
        if len(matches) != 1:
            raise ValueError(f"Unknown selected operation: {operation!r}")
        selected = matches[0]
    reserved = set(schema.type_map) | set(inputs.values()) | set(outputs.values())
    declarations: list[str] = []
    shapes: dict[_TypedDictShape, str] = {}
    imports_pool = False
    owner = object()

    def declare(
        class_name: str,
        fields: list[tuple[str, str]],
        *,
        closed: bool = False,
        share_leaf: bool = False,
    ) -> None:
        nonlocal imports_pool
        if class_name in reserved:
            raise ValueError(f"Colliding generated declaration name: {class_name!r}")
        reserved.add(class_name)
        ending = ", closed=True" if closed else ""
        if packed:
            body = ",".join(f"{key!r}:{annotation}" for key, annotation in fields)
            declaration = f"{class_name}=TypedDict({class_name!r},{{{body}}}{ending})"
        else:
            body = "\n".join(
                f"    {key!r}: {annotation}," for key, annotation in fields
            )
            declaration = (
                f"{class_name} = TypedDict({class_name!r}, {{\n{body}\n}}{ending})"
            )
        if _share_result_shapes:
            shape = (closed, tuple(fields))
            first = shapes.setdefault(shape, class_name)
            if first != class_name:
                # An empty subclass keeps a distinct named result or union member.
                subclass = f"class {class_name}({first}{ending}){stub_body}"
                if len(subclass.encode()) < len(declaration.encode()):
                    declaration = subclass
            elif (
                _editor_types is not None
                and share_leaf
                and fields
                # Readonly list forward references also need Sequence in the owner.
                and f"{sequence}[" not in body
            ):
                start = f"class {class_name}("
                end = f"{ending}){stub_body}"
                module_import = (
                    f"import {_schema_module} as {_editor_types.alias}\n"
                    if _companion_headers is not None
                    else _editor_types.module_import
                )
                import_bytes = 0 if imports_pool else len(module_import.encode())
                reference_budget = (
                    len(declaration.encode())
                    - len(start.encode())
                    - len(end)
                    - import_bytes
                )
                shared = _editor_types.share(
                    shape, owner, body, reference_budget, _editor_types.alias, read_only
                )
                if shared is not None:
                    imports_pool = True
                    declaration = start + shared + end
        declarations.append(declaration)

    variables: list[tuple[str, str]] = []
    for variable in sorted(
        (selected.variable_definitions or ()) if selected is not None else (),
        key=lambda item: item.variable.name.value,
    ):
        leaf = _named_type(variable.type)
        if _companion_headers is not None and leaf.startswith("__"):
            introspection_enum(leaf)
        annotation = _output_type(variable.type, inputs.get(leaf, leaf))
        if variable.default_value is not None or not isinstance(
            variable.type, NonNullTypeNode
        ):
            rendered = f"NotRequired[{annotation!r}]"
        else:
            rendered = repr(annotation)
        variables.append((variable.variable.name.value, rendered))
    declare(f"{name}Variables", variables)

    variant_index = 0
    child_index = 0
    needs_never = False
    needs_reader_sequence = False
    needs_reader_readonly = False
    needs_fixture_mapping = False
    conditional_alternatives = 0

    def possible(parent: GraphQLCompositeType) -> tuple[GraphQLObjectType, ...]:
        if isinstance(parent, GraphQLObjectType):
            return (parent,)
        return tuple(schema.get_possible_types(parent))

    # The parsed document keeps selection sets alive throughout this render.
    selection_text: dict[int, str] = {}
    field_type_nodes = cache(parse_type)

    def bounded(alternatives: Iterable[list[_Field]]) -> list[list[_Field]]:
        # Response name is the first sort key. With one alternative and no
        # repeated names, neither deduplication nor ordering needs subtree text.
        if isinstance(alternatives, list) and len(alternatives) == 1:
            fields = alternatives[0]
            by_name = {
                (node.alias or node.name).value: (scope, node, forced)
                for scope, node, forced in fields
            }
            if len(by_name) == len(fields):
                return [[by_name[key] for key in sorted(by_name)]]
        unique: dict[tuple[tuple[str, ...], ...], list[_Field]] = {}
        for fields in alternatives:
            indexed: dict[tuple[str, ...], _Field] = {}
            for scope, node, forced in fields:
                selection = node.selection_set
                printed = ""
                if selection is not None:
                    selection_id = id(selection)
                    if selection_id not in selection_text:
                        selection_text[selection_id] = print_ast(selection)
                    printed = selection_text[selection_id]
                key = (
                    node.alias.value if node.alias else node.name.value,
                    scope.name,
                    node.name.value,
                    str(_outer_nullable(schema, scope, node))
                    if node.name.value != "_graphql_desk_φ"
                    else "",
                    str(bool(_directives(node) & _CONDITIONAL) and not forced),
                    printed,
                )
                indexed.setdefault(key, (scope, node, forced))
            identity = tuple(sorted(indexed))
            if identity not in unique:
                if len(unique) == 64:
                    raise ValueError(
                        "Conditional selection exceeds 64 presence alternatives"
                    )
                unique[identity] = [indexed[key] for key in identity]
        return [unique[key] for key in sorted(unique)]

    def collect(
        concrete: GraphQLObjectType,
        nodes: list[tuple[GraphQLCompositeType, SelectionNode]],
        *,
        mask_spreads: bool = True,
    ) -> list[list[_Field]]:
        alternatives: list[list[_Field]] = [[]]
        for scope, node in nodes:
            if concrete not in possible(scope):
                continue
            if isinstance(node, FieldNode):
                for fields in alternatives:
                    fields.append((scope, node, False))
                continue
            else:
                assert isinstance(node, (InlineFragmentNode, FragmentSpreadNode))
                definition = (
                    fragments[node.name.value]
                    if isinstance(node, FragmentSpreadNode)
                    else node
                )
                condition = (
                    schema.get_type(definition.type_condition.name.value)
                    if definition.type_condition
                    else scope
                )
                assert isinstance(
                    condition,
                    (GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType),
                )
                cache_key = (
                    (node.name.value, concrete.name, mask_spreads)
                    if isinstance(node, FragmentSpreadNode)
                    else None
                )
                if concrete not in possible(condition):
                    additions: list[list[_Field]] = [[]]
                elif (
                    isinstance(node, FragmentSpreadNode)
                    and mask_spreads
                    and not disable_masking
                    and fragment_keys is not None
                    and node.name.value not in unmasked_fragments
                    and "_unmask" not in _directives(definition)
                ):
                    marker = FieldNode(
                        name=NameNode(value="_graphql_desk_φ"),
                        alias=NameNode(value=identities[node.name.value]),
                    )
                    additions = [[(condition, marker, False)]]
                elif cache_key is not None and cache_key in fragment_choices:
                    additions = fragment_choices[cache_key]
                else:
                    additions = collect(
                        concrete,
                        [
                            (condition, child)
                            for child in definition.selection_set.selections
                        ],
                        mask_spreads=mask_spreads,
                    )
                    if cache_key is not None:
                        fragment_choices[cache_key] = additions
                # Ignored fixture values need union keys, not presence alternatives.
                if (
                    mask_spreads
                    and (_directives(node) | _directives(definition)) & _CONDITIONAL
                ):
                    additions = bounded([[], *additions])
            if len(alternatives) == len(additions) == 1:
                if additions[0]:
                    alternatives = bounded([[*alternatives[0], *additions[0]]])
                continue
            alternatives = bounded(
                [*previous, *addition]
                for previous in alternatives
                for addition in additions
            )
        return bounded(alternatives)

    def expand_repeated(fields: list[_Field]) -> list[list[_Field]]:
        groups: dict[str, list[_Field]] = {}
        for field in fields:
            _, node, _ = field
            key = node.alias.value if node.alias else node.name.value
            groups.setdefault(key, []).append(field)
        repeated = {
            key
            for key, group in groups.items()
            if len(group) > 1
            and (
                group[0][1].selection_set is not None
                or (
                    group[0][1].name.value != "__typename"
                    and len(
                        {
                            _outer_nullable(schema, scope, node)
                            for scope, node, _ in group
                        }
                    )
                    > 1
                    and not any(
                        not _outer_nullable(schema, scope, node)
                        and (forced or not (_directives(node) & _CONDITIONAL))
                        for scope, node, forced in group
                    )
                )
            )
        }
        if not any(
            (node.alias.value if node.alias else node.name.value) in repeated
            and _directives(node) & _CONDITIONAL
            for _, node, _ in fields
        ):
            return [fields]
        alternatives: list[list[_Field]] = [[]]
        for scope, node, forced in fields:
            key = node.alias.value if node.alias else node.name.value
            if key in repeated and _directives(node) & _CONDITIONAL:
                alternatives = bounded(
                    option
                    for previous in alternatives
                    for option in (previous, [*previous, (scope, node, True)])
                )
            else:
                for previous in alternatives:
                    previous.append((scope, node, forced))
        return bounded(alternatives)

    def child_selections(
        fields: list[_Field],
    ) -> tuple[
        list[GraphQLCompositeType], list[tuple[GraphQLCompositeType, SelectionNode]]
    ]:
        parents: list[GraphQLCompositeType] = []
        children: list[tuple[GraphQLCompositeType, SelectionNode]] = []
        for scope, node, _ in fields:
            assert not isinstance(scope, GraphQLUnionType)
            child_type = schema.get_type(
                _named_type(field_type_nodes(str(_field_type(schema, scope, node))))
            )
            assert isinstance(
                child_type, (GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType)
            )
            parents.append(child_type)
            assert node.selection_set is not None
            children.extend(
                (child_type, child) for child in node.selection_set.selections
            )
        return parents, children

    def selection(
        parents: list[GraphQLCompositeType],
        nodes: list[tuple[GraphQLCompositeType, SelectionNode]],
        class_name: str,
        *,
        closed: bool = False,
        authored_nodes: list[tuple[GraphQLCompositeType, SelectionNode]] | None = None,
    ) -> None:
        nonlocal variant_index, child_index, needs_never, conditional_alternatives
        nonlocal needs_reader_sequence, needs_reader_readonly
        nonlocal needs_fixture_mapping
        abstract = any(not isinstance(parent, GraphQLObjectType) for parent in parents)
        candidates = set(possible(parents[0]))
        for parent in parents[1:]:
            candidates.intersection_update(possible(parent))
        branches: list[str] = []
        reader_inputs: list[str] = []
        fixture_inputs: list[str] = []
        choices: list[tuple[GraphQLObjectType, list[list[_Field]]]] = []
        correlated = False
        count = 0
        for concrete in sorted(candidates, key=lambda item: item.name):
            collected = collect(concrete, nodes)
            alternatives = (
                expand_repeated(collected[0])
                if len(collected) == 1
                else bounded(
                    expanded
                    for fields in collected
                    for expanded in expand_repeated(fields)
                )
            )
            choices.append((concrete, alternatives))
            count += len(alternatives)
            correlated = correlated or len(alternatives) > 1
            if correlated and count > 64:
                raise ValueError(
                    "Conditional selection exceeds 64 presence alternatives"
                )
        if correlated:
            conditional_alternatives += count
            if conditional_alternatives > 256:
                raise ValueError(
                    "Operation exceeds 256 conditional presence alternatives"
                )
        for concrete, alternatives in choices:
            authored_groups: dict[str, list[_Field]] = {}
            if fragment_keys and not disable_masking:
                for authored_fields in collect(
                    concrete,
                    nodes if authored_nodes is None else authored_nodes,
                    mask_spreads=False,
                ):
                    for field in authored_fields:
                        _, node, _ = field
                        key = node.alias.value if node.alias else node.name.value
                        authored_groups.setdefault(key, []).append(field)
            owns_typename = abstract and any(
                (node.alias.value if node.alias else node.name.value) == "__typename"
                for fields in alternatives
                for _, node, _ in fields
            )
            owns_typename = owns_typename or any(
                node.name.value != "__typename"
                for _, node, _ in authored_groups.get("__typename", ())
            )
            for variant_fields in alternatives:
                branch = class_name
                if abstract or correlated:
                    branch = (
                        f"{private}{variant_index}"
                        if packed
                        else f"__graphql_desk_variant_{variant_index}"
                    )
                    variant_index += 1
                branches.append(branch)
                groups: dict[str, list[_Field]] = {}
                capabilities: set[str] = set()
                for scope, node, forced in variant_fields:
                    if node.name.value == "_graphql_desk_φ":
                        assert node.alias is not None
                        capabilities.add(node.alias.value)
                        continue
                    key = node.alias.value if node.alias else node.name.value
                    groups.setdefault(key, []).append((scope, node, forced))
                fields: list[tuple[str, str]] = []
                input_fields: list[tuple[str, str]] = []
                narrow_fields: list[tuple[str, str]] = []
                fixture_fields: list[tuple[str, str]] = []
                typename: str | None = None
                typename_required = False
                required = bool(capabilities)
                share_leaf = not capabilities
                if capabilities:
                    used_identities.update(capabilities)
                    identity = union.join(sorted(capabilities))
                    fields.append(
                        (
                            "_graphql_desk_φ",
                            f"{read_only}[{callback}[[{identity}], None]]",
                        )
                    )
                input_fields.extend(fields)
                narrow_fields.extend(fields)
                # An authored alias owns its response key, even when named __typename.
                if abstract and not owns_typename:
                    fields.append(
                        (
                            "__typename",
                            f"NotRequired[{f'Literal[{concrete.name!r}]'!r}]",
                        )
                    )
                    literal = f"Literal[{concrete.name!r}]"
                    input_fields.append(
                        (
                            "__typename",
                            f"NotRequired[{read_only}[{literal!r}]]",
                        )
                    )
                    narrow_fields.append(("__typename", f"{read_only}[{literal!r}]"))
                    typename = concrete.name
                    if fixture_input:
                        fixture_fields.append(
                            ("__typename", f"NotRequired[{read_only}[str]]")
                        )
                for key, group in sorted(groups.items()):
                    scope, node, _ = group[0]
                    optional = all(
                        _directives(item) & _CONDITIONAL and not forced
                        for _, item, forced in group
                    )
                    # Intersect active occurrences only; differing conditional
                    # wrappers were split by expand_repeated before this merge.
                    nullable = all(
                        _outer_nullable(schema, scope, item) for scope, item, _ in group
                    )

                    required = required or not optional

                    def annotation(value: str, *, readonly: bool = False) -> str:
                        result = f"{read_only}[{value!r}]" if readonly else repr(value)
                        return f"NotRequired[{result}]" if optional else result

                    if node.name.value == "__typename":
                        # Pinned inference keeps typename literal even with @optional.
                        literal = f"Literal[{concrete.name!r}]"
                        fields.append((key, annotation(literal)))
                        input_fields.append((key, annotation(literal, readonly=True)))
                        narrow_fields.append(
                            (
                                key,
                                f"{read_only}[{literal!r}]"
                                if key == "__typename"
                                else annotation(literal, readonly=True),
                            )
                        )
                        if key == "__typename":
                            typename = concrete.name
                            typename_required = not optional
                        if fixture_input:
                            fixture_fields.append(
                                (key, annotation("str", readonly=True))
                            )
                        continue
                    assert not isinstance(scope, GraphQLUnionType)
                    field_type = field_type_nodes(str(_field_type(schema, scope, node)))
                    named = schema.get_type(_named_type(field_type))
                    assert named is not None
                    if isinstance(
                        named,
                        (GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType),
                    ):
                        share_leaf = False
                        if packed:
                            child_name = f"{private}C{child_index}"
                            child_index += 1
                        else:
                            child_name = f"{branch}_{key}"
                        child_parents, children = child_selections(group)
                        authored_children = None
                        if key in authored_groups:
                            _, authored_children = child_selections(
                                authored_groups[key]
                            )
                        selection(
                            child_parents,
                            children,
                            child_name,
                            closed=closed or correlated,
                            authored_nodes=authored_children,
                        )
                        leaf = child_name
                        input_leaf = child_name + "Input"
                        fixture_leaf = fixture_type(child_name)
                    elif isinstance(named, (GraphQLScalarType, GraphQLEnumType)):
                        if named.name.startswith("__"):
                            share_leaf = False
                            if _companion_headers is not None:
                                introspection_enum(named.name)
                        leaf = outputs.get(named.name, named.name)
                        input_leaf = leaf
                        fixture_leaf = (
                            "str"
                            if isinstance(named, GraphQLEnumType)
                            and named.name not in dict(enums)
                            else leaf
                        )
                    else:
                        raise ValueError(f"Unsupported output type: {named.name}")
                    outer = (
                        field_type.type
                        if isinstance(field_type, NonNullTypeNode)
                        else field_type
                    )
                    value = _output_type(outer, leaf, nullable=nullable)
                    fields.append((key, annotation(value)))
                    if isinstance(outer, ListTypeNode):
                        needs_reader_sequence = True
                    input_value = _output_type(
                        outer, input_leaf, nullable=nullable, container=sequence
                    )
                    input_field = (key, annotation(input_value, readonly=True))
                    input_fields.append(input_field)
                    narrow_fields.append(input_field)
                    if fixture_input:
                        fixture_fields.append(
                            (
                                key,
                                annotation(
                                    _output_type(
                                        outer,
                                        fixture_leaf,
                                        nullable=nullable,
                                        container=sequence,
                                    ),
                                    readonly=True,
                                ),
                            )
                        )
                declare(
                    branch, fields, closed=closed or correlated, share_leaf=share_leaf
                )
                if reader_branches is not None:
                    needs_reader_readonly = needs_reader_readonly or bool(input_fields)
                    input_name = branch + "Input"
                    reader_inputs.append(input_name)
                    declare(
                        input_name,
                        input_fields,
                        closed=(closed or correlated) and not input_fields,
                        share_leaf=share_leaf,
                    )
                    narrow_name = None
                    if typename is not None:
                        narrow_name = input_name
                        if not typename_required:
                            narrow_name = input_name + "Narrow"
                            declare(narrow_name, narrow_fields, share_leaf=share_leaf)
                    if class_name == root_result:
                        reader_branches.append(
                            FragmentReaderBranch(
                                input_name,
                                branch,
                                typename,
                                narrow_name,
                                not required,
                            )
                        )
                if fixture_input:
                    fixture_name = fixture_type(branch)
                    fixture_inputs.append(fixture_name)
                    if fixture_fields:
                        # Masked-owned values are intentionally unchecked; direct
                        # selections keep their stronger constraints on shared keys.
                        ignored: set[str] = set()
                        for capability in capabilities:
                            definition = fragments_by_identity[capability]
                            condition = schema.get_type(
                                definition.type_condition.name.value
                            )
                            assert isinstance(
                                condition,
                                (
                                    GraphQLObjectType,
                                    GraphQLInterfaceType,
                                    GraphQLUnionType,
                                ),
                            )
                            for alternative in collect(
                                concrete,
                                [
                                    (condition, child)
                                    for child in definition.selection_set.selections
                                ],
                                mask_spreads=False,
                            ):
                                ignored.update(
                                    node.alias.value if node.alias else node.name.value
                                    for _, node, _ in alternative
                                )
                        checked = {key for key, _ in fixture_fields}
                        fixture_fields.extend(
                            (key, f"NotRequired[{read_only}[object]]")
                            for key in sorted(ignored - checked)
                        )
                        needs_reader_readonly = True
                        declare(fixture_name, fixture_fields, share_leaf=share_leaf)
                    else:
                        if fixture_name in reserved:
                            raise ValueError(
                                "Colliding generated declaration name: "
                                f"{fixture_name!r}"
                            )
                        reserved.add(fixture_name)
                        needs_fixture_mapping = True
                        declarations.append(
                            f"{fixture_name}{assign}{mapping}[str, object]"
                        )
        if branches != [class_name]:
            if class_name in reserved:
                raise ValueError(
                    f"Colliding generated declaration name: {class_name!r}"
                )
            reserved.add(class_name)
            if not branches:
                needs_never = True
            declarations.append(class_name + assign + (union.join(branches) or never))
        if reader_branches is not None and reader_inputs != [class_name + "Input"]:
            input_alias = class_name + "Input"
            if input_alias in reserved:
                raise ValueError(
                    f"Colliding generated declaration name: {input_alias!r}"
                )
            reserved.add(input_alias)
            declarations.append(
                input_alias + assign + (union.join(reader_inputs) or never)
            )
        if fixture_input and fixture_inputs != [fixture_type(class_name)]:
            fixture_alias = fixture_type(class_name)
            if fixture_alias in reserved:
                raise ValueError(
                    f"Colliding generated declaration name: {fixture_alias!r}"
                )
            reserved.add(fixture_alias)
            declarations.append(
                fixture_alias + assign + (union.join(fixture_inputs) or never)
            )

    root: GraphQLCompositeType
    if selected is not None:
        operation_root = schema.get_root_type(selected.operation)
        assert operation_root is not None
        root = operation_root
        root_nodes = selected.selection_set.selections
    else:
        assert selected_fragment is not None
        definition = fragments[selected_fragment]
        fragment_root = schema.get_type(definition.type_condition.name.value)
        assert isinstance(
            fragment_root, (GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType)
        )
        root = fragment_root
        root_nodes = definition.selection_set.selections
    selection(
        [root],
        [(root, node) for node in root_nodes],
        root_result,
    )
    # Standalone renderers expose every payload. Packed editor companions use
    # each fragment's declaration from its owning source.
    if fragment_keys is not None and _companion_headers is None:
        for fragment_name, definition in sorted(fragments.items()):
            if fragment_name == selected_fragment:
                continue
            parent = schema.get_type(definition.type_condition.name.value)
            assert isinstance(
                parent, (GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType)
            )
            selection(
                [parent],
                [(parent, node) for node in definition.selection_set.selections],
                f"{name}Fragment_{fragment_name}",
            )
    # Packed companions need only the identities used in their own declarations.
    if fragment_keys and (not packed or used_identities):
        fragment_identity = "__FI" if packed else "__graphql_desk_FragmentIdentity"
        prelude(
            "from graphql_desk.fragment_refs import "
            f"FragmentIdentity as {fragment_identity}\n"
        )
        for fragment_name, alias in identities.items():
            if not packed or alias in used_identities:
                key = fragment_keys[fragment_name]
                output += f"{alias} = {fragment_identity}[Literal[{key!r}]]\n"
    if reader_branches is not None or fixture_input:
        if needs_reader_sequence:
            prelude(f"\nfrom collections.abc import Sequence as {sequence}\n")
        if needs_reader_readonly and (
            not imports_pool or any(f"{read_only}[" in line for line in declarations)
        ):
            prelude(f"from typing_extensions import ReadOnly as {read_only}\n")
    if needs_fixture_mapping:
        prelude(f"from collections.abc import Mapping as {mapping}\n")
    if used_identities:
        prelude(f"\nfrom collections.abc import Callable as {callback}\n")
        prelude(f"from typing_extensions import ReadOnly as {read_only}\n")
    if needs_never:
        prelude(f"\nfrom typing_extensions import Never as {never}\n")
    if imports_pool and _editor_types is not None:
        prelude(
            f"import {_schema_module} as {_editor_types.alias}\n"
            if _companion_headers is not None
            else _editor_types.module_import
        )
    separator = "\n" if packed else "\n\n"
    return output + "\n" + separator.join(declarations) + "\n"


def render_operation_types(
    schema: GraphQLSchema,
    source: str,
    *,
    name: str,
    operation: str | None = None,
    scalars: tuple[ScalarMapping, ...] = (),
    enums: tuple[tuple[str, str], ...] = (),
    client_directives: tuple[str, ...] = (),
    disable_masking: bool = False,
) -> str:
    """Render validated operations; masked spreads require indexed ownership."""
    return _render_operation_types(
        schema,
        source,
        name=name,
        operation=operation,
        scalars=scalars,
        enums=enums,
        client_directives=client_directives,
        disable_masking=disable_masking,
    )


class FactoryDefinitions:
    """Share canonical syntax and fragment identities within one schema build."""

    def __init__(self) -> None:
        self._keys: dict[DefinitionFact, tuple[IndexedDocument, str]] = {}
        self._fragment = lru_cache(maxsize=128)(partial(parse, no_location=True))
        self._current: tuple[tuple[DefinitionFact, ...], DocumentNode] | None = None

    def parse(
        self,
        facts: tuple[DefinitionFact, ...],
        runtime: tuple[DocumentIdentity, DocumentNode] | None = None,
    ) -> DocumentNode:
        if self._current is not None and self._current[0] is facts:
            return self._current[1]
        # The factory already validated the indexed originals. Runtime composition
        # preserves operations, but can remove @_unmask from fragment definitions.
        operations = (
            {
                (
                    runtime[0],
                    node.operation.value,
                    node.name.value if node.name else None,
                ): node
                for node in runtime[1].definitions
                if isinstance(node, OperationDefinitionNode)
            }
            if runtime is not None
            else {}
        )
        nodes: list[DefinitionNode] = []
        for fact in facts:
            operation = operations.get((fact.document, fact.kind, fact.name))
            if operation is not None:
                nodes.append(operation)
            else:
                parsed = (
                    self._fragment(fact.printed)
                    if fact.kind == "fragment"
                    else parse(fact.printed, no_location=True)
                )
                nodes.extend(parsed.definitions)
        document = DocumentNode(definitions=tuple(nodes))
        self._current = facts, document
        return document

    def fragment_key(self, owner: IndexedDocument, fact: DefinitionFact) -> str:
        previous = self._keys.get(fact)
        if previous is not None and previous[0] is owner:
            return previous[1]
        key = fragment_identity_key(owner, fact)
        self._keys[fact] = owner, key
        return key


def _indexed_fragment_keys(
    context: SchemaContext,
    document: IndexedDocument,
    fragment_index: FragmentIndex | None,
    disable_masking: bool,
    definitions: FactoryDefinitions | None = None,
) -> dict[str, str] | None:
    call = document.call
    if (
        document.schema_identity != (call.module.project, context.schema_name)
        or call.schema_name not in (None, context.schema_name)
        or document.context_token != context.token
    ):
        raise ValueError("Indexed document schema identity or context token differs")
    keys: dict[str, str] | None = None
    if not disable_masking and fragment_index is not None:
        owners = fragment_index.owners_for(document)
        keys = {}
        for fact in document.definitions:
            if fact.kind != "fragment":
                continue
            resolved_owner = owners.get(fact.document)
            if (
                resolved_owner is None
                or resolved_owner.schema_identity != document.schema_identity
                or resolved_owner.context_token != document.context_token
            ):
                raise ValueError("Fragment owner schema identity or context differs")
            assert fact.name is not None
            keys[fact.name] = (
                definitions.fragment_key(resolved_owner, fact)
                if definitions is not None
                else fragment_identity_key(resolved_owner, fact)
            )
    return keys


def render_indexed_operation_types(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    name: str,
    scalars: tuple[ScalarMapping, ...] = (),
    enums: tuple[tuple[str, str], ...] = (),
    client_directives: tuple[str, ...] = (),
    disable_masking: bool = False,
    fragment_index: FragmentIndex | None = None,
    fixture_input: bool = False,
    _shared_schema: bool = False,
    _share_result_shapes: bool = False,
    _editor_types: EditorTypedDicts | None = None,
    _companion_headers: dict[str, None] | None = None,
    _companion_ordinal: int | None = None,
    _schema_module: str | None = None,
    unmasked_fragments: frozenset[str] = frozenset(),
    _validation: RegisteredDocumentValidator | None = None,
    _definitions: FactoryDefinitions | None = None,
) -> str:
    """Render trusted index facts with their selected operation and context.

    The caller owns snapshot/config/schema freshness. This checks supplied
    identities only; it neither reparses authored source nor loads project code.
    """
    keys = _indexed_fragment_keys(
        context, document, fragment_index, disable_masking, _definitions
    )
    definition_names = {
        fact.name for fact in document.definitions if fact.kind == "fragment"
    }
    if not unmasked_fragments <= definition_names:
        raise ValueError("Unmasked fragment names must belong to the indexed document")
    call = document.call
    selected = document.selected_operation
    if (
        selected is None
        or selected.kind == "fragment"
        or selected not in document.definitions
        or selected.document != DocumentIdentity(call.module, call.range)
        or (call.operation is not None and call.operation != selected.name)
    ):
        raise ValueError("Indexed document selected operation identity differs")
    return _render_operation_types(
        context.schema,
        _definitions.parse(document.definitions)
        if _definitions is not None
        else "\n\n".join(fact.printed for fact in document.definitions),
        name=name,
        operation=selected.name,
        scalars=scalars,
        enums=enums,
        client_directives=client_directives,
        disable_masking=disable_masking,
        fragment_keys=keys,
        unmasked_fragments=unmasked_fragments,
        fixture_input=fixture_input,
        _shared_schema=_shared_schema,
        _share_result_shapes=_share_result_shapes,
        _editor_types=_editor_types,
        _companion_headers=_companion_headers,
        _companion_ordinal=_companion_ordinal,
        _schema_module=_schema_module,
        _validated=_validation is not None
        and _validation.covers(context, document, client_directives),
    )


def render_indexed_fragment_types(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    name: str,
    scalars: tuple[ScalarMapping, ...] = (),
    enums: tuple[tuple[str, str], ...] = (),
    client_directives: tuple[str, ...] = (),
    disable_masking: bool = False,
    fragment_index: FragmentIndex | None = None,
) -> str:
    """Render the primary fragment's payload without inventing an operation.

    Its own fields are visible; nested spreads follow the indexed masking policy.
    Variables are empty because fragment definitions declare no operation variables.
    The caller owns snapshot/config/schema freshness, as for indexed operations.
    """
    keys = _indexed_fragment_keys(context, document, fragment_index, disable_masking)
    primary = document.primary_fragment
    if (
        primary is None
        or primary.kind != "fragment"
        or primary.name is None
        or primary not in document.definitions
        or primary.document
        != DocumentIdentity(document.call.module, document.call.range)
        or document.selected_operation is not None
        or document.call.operation is not None
    ):
        raise ValueError("Indexed document primary fragment identity differs")
    return _render_operation_types(
        context.schema,
        "\n\n".join(fact.printed for fact in document.definitions),
        name=name,
        scalars=scalars,
        enums=enums,
        client_directives=client_directives,
        disable_masking=disable_masking,
        fragment_keys=keys,
        selected_fragment=primary.name,
    )


def render_indexed_fragment_reader_types(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    name: str,
    scalars: tuple[ScalarMapping, ...] = (),
    enums: tuple[tuple[str, str], ...] = (),
    client_directives: tuple[str, ...] = (),
    disable_masking: bool = False,
    fragment_index: FragmentIndex | None = None,
    fixture_input: bool = False,
    _shared_schema: bool = False,
    _share_result_shapes: bool = False,
    _editor_types: EditorTypedDicts | None = None,
    _companion_headers: dict[str, None] | None = None,
    _companion_ordinal: int | None = None,
    _schema_module: str | None = None,
    _validation: RegisteredDocumentValidator | None = None,
    _definitions: FactoryDefinitions | None = None,
) -> FragmentReaderTypes:
    """Render mutable fragment results and readonly reader input projections."""
    keys = _indexed_fragment_keys(
        context, document, fragment_index, disable_masking, _definitions
    )
    primary = document.primary_fragment
    if (
        primary is None
        or primary.kind != "fragment"
        or primary.name is None
        or primary not in document.definitions
        or primary.document
        != DocumentIdentity(document.call.module, document.call.range)
        or document.selected_operation is not None
        or document.call.operation is not None
    ):
        raise ValueError("Indexed document primary fragment identity differs")
    branches: list[FragmentReaderBranch] = []
    text = _render_operation_types(
        context.schema,
        _definitions.parse(document.definitions)
        if _definitions is not None
        else "\n\n".join(fact.printed for fact in document.definitions),
        name=name,
        scalars=scalars,
        enums=enums,
        client_directives=client_directives,
        disable_masking=disable_masking,
        fragment_keys=keys,
        selected_fragment=primary.name,
        reader_branches=branches,
        fixture_input=fixture_input,
        _shared_schema=_shared_schema,
        _share_result_shapes=_share_result_shapes,
        _editor_types=_editor_types,
        _companion_headers=_companion_headers,
        _companion_ordinal=_companion_ordinal,
        _schema_module=_schema_module,
        _validated=_validation is not None
        and _validation.covers(context, document, client_directives),
    )
    return FragmentReaderTypes(
        text, name + "ResultInput", name + "Result", tuple(branches)
    )
