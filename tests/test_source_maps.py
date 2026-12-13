"""Exact literal origins, boundaries and protocol coordinate conversions."""

import gc
import unittest
import weakref
from dataclasses import replace
from unittest.mock import patch

from graphql_desk import source_maps
from graphql_desk.source import Span
from graphql_desk.source_graph import (
    ModuleDependency,
    ModuleSnapshot,
    ResolvedCall,
    StringContribution,
    resolve_parse_sources,
    resolve_project,
)
from graphql_desk.source_maps import (
    Position,
    SourceMap,
    SourceMapBuilder,
    build_source_map,
    build_source_maps,
    convert_offset,
    offset_to_position,
    position_to_offset,
)


def snapshot(name: str, source: str) -> ModuleSnapshot:
    return ModuleSnapshot("app", name, f"file:///{name}.py", 1, source)


def mapped(expression: str) -> tuple[SourceMap, ResolvedCall, ModuleSnapshot]:
    module = snapshot(
        "main", "from graphql_desk import gql\nq = gql(" + expression + ")\n"
    )
    result = resolve_project((module,))
    assert not result.diagnostics, result.diagnostics
    call = result.calls[0]
    return build_source_map(call, (module,)), call, module


class SourceMapTests(unittest.TestCase):
    def test_standalone_physical_mapping_checks_snapshot_content_and_version(
        self,
    ) -> None:
        source_prefix = "# 😀\r\n"
        text = "query Greeting { title }"
        module = ModuleSnapshot(
            "app",
            "graphql:greeting.graphql",
            "file:///greeting.graphql",
            1,
            source_prefix + text,
            source_format="graphql",
        )
        owner = ModuleDependency(
            module.project, module.module, module.uri, module.version
        )
        start = len(source_prefix)
        span = Span(start, start + len(text))
        call = ResolvedCall(
            owner,
            span,
            text,
            (StringContribution(owner, span, text),),
            (),
            source_format="graphql",
        )
        mapping = build_source_map(call, (module,))
        (origin,) = mapping.to_host(Span(6, 14))
        self.assertEqual(
            module.source[origin.range.start : origin.range.end], "Greeting"
        )
        self.assertEqual(mapping.to_decoded(owner, origin.range), (Span(6, 14),))
        with self.assertRaisesRegex(ValueError, "differs from its snapshot"):
            build_source_map(
                call, (replace(module, source=source_prefix + text.lower()),)
            )
        with self.assertRaisesRegex(ValueError, "stale"):
            build_source_map(call, (replace(module, version=2),))
        with self.assertRaisesRegex(ValueError, "one physical origin"):
            build_source_map(
                replace(
                    call,
                    contributions=(
                        replace(call.contributions[0], range=Span(0, len(text))),
                    ),
                ),
                (module,),
            )

    def test_producer_builder_reuses_tokens_but_rechecks_each_call(self) -> None:
        expected, call, module = mapped("'a\\n\\x62'")
        other = snapshot("other", "from graphql_desk import gql\nq=gql('other')")
        (other_call,) = resolve_project((other,)).calls
        references: list[weakref.ReferenceType[SourceMap]] = []
        with patch.object(
            source_maps, "_tokens", wraps=getattr(source_maps, "_tokens")
        ) as tokens:
            builder = SourceMapBuilder((module, other))
            for current in (call, call, other_call, other_call, call):
                mapping = builder.build(current)
                if current is call:
                    self.assertEqual(mapping, expected)
                references.append(weakref.ref(mapping))
            self.assertEqual(
                tokens.call_count, 3, "Only the last module's tokens are retained"
            )
            with self.assertRaisesRegex(ValueError, "stale"):
                builder.build(replace(call, module=replace(call.module, version=2)))
            with self.assertRaisesRegex(ValueError, "Contribution text"):
                builder.build(
                    replace(
                        call,
                        contributions=(replace(call.contributions[0], text="wrong"),),
                    )
                )
        del mapping
        gc.collect()
        self.assertTrue(all(reference() is None for reference in references))
        with self.assertRaisesRegex(ValueError, "Duplicate module"):
            SourceMapBuilder((module, replace(other, uri=module.uri))).build(call)

    def test_factory_reuses_only_the_last_identical_call_per_builder(self) -> None:
        _, call, module = mapped("'a\\n\\x62'")
        builder = SourceMapBuilder((module,), reuse_last=True)
        previous = builder.build(call)
        self.assertIs(builder.build(call), previous)
        self.assertIsNot(builder.build(replace(call)), previous)
        self.assertIsNot(builder.build(call), previous)
        with self.assertRaisesRegex(ValueError, "Decoded text"):
            builder.build(replace(call, source="other"))
        with self.assertRaisesRegex(ValueError, "stale"):
            SourceMapBuilder((replace(module, version=2),), reuse_last=True).build(call)

    def test_parser_facts_use_the_same_versioned_literal_map(self) -> None:
        module = snapshot(
            "main", "from graphql_desk import parse\nq=parse('a' + '\\x62')"
        )
        (call,) = resolve_parse_sources((module,)).calls
        mapping = build_source_map(call, (module,))
        self.assertEqual(mapping.text, "ab")
        (origin,) = mapping.to_host(Span(1, 2))
        self.assertEqual(module.source[origin.range.start : origin.range.end], r"\x62")
        with self.assertRaisesRegex(ValueError, "stale"):
            build_source_map(call, (replace(module, version=2),))

    def test_decoding_corpus(self) -> None:
        cases = (
            ('"abc"', "abc"),
            ("u'abc'", "abc"),
            ('r"a\\nb"', "a\\nb"),
            ('"\\a\\b\\f\\n\\r\\t\\v"', "\a\b\f\n\r\t\v"),
            ('"\\101\\x42\\u0043\\U0001f600\\N{LATIN CAPITAL LETTER D}"', "ABC😀D"),
            ('"\\q\\8"', "\\q\\8"),
            ('"a\\\nb"', "ab"),
            ('"a\\\r\nb"', "ab"),
            ('"""a\r\nb\rc\nd"""', "a\nb\nc\nd"),
            ('r"""a\r\nb"""', "a\nb"),
            ('R"""a\\\r\nb"""', "a\\\nb"),
            ("'''a\nb'''", "a\nb"),
            ('"\\000\\377\\777"', "\x00ÿǿ"),
            ('"a\\"b\\\\c"', 'a"b\\c'),
            ('r"a\\"b"', 'a\\"b'),
            ('"😀é"', "😀é"),
            ('""', ""),
        )
        for expression, expected in cases:
            with self.subTest(expression=expression):
                mapping, _, _ = mapped(expression)
                self.assertEqual(mapping.text, expected)
                self.assertTrue(mapping.atoms)

    def test_linear_runs_and_escape_atomicity(self) -> None:
        mapping, _, module = mapped('"abc\\nxyz"')
        first, escape, last = mapping.atoms
        self.assertTrue(first.linear)
        self.assertTrue(last.linear)
        self.assertFalse(escape.linear)
        self.assertEqual(
            mapping.to_host(Span(1, 2))[0].range,
            Span(first.host.range.start + 1, first.host.range.start + 2),
        )
        self.assertEqual(mapping.to_host(Span(3, 4)), (escape.host,))
        self.assertEqual(
            mapping.to_decoded(
                escape.host.module,
                Span(escape.host.range.start, escape.host.range.start + 1),
            ),
            (Span(3, 4),),
        )
        middle = escape.host.range.start + 1
        self.assertEqual(
            mapping.to_decoded(escape.host.module, Span(middle, middle)), ()
        )
        quote = module.source.index('"')
        self.assertEqual(
            mapping.to_decoded(first.host.module, Span(quote, quote + 1)), ()
        )
        large, _, _ = mapped(repr("a" * 10000))
        self.assertEqual(len(large.atoms), 1)

    def test_long_runs_stop_at_raw_and_escaped_boundaries(self) -> None:
        prefix = "🐍x" * 2048
        body = prefix + "\\n\r\n\\u0041" + prefix
        for flag, chunks in (
            ("", (prefix, "\\n", "\r\n", "\\u0041", prefix)),
            ("r", (prefix + "\\n", "\r\n", "\\u0041" + prefix)),
        ):
            with self.subTest(flag=flag):
                mapping, _, module = mapped(flag + '"""' + body + '"""')
                self.assertEqual(
                    tuple(
                        module.source[item.host.range.start : item.host.range.end]
                        for item in mapping.atoms
                    ),
                    chunks,
                )
                self.assertEqual(
                    [item.linear for item in mapping.atoms],
                    [True, *([False] * (len(chunks) - 2)), True],
                )

    def test_adjacent_tokens_and_comment_gaps(self) -> None:
        mapping, _, module = mapped('("ab" # gap\n "cd") + "ef"')
        self.assertEqual(mapping.text, "abcdef")
        self.assertEqual(len(mapping.atoms), 3)
        self.assertEqual(len(mapping.to_host(Span(2, 2))), 2)
        self.assertEqual(len(mapping.to_host(Span(0, 6))), 3)
        gap = module.source.index("# gap")
        self.assertEqual(
            mapping.to_decoded(mapping.atoms[0].host.module, Span(gap, gap + 5)), ()
        )

    def test_continuation_and_empty_boundaries(self) -> None:
        mapping, _, _ = mapped('"a\\\r\nb"')
        continuation = mapping.atoms[1]
        self.assertEqual(continuation.decoded, Span(1, 1))
        self.assertEqual(len(mapping.to_host(Span(1, 1))), 2)
        self.assertNotIn(continuation.host, mapping.to_host(Span(0, 2)))
        self.assertEqual(
            mapping.to_decoded(continuation.host.module, continuation.host.range),
            (Span(1, 1),),
        )
        empty, _, _ = mapped('""')
        self.assertEqual(empty.to_host(Span(0, 0)), (empty.atoms[0].host,))

    def test_crlf_and_unknown_escapes_have_no_interior_boundary(self) -> None:
        for expression in ('"""a\r\nb"""', '"a\\qb"'):
            with self.subTest(expression=expression):
                mapping, _, _ = mapped(expression)
                atom = mapping.atoms[1]
                self.assertFalse(atom.linear)
                middle = atom.host.range.start + 1
                self.assertEqual(
                    mapping.to_decoded(atom.host.module, Span(middle, middle)), ()
                )
                self.assertEqual(
                    mapping.to_decoded(atom.host.module, Span(middle, middle + 1)),
                    (atom.decoded,),
                )

    def test_no_final_newline_and_cr_only_host(self) -> None:
        for newline in ("\n", "\r", "\r\n"):
            module = snapshot(
                "main", "from graphql_desk import gql" + newline + "q=gql('😀')"
            )
            result = resolve_project((module,))
            self.assertFalse(result.diagnostics)
            mapping = build_source_map(result.calls[0], (module,))
            start = module.source.index("😀")
            self.assertEqual(mapping.atoms[0].host.range, Span(start, start + 1))

    def test_imports_repeated_origins_and_dependencies(self) -> None:
        constant = snapshot(
            "constants", 'TEXT = "ab"\nraise RuntimeError("never execute")\n'
        )
        bridge = snapshot("bridge", "from constants import TEXT\n")
        main = snapshot(
            "main",
            "from graphql_desk import gql\nfrom bridge import TEXT\n"
            "q=gql(TEXT + TEXT + 'c')\n",
        )
        modules = (main, bridge, constant)
        result = resolve_project(modules)
        self.assertFalse(result.diagnostics)
        call = result.calls[0]
        mapping = build_source_map(call, modules)
        self.assertEqual(mapping.text, "ababc")
        atom = mapping.atoms[0]
        self.assertEqual(
            mapping.to_decoded(atom.host.module, atom.host.range),
            (Span(0, 2), Span(2, 4)),
        )
        self.assertEqual(len(mapping.to_host(Span(0, 5))), 2)
        with self.assertRaisesRegex(ValueError, "stale"):
            build_source_map(call, (main, replace(bridge, version=2), constant))

    def test_snapshot_and_text_verification(self) -> None:
        mapping, call, module = mapped('"abc"')
        bad_modules = (
            (),
            (replace(module, version=2),),
            (replace(module, uri="other"),),
            (replace(module, project="other"),),
            (module, module),
            (replace(module, source=module.source.replace("abc", "xyz")),),
        )
        for modules in bad_modules:
            with self.subTest(modules=modules), self.assertRaises(ValueError):
                build_source_map(call, modules)
        for bad in (
            replace(call, source="wrong"),
            replace(call, contributions=()),
            replace(call, range=Span(-1, 2)),
            replace(
                call, contributions=(replace(call.contributions[0], text="wrong"),)
            ),
        ):
            with self.assertRaises(ValueError):
                build_source_map(bad, (module,))
        with self.assertRaises(ValueError):
            mapping.to_host(Span(0, 4))
        with self.assertRaises(ValueError):
            mapping.to_decoded(replace(call.module, version=2), Span(0, 0))

    def test_batch_matches_single_maps_and_checks_every_call(self) -> None:
        first, first_call, first_module = mapped("'a'")
        second_module = snapshot("second", "from graphql_desk import gql\nq=gql('b')")
        (second_call,) = resolve_project((second_module,)).calls
        calls = (second_call, first_call, second_call)
        modules = (first_module, second_module)
        second = build_source_map(second_call, modules)
        with patch.object(
            source_maps, "_tokens", wraps=getattr(source_maps, "_tokens")
        ) as tokenize_source:
            self.assertEqual(build_source_maps(calls, modules), (second, first, second))
        self.assertEqual(
            [invocation.args for invocation in tokenize_source.call_args_list],
            [(second_module.source,), (first_module.source,), (second_module.source,)],
        )
        with self.assertRaisesRegex(ValueError, "stale"):
            build_source_maps(calls, (replace(first_module, version=2), second_module))
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            build_source_maps(
                calls, (*modules, replace(second_module, module="same_uri"))
            )

    def test_batch_reuses_tokens_without_skipping_literal_range_checks(self) -> None:
        module = snapshot(
            "main",
            "from graphql_desk import gql\r\n"
            "first = gql('''# \U0001f40d\r\n{ user { id } }''')\r\n"
            "second = gql('''# \U0001f600\r\n{ user { name } }''')\r\n",
        )
        modules = (module,)
        calls = resolve_project(modules).calls
        self.assertEqual(len(calls), 2)
        with patch.object(
            source_maps, "_tokens", wraps=getattr(source_maps, "_tokens")
        ) as tokenize_source:
            batched = build_source_maps(calls, modules)
        tokenize_source.assert_called_once_with(module.source)
        self.assertEqual(
            batched, tuple(build_source_map(call, modules) for call in calls)
        )

        for mapping, char in zip(batched, ("\U0001f40d", "\U0001f600"), strict=True):
            offset = mapping.text.index(char)
            (origin,) = mapping.to_host(Span(offset, offset + 1))
            self.assertEqual(module.source[origin.range.start : origin.range.end], char)
            (newline,) = mapping.to_host(Span(offset + 1, offset + 2))
            self.assertEqual(
                module.source[newline.range.start : newline.range.end], "\r\n"
            )
            self.assertEqual(
                convert_offset(module.source, origin.range.end)
                - convert_offset(module.source, origin.range.start),
                2,
            )

        first, second = calls
        (contribution,) = second.contributions
        malformed = replace(
            second,
            contributions=(
                replace(
                    contribution,
                    range=Span(contribution.range.start + 1, contribution.range.end),
                ),
            ),
        )
        with self.assertRaisesRegex(ValueError, "not a string literal"):
            build_source_maps((first, malformed), modules)

    def test_coordinate_encodings(self) -> None:
        text = "a😀é"
        self.assertEqual(convert_offset(text, 2, to_encoding="utf-8"), 5)
        self.assertEqual(convert_offset(text, 2), 3)
        self.assertEqual(
            convert_offset(text, 5, from_encoding="utf-8", to_encoding="codepoint"), 2
        )
        for offset in (2, 3, 4):
            with self.assertRaises(ValueError):
                convert_offset(text, offset, from_encoding="utf-8")
        with self.assertRaises(ValueError):
            convert_offset(text, 2, from_encoding="utf-16")
        for offset in (-1, 4):
            with self.assertRaises(ValueError):
                convert_offset(text, offset)
        with self.assertRaises(ValueError):
            convert_offset("\ud800", 1, to_encoding="utf-8")

    def test_codepoint_prefixes_count_exact_utf16_units(self) -> None:
        for text, expected in (
            ("", (0,)),
            ("ab\r\n", (0, 1, 2, 3, 4)),
            ("Aé😀\ud800B\udc00Z", (0, 1, 2, 4, 5, 6, 7, 8)),
        ):
            self.assertEqual(
                tuple(convert_offset(text, offset) for offset in range(len(text) + 1)),
                expected,
            )
            with self.assertRaisesRegex(ValueError, "^Negative offset$"):
                convert_offset(text, -1)
            with self.assertRaisesRegex(ValueError, "^Offset is outside the text$"):
                convert_offset(text, len(text) + 1)

    def test_physical_lines_and_roundtrips(self) -> None:
        text = "a😀\r\nb\rc\nd\u2028z\n"
        for offset in range(len(text) + 1):
            if offset and text[offset - 1 : offset + 1] == "\r\n":
                with self.assertRaises(ValueError):
                    offset_to_position(text, offset)
                continue
            for encoding in ("codepoint", "utf-8", "utf-16"):
                position = offset_to_position(text, offset, encoding=encoding)
                self.assertEqual(
                    position_to_offset(text, position, encoding=encoding), offset
                )
        self.assertEqual(offset_to_position(text, len(text)), Position(4, 0))
        for position in (
            Position(-1, 0),
            Position(9, 0),
            Position(0, -1),
            Position(0, 2),
        ):
            with self.assertRaises(ValueError):
                position_to_offset(text, position)


if __name__ == "__main__":
    unittest.main()
