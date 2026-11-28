"""Replay the published gql.tada runtime observations with the Python SDK."""

import json
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import cast

from graphql import print_ast

import graphql_desk as desk
from graphql_desk import testing

FIXTURE = Path(__file__).parent / "fixtures" / "upstream_runtime"


class UpstreamRuntimeConformanceTests(unittest.TestCase):
    def test_published_runtime_behavior_and_python_selection_contract(self) -> None:
        input_data = json.loads((FIXTURE / "input.json").read_text(encoding="utf-8"))
        reference = json.loads((FIXTURE / "reference.json").read_text(encoding="utf-8"))
        source = input_data["source"]
        parsed = desk.parse(source)
        base = desk.graphql(input_data["base"])
        card = desk.graphql(input_data["card"], [base])
        fragments = [card, base, card]
        with self.assertRaisesRegex(ValueError, "require an explicit selection"):
            desk.graphql(source, fragments)
        document = desk.graphql(source, fragments, operation=input_data["operation"])
        alternate = desk.graphql(
            source, fragments, operation=input_data["alternateOperation"]
        )
        bound = desk.init_graphql(input_data["schema"])
        bound_document = bound(source, fragments, operation=input_data["operation"])
        retained = desk.graphql.persisted(input_data["persistedId"], document)
        omitted = desk.persisted_id(input_data["persistedId"])
        value = input_data["payload"]
        sequence = [value, None]
        # This replay exercises runtime identity with untyped documents.
        read_fragment = cast(Callable[[object, object], object], desk.read_fragment)
        unsafe_read_result = cast(
            Callable[[object, object], object], testing.unsafe_read_result
        )

        observed = {
            "parsedBase": print_ast(desk.parse(input_data["base"])),
            "parsedOperation": print_ast(parsed),
            "location": [parsed.loc.start, parsed.loc.end] if parsed.loc else None,
            "composedOperation": print_ast(document.ast),
            "boundAstMatches": print_ast(bound_document.ast) == print_ast(document.ast),
            "retained": {
                "id": retained.persisted_id,
                "astMatches": print_ast(retained.ast) == print_ast(document.ast),
            },
            "omittedId": omitted.persisted_id,
            "identity": {
                "readFragment": read_fragment(card, value) is value,
                "readFragmentList": read_fragment(card, sequence) is sequence,
                "maskFragments": desk.mask_fragments([card], sequence) is sequence,
                "testingMaskFragments": testing.mask_fragments([card], sequence)
                is sequence,
                "readResult": testing.read_result(document, value, [card]) is value,
                "unsafeReadResult": unsafe_read_result(document, value) is value,
                "scalar": bound.scalar("Custom", value) is value,
                "nullableScalar": bound.scalar("Custom", None) is None,
            },
        }
        self.assertEqual(observed, reference["shared"])
        self.assertEqual(document.operation_name, input_data["operation"])
        self.assertEqual(alternate.operation_name, input_data["alternateOperation"])
        self.assertEqual(print_ast(alternate.ast), print_ast(document.ast))
        self.assertEqual(bound_document.schema_name, input_data["schema"])
        self.assertIs(retained.ast, document.ast)
        self.assertIs(testing.mask_fragments, desk.mask_fragments)
        self.assertEqual(reference["published"]["omittedDefinitions"], [])
        self.assertIsInstance(omitted, desk.PersistedDocument)
        self.assertFalse(hasattr(omitted, "ast"))

    def test_published_runtime_exports_have_python_counterparts(self) -> None:
        published = json.loads(
            (FIXTURE / "reference.json").read_text(encoding="utf-8")
        )["published"]
        root_exports = {
            "graphql": "graphql",
            "initGraphQLTada": "init_graphql",
            "maskFragments": "mask_fragments",
            "parse": "parse",
            "readFragment": "read_fragment",
            "unsafe_readResult": "unsafe_read_result",
        }
        self.assertEqual(sorted(root_exports), published["rootExports"])
        self.assertTrue(set(root_exports.values()) <= set(desk.__all__))
        testing_exports = {
            "maskFragments": "mask_fragments",
            "readResult": "read_result",
            "unsafe_readResult": "unsafe_read_result",
        }
        self.assertEqual(sorted(testing_exports), published["testingExports"])
        for name in testing_exports.values():
            self.assertTrue(callable(getattr(testing, name)))
        self.assertNotIn("read_result", desk.__all__)
