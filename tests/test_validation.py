"""Shared directive/fragment policy retains ordinary validation and AST origins."""

import unittest
from unittest.mock import patch

from graphql import FieldNode, Source, build_schema, parse

from graphql_desk.validation import validate_document


class ValidationTests(unittest.TestCase):
    def test_editor_checks_variables_in_the_operation_walk(self) -> None:
        schema = build_schema(
            "input Filter { ids: [ID!]! } "
            "type Query { find(filter: Filter, id: ID! = 1): String }"
        )
        document = parse(
            "query Q($id: ID, $ids: [ID!]!, $show: Boolean!) { "
            "result: find(id: $id, filter: {ids: $ids}) @include(if: $show) }"
        )
        with (
            patch("graphql_desk.validation.validate") as fallback,
            patch("graphql.validation.validation_context.visit") as second_walk,
        ):
            self.assertEqual(validate_document(schema, document, _editor=True), ())
        fallback.assert_not_called()
        second_walk.assert_not_called()

    def test_editor_matches_full_validation_for_operations_and_imported_uses(
        self,
    ) -> None:
        schema = build_schema("type Query { value(id: ID!): String }")
        for text, valid in (
            ("query A($x: ID!) { ...F } fragment F on Query { value(id: $x) }", True),
            ("query A($x: ID) { ...F } fragment F on Query { value(id: $x) }", False),
            ("query A($x: ID!) { value(id: $x) } query B { value(id: 1) }", True),
            ("query A($x: ID!) { value(id: $x) } query B { value(id: $x) }", False),
            ("query A($x: ID!) { value(id: 1) }", False),
            ("query A($x: ID) { value(id: $x) }", False),
            ("{ v: value(id: 1) v: value(id: 2) }", False),
            ("{ " + " ".join(f"bad{i}" for i in range(110)) + " }", False),
        ):
            with self.subTest(text=text):
                document = parse(text)
                expected = validate_document(schema, document)
                self.assertEqual(not expected, valid)
                self.assertEqual(
                    validate_document(schema, document, _editor=True), expected
                )

    def test_client_names_only_suppress_unknown_directive_errors(self) -> None:
        schema = build_schema("type Query { value: String }")
        source = Source("{ missing @client @local }", name="original.graphql")
        document = parse(source)
        errors = validate_document(schema, document, client_directives=("local",))
        self.assertEqual(len(errors), 1)
        self.assertIn("Cannot query field 'missing'", errors[0].message)
        nodes = errors[0].nodes
        assert nodes and isinstance(nodes[0], FieldNode) and nodes[0].loc is not None
        self.assertIs(nodes[0].loc.source, source)
        self.assertTrue(validate_document(schema, parse("{ value @unknown }")))
        for name in ("@local", "", "bad-name", "é"):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(ValueError, "GraphQL names"),
            ):
                validate_document(schema, document, client_directives=(name,))

    def test_schema_defined_client_directives_keep_argument_and_location_checks(
        self,
    ) -> None:
        schema = build_schema(
            "directive @client(flag: Boolean!) on FIELD type Query { value: String }"
        )
        self.assertFalse(
            validate_document(schema, parse("{ value @client(flag: true) }"))
        )
        self.assertIn(
            "@client(flag:)",
            validate_document(schema, parse("{ value @client }"))[0].message,
        )
        self.assertTrue(
            validate_document(schema, parse("query @client(flag: true) { value }"))
        )

    def test_unused_fragments_do_not_disable_variable_and_field_validation(
        self,
    ) -> None:
        schema = build_schema("type Query { value: String }")
        self.assertFalse(
            validate_document(schema, parse("fragment F on Query { value }"))
        )
        errors = validate_document(
            schema,
            parse("query Q($unused: Boolean) { value } fragment F on Query { value }"),
        )
        self.assertTrue(any("never used" in error.message for error in errors))
        self.assertFalse(
            any("Fragment 'F' is never used" in error.message for error in errors)
        )


if __name__ == "__main__":
    unittest.main()
