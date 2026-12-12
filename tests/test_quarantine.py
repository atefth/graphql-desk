import ast
import subprocess
import sys
import tempfile
import unittest
from dataclasses import asdict, replace
from pathlib import Path

from graphql import build_schema, extend_schema, parse

from graphql_desk.config import parse_project_config
from graphql_desk.factory_generation import (
    GeneratedFile,
    generate_project_factory_artifacts,
)
from graphql_desk.fragments import SchemaContext, index_fragments
from graphql_desk.quarantine import quarantine_generated_stubs
from graphql_desk.standalone import read_standalone_sources
from tests import test_factory_generation as factories


def owner(start: int) -> dict[str, object]:
    return {
        "module": {
            "project": "p",
            "module": "queries",
            "uri": "file:///queries.py",
            "version": 1,
        },
        "codepoint": {"start": start, "end": start + 8},
        "utf16": {"start": start, "end": start + 8},
    }


def operation(
    identity: dict[str, object],
    symbol: str,
    *,
    path: str = "generated/d0.pyi",
    canonical_owner: dict[str, object] | None = None,
) -> dict[str, object]:
    return {
        "owner": identity,
        "canonical_owner": canonical_owner or identity,
        "declaration_path": path,
        "declaration_symbol": symbol,
        "status": "precise",
    }


def class_node(source: str, name: str) -> ast.ClassDef:
    return next(
        node
        for node in ast.parse(source).body
        if isinstance(node, ast.ClassDef) and node.name == name
    )


def base_arguments(source: str, class_name: str, alias: str) -> list[ast.expr]:
    declaration = class_node(source, class_name)
    base = next(
        item
        for item in declaration.bases
        if isinstance(item, ast.Subscript)
        and isinstance(item.value, ast.Name)
        and item.value.id == alias
    )
    return list(base.slice.elts) if isinstance(base.slice, ast.Tuple) else [base.slice]


_UNKNOWN = [
    "__graphql_desk_Q",
    "__graphql_desk_Q",
    "__graphql_desk_QuarantineMapping[str, __graphql_desk_Q]",
]


