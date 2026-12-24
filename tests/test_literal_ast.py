"""Literal AST annotations retain the real parser's shapes and consumers."""

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from dataclasses import fields, replace
from pathlib import Path
from unittest.mock import patch

from graphql import (
    FieldNode,
    FragmentDefinitionNode,
    ListValueNode,
    OperationDefinitionNode,
    parse,
    print_ast,
)

from graphql_desk import gql
from graphql_desk.literal_ast import (
    EditorAstRecord,
    EditorAstStubs,
    render_document_ast_types,
    render_literal_ast_types,
)

_SOURCE = """query Read(
  $v:[Int!]=[1,2] @var(flag:{nested:[true,null]})
  $obj:Input={a:[1,true,null,BLUE,1.5,"s",{nested:[2]}]}
)
@tag(x:{a:true,b:null,c:BLUE,d:1.5,e:"hello"}) {
  alias:user(id:$v) { name ... on User { id } ...F }
}
fragment F on User { label }
"""


class LiteralAstTests(unittest.TestCase):
    def test_dense_editor_ast_modules_remain_analyzable(self) -> None:
        stubs = EditorAstStubs(1024 * 1024)
        roots: dict[int, tuple[str, str]] = {}
        for number in range(2100):
            name = f"Q{number}"
            module, symbol = stubs.add(number, parse(f"query {name} {{ field }}"))
            roots[module] = symbol, name
        modules = stubs.finish()
        self.assertGreater(len(modules), 1)
        largest = max(modules, key=lambda module: len(modules[module]))
        symbol, name = roots[largest]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "generated"
            package.mkdir()
            (package / "__init__.py").touch()
            for number, text in modules.items():
                (package / f"d{number}_ast.pyi").write_text(text, encoding="utf-8")
                (package / f"d{number}_ast.py").touch()
            (root / "consumer.py").write_text(
                "from typing import Literal, cast\n"
                "from typing_extensions import assert_type\n"
                f"from generated.d{largest}_ast import {symbol}\n"
                f"value = cast({symbol}, None)\n"
                f"assert_type(value.definitions[0].name.value, Literal[{name!r}])\n",
                encoding="utf-8",
            )
            (root / "pyrightconfig.json").write_text(
                '{"include":["."],"typeCheckingMode":"strict","pythonVersion":"3.10"}',
                encoding="utf-8",
            )
            self.checkers(root, success=True)

    def test_packed_duplicate_documents_keep_distinct_roots_and_location_types(
        self,
    ) -> None:
        stubs = EditorAstStubs(1024 * 1024)
        located = parse("{ field }")
        refs = [
            stubs.add(0, located),
            stubs.add(1, located),
            stubs.add(2, parse("{ field }", no_location=True)),
        ]
        self.assertEqual([module for module, _ in refs], [0, 0, 0])
        self.assertEqual(len(set(refs)), 3)
        text = stubs.finish()[0]
        for _, name in refs:
            self.assertIn(f"class {name}(A.DocumentNode):", text)
        self.assertEqual(text.count("(A.DocumentNode):"), 3)
        self.assertEqual(text.count("(A.FieldNode):"), 2)
        self.assertIn("loc:A.Location", text)
        self.assertIn("loc:None", text)

    def test_editor_name_sharing_keeps_mixed_location_views_distinct(self) -> None:
        document = parse("{ x x }")
        extra = parse("fragment F on Query { x }", no_location=True)
        stubs = EditorAstStubs(1024 * 1024)
        stubs.add(
            0, replace(document, definitions=document.definitions + extra.definitions)
        )
        self.assertEqual(stubs.finish()[0].count("value:L['x']"), 2)

    def test_editor_ast_module_byte_boundary_and_rollover(self) -> None:
        docs = [
            parse(f'query {name} {{ field(label: "café 😀") }}')
            for name in ("A", "B", "C")
        ]

        def render(limit: int) -> tuple[list[tuple[int, str]], dict[int, str]]:
            stubs = EditorAstStubs(limit)
            refs = [stubs.add(number, document) for number, document in enumerate(docs)]
            return refs, stubs.finish()

        refs, complete = render(1024 * 1024)
        self.assertEqual([module for module, _ in refs], [0, 0, 0])
        symbols = [symbol for _, symbol in refs]
        self.assertEqual(complete[0].count("(A.FieldNode):"), 1)
        limit = len(complete[0].encode())
        self.assertEqual(render(limit), (refs, complete))
        refs, split = render(limit - 1)
        self.assertEqual(refs, list(zip((0, 0, 2), symbols, strict=True)))
        self.assertNotIn(f"class {symbols[2]}(", split[0])
        self.assertIn(f"class {symbols[2]}(", split[2])
        self.assertIn("from .d0_ast import ", split[2])
        self.assertNotIn("(A.FieldNode):", split[2])
        self.assertTrue(all(len(text.encode()) < limit for text in split.values()))
        refs, singletons = render(1)
        for number, symbol in enumerate(symbols):
            self.assertEqual(refs[number], (number, symbol))
            self.assertIn(f"class {symbol}(A.DocumentNode):", singletons[number])
            self.assertNotIn("from .d", singletons[number])
            self.assertIn("café 😀", singletons[number])

    def test_editor_imports_share_one_line_and_respect_the_exact_byte_limit(
        self,
    ) -> None:
        def pack(limit: int) -> dict[int, str]:
            stubs = EditorAstStubs(limit)
            for number, query in enumerate(("{x y z a}", "{x y m}", "{y z n}")):
                stubs.add(number, parse(query))
            return stubs.finish()

        modules = pack(2000)
        self.assertEqual(list(modules), [0, 1])
        imports = [
            node
            for node in ast.parse(modules[1]).body
            if isinstance(node, ast.ImportFrom) and node.level == 1
        ]
        self.assertEqual(len(imports), 1)
        self.assertEqual(imports[0].module, "d0_ast")
        self.assertEqual(len({alias.name for alias in imports[0].names}), 3)
        limit = len(modules[1].encode())
        self.assertEqual(pack(limit), modules)
        self.assertEqual(list(pack(limit - 1)), [0, 1, 2])

    def test_shared_fragments_keep_symbols_and_imports_anywhere(self) -> None:
        shared = gql("fragment Shared on User { avatar { url } }")
        tail = gql("fragment Tail on User { id }")
        first = gql("fragment First on User { ...Shared ...Tail }", (shared, tail))
        second = gql("query Read { user { ...First } }", (first,))
        # A known fragment can also precede a new definition.
        new = gql("fragment New on User { name }")
        mixed = gql("{ user { ...Shared ...New ...Tail } }", (shared, new, tail))
        initial = EditorAstStubs(65536)
        initial.add(0, first.ast)
        limit = len(initial.finish()[0].encode())
        stubs = EditorAstStubs(limit)
        self.assertEqual(stubs.add(0, first.ast)[0], 0)
        with patch("graphql_desk.literal_ast.fields", wraps=fields) as visited:
            self.assertEqual(stubs.add(1, second.ast)[0], 1)
        self.assertFalse(
            any(
                isinstance(c.args[0], FragmentDefinitionNode)
                for c in visited.call_args_list
            )
        )
        self.assertTrue(stubs.add(2, mixed.ast)[1].startswith("D2_"))
        fresh = EditorAstStubs(limit)
        for number, document in enumerate((first, second, mixed)):
            fresh.add(number, parse(print_ast(document.ast)))
        self.assertEqual(stubs.finish(), fresh.finish())

    def test_editor_symbols_never_rebind_to_other_projections_on_reorder(self) -> None:
        def symbols(query: str, limit: int) -> tuple[str, dict[str, str]]:
            stubs = EditorAstStubs(limit)
            _, root = stubs.add(0, parse(query))
            tree = ast.parse(stubs.finish()[0])
            return root, {
                node.name: ast.dump(node)
                for node in tree.body
                if isinstance(node, ast.ClassDef)
            }

        for limit in (1, 65536):
            with self.subTest(limit=limit):
                old, before = symbols("{ old common }", limit)
                new, after = symbols("{ common now }", limit)
                self.assertIn(old, before)
                self.assertIn(new, after)
                self.assertNotIn(old, after)
                self.assertNotIn(new, before)
                shared = before.keys() & after.keys()
                self.assertTrue(shared)
                for name in shared:
                    self.assertEqual(before[name], after[name])
                self.assertEqual(
                    symbols("{old # comment\n common}", limit), (old, before)
                )

    def test_editor_projection_collisions_fail_closed(self) -> None:
        stubs = EditorAstStubs(65536)
        with patch("graphql_desk.literal_ast.symbol_key", return_value="collision"):
            with self.assertRaisesRegex(ValueError, "symbol collision"):
                stubs.add(0, parse("{ field }"))
        self.assertEqual(stubs.finish(), {})

    def test_ast_replay_can_move_a_shared_dependency_to_an_earlier_owner(self) -> None:
        prior = EditorAstStubs(65536)
        records: list[EditorAstRecord] = []
        for i, query in enumerate(("{ old }", "{ shared }", "{ shared other }")):
            prior.add(i, parse(query))
            assert prior.last_record is not None
            records.append(prior.last_record)
        warm = EditorAstStubs(65536)
        warm.reuse_from(records)
        warm.add(0, parse("{ shared }"))
        warm.add(1, parse("{ now }"))
        self.assertIsNotNone(warm.replay(2, records[2]))
        cold = EditorAstStubs(65536)
        for i, query in enumerate(("{ shared }", "{ now }", "{ shared other }")):
            cold.add(i, parse(query))
        self.assertEqual(warm.finish(), cold.finish())

    def test_previous_symbol_must_keep_its_exact_declaration(self) -> None:
        prior = EditorAstStubs(65536)
        prior.add(0, parse("{ old }"))
        record = prior.last_record
        assert record is not None
        warm = EditorAstStubs(65536)
        warm.reuse_from((replace(record, root="different"),))
        with self.assertRaisesRegex(ValueError, "collision with prior generation"):
            warm.add(0, parse("{ old }"))
        self.assertEqual(warm.finish(), {})

    def test_ast_replay_checks_each_symbol_and_current_module_ownership(self) -> None:
        for before, after, consumer, reusable in (
            # Only the sibling changed. The field still has the same owner.
            ("{ old common }", "{ now common }", "{ common }", True),
            # The former dependency is no longer available.
            ("{ old }", "{ now }", "{ old }", False),
            # A formerly local projection is now supplied by the earlier row.
            ("{ old }", "{ now }", "{ now }", False),
        ):
            with self.subTest(before=before, consumer=consumer):
                prior = EditorAstStubs(65536)
                prior.add(0, parse(before))
                first = prior.last_record
                prior.add(1, parse(consumer))
                second = prior.last_record
                assert first is not None and second is not None
                changed = parse(after)
                initial = EditorAstStubs(65536)
                initial.add(0, changed)
                limit = len(initial.finish()[0].encode())
                cold = EditorAstStubs(limit)
                warm = EditorAstStubs(limit)
                warm.reuse_from((first, second))
                self.assertEqual(warm.add(0, changed), cold.add(0, changed))
                hit = warm.replay(1, second)
                self.assertEqual(hit is not None, reusable)
                if hit is None:
                    self.assertIsNone(warm.last_record)
                    hit = warm.add(1, parse(consumer))
                self.assertEqual(hit, cold.add(1, parse(consumer)))
                self.assertEqual(warm.finish(), cold.finish())
                if reusable:
                    self.assertIn("from .d0_ast import", warm.finish()[1])

    def test_ast_replay_rejects_moved_and_oversized_records(self) -> None:
        document = parse("{ field }")
        prior = EditorAstStubs(65536)
        prior.add(0, document)
        record = prior.last_record
        assert record is not None
        self.assertIsNone(prior.replay(1, record))
        stubs = EditorAstStubs(1)
        self.assertIsNone(stubs.replay(0, record))
        stubs.reuse_from((record,))
        self.assertEqual(stubs.add(0, document), (0, record.symbol))
        self.assertIsNone(stubs.last_record)
        self.assertEqual(stubs.finish(), prior.finish())

    def test_identical_private_node_projections_share_declarations(self) -> None:
        document = parse("{ left { id name } right { id name } }")
        original = document.definitions
        output = render_document_ast_types(document, name="Exact")
        self.assertEqual(output.count("(_ast.FieldNode):"), 4)
        self.assertEqual(output.count("(_ast.SelectionSetNode):"), 2)
        self.assertEqual(output.count("(_ast.NameNode):"), 4)
        self.assertEqual(output.count("class ExactDocument("), 1)
        self.assertIs(document.definitions, original)

    def test_oversized_document_does_not_supply_symbols_to_later_stubs(self) -> None:
        shared = parse("{ shared }")
        fragment = gql("fragment Extra on Query { extra0 }")
        oversized = gql(
            "{ shared ...Extra " + " ".join(f"extra{i}" for i in range(25)) + " }",
            (fragment,),
        ).ast
        limit = len(render_document_ast_types(fragment.ast, name="Exact").encode())
        stubs = EditorAstStubs(limit)
        self.assertEqual(stubs.add(0, shared)[0], 0)
        self.assertEqual(stubs.add(1, oversized)[0], 1)
        self.assertIsNone(stubs.last_record)
        self.assertEqual(stubs.add(2, fragment.ast)[0], 2)
        modules = stubs.finish()
        independent = EditorAstStubs(limit)
        independent.add(1, oversized)
        self.assertEqual(modules[1], independent.finish()[1])
        self.assertNotIn("from .d1_ast", modules[2])
        self.assertIn("L['extra0']", modules[2])

    def test_shared_nodes_keep_distinct_const_and_ordinary_checker_bases(self) -> None:
        document = parse("query Q($v:[Int]=[1]) { field(arg:[1]) }")
        operation = document.definitions[0]
        assert isinstance(operation, OperationDefinitionNode)
        assert operation.variable_definitions is not None
        shared = operation.variable_definitions[0].default_value
        assert isinstance(shared, ListValueNode)
        field = operation.selection_set.selections[0]
        assert isinstance(field, FieldNode)
        assert field.arguments is not None
        field = replace(field, arguments=(replace(field.arguments[0], value=shared),))
        operation = replace(
            operation,
            selection_set=replace(operation.selection_set, selections=(field,)),
        )
        document = replace(document, definitions=(operation,))
        output = render_document_ast_types(document, name="Exact")
        self.assertEqual(output.count("(_ast.ConstListValueNode):"), 1)
        self.assertEqual(output.count("(_ast.ListValueNode):"), 1)
        assert field.arguments is not None
        assert operation.variable_definitions is not None
        self.assertIs(field.arguments[0].value, shared)
        self.assertIs(operation.variable_definitions[0].default_value, shared)

    def test_existing_composed_runtime_ast_retains_empty_directive_tuples(self) -> None:
        fields = gql("fragment Fields on Book @_unmask { title }")
        other = gql("fragment Other on Book { id }")
        document = gql("query Q {book {...Fields ...Other}}", (fields, other))
        original_definitions = document.ast.definitions
        stripped = original_definitions[1]
        ordinary = original_definitions[2]
        assert isinstance(stripped, FragmentDefinitionNode)
        assert isinstance(ordinary, FragmentDefinitionNode)
        self.assertEqual(stripped.directives, ())
        self.assertIsNone(ordinary.directives)
        output = render_document_ast_types(document.ast, name="Exact")
        self.assertIs(document.ast.definitions, original_definitions)
        self.assertIs(document.ast.definitions[1], fields.ast.definitions[0])
        self.assertIn("directives: tuple[()]", output)
        self.assertIn("directives: None", output)
        for invalid in ("class", "__Unsafe"):
            with self.assertRaises(ValueError):
                render_document_ast_types(document.ast, name=invalid)
        with self.assertRaisesRegex(ValueError, "executable"):
            render_document_ast_types(parse("scalar Date"), name="Exact")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "exact.pyi").write_text(output, encoding="utf8")
            (root / "exact.py").write_text("", encoding="utf8")
            (root / "fixture.py").write_text(
                "from typing import Literal, cast\n"
                "from typing_extensions import assert_type\n"
                "from exact import ExactDocument\n"
                "value = cast(ExactDocument, None)\n"
                "assert_type(value.definitions[0].name.value, Literal['Q'])\n"
                "assert_type(value.definitions[1].name.value, Literal['Fields'])\n"
                "assert_type(value.definitions[1].directives, tuple[()])\n"
                "assert_type(value.definitions[2].directives, None)\n",
                encoding="utf8",
            )
            mypy = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "mypy",
                    "--strict",
                    "--no-incremental",
                    str(root),
                ],
                cwd=root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(mypy.returncode, 0, mypy.stdout + mypy.stderr)
            (root / "pyrightconfig.json").write_text(
                json.dumps(
                    {
                        "include": ["."],
                        "typeCheckingMode": "strict",
                        "pythonVersion": "3.10",
                    }
                ),
                encoding="utf8",
            )
            pyright = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "pyright",
                    "--project",
                    str(root),
                    "--pythonpath",
                    sys.executable,
                    "--outputjson",
                ],
                cwd=root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(pyright.returncode, 0, pyright.stdout + pyright.stderr)

    def test_executable_shapes_are_deterministic_and_schema_agnostic(self) -> None:
        output = render_literal_ast_types(_SOURCE, name="Read")
        self.assertEqual(output, render_literal_ast_types(_SOURCE, name="Read"))
        ast.parse(output, feature_version=(3, 10))
        for fragment in (
            "class ReadDocument(_ast.DocumentNode)",
            "_Literal['document']",
            "_Literal['operation_definition']",
            "_Literal['fragment_definition']",
            "_Literal['fragment_spread']",
            "_Literal['inline_fragment']",
            "_Literal['variable_definition']",
            "_Literal['list_type']",
            "_Literal['non_null_type']",
            "_Literal['object_value']",
            "_Literal['null_value']",
            "_Literal['BLUE']",
            "_Literal['1.5']",
            "_Literal[True]",
            "_Literal['alias']",
            "_Literal[_ast.OperationType.QUERY]",
            "loc: _ast.Location",
            "directives: None",
            "arguments: None",
        ):
            self.assertIn(fragment, output)
        self.assertNotIn("Any", output)
        self.assertNotIn("start:", output)
        self.assertNotIn("end:", output)

    def test_parse_options_and_real_attribute_values(self) -> None:
        for operation in ("query", "mutation", "subscription"):
            source = operation + " Named { value }"
            for no_location in (False, True):
                with self.subTest(operation=operation, no_location=no_location):
                    document = parse(source, no_location=no_location)
                    output = render_literal_ast_types(
                        source, name="Read", no_location=no_location
                    )
                    self.assertIn(
                        f"_Literal[_ast.OperationType.{operation.upper()}]", output
                    )
                    self.assertIn(
                        "loc: None" if document.loc is None else "loc: _ast.Location",
                        output,
                    )
                    self.assertEqual(
                        document.definitions[0].kind, "operation_definition"
                    )
        output = render_literal_ast_types("{ field(arg:[]) }", name="Read")
        self.assertIn("values: tuple[()]", output)
        self.assertIn(
            "block: _Literal[False]",
            render_literal_ast_types('{ field(arg:"text") }', name="Read"),
        )
        self.assertIn(
            "block: _Literal[True]",
            render_literal_ast_types('{ field(arg:"""text""") }', name="Read"),
        )

    def test_names_and_unsupported_definitions_fail_clearly(self) -> None:
        for name in ("", "class", "Read.Name", "__Read", "𝑩ook", "bad-name"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Unsafe"):
                render_literal_ast_types("{field}", name=name)
        self.assertIn(
            "class CaféDocument", render_literal_ast_types("{field}", name="Café")
        )
        for source in (
            "type User { id: ID }",
            "scalar Date",
            "extend type Query{x:Int}",
        ):
            with (
                self.subTest(source=source),
                self.assertRaisesRegex(ValueError, "executable"),
            ):
                render_literal_ast_types(source, name="Read")

    def test_excessive_nesting_fails_without_partial_declarations(self) -> None:
        source = "{" + "field {" * 1000 + "leaf" + "}" * 1001
        with self.assertRaisesRegex(ValueError, "nesting limits"):
            render_literal_ast_types(source, name="Read")

    def test_generated_stubs_check_and_real_ast_identity_is_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "generated.pyi").write_text(
                render_literal_ast_types(_SOURCE, name="Read"), encoding="utf-8"
            )
            # The future generator supplies runtime bindings, not these classes.
            (root / "generated.py").write_text("", encoding="utf-8")
            (root / "unlocated.pyi").write_text(
                render_literal_ast_types("{value}", name="NoLoc", no_location=True),
                encoding="utf-8",
            )
            (root / "unlocated.py").write_text("", encoding="utf-8")
            fixture = """from typing import TYPE_CHECKING, Literal, cast
from typing_extensions import assert_type
from graphql import DocumentNode, Node, OperationType, parse, print_ast
from graphql import ListValueNode, OperationDefinitionNode
from graphql.language.ast import Location
if TYPE_CHECKING:
    from generated import ReadDocument
    from unlocated import NoLocDocument
original = parse(SOURCE)
node = cast("ReadDocument", original)
assert node is original
assert_type(node.kind, Literal["document"])
assert_type(node.definitions[0].operation, Literal[OperationType.QUERY])
assert_type(node.definitions[0].name.value, Literal["Read"])
field = node.definitions[0].selection_set.selections[0]
assert_type(field.alias.value, Literal["alias"])
assert_type(node.definitions[0].selection_set.selections[0].name.value, Literal["user"])
default = node.definitions[0].variable_definitions[0].default_value
assert_type(default.values[0].value, Literal["1"])
mixed = node.definitions[0].variable_definitions[1].default_value.fields[0].value
assert_type(mixed.values[0].value, Literal["1"])
assert_type(mixed.values[1].value, Literal[True])
assert_type(mixed.values[2].kind, Literal["null_value"])
assert_type(mixed.values[3].value, Literal["BLUE"])
assert_type(mixed.values[4].value, Literal["1.5"])
assert_type(mixed.values[5].value, Literal["s"])
assert_type(mixed.values[6].fields[0].value.values[0].value, Literal["2"])
const = node.definitions[0].variable_definitions[0].directives[0].arguments[0].value
assert_type(const.fields[0].value.values[0].value, Literal[True])
fields = node.definitions[0].directives[0].arguments[0].value.fields
assert_type(fields[0].value.value, Literal[True])
assert_type(fields[1].value.kind, Literal["null_value"])
assert_type(node.definitions[1].type_condition.name.value, Literal["User"])
location: Location = node.loc
assert_type(location.start, int)
def consume(value: Node) -> None:
    assert value is original
consume(node)
def unchanged(value: DocumentNode) -> None:
    assert type(value) is DocumentNode
    assert value is original
    operation = value.definitions[0]
    assert isinstance(operation, OperationDefinitionNode)
    assert operation.variable_definitions is not None
    assert type(operation.variable_definitions[0].default_value) is ListValueNode
unchanged(node)
print_ast(node)
dynamic = parse("{ other }")
assert_type(dynamic, DocumentNode)
unlocated = cast("NoLocDocument", parse("{value}", no_location=True))
assert_type(unlocated.loc, None)
assert_type(unlocated.definitions[0].selection_set.selections[0].loc, None)
""".replace("SOURCE", repr(_SOURCE))
            (root / "fixture.py").write_text(fixture, encoding="utf-8")
            runtime = subprocess.run(
                [sys.executable, str(root / "fixture.py")],
                cwd=root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(runtime.returncode, 0, runtime.stdout + runtime.stderr)
            (root / "pyrightconfig.json").write_text(
                json.dumps(
                    {
                        "include": ["fixture.py", "generated.pyi", "unlocated.pyi"],
                        "pythonVersion": "3.10",
                        "typeCheckingMode": "strict",
                        "reportIncompatibleVariableOverride": "error",
                    }
                ),
                encoding="utf-8",
            )
            self.checkers(root, success=True)
            negative = (
                'wrong: Literal["other"] = node.definitions[0].name.value\n'
                "outside = node.definitions[2]\n"
                'node.definitions[0].name.value = "changed"\n'
                'wrong_alias: Literal["other"] = field.alias.value\n'
                "wrong_location: None = node.loc\n"
                "wrong_no_location: Location = unlocated.loc\n"
                'wrong_directive: Literal["include"] = '
                "node.definitions[0].directives[0].name.value\n"
                'wrong_enum: Literal["RED"] = mixed.values[3].value\n'
                "wrong_operation: Literal[OperationType.MUTATION] = "
                "node.definitions[0].operation\n"
            )
            (root / "fixture.py").write_text(fixture + negative, encoding="utf-8")
            self.checkers(
                root,
                success=False,
                first_bad_line=len(fixture.splitlines()),
                bad_count=len(negative.splitlines()),
            )

    def checkers(
        self, root: Path, *, success: bool, first_bad_line: int = 0, bad_count: int = 3
    ) -> None:
        mypy = subprocess.run(
            [
                sys.executable,
                "-m",
                "mypy",
                "--strict",
                "--python-version",
                "3.10",
                "--no-incremental",
                str(root),
            ],
            cwd=root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            mypy.returncode, 0 if success else 1, mypy.stdout + mypy.stderr
        )
        if not success:
            errors = [line for line in mypy.stdout.splitlines() if ": error:" in line]
            self.assertEqual(len(errors), bad_count, mypy.stdout)
            self.assertEqual(
                {int(line.split(":")[1]) for line in errors},
                set(range(first_bad_line + 1, first_bad_line + bad_count + 1)),
            )
        pyright = subprocess.run(
            [
                sys.executable,
                "-m",
                "pyright",
                "--project",
                str(root),
                "--pythonpath",
                sys.executable,
                "--outputjson",
            ],
            cwd=root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            pyright.returncode, 0 if success else 1, pyright.stdout + pyright.stderr
        )
        diagnostics = json.loads(pyright.stdout)["generalDiagnostics"]
        self.assertEqual(len(diagnostics), 0 if success else bad_count, diagnostics)
        if not success:
            self.assertEqual(
                {item["range"]["start"]["line"] for item in diagnostics},
                set(range(first_bad_line, first_bad_line + bad_count)),
            )


if __name__ == "__main__":
    unittest.main()
