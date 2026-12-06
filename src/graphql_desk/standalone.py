"""Read declared saved GraphQL definitions without creating Python modules."""

import os
import stat
from collections import defaultdict
from dataclasses import replace
from pathlib import Path

from graphql import (
    FragmentDefinitionNode,
    FragmentSpreadNode,
    GraphQLError,
    GraphQLSyntaxError,
    OperationDefinitionNode,
    Visitor,
    parse,
    visit,
)

from .config import ProjectConfig, SchemaConfig
from .project import find_project
from .source import Span
from .source_graph import (
    DocumentIdentity,
    FragmentReference,
    GraphDiagnostic,
    ModuleDependency,
    ModuleSnapshot,
    ProjectSources,
    ResolvedCall,
    StringContribution,
)

MAX_DOCUMENT_BYTES = 8 * 1024 * 1024
_Definition = OperationDefinitionNode | FragmentDefinitionNode


class StandaloneDocumentTooLarge(ValueError):
    """The selected document exceeds the capture limit."""


def read_standalone_document(path: Path) -> str:
    """Read one canonical regular file with bounded verified acquisition."""
    before = path.lstat()
    if before.st_size > MAX_DOCUMENT_BYTES:
        raise StandaloneDocumentTooLarge(
            "The configured GraphQL document exceeds 8 MiB."
        )
    return _read_standalone_document(path, before)


def _read_standalone_document(path: Path, before: os.stat_result) -> str:
    if not stat.S_ISREG(before.st_mode) or path.resolve(strict=True) != path:
        raise ValueError("The GraphQL document is redirected or unavailable.")

    def unchanged(current: os.stat_result) -> bool:
        return (
            os.path.samestat(before, current)
            and current.st_mode == before.st_mode
            and current.st_size == before.st_size
            and current.st_mtime_ns == before.st_mtime_ns
        )

    with path.open("rb") as stream:
        if not unchanged(os.fstat(stream.fileno())):
            raise ValueError("The GraphQL document changed while opening.")
        data = stream.read(before.st_size + 1)
        if not unchanged(os.fstat(stream.fileno())):
            raise ValueError("The GraphQL document changed while reading.")
    if (
        len(data) != before.st_size
        or path.resolve(strict=True) != path
        or not unchanged(path.lstat())
    ):
        raise ValueError("The GraphQL document changed while reading.")
    return data.decode("utf-8-sig")


class _Spreads(Visitor):
    def __init__(self) -> None:
        super().__init__()
        self.spreads: list[FragmentSpreadNode] = []

    def enter_fragment_spread(self, node: FragmentSpreadNode, *_args: object) -> None:
        self.spreads.append(node)


def read_standalone_sources(
    config: ProjectConfig, schema: SchemaConfig, project: str
) -> tuple[tuple[ModuleSnapshot, ...], ProjectSources]:
    """Collect physical definition owners and resolve fragment spreads per schema."""
    snapshots: list[ModuleSnapshot] = []
    diagnostics: list[GraphDiagnostic] = []
    for path in schema.documents:
        # A schema file path must never be confused with a dotted Python module.
        relative = path.relative_to(config.root).as_posix()
        owner = ModuleDependency(project, f"graphql:{relative}", path.as_uri(), 1)
        try:
            nearest = find_project(
                path.parent, workspace=config.root, selected_config=config
            )
            if nearest is not None and nearest.path != config.path:
                diagnostics.append(
                    GraphDiagnostic(
                        owner,
                        "document-project-mismatch",
                        "The GraphQL document belongs to a different project.",
                        Span(0, 0),
                    )
                )
                continue
            source = read_standalone_document(path)
        except StandaloneDocumentTooLarge as error:
            diagnostics.append(
                GraphDiagnostic(owner, "document-too-large", str(error), Span(0, 0))
            )
            continue
        except (OSError, RuntimeError, ValueError):
            diagnostics.append(
                GraphDiagnostic(
                    owner,
                    "document-unavailable",
                    "The configured GraphQL document could not be read.",
                    Span(0, 0),
                )
            )
            continue
        snapshots.append(
            ModuleSnapshot(
                project,
                owner.module,
                owner.uri,
                owner.version,
                source,
                source_format="graphql",
            )
        )
    index = index_standalone_sources(tuple(snapshots), schema.name)
    return tuple(snapshots), replace(
        index, diagnostics=(*diagnostics, *index.diagnostics)
    )