class QuarantineTests(unittest.TestCase):
    def test_quarantines_python_companions_including_packed_exports(self) -> None:
        config, contexts, modules, index = (
            factories.FactoryGenerationTests().multi_schema()
        )
        alpha, beta = contexts
        shadowed = extend_schema(alpha.schema, parse("enum object { A B }"))
        generated = generate_project_factory_artifacts(
            config,
            (replace(alpha, schema=shadowed), beta),
            index,
            modules=modules,
            project_id="p",
            editor_stub_bytes=1024**2,
            editor_ast_module_bytes=1024**2,
            _editor_companion_file_limit=1,
        )
        self.assertEqual(generated.diagnostics, ())
        by_module = {
            (row.owner.module.module, row.binding): row for row in generated.provenance
        }
        packed = by_module["first.shared", "same"]
        self.assertEqual(packed.declaration_path, "generated/sources/first/shared.pyi")
        fragment = by_module["main", "alpha_fields"]
        owners = (packed.owner, fragment.owner, by_module["main", "alpha_query"].owner)
        records = tuple(asdict(row) for row in generated.provenance)
        result = quarantine_generated_stubs(generated.files, records, owners)
        self.assertEqual(quarantine_generated_stubs(result, records, owners), result)
        files = {item.relative_path: item.text for item in result}
        assert fragment.declaration_path is not None
        self.assertNotIn("def _graphql_desk_reader", files[fragment.declaration_path])
        companion = "generated/sources/main.pyi"
        self.assertIn(" as AlphaFieldsFragmentRef", files[companion])
        self.assertIn("read_alpha_fields: __graphql_desk_Q", files[companion])
        self.assertIn(
            "unsafe_read_alpha_query_result: __graphql_desk_Q", files[companion]
        )
        with self.assertRaisesRegex(ValueError, "Incomplete source companion"):
            quarantine_generated_stubs(
                generated.files, ({**asdict(fragment), "source_exports": []},), owners
            )
        for extra in (
            "; Other = int",
            "\nAlphaFieldsResult = list[int]",
            "\nfrom x import X as AlphaFieldsResult, Y",
        ):
            with (
                self.subTest(extra=extra),
                self.assertRaisesRegex(
                    ValueError, "Unexpected generated companion export"
                ),
            ):
                quarantine_generated_stubs(
                    tuple(
                        GeneratedFile(
                            file.relative_path,
                            file.text.replace(
                                " as AlphaFieldsResult\n",
                                f" as AlphaFieldsResult{extra}\n",
                            ),
                        )
                        if file.relative_path == companion
                        else file
                        for file in generated.files
                    ),
                    records,
                    owners,
                )
        with self.assertRaisesRegex(ValueError, "companion file is missing"):
            quarantine_generated_stubs(
                tuple(
                    file for file in generated.files if file.relative_path != companion
                ),
                records,
                owners,
            )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for file in result:
                path = root / file.relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(file.text, encoding="utf8")
            (root / "check.py").write_text(
                """# pyright: strict
from typing_extensions import assert_type
from generated.sources.main import (
    AlphaFieldsResult, AlphaQueryResult, AlphaQueryVariables, AlphaQueryFixtureInput,
    BetaFieldsResult, BetaQueryResult,
    read_alpha_fields, unsafe_read_alpha_query_result,
)
from generated.sources.first.shared import SameResult
from generated.sources.second.shared import SameResult as OtherResult

def check(a: AlphaFieldsResult, b: AlphaQueryResult, c: AlphaQueryVariables,
          d: AlphaQueryFixtureInput, e: SameResult, f: BetaFieldsResult,
          g: BetaQueryResult, h: OtherResult) -> None:
    assert_type(a, object)
    assert_type(b, object)
    assert_type(c, object)
    assert_type(d, object)
    assert_type(e, object)
    assert_type(read_alpha_fields, object)
    assert_type(unsafe_read_alpha_query_result, object)
    assert_type(f["value"], bytes)
    assert_type(g["item"]["value"], bytes)
    assert_type(h["item"]["value"], bytes)
""",
                encoding="utf8",
            )
            self.check_consumers(root)

    def test_quarantines_named_graphql_exports_without_widening_sibling(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = parse_project_config(
                '[tool.graphql-desk]\nschema="schema.graphql"\n'
                'schema_output="graphql_desk_generated/default.pyi"\n'
                'documents=["operations.graphql"]\n',
                config_path=root / "pyproject.toml",
            )
            assert config is not None
            (root / "operations.graphql").write_text(
                "query Selected($id: ID!) { selected(id: $id) }\n"
                "query Sibling($limit: Int!) { other(limit: $limit) }\n"
                'fragment SelectedFields on Query { selected(id: "old") }\n'
                "fragment SiblingFields on Query { other(limit: 1) }\n",
                encoding="utf8",
            )
            context = SchemaContext(
                "default",
                build_schema(
                    "type Query { selected(id: ID!): Int! other(limit: Int!): String! }"
                ),
                "local",
            )
            modules, sources = read_standalone_sources(config, config.schemas[0], "p")
            index = index_fragments(sources, schemas={("p", "default"): context})
            generated = generate_project_factory_artifacts(
                config,
                (context,),
                index,
                modules=modules,
                project_id="p",
                editor_stub_bytes=1024 * 1024,
                editor_ast_module_bytes=1024 * 1024,
            )
            self.assertEqual(generated.diagnostics, ())
            selected = next(
                row for row in generated.provenance if row.operation_name == "Selected"
            )
            fragment = next(
                row
                for row in generated.provenance
                if row.operation_name == "SelectedFields"
            )
            owners = (selected.owner, fragment.owner)
            records = tuple(asdict(row) for row in generated.provenance)
            result = quarantine_generated_stubs(
                generated.files,
                records,
                owners,
            )
            changed = [
                updated.relative_path
                for original, updated in zip(generated.files, result, strict=True)
                if original != updated
            ]
            self.assertCountEqual(
                changed, [selected.declaration_path, fragment.declaration_path]
            )
            self.assertEqual(
                quarantine_generated_stubs(result, records, owners), result
            )
            assert selected.declaration_symbol is not None
            name = selected.declaration_symbol.removesuffix("Document")
            private = next(
                file
                for file in generated.files
                if file.relative_path == selected.declaration_path
            )
            missing_alias = GeneratedFile(
                private.relative_path,
                private.text.replace(f"{name}PublicResult = {name}Result\n", ""),
            )
            with self.assertRaisesRegex(ValueError, "named document export is missing"):
                quarantine_generated_stubs((missing_alias,), records, (selected.owner,))
            for file in result:
                path = root / file.relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(file.text, encoding="utf8")
            (root / "check.py").write_text(
                """# pyright: strict
from typing import Generic, TypeVar
from typing_extensions import TypedDict, assert_type
from graphql_desk import read_fragment
from graphql_desk.fragment_helpers import FragmentAbsent
from graphql_desk.testing import unsafe_read_result
from graphql_desk_generated.documents.default import (
    Fragment_SelectedFieldsResult, Fragment_SiblingFieldsResult,
    Operation_SelectedResult, Operation_SelectedVariables,
    Operation_SiblingResult, Operation_SiblingVariables, operation_Selected,
    fragment_SelectedFields, fragment_SiblingFields,
)

class OldSelectedFields(TypedDict):
    selected: int

T = TypeVar("T")

class Probe(Generic[T]):
    def __init__(self, value: T) -> None:
        pass

def check(
    result: Operation_SelectedResult, variables: Operation_SelectedVariables,
    sibling: Operation_SiblingResult, arguments: Operation_SiblingVariables,
    fragment_result: Fragment_SelectedFieldsResult, old_fields: OldSelectedFields,
) -> None:
    assert_type(result, object)
    assert_type(variables, object)
    assert_type(unsafe_read_result(operation_Selected, {}), object)
    assert_type(sibling['other'], str)
    assert_type(arguments['limit'], int)
    assert_type(fragment_result, object)
    # Infer before assigning. An invariant probe rejects a retained TypedDict even
    # when the checker retains an explicit absent branch alongside it.
    quarantined = Probe(read_fragment(fragment_SelectedFields, old_fields))
    _: Probe[object] | Probe[object | FragmentAbsent] = quarantined
    assert_type(
        read_fragment(fragment_SiblingFields, sibling), Fragment_SiblingFieldsResult
    )
""",
                encoding="utf8",
            )
            self.check_consumers(root)

    def check_consumers(self, root: Path) -> None:
        # Use this fixture as the root even when TEMP is inside a hidden folder.
        (root / "pyrightconfig.json").write_text(
            '{"include": ["check.py"]}', encoding="utf8"
        )
        for args in (
            ("mypy", "--strict", "--no-incremental"),
            ("pyright", "--pythonpath", sys.executable, "--project", "."),
        ):
            check = subprocess.run(
                (sys.executable, "-m", *args, "check.py"),
                cwd=root,
                capture_output=True,
                text=True,
                encoding="utf8",
            )
            self.assertEqual(check.returncode, 0, check.stdout + check.stderr)

    def test_quarantined_reader_and_fixture_generics_pass_strict_checkers(self) -> None:
        source = (
            "from graphql_desk.fragment_refs import FixtureDocument as "
            "__graphql_desk_FixtureDocument\n"
            "from graphql_desk.fragment_refs import ReadableFragmentDocument as "
            "__graphql_desk_FragmentDocument\n"
            "from typing_extensions import TypedDict\n"
            "class Input(TypedDict):\n"
            "    token: str\n"
            "class Key: ...\n"
            "class Selected(__graphql_desk_FixtureDocument[str, Input, Input]): ...\n"
            "class Sibling(__graphql_desk_FixtureDocument[str, Input, Input]): ...\n"
            "class Fields(__graphql_desk_FragmentDocument[Key, str, Input, Input], "
            "__graphql_desk_FixtureDocument[str, Input, Input]): ...\n"
        )
        path = "docs.pyi"
        selected, fields = owner(1), owner(20)
        result = quarantine_generated_stubs(
            (GeneratedFile(path, source),),
            (
                operation(selected, "Selected", path=path),
                operation(fields, "Fields", path=path),
            ),
            (selected, fields),
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / path).write_text(result[0].text, encoding="utf8")
            (root / "check.py").write_text(
                "# pyright: strict\n"
                "from collections.abc import Mapping\n"
                "from typing_extensions import assert_type\n"
                "from docs import Fields, Input, Selected, Sibling\n"
                "from graphql_desk.testing import unsafe_read_result\n"
                "def check(selected: Selected, fields: Fields, sibling: Sibling, "
                "data: Mapping[str, object], valid: Input) -> None:\n"
                "    assert_type(unsafe_read_result(selected, data), object)\n"
                "    assert_type(unsafe_read_result(fields, data), object)\n"
                "    assert_type(unsafe_read_result(sibling, valid), str)\n",
                encoding="utf8",
            )
            for args in (
                ("mypy", "--strict", "--no-incremental"),
                ("pyright", "--pythonpath", sys.executable),
            ):
                check = subprocess.run(
                    (sys.executable, "-m", *args, path, "check.py"),
                    cwd=root,
                    capture_output=True,
                    text=True,
                    encoding="utf8",
                )
                self.assertEqual(check.returncode, 0, check.stdout + check.stderr)

    def test_quarantines_selected_operation_and_preserves_sibling(self) -> None:
        source = (
            "from graphql_desk.fragment_refs import FixtureDocument as "
            "__graphql_desk_FixtureDocument\n"
            "class FirstDocument(__graphql_desk_FixtureDocument["
            "FirstResult, FirstVariables, FirstInput]): ...\n"
            "class SecondDocument(__graphql_desk_FixtureDocument["
            "SecondResult, SecondVariables, SecondInput]): ...\n"
        )
        first, second = owner(1), owner(20)
        file = GeneratedFile("generated/d0.pyi", source)
        result = quarantine_generated_stubs(
            (file,),
            (operation(first, "FirstDocument"), operation(second, "SecondDocument")),
            (first,),
        )
        output = result[0].text
        self.assertEqual(
            [
                ast.unparse(arg)
                for arg in base_arguments(
                    output, "FirstDocument", "__graphql_desk_FixtureDocument"
                )
            ],
            _UNKNOWN,
        )
        self.assertEqual(
            [
                ast.unparse(arg)
                for arg in base_arguments(
                    output, "SecondDocument", "__graphql_desk_FixtureDocument"
                )
            ],
            ["SecondResult", "SecondVariables", "SecondInput"],
        )
        self.assertIn("class SecondDocument", output)

    def test_quarantines_fragment_generics_but_preserves_fragment_identity(
        self,
    ) -> None:
        source = (
            "from graphql_desk.fragment_refs import FixtureDocument as "
            "__graphql_desk_FixtureDocument\n"
            "from graphql_desk.fragment_refs import ReadableFragmentDocument as "
            "__graphql_desk_FragmentDocument\n"
            "class FieldsDocument(__graphql_desk_FragmentDocument["
            "FieldsIdentity, FieldsResult, FieldsVariables, FieldsInput], "
            "__graphql_desk_FixtureDocument["
            "FieldsResult, FieldsVariables, FieldsFixtureInput]): ...\n"
        )
        identity = owner(10)
        result = quarantine_generated_stubs(
            (GeneratedFile("generated/d1.pyi", source),),
            (operation(identity, "FieldsDocument", path="generated/d1.pyi"),),
            (identity,),
        )[0].text
        fragment = base_arguments(
            result, "FieldsDocument", "__graphql_desk_FragmentDocument"
        )
        self.assertEqual(ast.unparse(fragment[0]), "FieldsIdentity")
        self.assertEqual([ast.unparse(arg) for arg in fragment[1:]], _UNKNOWN)
        fixture = base_arguments(
            result, "FieldsDocument", "__graphql_desk_FixtureDocument"
        )
        self.assertEqual([ast.unparse(arg) for arg in fixture], _UNKNOWN)

    def test_quarantines_all_records_in_a_canonical_declaration_group(self) -> None:
        source = (
            "from graphql_desk.fragment_refs import FixtureDocument as "
            "__graphql_desk_FixtureDocument\n"
            "class FirstDocument(__graphql_desk_FixtureDocument[A, B, C]): ...\n"
            "class AliasDocument(__graphql_desk_FixtureDocument[D, E, F]): ...\n"
        )
        first, alias = owner(1), owner(20)
        canonical = owner(100)
        result = quarantine_generated_stubs(
            (GeneratedFile("generated/d0.pyi", source),),
            (
                operation(first, "FirstDocument", canonical_owner=canonical),
                operation(alias, "AliasDocument", canonical_owner=canonical),
            ),
            (first,),
        )[0].text
        for symbol in ("FirstDocument", "AliasDocument"):
            self.assertEqual(
                [
                    ast.unparse(arg)
                    for arg in base_arguments(
                        result, symbol, "__graphql_desk_FixtureDocument"
                    )
                ],
                _UNKNOWN,
            )
        self.assertEqual(
            result.count("import Mapping as __graphql_desk_QuarantineMapping"), 1
        )

    def test_unknown_ambiguous_missing_and_unsupported_records_fail_closed(
        self,
    ) -> None:
        identity = owner(1)
        record = operation(identity, "QueryDocument")
        missing_file = GeneratedFile("generated/other.pyi", "class Other: ...\n")
        with self.assertRaises(ValueError):
            quarantine_generated_stubs((missing_file,), (record,), (identity,))
        with self.assertRaises(ValueError):
            quarantine_generated_stubs((missing_file,), (record,), (owner(50),))

        ambiguous = GeneratedFile(
            "generated/d0.pyi",
            "class QueryDocument(Fixture[Result, Variables, Input]): ...\n"
            "class QueryDocument(Fixture[Other, Vars, Data]): ...\n",
        )
        with self.assertRaises(ValueError):
            quarantine_generated_stubs((ambiguous,), (record,), (identity,))

        unsupported = GeneratedFile(
            "generated/d0.pyi", "class QueryDocument(Other[Result]): ...\n"
        )
        with self.assertRaises(ValueError):
            quarantine_generated_stubs((unsupported,), (record,), (identity,))

    def test_empty_selection_is_a_no_op(self) -> None:
        file = GeneratedFile("generated/d0.pyi", "class QueryDocument: ...\n")
        self.assertEqual(
            quarantine_generated_stubs((file,), (), ()),
            (file,),
        )


if __name__ == "__main__":
    unittest.main()
