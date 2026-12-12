"""Decoded string relations over explicit, versioned Python snapshots.

Spans use half-open Python character offsets. Nonlinear atoms are indivisible:
a nonempty lookup returns their entire opposite span; an empty lookup relates
only exact endpoints. Gaps have no origin and joins can have several origins.
Snapshot versions are caller-owned; they must change whenever source changes.
"""

import ast
import io
import re
import tokenize
import warnings
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Literal

from .source import Span
from .source_graph import (
    ModuleDependency,
    ModuleSnapshot,
    ResolvedCall,
    ResolvedParseCall,
    StringContribution,
)

Encoding = Literal["codepoint", "utf-8", "utf-16"]


@dataclass(frozen=True)
class HostSpan:
    module: ModuleDependency
    range: Span


@dataclass(frozen=True)
class MappingAtom:
    decoded: Span
    host: HostSpan
    linear: bool = False


def _check(span: Span, length: int) -> None:
    if not 0 <= span.start <= span.end <= length:
        raise ValueError("Range is outside the snapshot")


def _project(query: Span, origin: Span, target: Span, linear: bool) -> tuple[Span, ...]:
    if query.start == query.end:
        point = query.start
        if linear and origin.start <= point <= origin.end:
            position = target.start + point - origin.start
            return (Span(position, position),)
        points: list[Span] = []
        if point == origin.start:
            points.append(Span(target.start, target.start))
        if point == origin.end:
            points.append(Span(target.end, target.end))
        return tuple(dict.fromkeys(points))
    if (
        origin.start == origin.end
        or query.start >= origin.end
        or query.end <= origin.start
    ):
        return ()
    if linear:
        return (
            Span(
                target.start + max(query.start, origin.start) - origin.start,
                target.start + min(query.end, origin.end) - origin.start,
            ),
        )
    return (target,)


@dataclass(frozen=True)
class SourceMap:
    text: str
    atoms: tuple[MappingAtom, ...]
    _lengths: tuple[tuple[ModuleDependency, int], ...] = field(repr=False)

    def to_host(self, decoded: Span) -> tuple[HostSpan, ...]:
        """Return separate origins; escapes are indivisible and gaps stay absent."""
        _check(decoded, len(self.text))
        return tuple(
            dict.fromkeys(
                HostSpan(atom.host.module, span)
                for atom in self.atoms
                for span in _project(
                    decoded, atom.decoded, atom.host.range, atom.linear
                )
            )
        )

    def to_decoded(self, module: ModuleDependency, host: Span) -> tuple[Span, ...]:
        lengths = dict(self._lengths)
        if module not in lengths:
            raise ValueError("No matching source-map module snapshot")
        _check(host, lengths[module])
        return tuple(
            dict.fromkeys(
                span
                for atom in self.atoms
                if atom.host.module == module
                for span in _project(host, atom.host.range, atom.decoded, atom.linear)
            )
        )


@dataclass(frozen=True)
class Position:
    line: int
    character: int


def _units(character: str, encoding: Encoding) -> int:
    if encoding == "codepoint":
        return 1
    if encoding == "utf-16":
        return 2 if ord(character) > 0xFFFF else 1
    try:
        return len(character.encode("utf-8"))
    except UnicodeError:
        raise ValueError("Text cannot be represented as UTF-8") from None


def convert_offset(
    text: str,
    offset: int,
    *,
    from_encoding: Encoding = "codepoint",
    to_encoding: Encoding = "utf-16",
) -> int:
    if from_encoding not in ("codepoint", "utf-8", "utf-16") or to_encoding not in (
        "codepoint",
        "utf-8",
        "utf-16",
    ):
        raise ValueError("Unknown offset encoding")
    if offset < 0:
        raise ValueError("Negative offset")
    if (
        from_encoding == "codepoint"
        and to_encoding == "utf-16"
        and type(text) is str
        and type(offset) is int
    ):
        if offset > len(text):
            raise ValueError("Offset is outside the text")
        if text.isascii():
            return offset
        # Lone surrogates still occupy one UTF-16 unit each.
        return len(text[:offset].encode("utf-16-le", "surrogatepass")) // 2
    consumed = converted = 0
    for character in text:
        if consumed == offset:
            return converted
        consumed += _units(character, from_encoding)
        converted += _units(character, to_encoding)
        if consumed > offset:
            raise ValueError("Offset splits a character")
    if consumed != offset:
        raise ValueError("Offset is outside the text")
    return converted


def _lines(text: str) -> tuple[tuple[int, int, int], ...]:
    lines: list[tuple[int, int, int]] = []
    start = 0
    for match in re.finditer(r"\r\n|\r|\n", text):
        lines.append((start, match.start(), match.end()))
        start = match.end()
    lines.append((start, len(text), len(text)))
    return tuple(lines)


