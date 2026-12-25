"""Validate indexed original ASTs and map errors to supplied Python snapshots."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from functools import partial

from graphql import (
    DocumentNode,
    FragmentDefinitionNode,
    OperationDefinitionNode,
    Source,
    parse,
    print_ast,
)

from .fragments import DefinitionFact, FragmentIndex, IndexedDocument, SchemaContext
from .source import Span
from .source_graph import (
    DocumentIdentity,
    GraphDiagnostic,
    ModuleSnapshot,
    ResolvedCall,
)
from .source_maps import SourceMap, SourceMapBuilder, build_source_map
from .validation import validate_deprecations, validate_document

_Executable = OperationDefinitionNode | FragmentDefinitionNode
_OriginalOwner = tuple[dict[DefinitionFact, _Executable], Source, SourceMap]


class EditorValidations:
    """Successful executable checks for one worker's current fragment graph."""

    def __init__(self) -> None:
        self._indexed: dict[int, IndexedDocument] = {}
        self._passed: dict[
            int, tuple[IndexedDocument, SchemaContext, tuple[str, ...]]
        ] = {}

    def retain(self, index: FragmentIndex) -> None:
        # The incremental index preserves the definitions tuple only when the
        # entire import closure survived. New parses get new tuples.
        self._indexed = {id(doc): doc for doc in index.documents}
        previous = self._passed
        self._passed = {}
        for document in index.documents:
            entry = previous.get(id(document.definitions))
            if entry is not None and entry[0] == document:
                self.remember(document, entry[1], entry[2])

    def indexed(self, document: IndexedDocument) -> bool:
        return self._indexed.get(id(document)) is document

    def covers(
        self,
        document: IndexedDocument,
        context: SchemaContext,
        directives: tuple[str, ...],
    ) -> bool:
        previous = self._passed.get(id(document.definitions))
        return (
            previous is not None
            and previous[0] is document
            and previous[1] is context
            and previous[2] == directives
        )

    def remember(
        self,
        document: IndexedDocument,
        context: SchemaContext,
        directives: tuple[str, ...],
    ) -> None:
        self._passed[id(document.definitions)] = document, context, directives


def validate_indexed_document(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    fragment_index: FragmentIndex,
    modules: tuple[ModuleSnapshot, ...],
    client_directives: tuple[str, ...] = (),
    include_deprecations: bool = False,
) -> tuple[GraphDiagnostic, ...]:
    """Use original locations, including imported and split literal origins.

    The caller owns config/schema freshness and must supply a trusted index.
    Supplied source bytes, owner identities and context tokens are checked here.
    """
    if document not in fragment_index.documents:
        raise ValueError("Indexed document is absent from its owner registry")
    if (
        not document.definitions
        or document.schema_identity
        != (document.call.module.project, context.schema_name)
        or document.context_token != context.token
    ):
        raise ValueError("Indexed document schema context differs")
    owners: dict[DocumentIdentity, IndexedDocument] = {}
    for registered in fragment_index.documents:
        identity = DocumentIdentity(registered.call.module, registered.call.range)
        if identity in owners:
            raise ValueError("Duplicate indexed owner identity")
        owners[identity] = registered
    return validate_registered_document(
        context,
        document,
        owners=owners,
        modules=modules,
        client_directives=client_directives,
        include_deprecations=include_deprecations,
    )


def validate_registered_document(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    owners: Mapping[DocumentIdentity, IndexedDocument],
    modules: tuple[ModuleSnapshot, ...],
    client_directives: tuple[str, ...] = (),
    include_deprecations: bool = False,
) -> tuple[GraphDiagnostic, ...]:
    """Validate original definitions with a prechecked schema and owner registry."""
    return _validate_registered_document(
        context,
        document,
        owners=owners,
        original_owner=partial(
            _parse_original_owner,
            source_map=partial(build_source_map, modules=modules),
        ),
        client_directives=client_directives,
        include_deprecations=include_deprecations,
    )


