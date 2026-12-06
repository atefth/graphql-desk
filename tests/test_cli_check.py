"""Project checking reuses static source and schema analysis without imports."""

import io
import json
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from graphql import parse

from graphql_desk.cli import CheckDiagnostic, check, main


class CheckCLITests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.config = self.root / "pyproject.toml"
        self.schema = self.root / "schema.graphql"
        self.schema.write_text("type Query { title: String }", encoding="utf-8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf-8",
        )

    def invoke(
        self, argv: list[str], *, github_actions: bool = False
    ) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"GITHUB_WORKSPACE": str(self.root)}):
            if github_actions:
                os.environ["GITHUB_ACTIONS"] = "true"
            else:
                os.environ.pop("GITHUB_ACTIONS", None)
            with patch.object(Path, "cwd", return_value=self.root):
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    code = main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_standalone_documents_are_opt_in_and_validate_same_file_fragments(
        self,
    ) -> None:
        query = self.root / "query.graphql"
        query.write_text("query { absent }", encoding="utf-8")
        (self.root / "unlisted.graphql").write_text("invalid", encoding="utf-8")
        self.assertEqual(check(config=self.config), ())
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql", "fragment.graphql"]\n')
        (self.root / "fragment.graphql").write_text(
            "fragment SharedTitle on Query { title }", encoding="utf-8"
        )
        self.assertEqual(
            [item.file for item in check(config=self.config)], ["query.graphql"]
        )
        query.write_text(
            "query { ...Title } fragment Title on Query { title }", encoding="utf-8"
        )
        self.assertEqual(check(config=self.config), ())
        query.write_text("query { ...SharedTitle }", encoding="utf-8")
        self.assertEqual(check(config=self.config), ())
        self.assertFalse((self.root / "graphql_desk_generated").exists())

    def test_declared_transitive_fragments_keep_their_own_locations(self) -> None:
        with self.config.open("a", encoding="utf-8") as config:
            config.write(
                'documents = ["query.graphql", "outer.graphql", "inner.graphql"]\n'
            )
        (self.root / "query.graphql").write_text(
            "query First { ...Outer }\nquery Second { title }\n", encoding="utf-8"
        )
        (self.root / "outer.graphql").write_text(
            "fragment Outer on Query { ...Inner }", encoding="utf-8"
        )
        inner = self.root / "inner.graphql"
        inner_source = "# 😀\r\nfragment Inner on Query {\r\n  missing\r\n}\r\n"
        inner.write_bytes(inner_source.encode("utf-8-sig"))
        (self.root / "unlisted.graphql").write_text(
            "fragment Inner on Query { title }", encoding="utf-8"
        )

        (issue,) = check(config=self.config)
        self.assertEqual(
            (issue.file, issue.schema, issue.code, issue.line, issue.column),
            ("inner.graphql", "default", "graphql-validation", 3, 3),
        )
        assert issue.range is not None
        self.assertEqual(inner_source[issue.range.start : issue.range.end], "missing")
        inner.write_bytes(inner_source.replace("missing", "title").encode("utf-8-sig"))
        self.assertEqual(check(config=self.config), ())

    def test_declared_conflicting_fragments_never_choose_one_owner(self) -> None:
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql", "a.graphql", "b.graphql"]\n')
        (self.root / "query.graphql").write_text(
            "query Q { ...Card }", encoding="utf-8"
        )
        (self.root / "a.graphql").write_text(
            "fragment Card on Query { title }", encoding="utf-8"
        )
        (self.root / "b.graphql").write_text(
            "fragment Card on Query { other: title }", encoding="utf-8"
        )
        result = check(config=self.config)
        self.assertEqual(
            [item.file for item in result], ["a.graphql", "b.graphql", "query.graphql"]
        )
        self.assertEqual([item.code for item in result], ["graphql-validation"] * 3)
        self.assertIn("Ambiguous fragment 'Card'", result[-1].message)
        self.assertEqual([item.column for item in result], [10, 10, 11])

    def test_declared_duplicate_operation_names_report_both_saved_files(self) -> None:
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["a.graphql", "b.graphql"]\n')
        for name in ("a.graphql", "b.graphql"):
            (self.root / name).write_text("query Read { title }", encoding="utf-8")
        result = check(config=self.config)
        self.assertEqual(
            [(item.file, item.column, item.message) for item in result],
            [
                (name, 7, "There can be only one operation named 'Read'.")
                for name in ("a.graphql", "b.graphql")
            ],
        )

    def test_declared_cross_file_fragment_cycle_is_rejected(self) -> None:
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["a.graphql", "b.graphql"]\n')
        (self.root / "a.graphql").write_text(
            "fragment A on Query { ...B }", encoding="utf-8"
        )
        (self.root / "b.graphql").write_text(
            "fragment B on Query { ...A }", encoding="utf-8"
        )
        result = check(config=self.config)
        (cycle,) = [item for item in result if item.code == "fragment-reference-cycle"]
        self.assertEqual((cycle.file, cycle.line, cycle.column), ("b.graphql", 1, 23))

    def test_standalone_diagnostics_report_ranges_and_annotations(self) -> None:
        self.schema.write_text(
            'type Query { old: String @deprecated(reason: "Use title") title: String }',
            encoding="utf-8",
        )
        directory = self.root / "queries"
        directory.mkdir()
        source = "# 😀\r\nquery Q {\r\n  missing\r\n  old\r\n}\r\n"
        (directory / "query.graphql").write_bytes(source.encode("utf-8-sig"))
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["queries/query.graphql"]\n')

        actual = check(config=self.config)
        self.assertTrue(all(item.range is not None for item in actual))
        self.assertEqual(
            [
                source[item.range.start : item.range.end]
                for item in actual
                if item.range is not None
            ],
            ["missing", "old"],
        )
        code, stdout, stderr = self.invoke(
            ["check", "--format", "json", "--annotations-output", "annotations.txt"],
            github_actions=True,
        )
        self.assertEqual((code, stderr), (1, ""))
        results = json.loads(stdout)
        self.assertEqual(
            [
                (
                    item["severity"],
                    item["code"],
                    item["schema"],
                    item["line"],
                    item["column"],
                    item["end_column"],
                )
                for item in results
            ],
            [
                ("error", "graphql-validation", "default", 3, 3, 9),
                ("warn", "graphql-deprecation", "default", 4, 3, 5),
            ],
        )
        annotations = (self.root / "annotations.txt").read_text(encoding="utf-8")
        self.assertIn(
            "::error file=queries/query.graphql,line=3,col=3,endLine=3,endColumn=9::",
            annotations,
        )
        self.assertIn(
            "::warning file=queries/query.graphql,line=4,col=3,endLine=4,endColumn=5::",
            annotations,
        )

    def test_standalone_routes_select_named_schema_and_keep_file_errors_distinct(
        self,
    ) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\n"
            "[[tool.graphql-desk.schemas]]\n"
            'name = "public"\nschema = "schema.graphql"\n'
            'schema_output = "graphql_desk_generated/public.pyi"\n'
            'documents = ["public.graphql", "other.graphql"]\n'
            "[[tool.graphql-desk.schemas]]\n"
            'name = "admin"\nschema = "admin-schema.graphql"\n'
            'schema_output = "graphql_desk_generated/admin.pyi"\n'
            'documents = ["admin.graphql"]\n',
            encoding="utf-8",
        )
        (self.root / "admin-schema.graphql").write_text(
            "type Query { adminOnly: String }", encoding="utf-8"
        )
        for name in ("public", "other", "admin"):
            (self.root / f"{name}.graphql").write_text(
                "query { adminOnly }", encoding="utf-8"
            )
        self.assertEqual(
            [(item.file, item.schema, item.code) for item in check(config=self.config)],
            [
                ("other.graphql", "public", "graphql-validation"),
                ("public.graphql", "public", "graphql-validation"),
            ],
        )
        self.assertEqual(check(config=self.config, schema="admin"), ())

    def test_standalone_diagnostics_reject_malformed_or_non_executable_documents(
        self,
    ) -> None:
        (self.root / "incomplete.graphql").write_bytes("# 😀\r\nquery Q {".encode())
        (self.root / "sdl.graphql").write_text("type User { id: ID }", encoding="utf-8")
        with self.config.open("a", encoding="utf-8") as config:
            config.write(
                'documents = ["incomplete.graphql", "sdl.graphql", "missing.graphql"]\n'
            )
        incomplete, missing, sdl = check(config=self.config)
        self.assertEqual(
            (incomplete.code, incomplete.file, incomplete.line, incomplete.column),
            ("graphql-syntax", "incomplete.graphql", 2, 10),
        )
        self.assertEqual(
            (missing.code, missing.file), ("document-unavailable", "missing.graphql")
        )
        self.assertEqual((sdl.code, sdl.file), ("graphql-validation", "sdl.graphql"))

    def test_standalone_document_is_not_read_outside_its_nearest_owner(self) -> None:
        child = self.root / "nested"
        child.mkdir()
        (child / "pyproject.toml").write_bytes(self.config.read_bytes())
        (child / "query.graphql").write_text("query { absent }", encoding="utf-8")
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["nested/query.graphql"]\n')
        with patch(
            "graphql_desk.standalone._read_standalone_document",
            side_effect=AssertionError("foreign file"),
        ):
            diagnostics = check(config=self.config)
        self.assertEqual(
            [(item.code, item.file) for item in diagnostics],
            [("document-project-mismatch", "nested/query.graphql")],
        )

    def test_standalone_analysis_failure_keeps_embedded_diagnostics(self) -> None:
        (self.root / "query.graphql").write_text("query { title }", encoding="utf-8")
        other = "query { otherAbsent }"
        (self.root / "other.graphql").write_text(other, encoding="utf-8")
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql", "other.graphql"]\n')
        with patch(
            "graphql_desk.standalone.parse",
            side_effect=(RecursionError("too deep"), parse(other)),
        ):
            diagnostics = check(config=self.config)
        self.assertEqual(
            [(item.file, item.code) for item in diagnostics],
            [
                ("operation.py", "graphql-validation"),
                ("other.graphql", "graphql-validation"),
                ("query.graphql", "analysis-unavailable"),
            ],
        )

    def test_standalone_file_replaced_before_open_is_not_parsed(self) -> None:
        query = self.root / "query.graphql"
        query.write_text("query { title }", encoding="utf-8")
        alternate = self.root / "alternate.graphql"
        alternate.write_text("query { LEAKS }", encoding="utf-8")
        times = query.stat()
        os.utime(alternate, ns=(times.st_atime_ns, times.st_mtime_ns))
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql"]\n')
        original_open = Path.open

        def replace_on_open(
            path: Path,
            mode: str = "r",
            *,
            encoding: str | None = None,
            errors: str | None = None,
            newline: str | None = None,
        ) -> object:
            if path == query and mode == "rb":
                alternate.replace(query)
            return original_open(
                path, mode, encoding=encoding, errors=errors, newline=newline
            )

        with (
            patch.object(Path, "open", replace_on_open),
            patch(
                "graphql_desk.standalone.parse",
                side_effect=AssertionError("redirected text"),
            ),
        ):
            diagnostics = check(config=self.config)
        self.assertEqual(
            [(item.code, item.file) for item in diagnostics],
            [("document-unavailable", "query.graphql")],
        )
        self.assertNotIn("LEAKS", repr(diagnostics))

    def test_oversized_standalone_document_is_never_opened(self) -> None:
        self.schema.write_text(
            'type Query { title: String old: String @deprecated(reason: "Use title") }',
            encoding="utf-8",
        )
        large = self.root / "large.graphql"
        large.write_text("query { title }", encoding="utf-8")
        (self.root / "later.graphql").write_text("query { old }", encoding="utf-8")
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["large.graphql", "later.graphql"]\n')
        original_lstat = Path.lstat

        def large_stat(path: Path) -> os.stat_result:
            current = original_lstat(path)
            if path != large:
                return current
            fields = list(current)
            fields[stat.ST_SIZE] = 8 * 1024 * 1024 + 1
            return os.stat_result(fields)

        with (
            patch.object(Path, "lstat", large_stat),
            patch.object(Path, "open", autospec=True, side_effect=Path.open) as opened,
        ):
            diagnostics = check(config=self.config)
        self.assertNotIn(large, [call.args[0] for call in opened.call_args_list])
        self.assertEqual(
            [(item.file, item.code) for item in diagnostics],
            [
                ("large.graphql", "document-too-large"),
                ("later.graphql", "graphql-deprecation"),
                ("operation.py", "graphql-validation"),
            ],
        )
        self.assertIn("8 MiB", diagnostics[0].message)

    def test_standalone_file_outside_github_workspace_is_not_misannotated(self) -> None:
        (self.root / "query.graphql").write_text("query { absent }", encoding="utf-8")
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql"]\n')
        with patch.dict(os.environ, {"GITHUB_WORKSPACE": str(self.root / "different")}):
            diagnostics = check(config=self.config)
        self.assertEqual(len(diagnostics), 1)
        self.assertEqual(diagnostics[0].file, "query.graphql")
        self.assertIsNone(diagnostics[0].workflow_file)
        with patch("graphql_desk.cli.check", return_value=diagnostics):
            code, stdout, stderr = self.invoke(["check"], github_actions=True)
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("query.graphql:1:", stderr)

    def test_explicit_outputs_preserve_standalone_document_for_another_schema(
        self,
    ) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\n"
            "[[tool.graphql-desk.schemas]]\n"
            'name = "public"\nschema = "schema.graphql"\n'
            'schema_output = "graphql_desk_generated/public.pyi"\n'
            "[[tool.graphql-desk.schemas]]\n"
            'name = "admin"\nschema = "admin-schema.graphql"\n'
            'schema_output = "graphql_desk_generated/admin.pyi"\n'
            'documents = ["admin.graphql"]\n',
            encoding="utf-8",
        )
        (self.root / "admin-schema.graphql").write_text(
            "type Query { adminOnly: String }", encoding="utf-8"
        )
        (self.root / "operation.py").write_text(
            "from graphql_desk_generated.public import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("public-id", query)\n',
            encoding="utf-8",
        )
        document = self.root / "admin.graphql"
        original = b"query Admin { adminOnly }\r\n"
        for args, destination_flag in (
            (["generate-persisted"], "--output"),
            (["scan"], "--output"),
            (["generate-schema", "schema.graphql"], "--output"),
            (["check"], "--annotations-output"),
        ):
            with self.subTest(command=args[0]):
                document.write_bytes(original)
                selected = [*args, "--schema", "public", destination_flag]
                safe_output = self.root / f"{args[0]}.out"
                self.assertEqual(self.invoke([*selected, safe_output.name])[0], 0)
                self.assertTrue(safe_output.is_file())
                self.assertEqual(self.invoke([*selected, document.name])[0], 1)
                self.assertEqual(document.read_bytes(), original)

    def test_annotation_output_cannot_truncate_a_standalone_document_hardlink(
        self,
    ) -> None:
        document = self.root / "query.graphql"
        document.write_text("query { title }", encoding="utf-8")
        with self.config.open("a", encoding="utf-8") as config:
            config.write('documents = ["query.graphql"]\n')
        alias = self.root / "annotations.out"
        try:
            os.link(document, alias)
        except (OSError, NotImplementedError):
            self.skipTest("File hard links are unavailable")
        self.assertEqual(
            self.invoke(["check", "--annotations-output", alias.name])[0], 1
        )
        self.assertEqual(document.read_text(encoding="utf-8"), "query { title }")

    def test_valid_document_and_import_inert_project(self) -> None:
        (self.root / "operation.py").write_text(
            "raise RuntimeError('PROJECT_MUST_NOT_EXECUTE')\n"
            "from typing import TypeVar\n"
            "from graphql_desk import TypedDocument, graphql\n"
            "R = TypeVar('R')\nV = TypeVar('V')\n"
            "def execute(document: TypedDocument[R, V], variables: V) -> R: ...\n"
            'query = graphql("query { title }")\n'
            "result = execute(query, {})\nprint(result.title)\n",
            encoding="utf-8",
        )

        result = check(config=self.config)
        self.assertEqual(result, ())
        code, stdout, stderr = self.invoke(["check"])
        self.assertEqual((code, stdout, stderr), (0, "", ""))

    def test_invalid_graphql_is_error_on_stderr(self) -> None:
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )

        result = check(config=self.config)
        self.assertEqual([item.code for item in result], ["graphql-validation"])
        self.assertEqual([item.severity for item in result], ["error"])
        code, stdout, stderr = self.invoke(["check"])
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("error [graphql-validation]", stderr)
        self.assertIn("operation:2:", stderr)

    def test_utf8_bom_does_not_hide_invalid_graphql(self) -> None:
        source = (
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n'
        )
        (self.root / "operation.py").write_bytes(
            b"\xef\xbb\xbf" + source.encode("utf-8")
        )

        diagnostics = check(config=self.config)
        self.assertEqual([item.code for item in diagnostics], ["graphql-validation"])
        self.assertEqual([item.severity for item in diagnostics], ["error"])
        code, stdout, stderr = self.invoke(["check"])
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("error [graphql-validation]", stderr)

    def test_deprecated_fields_are_warnings(self) -> None:
        self.schema.write_text(
            'type Query { old: String @deprecated(reason: "Use current") '
            "current: String }",
            encoding="utf-8",
        )
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { old }")\n',
            encoding="utf-8",
        )

        diagnostics = check(config=self.config)
        self.assertEqual([item.code for item in diagnostics], ["graphql-deprecation"])
        self.assertEqual([item.severity for item in diagnostics], ["warn"])
        self.assertIn("Use current", diagnostics[0].message)

    def test_warning_visibility_does_not_change_failure_policy(self) -> None:
        (self.root / "operation.py").write_text(
            "from graphql_desk import graphql\nquery = graphql(build_query())\n",
            encoding="utf-8",
        )

        result = check(config=self.config)
        self.assertTrue(result)
        self.assertEqual({item.severity for item in result}, {"warn"})
        code, stdout, stderr = self.invoke(["check", "--level", "error"])
        self.assertEqual((code, stdout, stderr), (0, "", ""))
        code, stdout, stderr = self.invoke(
            ["check", "--level", "error", "--fail-on-warn"]
        )
        self.assertEqual((code, stdout, stderr), (1, "", ""))
        code, stdout, stderr = self.invoke(["check", "-l", "warn"])
        self.assertEqual(code, 0)
        self.assertEqual(stdout, "")
        self.assertIn("warn [source-not-static]", stderr)

    def test_field_usage_warning_honors_project_configuration(self) -> None:
        self.schema.write_text(
            "type User { id: ID! name: String email: String } "
            "type Query { user: User }",
            encoding="utf-8",
        )
        (self.root / "operation.py").write_text(
            "from typing import TypeVar\n"
            "from graphql_desk import TypedDocument, gql\n"
            "R = TypeVar('R')\nV = TypeVar('V')\n"
            "def execute(document: TypedDocument[R, V], variables: V) -> R: ...\n"
            'query = gql("query { user { id name email } }")\n'
            "result = execute(query, {})\nprint(result.user.name)\n",
            encoding="utf-8",
        )

        diagnostics = check(config=self.config)
        self.assertIn("52005", [item.code for item in diagnostics])
        self.assertEqual({item.severity for item in diagnostics}, {"warn"})
        code, stdout, stderr = self.invoke(["check"])
        self.assertEqual(code, 0)
        self.assertEqual(stdout, "")
        self.assertIn("warn [52005]", stderr)

        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            "track_field_usage=false\n",
            encoding="utf-8",
        )
        self.assertEqual(check(config=self.config), ())

    def test_named_schema_selection_and_unknown_schema(self) -> None:
        (self.root / "second.graphql").write_text(
            "type Query { name: String }", encoding="utf-8"
        )
        self.config.write_text(
            '[tool.graphql-desk]\ngenerated_package="graphql_desk_generated"\n'
            "track_field_usage=false\n"
            '[[tool.graphql-desk.schemas]]\nname="first"\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/first.pyi"\n'
            '[[tool.graphql-desk.schemas]]\nname="second"\nschema="second.graphql"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n',
            encoding="utf-8",
        )
        (self.root / "operation.py").write_text(
            "from graphql_desk_generated.first import graphql as first\n"
            "from graphql_desk_generated.second import graphql as second\n"
            'bad = first("query { absent }")\n'
            'good = second("query { name }")\n',
            encoding="utf-8",
        )

        result = check(config=self.config, schema="second")
        self.assertEqual(result, ())
        result = check(config=self.config, schema="missing")
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0].severity, "error")
        self.assertEqual(result[0].code, "schema-selection-failed")
        code, stdout, stderr = self.invoke(["check", "--schema", "second"])
        self.assertEqual((code, stdout, stderr), (0, "", ""))
        code, stdout, stderr = self.invoke(
            ["check", "--schema", "PRIVATE_SCHEMA_MARKER"]
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertNotIn("PRIVATE_SCHEMA_MARKER", stderr)

    def test_schema_load_failure_is_sanitized(self) -> None:
        self.schema.write_text("PRIVATE_SCHEMA_MARKER {", encoding="utf-8")

        diagnostics = check(config=self.config)
        self.assertEqual([item.code for item in diagnostics], ["schema-unavailable"])
        self.assertEqual([item.severity for item in diagnostics], ["error"])
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
            code, stdout, stderr = self.invoke(["check"], github_actions=True)
        self.assertEqual(code, 1)
        self.assertEqual(
            stdout, "::error::Schema contents or access could not be checked.\n"
        )
        self.assertNotIn("PRIVATE_SCHEMA_MARKER", stderr + stdout)
        self.assertIn("schema default: error [schema-unavailable]", stderr)

    def test_github_annotation_escaping_and_severity(self) -> None:
        diagnostics = (
            CheckDiagnostic(
                "warn",
                "52005",
                "100% done\r\nnext: value,other",
                file="nested/a:b,c%.py",
                line=2,
                column=3,
                end_line=4,
                end_column=5,
            ),
            CheckDiagnostic("info", "notice", "ready"),
        )
        with patch("graphql_desk.cli.check", return_value=diagnostics):
            with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
                code, stdout, _ = self.invoke(
                    ["check", "--level", "info"], github_actions=True
                )
        self.assertEqual(code, 0)
        self.assertEqual(
            stdout,
            "::warning file=nested/a%3Ab%2Cc%25.py,line=2,col=3,endLine=4,"
            "endColumn=5::100%25 done%0D%0Anext: value,other\n"
            "::notice::ready\n",
        )

    def test_human_github_check_emits_annotations_on_stdout(self) -> None:
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
            code, stdout, stderr = self.invoke(["check"], github_actions=True)
        self.assertEqual(code, 1)
        self.assertIn(
            "::error file=operation.py,line=2,col=26,endLine=2,endColumn=31::",
            stdout,
        )
        self.assertIn("error [graphql-validation]", stderr)
        self.assertNotIn(str(self.root), stdout)

    def test_external_source_root_diagnostic_is_not_misannotated(self) -> None:
        external = tempfile.TemporaryDirectory(dir=self.root.parent)
        self.addCleanup(external.cleanup)
        source_root = Path(external.name).resolve()
        (source_root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )
        source_root_setting = os.path.relpath(source_root, self.root).replace("\\", "/")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            f'source_roots=["{source_root_setting}"]\n',
            encoding="utf-8",
        )

        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
            code, stdout, stderr = self.invoke(
                ["check", "--config", str(self.config)], github_actions=True
            )

        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("error [graphql-validation]", stderr)
        self.assertNotIn(str(source_root), stdout + stderr)

    def test_nested_config_annotations_use_workspace_relative_paths(self) -> None:
        project = self.root / "packages" / "api"
        project.mkdir(parents=True)
        (project / "schema.graphql").write_text(
            "type Query { title: String }", encoding="utf-8"
        )
        config = project / "pyproject.toml"
        config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf-8",
        )
        (project / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )

        with patch.dict(
            os.environ,
            {"GITHUB_ACTIONS": "true", "GITHUB_WORKSPACE": str(self.root)},
        ):
            code, stdout, stderr = self.invoke(
                ["check", "--config", str(config)], github_actions=True
            )

        self.assertEqual(code, 1)
        self.assertIn("::error file=packages/api/operation.py,line=2,col=26,", stdout)
        self.assertIn("error [graphql-validation]", stderr)
        self.assertNotIn(str(self.root), stdout)

    def test_json_mode_keeps_annotations_separate_and_callable_is_silent(self) -> None:
        (self.root / "operation.py").write_text(
            'from graphql_desk import graphql\nquery = graphql("query { absent }")\n',
            encoding="utf-8",
        )
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
            with patch("builtins.print") as output:
                diagnostics = check(config=self.config)
            output.assert_not_called()
            code, stdout, stderr = self.invoke(
                [
                    "check",
                    "--format",
                    "json",
                    "--annotations-output",
                    "annotations.txt",
                ],
                github_actions=True,
            )
        self.assertEqual(code, 1)
        self.assertEqual(stderr, "")
        self.assertNotIn("::error", stdout)
        record = json.loads(stdout)[0]
        self.assertEqual(record["file"], "operation.py")
        self.assertEqual(record["line"], 2)
        self.assertEqual(record["column"], 26)
        self.assertEqual(record["end_line"], record["line"])
        self.assertEqual(record["end_column"], 31)
        annotations = (self.root / "annotations.txt").read_text(encoding="utf-8")
        self.assertIn("::error file=operation.py,", annotations)
        self.assertEqual(len(diagnostics), 1)
        self.assertNotIn(str(self.root), stdout + annotations)

    def test_github_annotations_follow_display_level_but_not_failure_policy(
        self,
    ) -> None:
        diagnostics = (
            CheckDiagnostic("warn", "warning", "hidden warning"),
            CheckDiagnostic("error", "error", "visible error"),
        )
        with patch("graphql_desk.cli.check", return_value=diagnostics):
            with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
                code, stdout, stderr = self.invoke(
                    ["check", "--level", "error", "--fail-on-warn"],
                    github_actions=True,
                )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "::error::visible error\n")
        self.assertNotIn("hidden warning", stderr + stdout)
        self.assertIn("visible error", stderr)


if __name__ == "__main__":
    unittest.main()