def offset_to_position(
    text: str, offset: int, *, encoding: Encoding = "utf-16"
) -> Position:
    _check(Span(offset, offset), len(text))
    for line, (start, end, following) in enumerate(_lines(text)):
        if start <= offset <= end:
            return Position(
                line,
                convert_offset(text[start:end], offset - start, to_encoding=encoding),
            )
        if end < offset < following:
            raise ValueError("Offset splits a CRLF newline")
    raise ValueError("Offset is outside the text")


def position_to_offset(
    text: str, position: Position, *, encoding: Encoding = "utf-16"
) -> int:
    lines = _lines(text)
    if not 0 <= position.line < len(lines):
        raise ValueError("Line is outside the text")
    start, end, _ = lines[position.line]
    return start + convert_offset(
        text[start:end],
        position.character,
        from_encoding=encoding,
        to_encoding="codepoint",
    )


def _value(token: str) -> str:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", (DeprecationWarning, SyntaxWarning))
            value: object = ast.literal_eval(token)
    except (SyntaxError, ValueError, UnicodeError, RecursionError):
        raise ValueError("Unsupported Python string literal") from None
    if not isinstance(value, str):
        raise ValueError("Expected a Python string literal")
    return value


def _literal(
    token: str, start: int, module: ModuleDependency, offset: int
) -> tuple[str, tuple[MappingAtom, ...]]:
    expected = _value(token)
    match = re.match(r"(?i)([ru]*)(\"{3}|'{3}|\"|')", token)
    if match is None:
        raise ValueError("Unsupported Python string literal")
    raw = "r" in match[1].lower()
    boundary = re.compile(r"\r" if raw else r"[\r\\]")
    cursor = match.end()
    end = len(token) - len(match[2])
    atoms: list[MappingAtom] = []
    pieces: list[str] = []
    if cursor == end:
        atoms.append(
            MappingAtom(
                Span(offset, offset),
                HostSpan(module, Span(start + cursor, start + cursor)),
                True,
            )
        )
    simple = {
        "a": "\a",
        "b": "\b",
        "f": "\f",
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "v": "\v",
        "\\": "\\",
        "'": "'",
        '"': '"',
    }
    while cursor < end:
        following = cursor + 1
        linear = False
        if token[cursor] == "\r":
            following += token[following : following + 1] == "\n"
            value = "\n"
        elif not raw and token[cursor] == "\\":
            character = token[following]
            following += 1
            if character in "\r\n":
                if character == "\r" and token[following : following + 1] == "\n":
                    following += 1
                value = ""
            elif character in simple:
                value = simple[character]
            elif character in "01234567":
                while (
                    following < min(cursor + 4, end) and token[following] in "01234567"
                ):
                    following += 1
                value = chr(int(token[cursor + 1 : following], 8))
            elif character in "xuUN":
                following = (
                    token.index("}", following) + 1
                    if character == "N"
                    else cursor + {"x": 4, "u": 6, "U": 10}[character]
                )
                value = _value('"' + token[cursor:following] + '"')
            else:
                value = token[cursor:following]
        else:
            stop = boundary.search(token, following, end)
            following = stop.start() if stop else end
            value = token[cursor:following]
            linear = True
        atoms.append(
            MappingAtom(
                Span(offset, offset + len(value)),
                HostSpan(module, Span(start + cursor, start + following)),
                linear,
            )
        )
        pieces.append(value)
        offset += len(value)
        cursor = following
    if "".join(pieces) != expected:
        raise ValueError("String decoding does not match Python")
    return expected, tuple(atoms)


def _tokens(source: str) -> tuple[tuple[int, Span], ...]:
    lines = _lines(source)
    normalized = source.replace("\r\n", "\n").replace("\r", "\n")

    def offset(position: tuple[int, int]) -> int:
        line, column = position
        start, end, following = lines[line - 1]
        return start + column if column <= end - start else following

    try:
        return tuple(
            (token.type, Span(offset(token.start), offset(token.end)))
            for token in tokenize.generate_tokens(io.StringIO(normalized).readline)
            if token.type
            not in (
                tokenize.ENDMARKER,
                tokenize.ENCODING,
                tokenize.INDENT,
                tokenize.DEDENT,
            )
        )
    except (tokenize.TokenError, IndentationError, IndexError):
        raise ValueError("Invalid Python snapshot") from None


def build_source_map(
    call: ResolvedCall | ResolvedParseCall, modules: tuple[ModuleSnapshot, ...]
) -> SourceMap:
    """Verify provenance and decode literal tokens without executing project code."""
    return _build_source_map(call, _snapshot_index(modules), _tokens)


def build_source_maps(
    calls: tuple[ResolvedCall | ResolvedParseCall, ...],
    modules: tuple[ModuleSnapshot, ...],
) -> tuple[SourceMap, ...]:
    """Build maps in order, sharing verified snapshot and token positions."""
    if not calls:
        return ()
    builder = SourceMapBuilder(modules)
    return tuple(builder.build(call) for call in calls)