@dataclass(frozen=True, eq=False)
class RegisteredDocumentValidator:
    """Remember which immutable closures passed this synchronous build's policy."""

    _context: SchemaContext
    _client_directives: tuple[str, ...]
    _validate: Callable[
        [IndexedDocument, OperationDefinitionNode | None], tuple[GraphDiagnostic, ...]
    ]
    _valid: dict[int, IndexedDocument] = field(
        default_factory=dict[int, IndexedDocument], init=False, repr=False
    )

    def __call__(
        self,
        document: IndexedDocument,
        *,
        _operation: OperationDefinitionNode | None = None,
    ) -> tuple[GraphDiagnostic, ...]:
        self._valid.pop(id(document), None)
        errors = self._validate(document, _operation)
        if not errors:
            self._valid[id(document)] = document
        return errors

    def covers(
        self,
        context: SchemaContext,
        document: IndexedDocument,
        client_directives: tuple[str, ...],
    ) -> bool:
        return (
            self._context is context
            and self._client_directives == client_directives
            and self._valid.get(id(document)) is document
        )


def registered_document_validator(
    context: SchemaContext,
    *,
    owners: Mapping[DocumentIdentity, IndexedDocument],
    modules: tuple[ModuleSnapshot, ...] | SourceMapBuilder,
    client_directives: tuple[str, ...],
    include_deprecations: bool = False,
    _editor_validations: EditorValidations | None = None,
) -> RegisteredDocumentValidator:
    """Keep fragment originals for one build, using snapshots or their bound mapper."""
    source_map = (
        modules.build
        if isinstance(modules, SourceMapBuilder)
        else partial(build_source_map, modules=modules)
    )
    referenced = {
        ref.target for owner in owners.values() for ref in owner.call.fragments
    }
    retained: dict[DocumentIdentity, tuple[IndexedDocument, _OriginalOwner]] = {}

    def original_owner(
        identity: DocumentIdentity, owner: IndexedDocument
    ) -> _OriginalOwner:
        previous = retained.get(identity)
        if previous is not None and previous[0] is owner:
            return previous[1]
        original = _parse_original_owner(
            identity,
            owner,
            source_map=source_map,
            indexed=_editor_validations is not None
            and _editor_validations.indexed(owner),
        )
        if identity in referenced:
            retained[identity] = owner, original
        return original

    def validate(
        document: IndexedDocument, operation: OperationDefinitionNode | None
    ) -> tuple[GraphDiagnostic, ...]:
        reuse = None if include_deprecations else _editor_validations
        if reuse is not None and reuse.covers(document, context, client_directives):
            return ()

        def original(
            identity: DocumentIdentity, owner: IndexedDocument
        ) -> _OriginalOwner:
            if operation is not None and owner is document:
                fact = document.selected_operation
                if (
                    reuse is None
                    or not reuse.indexed(owner)
                    or fact is None
                    or operation.loc is None
                    or operation.loc.source.body != fact.printed
                    or fact.printed != owner.call.source
                    or fact.kind != operation.operation.value
                    or fact.name != (operation.name.value if operation.name else None)
                ):
                    raise ValueError("Mismatched editor operation")
                return {fact: operation}, operation.loc.source, source_map(owner.call)
            return original_owner(identity, owner)

        diagnostics = _validate_registered_document(
            context,
            document,
            owners=owners,
            original_owner=original if operation is not None else original_owner,
            client_directives=client_directives,
            include_deprecations=include_deprecations,
            editor=reuse is not None,
        )
        if not diagnostics and reuse is not None:
            reuse.remember(document, context, client_directives)
        return diagnostics

    return RegisteredDocumentValidator(context, client_directives, validate)