def index_standalone_sources(
    snapshots: tuple[ModuleSnapshot, ...], schema_name: str
) -> ProjectSources:
    """Index definitions from a single schema's previously captured texts."""
    definitions: list[tuple[ResolvedCall, _Definition]] = []
    fragments: dict[str, list[DocumentIdentity]] = defaultdict(list)
    named_operations: dict[str, list[DocumentIdentity]] = defaultdict(list)
    diagnostics: list[GraphDiagnostic] = []
    for snapshot in snapshots:
        owner = ModuleDependency(
            snapshot.project, snapshot.module, snapshot.uri, snapshot.version
        )
        source = snapshot.source
        try:
            document = parse(source)
        except GraphQLSyntaxError as error:
            offset = next(iter(error.positions or ()), 0)
            diagnostics.append(
                GraphDiagnostic(
                    owner, "graphql-syntax", error.message, Span(offset, offset)
                )
            )
            continue
        except (GraphQLError, RuntimeError, TypeError, ValueError):
            diagnostics.append(
                GraphDiagnostic(
                    owner,
                    "analysis-unavailable",
                    "The configured GraphQL document could not be checked.",
                    Span(0, 0),
                )
            )
            continue
        operations = [
            node
            for node in document.definitions
            if isinstance(node, OperationDefinitionNode)
        ]
        for node in document.definitions:
            assert node.loc is not None
            span = Span(node.loc.start, node.loc.end)
            if not isinstance(node, (OperationDefinitionNode, FragmentDefinitionNode)):
                diagnostics.append(
                    GraphDiagnostic(
                        owner,
                        "graphql-validation",
                        "Only executable definitions are supported",
                        span,
                    )
                )
                continue
            if (
                isinstance(node, OperationDefinitionNode)
                and node.name is None
                and len(operations) > 1
            ):
                diagnostics.append(
                    GraphDiagnostic(
                        owner,
                        "graphql-validation",
                        "An anonymous operation must be the only operation.",
                        span,
                    )
                )
                continue
            text = source[span.start : span.end]
            call = ResolvedCall(
                owner,
                span,
                text,
                (StringContribution(owner, span, text),),
                (),
                schema_name=schema_name,
                source_format="graphql",
            )
            definitions.append((call, node))
            if node.name is not None:
                owners = (
                    fragments
                    if isinstance(node, FragmentDefinitionNode)
                    else named_operations
                )
                owners[node.name.value].append(DocumentIdentity(owner, span))

    calls: list[ResolvedCall] = []
    for call, node in definitions:
        is_fragment = isinstance(node, FragmentDefinitionNode)
        owners = fragments if is_fragment else named_operations
        if node.name is not None and len(owners[node.name.value]) > 1:
            assert node.name.loc is not None
            category = "fragment" if is_fragment else "operation"
            diagnostics.append(
                GraphDiagnostic(
                    call.module,
                    "graphql-validation",
                    f"There can be only one {category} named '{node.name.value}'.",
                    Span(node.name.loc.start, node.name.loc.end),
                )
            )
            continue
        visitor = _Spreads()
        visit(node, visitor)
        references: list[FragmentReference] = []
        ambiguous = False
        for spread in visitor.spreads:
            assert spread.loc is not None
            span = Span(spread.loc.start, spread.loc.end)
            targets = fragments.get(spread.name.value, [])
            if len(targets) > 1:
                diagnostics.append(
                    GraphDiagnostic(
                        call.module,
                        "graphql-validation",
                        f"Ambiguous fragment '{spread.name.value}'.",
                        span,
                    )
                )
                ambiguous = True
            elif targets:
                references.append(FragmentReference(targets[0], call.module, span))
        if not ambiguous:
            calls.append(replace(call, fragments=tuple(dict.fromkeys(references))))
    return ProjectSources(tuple(calls), tuple(diagnostics))