class SourceMapBuilder:
    """Share snapshot lookup and one token stream within a synchronous producer."""

    def __init__(
        self, modules: tuple[ModuleSnapshot, ...], *, reuse_last: bool = False
    ) -> None:
        self._modules = tuple(modules)
        self._snapshots: dict[tuple[str, str], ModuleSnapshot] | None = None
        self._tokenize = lru_cache(maxsize=1)(_tokens)
        self._reuse_last = reuse_last
        self._last: tuple[ResolvedCall | ResolvedParseCall, SourceMap] | None = None

    def build(self, call: ResolvedCall | ResolvedParseCall) -> SourceMap:
        # Factory preflight and original-location validation use the same frozen call.
        if self._last is not None and self._last[0] is call:
            return self._last[1]
        if self._snapshots is None:
            self._snapshots = _snapshot_index(self._modules)
        mapping = _build_source_map(call, self._snapshots, self._tokenize)
        if self._reuse_last:
            self._last = call, mapping
        return mapping


def _snapshot_index(
    modules: tuple[ModuleSnapshot, ...],
) -> dict[tuple[str, str], ModuleSnapshot]:
    snapshots: dict[tuple[str, str], ModuleSnapshot] = {}
    uris: set[tuple[str, str]] = set()
    for snapshot in modules:
        key = (snapshot.project, snapshot.module)
        uri = (snapshot.project, snapshot.uri)
        if key in snapshots or uri in uris:
            raise ValueError("Duplicate module snapshot")
        snapshots[key] = snapshot
        uris.add(uri)
    return snapshots


def _build_source_map(
    call: ResolvedCall | ResolvedParseCall,
    snapshots: dict[tuple[str, str], ModuleSnapshot],
    tokenize_source: Callable[[str], tuple[tuple[int, Span], ...]],
) -> SourceMap:
    required = {
        call.module,
        *call.dependencies,
        *(item.module for item in call.contributions),
    }
    selected: dict[ModuleDependency, str] = {}
    for identity in sorted(
        required, key=lambda item: (item.project, item.module, item.uri, item.version)
    ):
        found = snapshots.get((identity.project, identity.module))
        if (
            found is None
            or found.uri != identity.uri
            or found.version != identity.version
        ):
            raise ValueError("Missing or stale module snapshot")
        selected[identity] = found.source
    _check(call.range, len(selected[call.module]))
    if isinstance(call, ResolvedCall) and call.source_format == "graphql":
        if (
            snapshots[(call.module.project, call.module.module)].source_format
            != "graphql"
        ):
            raise ValueError("Standalone definition requires a GraphQL snapshot")
        if call.contributions != (
            StringContribution(call.module, call.range, call.source),
        ):
            raise ValueError("A standalone definition must have one physical origin")
        source = selected[call.module]
        if source[call.range.start : call.range.end] != call.source:
            raise ValueError("Standalone definition differs from its snapshot")
        return SourceMap(
            call.source,
            (
                MappingAtom(
                    Span(0, len(call.source)), HostSpan(call.module, call.range), True
                ),
            ),
            tuple((identity, len(text)) for identity, text in selected.items()),
        )
    if not call.contributions:
        raise ValueError("Missing string contributions")
    tokens: dict[ModuleDependency, tuple[tuple[int, Span], ...]] = {}
    pieces: list[str] = []
    atoms: list[MappingAtom] = []
    offset = 0
    for contribution in call.contributions:
        source = selected[contribution.module]
        _check(contribution.range, len(source))
        if contribution.module not in tokens:
            tokens[contribution.module] = tokenize_source(source)
        contained = [
            (kind, span)
            for kind, span in tokens[contribution.module]
            if contribution.range.start <= span.start
            and span.end <= contribution.range.end
        ]
        literals = [span for kind, span in contained if kind == tokenize.STRING]
        if (
            not literals
            or literals[0].start != contribution.range.start
            or literals[-1].end != contribution.range.end
            or any(
                kind
                not in (
                    tokenize.STRING,
                    tokenize.COMMENT,
                    tokenize.NL,
                    tokenize.NEWLINE,
                )
                for kind, _ in contained
            )
        ):
            raise ValueError("Contribution is not a string literal expression")
        decoded: list[str] = []
        for span in literals:
            value, literal_atoms = _literal(
                source[span.start : span.end], span.start, contribution.module, offset
            )
            decoded.append(value)
            atoms.extend(literal_atoms)
            offset += len(value)
        value = "".join(decoded)
        if value != contribution.text:
            raise ValueError("Contribution text does not match the snapshot")
        pieces.append(value)
    if "".join(pieces) != call.source:
        raise ValueError("Decoded text does not match the resolved call")
    return SourceMap(
        call.source,
        tuple(atoms),
        tuple((identity, len(source)) for identity, source in selected.items()),
    )