def _parse_original_owner(
    identity: DocumentIdentity,
    owner: IndexedDocument,
    *,
    source_map: Callable[[ResolvedCall], SourceMap],
    indexed: bool = False,
) -> _OriginalOwner:
    mapping = source_map(owner.call)
    source = Source(owner.call.source, name=owner.call.module.uri)
    originals = parse(source)
    local: dict[DefinitionFact, _Executable] = {}
    # Reuse the worker's exact immutable local facts, including compact operations.
    # Parse again for locations and verify the owner's local definitions in order.
    facts = (
        tuple(f for f in owner.definitions if f.document == identity) if indexed else ()
    )
    if indexed and len(facts) != len(originals.definitions):
        raise ValueError("Indexed definition count differs from original source")
    for position, node in enumerate(originals.definitions):
        if not isinstance(node, (OperationDefinitionNode, FragmentDefinitionNode)):
            raise ValueError("Indexed source contains a non-executable definition")
        original = DefinitionFact(
            identity,
            "fragment"
            if isinstance(node, FragmentDefinitionNode)
            else node.operation.value,
            node.name.value if node.name else None,
            node.type_condition.name.value
            if isinstance(node, FragmentDefinitionNode)
            else None,
            facts[position].printed if indexed else print_ast(node),
        )
        if indexed and original != facts[position]:
            raise ValueError("Indexed definition order differs from original source")
        if original in local:
            raise ValueError("Duplicate original definition")
        local[original] = node
    return local, source, mapping


def _validate_registered_document(
    context: SchemaContext,
    document: IndexedDocument,
    *,
    owners: Mapping[DocumentIdentity, IndexedDocument],
    original_owner: Callable[[DocumentIdentity, IndexedDocument], _OriginalOwner],
    client_directives: tuple[str, ...],
    include_deprecations: bool,
    editor: bool = False,
) -> tuple[GraphDiagnostic, ...]:
    identity = DocumentIdentity(document.call.module, document.call.range)
    if owners.get(identity) != document:
        raise ValueError("Indexed document is absent from its owner registry")
    parsed: dict[DocumentIdentity, dict[DefinitionFact, _Executable]] = {}
    origins: dict[int, SourceMap] = {}
    nodes: list[OperationDefinitionNode | FragmentDefinitionNode] = []
    for fact in document.definitions:
        owner = owners.get(fact.document)
        if (
            owner is None
            or owner.schema_identity != document.schema_identity
            or owner.schema_identity
            != (document.call.module.project, context.schema_name)
            or owner.context_token != context.token
            or owner.call.schema_name not in (None, context.schema_name)
            or fact not in owner.definitions
        ):
            raise ValueError("Indexed definition owner or schema context differs")
        if fact.document not in parsed:
            local, source, mapping = original_owner(fact.document, owner)
            parsed[fact.document] = local
            origins[id(source)] = mapping
        original_node = parsed[fact.document].get(fact)
        if original_node is None:
            raise ValueError("Indexed definition differs from original source")
        nodes.append(original_node)
    diagnostics: list[GraphDiagnostic] = []
    validated = DocumentNode(definitions=tuple(nodes))
    errors = (
        (error, "graphql-validation")
        for error in validate_document(
            context.schema,
            validated,
            client_directives=client_directives,
            _editor=editor,
        )
    )
    warnings = (
        (
            (error, "graphql-deprecation")
            for error in validate_deprecations(context.schema, validated)
        )
        if include_deprecations
        else ()
    )
    for error, code in (*errors, *warnings):
        located = False
        for error_node in error.nodes or ():
            if error_node.loc is None:
                continue
            error_mapping = origins.get(id(error_node.loc.source))
            if error_mapping is None:
                raise ValueError("Validation error has an unknown source origin")
            for host in error_mapping.to_host(
                Span(error_node.loc.start, error_node.loc.end)
            ):
                diagnostics.append(
                    GraphDiagnostic(host.module, code, error.message, host.range)
                )
                located = True
        if not located:
            diagnostics.append(
                GraphDiagnostic(
                    document.call.module,
                    code,
                    error.message,
                    document.call.range,
                )
            )
    return tuple(dict.fromkeys(diagnostics))
