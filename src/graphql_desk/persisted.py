"""Byte-compatible persisted-document normalization and editor IDs."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from dataclasses import replace
from typing import cast

from graphql import (
    FragmentDefinitionNode,
    Node,
    Visitor,
    parse,
    visit,
)
from graphql.language.printer import (
    MAX_LINE_LENGTH,
    PrintAstVisitor,
    PrintedNode,
    indent,
    join,
    wrap,
)


class _StripUnmask(Visitor):
    def enter_fragment_definition(
        self, node: FragmentDefinitionNode, *_args: object
    ) -> FragmentDefinitionNode:
        directives = tuple(
            directive
            for directive in (node.directives or ())
            if directive.name.value != "_unmask"
        )
        return replace(node, directives=directives)


class _PersistedPrinter(PrintAstVisitor):
    @staticmethod
    def leave_field(node: PrintedNode, *_args: object) -> str:
        prefix = wrap("", node.alias, ": ") + node.name
        line = prefix + wrap("(", join(node.arguments, ", "), ")")
        # Upstream counts UTF-16 code units in the field and arguments.
        if len(line) > MAX_LINE_LENGTH or (
            not line.isascii()
            and len(line.encode("utf-16-le", "surrogatepass")) // 2 > MAX_LINE_LENGTH
        ):
            line = prefix + wrap("(\n", indent(join(node.arguments, "\n")), "\n)")
        return (
            line + wrap(" ", join(node.directives, " ")) + wrap(" ", node.selection_set)
        )

    @staticmethod
    def leave_object_value(node: PrintedNode, *_args: object) -> str:
        # Both pinned upstream paths print input objects without padding or wrapping.
        return "{" + ", ".join(node.fields) + "}"

    @staticmethod
    def leave_list_value(node: PrintedNode, *_args: object) -> str:
        return "[" + join(node.values, ", ") + "]"

    @staticmethod
    def leave_string_value(node: PrintedNode, *_args: object) -> str:
        if node.block:
            return PrintAstVisitor.leave_string_value(node, *_args)
        return json.dumps(node.value, ensure_ascii=False)


def _print_persisted(node: Node) -> str:
    return cast(str, visit(node, _PersistedPrinter()))


def _printed_fragments(sources: Iterable[str]) -> tuple[str, ...]:
    printed: list[str] = []
    seen: set[str] = set()
    names: dict[str, str] = {}
    for source in sources:
        document = visit(parse(source), _StripUnmask())
        for definition in document.definitions:
            if not isinstance(definition, FragmentDefinitionNode):
                raise ValueError("Composed persisted dependencies must be fragments")
            text = _print_persisted(definition)
            previous = names.get(definition.name.value)
            if previous is not None and previous != text:
                raise ValueError(
                    f"Conflicting fragment definitions: {definition.name.value!r}"
                )
            names[definition.name.value] = text
            if text not in seen:
                seen.add(text)
                printed.append(text)
    return tuple(printed)


def editor_hash_input(source: str, fragments: Iterable[str] = ()) -> str:
    """Print source plus already-resolved transitive fragments in caller order."""
    combined = source + "".join(f"\n\n{item}" for item in _printed_fragments(fragments))
    return _print_persisted(parse(combined))


def editor_sha256_id(source: str, fragments: Iterable[str] = ()) -> str:
    """Hash editor bytes. Prior object and Unicode hashes may differ."""
    text = editor_hash_input(source, fragments)
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def manifest_document_bytes(
    source: str,
    fragments: Iterable[str] = (),
    *,
    normalize: bool = True,
) -> str:
    """Return gql.tada's manifest bytes from ordered, resolved fragments."""
    document = parse(source)
    base = _print_persisted(visit(document, _StripUnmask())) if normalize else source
    return base + "".join(f"\n\n{item}" for item in _printed_fragments(fragments))
