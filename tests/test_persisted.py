"""Pinned byte contracts for editor IDs and persisted manifests."""

import unittest

from graphql import parse

from graphql_desk.persisted import (
    editor_hash_input,
    editor_sha256_id,
    manifest_document_bytes,
)


class PersistedBytesTests(unittest.TestCase):
    def test_pinned_printers_use_compact_input_objects(self) -> None:
        # Observed from graphql.web 1.3.2 (both source locks) and 1.3.4.
        for authored, printed, sha256 in (
            (
                '{ids:["1","2"],node:{name:"x"}}',
                '{ids: ["1", "2"], node: {name: "x"}}',
                "457a2e81790544b24adc1a18bfae40743b52f7ef500f6a17033409bb707ea3c8",
            ),
            (
                "{}",
                "{}",
                "7b23e348b9576ee9322d9437757e8292afa8f0872c84d66e1e47136604052185",
            ),
        ):
            with self.subTest(authored=authored):
                source = (
                    f"query Q($filter: Filter = {authored}) "
                    "{ user(filter:$filter) { id } }"
                )
                expected = (
                    f"query Q($filter: Filter = {printed}) {{\n"
                    "  user(filter: $filter) {\n    id\n  }\n}"
                )
                self.assertEqual(editor_hash_input(source), expected)
                self.assertEqual(editor_sha256_id(source), f"sha256:{sha256}")
                self.assertEqual(manifest_document_bytes(source), expected)
                self.assertEqual(
                    manifest_document_bytes(source, normalize=False), source
                )
                self.assertEqual(
                    parse(expected, no_location=True), parse(source, no_location=True)
                )

    def test_pinned_printers_keep_wide_variable_default_objects_compact(self) -> None:
        first, second = "x" * 60, "y" * 30
        source = (
            f'query Q($f: Filter = {{key:"{first}",two:"{second}"}}) '
            "{ user(filter:$f) { id } }"
        )
        expected = (
            f'query Q($f: Filter = {{key: "{first}", two: "{second}"}}) {{\n'
            "  user(filter: $f) {\n    id\n  }\n}"
        )
        self.assertEqual(editor_hash_input(source), expected)
        self.assertEqual(manifest_document_bytes(source), expected)
        self.assertEqual(
            parse(expected, no_location=True), parse(source, no_location=True)
        )

    def test_pinned_printers_keep_nested_wide_lists_compact(self) -> None:
        first, second = "x" * 65, "y" * 25
        source = (
            f'query Q($f: Filter = {{numbers:["{first}","{second}"]}}) {{ x(f: $f) }}'
        )
        expected = (
            f'query Q($f: Filter = {{numbers: ["{first}", "{second}"]}}) {{\n'
            "  x(f: $f)\n}"
        )
        self.assertEqual(editor_hash_input(source), expected)
        self.assertEqual(manifest_document_bytes(source), expected)
        self.assertEqual(
            editor_sha256_id(source),
            "sha256:168c4746f9fe9d387a2ed065688f604a9cbf0facb441e233d234e0abfa1e399a",
        )
        self.assertEqual(
            parse(expected, no_location=True), parse(source, no_location=True)
        )

    def test_pinned_printers_wrap_field_arguments_by_utf16_width(self) -> None:
        # graphql.web 1.3.2 and 1.3.4 wrap above 80 units. The alias counts.
        for label, wrapped, sha256 in (
            (
                "x" * 50 + "é",
                False,
                "1ad80599c0f7de2a5d3d7b117cb7d85dc998627a6b5b27088de54506cb73475d",
            ),
            (
                "x" * 49 + "😀",
                False,
                "fc06446e04d05ea9dc57c9acd48a2706718b98aab48d3b08ea465712387343fb",
            ),
            (
                "x" * 50 + "😀",
                True,
                "7726ed1f0e68b6c9c28391dd9e7bf5dc13b6707ee7fd1fad86a530adc216cecb",
            ),
        ):
            with self.subTest(label=label):
                source = (
                    f'query Q {{ alias: user(label: "{label}", id: 1) '
                    "@include(if: true) { id } }"
                )
                arguments = (
                    f'(\n    label: "{label}"\n    id: 1\n  )'
                    if wrapped
                    else f'(label: "{label}", id: 1)'
                )
                expected = (
                    f"query Q {{\n  alias: user{arguments} "
                    "@include(if: true) {\n    id\n  }\n}"
                )
                self.assertEqual(editor_hash_input(source), expected)
                self.assertEqual(editor_sha256_id(source), f"sha256:{sha256}")
                self.assertEqual(manifest_document_bytes(source), expected)
                self.assertEqual(
                    parse(expected, no_location=True), parse(source, no_location=True)
                )

    def test_pinned_string_spelling_counts_literal_unicode_at_wrap_boundary(
        self,
    ) -> None:
        padding = "x" * 50
        source = f'query Q {{ alias: user(label: "{padding}\\u0085", id: 1) {{ id }} }}'
        expected = (
            f'query Q {{\n  alias: user(label: "{padding}\u0085", id: 1) {{\n'
            "    id\n  }\n}"
        )
        self.assertEqual(editor_hash_input(source), expected)
        self.assertEqual(manifest_document_bytes(source), expected)
        self.assertEqual(
            editor_sha256_id(source),
            "sha256:c6b478afc103f3f203d56d44a9f62ba1f8c39f2dabe0c56534c5c6a9cfab6ce2",
        )
        self.assertEqual(
            parse(expected, no_location=True), parse(source, no_location=True)
        )

    def test_block_string_normalization_preserves_parsed_content(self) -> None:
        source = 'query Q { user(label: """first\n second\n third""") { id } }'
        authored = parse(source, no_location=True)
        for output in (editor_hash_input(source), manifest_document_bytes(source)):
            self.assertIn("first\n", output)
            self.assertEqual(parse(output, no_location=True), authored)

    def test_disabled_normalization_keeps_authored_object_spelling_only_in_base(
        self,
    ) -> None:
        source = '# keep comment\nquery Q{user(filter:{ name:"base" }){...F}}'
        fragment = (
            'fragment F on User @_unmask { friends(filter:{ name:"nested" }){id} }'
        )
        printed_fragment = (
            "fragment F on User {\n"
            '  friends(filter: {name: "nested"}) {\n'
            "    id\n  }\n}"
        )
        self.assertEqual(
            manifest_document_bytes(source, [fragment], normalize=False),
            f"{source}\n\n{printed_fragment}",
        )
        self.assertTrue(
            editor_hash_input(source, [fragment]).endswith(f"\n\n{printed_fragment}")
        )

    def test_nested_upstream_editor_hash_fixture(self) -> None:
        source = """query GetPokemonNested {
  pokemon(id: "x") {
    ...PokemonAttacks
  }
}"""
        fragment = """fragment PokemonAttacks on Pokemon {
  attacks {
    fast {
      name
      damage
    }
  }
}"""
        expected = """query GetPokemonNested {
  pokemon(id: "x") {
    ...PokemonAttacks
  }
}

fragment PokemonAttacks on Pokemon {
  attacks {
    fast {
      name
      damage
    }
  }
}"""
        self.assertEqual(editor_hash_input(source, [fragment]), expected)
        self.assertEqual(
            editor_sha256_id(source, [fragment]),
            "sha256:2cb43b8f11334b38ac959dd27b697b6a66d9cf0891929f138b2148c6c7ff33ca",
        )

    def test_transitive_fragments_keep_resolver_order(self) -> None:
        source = "query Q { user { ...A ...B } }"
        fragments = [
            "fragment A on User { ...C }",
            "fragment C on User { id }",
            "fragment B on User { name }",
        ]
        combined = editor_hash_input(source, fragments)
        self.assertLess(combined.index("fragment A"), combined.index("fragment C"))
        self.assertLess(combined.index("fragment C"), combined.index("fragment B"))
        self.assertEqual(
            editor_sha256_id(source, fragments),
            "sha256:1310523da0d22b208997c4a20644e733e32b91dbd3586a78766d1c38a4a99cd9",
        )

    def test_editor_and_manifest_keep_upstream_unmask_difference(self) -> None:
        inline = "fragment F on User @_unmask { name }"
        query = "query Q { user { ...F } } " + inline
        external = "fragment F on User @_unmask { name }"
        self.assertIn("@_unmask", editor_hash_input(query))
        self.assertNotIn("@_unmask", manifest_document_bytes(query))
        base = "query Q { user { ...F } }"
        self.assertNotIn("@_unmask", editor_hash_input(base, [external]))
        self.assertNotIn("@_unmask", manifest_document_bytes(base, [external]))

    def test_manifest_modes_and_deduplicated_external_fragments(self) -> None:
        source = "# keep comment\nquery Q{user{...F}}"
        external = "fragment F on User { id }"
        self.assertEqual(
            manifest_document_bytes(source, [external, "fragment F on User { id }"]),
            "query Q {\n  user {\n    ...F\n  }\n}\n\nfragment F on User {\n  id\n}",
        )
        self.assertEqual(
            manifest_document_bytes(source, [external], normalize=False),
            source + "\n\nfragment F on User {\n  id\n}",
        )

    def test_conflicts_and_non_fragment_dependencies_fail(self) -> None:
        with self.assertRaisesRegex(ValueError, "Conflicting fragment"):
            editor_hash_input(
                "query Q { user { ...F } }",
                ["fragment F on User { id }", "fragment F on User { name }"],
            )
        with self.assertRaisesRegex(ValueError, "must be fragments"):
            manifest_document_bytes("query Q { user { id } }", ["query Other { id }"])


if __name__ == "__main__":
    unittest.main()
