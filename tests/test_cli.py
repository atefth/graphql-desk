"""Real CLI diagnostics without project imports, writes or false health claims."""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from importlib import metadata
from pathlib import Path
from unittest.mock import patch

from graphql_desk.cli import (
    OutputGenerationError,
    PersistedGenerationError,
    generate_output,
    generate_persisted,
    generate_turbo,
    main,
)
from graphql_desk.persisted import editor_sha256_id, manifest_document_bytes
from tests.test_schema_url import endpoint


class CLITests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.config = self.root / "pyproject.toml"
        self.schema = self.root / "schema.graphql"
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        (self.root / "local_types.py").write_text(
            "raise RuntimeError('PROJECT_MUST_NOT_EXECUTE')", encoding="utf8"
        )

    def invoke(self, argv: list[str], cwd: Path | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with patch.object(Path, "cwd", return_value=cwd or self.root):
            with redirect_stdout(out), redirect_stderr(err):
                code = main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_help_version_and_invalid_arguments_do_not_load_projects(self) -> None:
        with patch(
            "graphql_desk.cli.effective_project",
            side_effect=AssertionError("No discovery"),
        ):
            for argv in (
                ["--help"],
                ["doctor", "--help"],
                ["check", "--help"],
                ["--version"],
            ):
                code, out, err = self.invoke(argv)
                self.assertEqual(code, 0)
                self.assertTrue(out)
                self.assertEqual(err, "")
            for argv in (
                [],
                ["PRIVATE_MARKER"],
                ["doctor", "--unknown", "Authorization: PRIVATE_MARKER"],
                ["doctor", "--config"],
            ):
                code, out, err = self.invoke(argv)
                self.assertEqual(code, 2)
                self.assertEqual(out, "")
                self.assertEqual(err, "Invalid arguments; use --help.\n")

    def test_nearest_explicit_and_degraded_reports_without_writes(self) -> None:
        nested = self.root / "nested"
        nested.mkdir()
        before = {
            path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()
        }
        for argv in (
            ["doctor"],
            ["--config", "../pyproject.toml", "doctor"],
            ["doctor", "-c", "../pyproject.toml"],
        ):
            code, out, err = self.invoke(argv, nested)
            self.assertEqual(code, 1)
            self.assertEqual(out, "")
            self.assertIn("configuration: ready", err)
            self.assertIn("schema default: ready", err)
            self.assertIn("interpreter: Python", err)
            self.assertIn("installed mypy distribution:", err)
            self.assertIn("active editor: unavailable", err)
            self.assertIn("live bridge: unavailable", err)
            self.assertIn("generated ownership: unavailable", err)
            self.assertIn("status: degraded", err)
        after = {
            path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()
        }
        self.assertEqual(before, after)

    def test_named_schema_selection_and_fresh_local_schema_reads(self) -> None:
        self.config.write_text(
            '[tool.graphql-desk]\n[[tool.graphql-desk.schemas]]\nname="first"\n'
            'schema="schema.graphql"\nschema_output="graphql_desk_generated/first.pyi"\n'
            '[[tool.graphql-desk.schemas]]\nname="second"\nschema="missing.graphql"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n',
            encoding="utf8",
        )
        for argv in (["doctor", "--schema", "first"], ["--schema", "first", "doctor"]):
            code, out, err = self.invoke(argv)
            self.assertEqual((code, out), (1, ""))
            self.assertIn("schema first: ready", err)
            self.assertNotIn("schema second:", err)
        _code, _out, err = self.invoke(["doctor"])
        self.assertIn("schema second: unavailable", err)
        self.schema.write_text("PRIVATE_MARKER {", encoding="utf8")
        code, out, err = self.invoke(["doctor", "--schema", "first"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("schema first: unavailable", err)
        self.assertNotIn("PRIVATE_MARKER", err)
        code, out, err = self.invoke(["doctor", "--schema", "PRIVATE_MARKER"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("configuration: unavailable", err)
        self.assertNotIn("PRIVATE_MARKER", err)

    def test_turbo_reuses_only_exact_inputs_and_intact_outputs(self) -> None:
        original = self.config.read_text("utf8")
        enabled = original + 'cache_enabled=true\ncache_output="cache/types.json"\n'
        package = self.root / "graphql_desk_generated"
        cache = self.root / "cache/types.json"
        fragment = self.root / "card.py"
        source = self.root / "queries.py"
        factory = "from graphql_desk_generated.default import graphql\n"
        fragment.write_text(
            factory + 'card = graphql("fragment Card on Query { title }")\n', "utf8"
        )
        query = (
            factory
            + 'from card import card\nq = graphql("query Q { ...Card }", (card,))\n'
        )
        source.write_text(query, "utf8")

        def files() -> dict[Path, bytes]:
            return {
                p.relative_to(package): p.read_bytes()
                for p in package.rglob("*")
                if p.is_file()
            }

        generate_output(config=self.config)
        baseline = files()
        self.assertIn("disabled", self.invoke(["turbo"])[2])
        self.assertFalse(cache.exists())
        self.config.write_text(enabled, "utf8")
        self.assertIn("Index unavailable", self.invoke(["doctor"])[2])
        self.assertFalse(cache.exists())
        self.assertEqual(
            self.invoke(
                ["generate", "turbo", "-c", str(self.config), "-o", str(cache), "-w"]
            ),
            (0, "", ""),
        )
        self.assertEqual(files(), baseline)
        self.assertIn("Index present", self.invoke(["doctor"])[2])
        self.assertNotIn("Card", cache.read_text("utf8"))
        with patch(
            "graphql_desk.cli.generate_project_factory_artifacts",
            side_effect=AssertionError("cache miss"),
        ):
            generate_output(config=self.config)
        self.assertEqual(files(), baseline)

        from graphql_desk.factory_generation import generate_project_factory_artifacts

        with patch(
            "graphql_desk.cli.generate_project_factory_artifacts",
            wraps=generate_project_factory_artifacts,
        ) as render:
            for path, replacement in (
                (source, query.replace("query Q", "query Other")),
                (
                    fragment,
                    fragment.read_text("utf8").replace("{ title }", "{ alias: title }"),
                ),
                (self.schema, "type Query { title: String! }"),
                (self.config, enabled + 'scalars={String="builtins.str"}\n'),
            ):
                old = path.read_text("utf8")
                path.write_text(replacement, "utf8")
                render.reset_mock()
                generate_output(config=self.config)
                render.assert_called_once()
                path.write_text(old, "utf8")
                generate_turbo(config=self.config)
            with patch("graphql_desk.turbo.graphql.__version__", "future"):
                render.reset_mock()
                generate_output(config=self.config)
                render.assert_called_once()

        stub = package / "default.pyi"
        stub.write_text("user change", "utf8")
        with self.assertRaises(OutputGenerationError):
            generate_output(config=self.config)
        self.assertEqual(stub.read_text("utf8"), "user change")

    def test_all_selected_indexes_must_match_the_same_package(self) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\ncache_enabled=true\n"
            + "".join(
                f'[[tool.graphql-desk.schemas]]\nname="{name}"\nschema="schema.graphql"\n'
                f'schema_output="graphql_desk_generated/{name}.pyi"\n'
                f'cache_output="{name}.json"\n'
                for name in ("alpha", "beta")
            ),
            "utf8",
        )
        generate_turbo(config=self.config)
        with patch(
            "graphql_desk.cli.generate_project_factory_artifacts",
            side_effect=AssertionError("cache miss"),
        ):
            generate_output(config=self.config)
        (self.root / "beta.json").unlink()
        with patch(
            "graphql_desk.cli.publish_output_package", return_value=""
        ) as publish:
            generate_output(config=self.config)
            publish.assert_called_once()
        with self.assertRaises(OutputGenerationError):
            generate_turbo(config=self.config, output=self.root / "alpha.json")

    def test_disabled_cache_does_not_restrict_reserved_paths(self) -> None:
        self.config.write_text(
            self.config.read_text("utf8")
            + 'cache_enabled=false\ncache_output="test/../types.json"\n',
            "utf8",
        )
        generate_output(config=self.config)
        self.assertIn("Turbo is disabled", self.invoke(["doctor"])[2])
        self.assertFalse((self.root / "types.json").exists())

    def test_turbo_invalidates_beyond_the_introspection_depth(self) -> None:
        self.config.write_text(
            self.config.read_text("utf8")
            + 'cache_enabled=true\ncache_output="types.json"\n',
            "utf8",
        )
        schema = "type Query { s: String i: Int field: [[[[[[[[[[String]]]]]]]]]] }"
        self.schema.write_text(schema, "utf8")
        generate_turbo(config=self.config)
        cache = self.root / "types.json"
        before = json.loads(cache.read_bytes())["inputs"]
        self.schema.write_text(schema.replace("[String]", "[Int]"), "utf8")
        generate_turbo(config=self.config)
        self.assertNotEqual(before, json.loads(cache.read_bytes())["inputs"])

    def test_turbo_preserves_unowned_files_and_skips_warnings(self) -> None:
        config = self.config.read_text("utf8")
        cache = self.root / "types.json"
        self.config.write_text(
            config + 'cache_enabled=true\ncache_output="types.json"\n', "utf8"
        )
        cache.write_text("not ours", "utf8")
        with self.assertRaises(OutputGenerationError) as raised:
            generate_turbo(config=self.config)
        self.assertIn("Turbo unavailable", raised.exception.diagnostics[0])
        generate_output(config=self.config)
        self.assertEqual(cache.read_text("utf8"), "not ours")
        cache.unlink()
        self.assertEqual(self.invoke(["turbo", "--output", "other.json"])[0], 1)
        self.assertFalse((self.root / "other.json").exists())
        generate_turbo(config=self.config)
        before = cache.read_bytes()
        (self.root / "queries.py").write_text(
            "from graphql_desk import graphql\ngraphql(load_query())\n", "utf8"
        )
        self.assertEqual(self.invoke(["turbo", "--fail-on-warn"])[0], 1)
        self.assertIn("Skipping cache publication", self.invoke(["turbo"])[2])
        self.assertEqual(cache.read_bytes(), before)
        _, _, enabled = self.invoke(["generate-output"])
        self.config.write_text(config, "utf8")
        self.assertEqual(self.invoke(["generate-output"])[2], enabled)

    def test_generate_output_writes_stable_owned_package_from_project_sources(
        self,
    ) -> None:
        queries = self.root / "queries.py"
        queries.write_text(
            "from graphql_desk_generated.default import graphql\n"
            'Users = graphql("query Users { title }")\n',
            encoding="utf8",
        )
        package = self.root / "graphql_desk_generated"
        generate_output(config=self.config)
        generated = {
            path.relative_to(package).as_posix(): path.read_bytes()
            for path in package.rglob("*")
            if path.is_file()
        }
        self.assertIn("default.py", generated)
        self.assertIn("default.pyi", generated)
        self.assertIn("sources/queries.pyi", generated)
        self.assertIn(".graphql-desk-manifest.json", generated)
        stub = generated["default.pyi"].decode("utf8")
        self.assertIn("query Users { title }", stub)
        manifest = json.loads(generated[".graphql-desk-manifest.json"])
        self.assertEqual(manifest["owner"], "graphql-desk-generated-output")
        self.assertEqual(manifest["mode"], "retained")

        generate_output(config=self.config, disable_preprocessing=True)
        repeated = {
            path.relative_to(package).as_posix(): path.read_bytes()
            for path in package.rglob("*")
            if path.is_file()
        }
        self.assertEqual(generated.keys(), repeated.keys())
        self.assertEqual(
            {
                name: value
                for name, value in generated.items()
                if name != ".graphql-desk-manifest.json"
            },
            {
                name: value
                for name, value in repeated.items()
                if name != ".graphql-desk-manifest.json"
            },
        )
        self.assertTrue(
            json.loads(repeated[".graphql-desk-manifest.json"])["disable_preprocessing"]
        )

    def test_generate_output_piped_stub_and_ts_only_flag(self) -> None:
        code, out, err = self.invoke(["generate", "output", "--disable-preprocessing"])
        self.assertEqual(code, 0, err)
        self.assertIn("graphql: __graphql_desk_Factory", out)
        self.assertEqual(err, "")
        self.assertFalse((self.root / "graphql_desk_generated").exists())

        code, out, err = self.invoke(["generate-output", "--force-ts-format"])
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("Python stubs", err)

    def test_generate_output_rejects_unowned_package_files(self) -> None:
        generate_output(config=self.config)
        foreign = self.root / "graphql_desk_generated" / "user.py"
        foreign.write_text("value = 1\n", encoding="utf8")
        with self.assertRaises(OutputGenerationError):
            generate_output(config=self.config)
        self.assertEqual(foreign.read_text(encoding="utf8"), "value = 1\n")

    def test_generate_output_rechecks_package_before_replacement(self) -> None:
        generate_output(config=self.config)
        package = self.root / "graphql_desk_generated"
        validate_patch = patch("graphql_desk.output_generation.verified_manifest")
        validate_mock = validate_patch.start()
        self.addCleanup(validate_patch.stop)
        validate_existing = validate_patch.get_original()[0]
        calls = 0

        def add_concurrent_file(root: Path, generated_package: str) -> None:
            nonlocal calls
            calls += 1
            if calls == 2:
                (package / "concurrent.py").write_text("value = 2\n", encoding="utf8")
            validate_existing(root, generated_package)

        validate_mock.side_effect = add_concurrent_file
        with self.assertRaises(OutputGenerationError):
            generate_output(config=self.config)
        self.assertEqual(
            (package / "concurrent.py").read_text(encoding="utf8"), "value = 2\n"
        )

    def test_generate_output_preserves_destination_created_during_swap(self) -> None:
        generate_output(config=self.config)
        package = self.root / "graphql_desk_generated"
        replace_path = Path.replace
        injected = False

        def create_concurrent_package(source: Path, destination: Path) -> Path:
            nonlocal injected
            if not injected and source.name == "package" and destination == package:
                injected = True
                package.mkdir()
                (package / "concurrent.py").write_text("value = 3\n", encoding="utf8")
                raise FileExistsError("injected concurrent destination")
            return replace_path(source, destination)

        with patch.object(Path, "replace", new=create_concurrent_package):
            with self.assertRaises(OutputGenerationError) as caught:
                generate_output(config=self.config)

        self.assertTrue((package / "default.pyi").is_file())
        self.assertIn("previous package was restored", caught.exception.diagnostics[0])
        recovery_roots = tuple(self.root.glob(".graphql-desk-conflict-*/package"))
        self.assertEqual(len(recovery_roots), 1)
        self.assertEqual(
            (recovery_roots[0] / "concurrent.py").read_text(encoding="utf8"),
            "value = 3\n",
        )

    def test_generate_output_keeps_backup_if_conflict_recovery_move_fails(self) -> None:
        generate_output(config=self.config)
        package = self.root / "graphql_desk_generated"
        replace_path = Path.replace
        injected = False

        def fail_recovery_move(source: Path, destination: Path) -> Path:
            nonlocal injected
            if not injected and source.name == "package" and destination == package:
                injected = True
                package.mkdir()
                (package / "concurrent.py").write_text("value = 4\n", encoding="utf8")
                raise FileExistsError("injected concurrent destination")
            elif (
                injected
                and source == package
                and destination.parent.name.startswith(".graphql-desk-conflict-")
            ):
                raise PermissionError("injected recovery move failure")
            return replace_path(source, destination)

        with patch.object(Path, "replace", new=fail_recovery_move):
            with self.assertRaises(OutputGenerationError) as caught:
                generate_output(config=self.config)

        message = caught.exception.diagnostics[0]
        self.assertIn("previous package is preserved at", message)
        preserved = Path(message.split("preserved at ", 1)[1].rstrip("."))
        self.assertTrue((preserved / "default.pyi").is_file())
        self.assertEqual(
            (package / "concurrent.py").read_text(encoding="utf8"), "value = 4\n"
        )

    def test_generate_output_requires_canonical_selected_schema_output(self) -> None:
        code, out, err = self.invoke(
            ["generate-output", "--output", "graphql_desk_generated/other.pyi"]
        )
        self.assertEqual((code, out), (1, ""))
        self.assertIn("command failed", err)

        self.config.write_text(
            "[tool.graphql-desk]\n"
            '[[tool.graphql-desk.schemas]]\nname="first"\n'
            'schema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/first.pyi"\n'
            '[[tool.graphql-desk.schemas]]\nname="second"\n'
            'schema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n',
            encoding="utf8",
        )
        code, out, err = self.invoke(["generate-output"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("command failed", err)
        code, out, err = self.invoke(
            [
                "generate-output",
                "--schema",
                "first",
                "--output",
                "graphql_desk_generated/first.pyi",
            ]
        )
        self.assertEqual((code, out), (0, ""), err)

    def test_invalid_inactive_missing_config_and_static_mapping_symbols(self) -> None:
        for text in ("[INVALID_PRIVATE_MARKER", "[project]\nname='inactive'\n"):
            self.config.write_text(text, encoding="utf8")
            code, out, err = self.invoke(["doctor", "--config", str(self.config)])
            self.assertEqual((code, out), (1, ""))
            self.assertIn("configuration: unavailable", err)
            self.assertNotIn("PRIVATE_MARKER", err)
        code, out, err = self.invoke(["doctor", "--config", "missing.toml"])
        self.assertEqual((code, out), (1, ""))
        self.assertIn("configuration: unavailable", err)
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={String="local_types.Text"}\n',
            encoding="utf8",
        )
        with patch(
            "importlib.import_module", side_effect=AssertionError("No project import")
        ):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn("captured local mapping symbols unavailable", err)
        self.assertNotIn("local_types", sys.modules)

    def test_explicit_config_preserves_external_root_scope(self) -> None:
        project = self.root / "project"
        external = self.root / "external"
        project.mkdir()
        external.mkdir()
        (project / "schema.graphql").write_text(
            "type Query { x: String }", encoding="utf8"
        )
        (project / "pyproject.toml").write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'source_roots=["../external"]\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        code, out, err = self.invoke(["doctor"], project)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("configuration: unavailable", err)
        code, out, err = self.invoke(["doctor", "--config", "pyproject.toml"], project)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("configuration: ready (explicit)", err)
        self.assertIn("schema default: ready", err)

    def test_persisted_standalone_imports_register_only_explicit_same_schema_ids(
        self,
    ) -> None:
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'documents=["query.graphql", "card.graphql"]\n'
            'persisted_output="persisted.json"\n',
            encoding="utf-8",
        )
        source = "query Read { ...Card }"
        fragment = "fragment Card on Query { title }"
        (self.root / "query.graphql").write_text(
            source + "\nquery Unused { title }\n", encoding="utf-8"
        )
        (self.root / "card.graphql").write_text(fragment, encoding="utf-8")
        manifest = self.root / "persisted.json"
        identifier = editor_sha256_id(source, (fragment,))
        declarations = self.root / "register.py"
        declaration_source = (
            "from graphql_desk_generated.default import graphql\n"
            "from graphql_desk_generated.documents.default import "
            "operation_Read as selected\n"
            "from graphql_desk_generated.documents import default as docs\n"
            'saved = graphql.persisted("id-read", selected)\n'
            f"hashed = graphql.persisted({identifier!r}, docs.operation_Read)\n"
        )
        declarations.write_text(declaration_source, encoding="utf-8")
        code, stdout, stderr = self.invoke(
            ["generate-output", "--output", "graphql_desk_generated/default.pyi"]
        )
        self.assertEqual((code, stdout, stderr), (0, "", ""))
        self.assertTrue(
            (self.root / "graphql_desk_generated/documents/default.py").is_file()
        )
        self.assertEqual(self.invoke(["check"]), (0, "", ""))
        self.assertEqual(self.invoke(["generate-persisted"]), (0, "", ""))
        text = manifest_document_bytes(source, (fragment,))
        self.assertEqual(
            json.loads(manifest.read_text(encoding="utf-8")),
            {"id-read": text, identifier: text},
        )
        package = self.root / "graphql_desk_generated/persisted"
        runtime = (package / "default.py").read_text(encoding="utf-8")
        stub = (package / "default.pyi").read_text(encoding="utf-8")
        self.assertIn("saved = __graphql_desk_persisted_id('id-read')", runtime)
        self.assertIn(
            "saved: __graphql_desk_PersistedDocument[savedResult, savedVariables]", stub
        )
        self.assertNotIn(source, runtime + stub)
        self.assertNotIn("Unused", runtime + stub)

        original = manifest.read_bytes()
        declarations.write_text(
            declaration_source.replace(identifier, "sha256:" + "0" * 64),
            encoding="utf-8",
        )
        code, stdout, stderr = self.invoke(["check", "--format", "json"])
        self.assertEqual((code, stderr), (1, ""))
        (diagnostic,) = json.loads(stdout)
        self.assertEqual(
            (
                diagnostic["code"],
                diagnostic["file"],
                diagnostic["line"],
                diagnostic["column"],
            ),
            ("persisted-hash-mismatch", "register.py", 5, 28),
        )
        self.assertEqual(self.invoke(["generate-persisted"])[0], 1)
        self.assertEqual(manifest.read_bytes(), original)
        declarations.write_text(
            declaration_source.replace("operation_Read", "operation_Unlisted"),
            encoding="utf-8",
        )
        self.assertEqual(self.invoke(["generate-persisted"])[0], 1)
        self.assertEqual(manifest.read_bytes(), original)

    def test_persisted_standalone_import_preserves_other_project_schema_boundaries(
        self,
    ) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\n"
            '[[tool.graphql-desk.schemas]]\nname="public"\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/public.pyi"\n'
            'persisted_output="public.json"\n'
            '[[tool.graphql-desk.schemas]]\nname="admin"\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/admin.pyi"\n'
            'persisted_output="admin.json"\ndocuments=["admin.graphql"]\n',
            encoding="utf-8",
        )
        (self.root / "admin.graphql").write_text(
            "query Read { title }", encoding="utf-8"
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk_generated.public import graphql\n"
            "from graphql_desk_generated.documents.admin import operation_Read\n"
            'registered = graphql.persisted("id", operation_Read)\n',
            encoding="utf-8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn(
            "operations:3:38: Persisted declaration and document use different schemas",
            stderr,
        )
        self.assertFalse((self.root / "public.json").exists())
        self.assertFalse((self.root / "admin.json").exists())

    def test_generate_persisted_writes_normalized_manifest(self) -> None:
        self.schema.write_text(
            "type User { id: ID! } type Query { user: User }", encoding="utf8"
        )
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { user { id } }")\n'
            'registered = graphql.persisted("public-id", query)\n',
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout, stderr), (0, "", ""))
        self.assertEqual(
            output.read_text(encoding="utf8"),
            '{\n  "public-id": "query Q {\\n  user {\\n    id\\n  }\\n}"\n}\n',
        )

    def test_generate_persisted_writes_source_free_typed_bindings(self) -> None:
        self.schema.write_text(
            "type User { id: ID! name: String! } type Query { user(id: ID!): User }",
            encoding="utf8",
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query GetUser($id: ID!) { user(id: $id) { id name } }")\n'
            'saved_user = graphql.persisted("public-id", query)\n'
            'name_query = graphql("query GetUserName($id: ID!) '
            '{ user(id: $id) { name } }")\n'
            'saved_name = graphql.persisted("name-id", name_query)\n',
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(["generate-persisted"])

        self.assertEqual((code, stdout, stderr), (0, "", ""))
        package = self.root / "graphql_desk_generated" / "persisted"
        runtime = (package / "default.py").read_text(encoding="utf8")
        stub = (package / "default.pyi").read_text(encoding="utf8")
        self.assertIn("saved_user = __graphql_desk_persisted_id('public-id')", runtime)
        self.assertNotIn("query GetUser", runtime)
        self.assertNotIn("query GetUser", stub)
        self.assertIn(
            "saved_user: __graphql_desk_PersistedDocument["
            "saved_userResult, saved_userVariables]",
            stub,
        )
        self.assertIn("saved_userResult = TypedDict", stub)
        self.assertIn("saved_userVariables", stub)
        self.assertIn("saved_nameResult = TypedDict", stub)
        self.assertIn("saved_nameVariables", stub)
        imported = subprocess.run(
            [
                sys.executable,
                "-c",
                "from graphql_desk_generated.persisted.default import "
                "saved_user, saved_name; "
                "assert saved_user.persisted_id == 'public-id'; "
                "assert saved_name.persisted_id == 'name-id'; "
                "assert not hasattr(saved_user, 'ast')",
            ],
            cwd=self.root,
            capture_output=True,
            text=True,
            encoding="utf8",
        )
        self.assertEqual(imported.returncode, 0, imported.stdout + imported.stderr)

        (self.root / "graphql_desk_generated" / "__init__.py").write_text(
            "", encoding="utf8"
        )
        (self.root / "consumer.py").write_text(
            "from typing import TypeVar\n"
            "from typing_extensions import assert_type\n"
            "from graphql_desk import PersistedDocument\n"
            "from graphql_desk_generated.persisted.default import (\n"
            " saved_user, saved_userResult, saved_userVariables,\n"
            " saved_name, saved_nameResult, saved_nameVariables)\n"
            "R = TypeVar('R')\nV = TypeVar('V')\n"
            "def execute(document: PersistedDocument[R, V], variables: V) -> R:\n"
            " raise NotImplementedError\n"
            "assert_type(execute(saved_user, "
            "saved_userVariables(id='1')), saved_userResult)\n"
            "assert_type(execute(saved_name, "
            "saved_nameVariables(id='2')), saved_nameResult)\n",
            encoding="utf8",
        )
        (self.root / "pyrightconfig.json").write_text(
            '{"include":["consumer.py"],"typeCheckingMode":"strict",'
            '"pythonVersion":"3.10"}',
            encoding="utf8",
        )
        for args in (
            [
                sys.executable,
                "-m",
                "mypy",
                "--strict",
                "--no-incremental",
                "consumer.py",
            ],
            [
                sys.executable,
                "-m",
                "pyright",
                "--project",
                "pyrightconfig.json",
                "--pythonpath",
                sys.executable,
            ],
        ):
            result = subprocess.run(
                args,
                cwd=self.root,
                capture_output=True,
                text=True,
                encoding="utf8",
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        (self.root / "bad_consumer.py").write_text(
            "from typing import TypeVar\n"
            "from graphql_desk import PersistedDocument\n"
            "from graphql_desk_generated.persisted.default import saved_user\n"
            "R = TypeVar('R')\nV = TypeVar('V')\n"
            "def execute(document: PersistedDocument[R, V], variables: V) -> R:\n"
            " raise NotImplementedError\n"
            "execute(saved_user, {'id': 1})\n",
            encoding="utf8",
        )
        (self.root / "pyrightconfig.json").write_text(
            '{"include":["bad_consumer.py"],"typeCheckingMode":"strict",'
            '"pythonVersion":"3.10"}',
            encoding="utf8",
        )
        for args in (
            [
                sys.executable,
                "-m",
                "mypy",
                "--strict",
                "--no-incremental",
                "bad_consumer.py",
            ],
            [
                sys.executable,
                "-m",
                "pyright",
                "--project",
                "pyrightconfig.json",
                "--pythonpath",
                sys.executable,
            ],
        ):
            result = subprocess.run(
                args,
                cwd=self.root,
                capture_output=True,
                text=True,
                encoding="utf8",
            )
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_persisted_bindings_preserve_unowned_existing_files(self) -> None:
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="manifest.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'saved = graphql.persisted("id", query)\n',
            encoding="utf8",
        )
        binding = self.root / "graphql_desk_generated" / "persisted" / "default.py"
        binding.parent.mkdir(parents=True)
        binding.write_text("handwritten module\n", encoding="utf8")

        code, stdout, stderr = self.invoke(["generate-persisted"])

        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("command failed", stderr)
        self.assertEqual(binding.read_text(encoding="utf8"), "handwritten module\n")
        self.assertFalse((self.root / "manifest.json").exists())

    def test_persisted_binding_rejects_schema_type_name_collision(self) -> None:
        self.schema.write_text(
            "enum savedResult { OK } type Query { result: savedResult }",
            encoding="utf8",
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="manifest.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { result }")\n'
            'saved = graphql.persisted("id", query)\n',
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(["generate-persisted"])

        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("command failed", stderr)
        self.assertFalse((self.root / "manifest.json").exists())
        self.assertFalse(
            (
                self.root / "graphql_desk_generated" / "persisted" / "default.pyi"
            ).exists()
        )

    def test_persisted_callable_uses_cli_facts_and_raises_structured_errors(
        self,
    ) -> None:
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("id", query)\n',
            encoding="utf8",
        )

        generate_persisted(config=self.config)
        previous = output.read_text(encoding="utf8")
        self.assertIn('"id"', previous)

        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            "dynamic_id = load_id()\n"
            "graphql.persisted(dynamic_id, query)\n",
            encoding="utf8",
        )
        with self.assertRaises(PersistedGenerationError) as raised:
            generate_persisted(config=self.config)
        self.assertTrue(raised.exception.diagnostics)
        self.assertEqual(output.read_text(encoding="utf8"), previous)

    def test_generate_persisted_alias_selects_only_requested_schema(self) -> None:
        alpha_output = self.root / "graphql_desk_generated" / "persisted" / "alpha.json"
        self.config.write_text(
            "[tool.graphql-desk]\n"
            '[[tool.graphql-desk.schemas]]\nname="alpha"\n'
            'schema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/alpha.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/alpha.json"\n'
            '[[tool.graphql-desk.schemas]]\nname="beta"\n'
            'schema="missing.graphql"\n'
            'schema_output="graphql_desk_generated/beta.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/beta.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk_generated.alpha import graphql as alpha\n"
            'query = alpha("query Q { title }")\n'
            'alpha.persisted("alpha-id", query)\n',
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(
            ["generate", "persisted", "--schema", "alpha"]
        )

        self.assertEqual((code, stdout, stderr), (0, "", ""))
        self.assertEqual(
            alpha_output.read_text(encoding="utf8"),
            '{\n  "alpha-id": "query Q {\\n  title\\n}"\n}\n',
        )
        self.assertFalse(
            (self.root / "graphql_desk_generated/persisted/beta.json").exists()
        )

    def test_persisted_output_cannot_overwrite_excluded_python_source(self) -> None:
        excluded = self.root / "excluded.py"
        excluded.write_text("authored source\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'include=["**/*.py"]\nexclude=["excluded.py"]\n',
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(
            ["generate-persisted", "--output", str(excluded)]
        )

        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("command failed", stderr)
        self.assertEqual(excluded.read_text(encoding="utf8"), "authored source\n")

    def test_persisted_output_resolves_symlink_destination(self) -> None:
        target = self.root / "manifest.json"
        target.write_text("previous manifest\n", encoding="utf8")
        link = self.root / "manifest-link.json"
        try:
            link.symlink_to(target)
        except (NotImplementedError, OSError):
            self.skipTest("File symlinks are unavailable")
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("id", query)\n',
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(
            ["generate-persisted", "--output", str(link)]
        )

        self.assertEqual((code, stdout, stderr), (0, "", ""))
        self.assertTrue(link.is_symlink())
        self.assertIn('"id"', target.read_text(encoding="utf8"))

    def test_multi_output_replace_failure_restores_previous_manifests(self) -> None:
        first = self.root / "first.json"
        second = self.root / "second.json"
        self.config.write_text(
            "[tool.graphql-desk]\n"
            '[[tool.graphql-desk.schemas]]\nname="first"\n'
            'schema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/first.pyi"\n'
            'persisted_output="first.json"\n'
            '[[tool.graphql-desk.schemas]]\nname="second"\n'
            'schema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n'
            'persisted_output="second.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk_generated.first import graphql as first\n"
            "from graphql_desk_generated.second import graphql as second\n"
            'first_query = first("query First { title }")\n'
            'second_query = second("query Second { title }")\n'
            'first.persisted("first-id", first_query)\n'
            'second.persisted("second-id", second_query)\n',
            encoding="utf8",
        )
        replace = os.replace
        for failure in (PermissionError, KeyboardInterrupt):
            with self.subTest(failure=failure.__name__):
                first.write_text("old first", encoding="utf8")
                second.write_text("old second", encoding="utf8")
                failed = False

                def fail_second(
                    source: str | os.PathLike[str], target: str | os.PathLike[str]
                ) -> None:
                    nonlocal failed
                    if (
                        Path(target) == second
                        and str(source).endswith(".tmp")
                        and not failed
                    ):
                        failed = True
                        raise failure("target in use")
                    replace(source, target)

                with patch("graphql_desk.cli.os.replace", side_effect=fail_second):
                    code, stdout, stderr = self.invoke(["generate-persisted"])

                expected = 130 if failure is KeyboardInterrupt else 1
                self.assertEqual((code, stdout), (expected, ""))
                self.assertIn(
                    "cancelled" if failure is KeyboardInterrupt else "command failed",
                    stderr,
                )
                self.assertEqual(first.read_text(encoding="utf8"), "old first")
                self.assertEqual(second.read_text(encoding="utf8"), "old second")

    def test_generate_persisted_can_write_machine_stdout_and_disable_normalization(
        self,
    ) -> None:
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        source = "# keep spacing\nquery Q{title}"
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            f"query = graphql({source!r})\n"
            'graphql.persisted("public-id", query)\n',
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(
            ["generate-persisted", "--disable-normalization"]
        )
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(
            stdout,
            '{\n  "public-id": "# keep spacing\\nquery Q{title}"\n}\n',
        )

    def test_invalid_persisted_operation_and_client_transform_do_not_write(
        self,
    ) -> None:
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { missing }")\n'
            'graphql.persisted("id", query)\n',
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("Cannot query field", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

        self.config.write_text(
            self.config.read_text(encoding="utf8").replace(
                'schema_output="graphql_desk_generated/default.pyi"',
                'schema_output="graphql_desk_generated/default.pyi"\n'
                'client_directives=["clientOnly"]',
            ),
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("id", query)\n',
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("client transforms", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

    def test_persisted_conflict_preserves_existing_manifest(self) -> None:
        self.schema.write_text(
            "type User { id: ID! } type Query { user: User title: String }",
            encoding="utf8",
        )
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'one = graphql("query One { title }")\n'
            'two = graphql("query Two { user { id } }")\n'
            'graphql.persisted("same-id", one)\n'
            'graphql.persisted("same-id", two)\n',
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("Persisted ID conflicts", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

    def test_dynamic_persisted_id_preserves_existing_output(self) -> None:
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("valid-id", query)\n'
            "dynamic_id = load_id()\n"
            "graphql.persisted(dynamic_id, query)\n",
            encoding="utf8",
        )
        code, stdout, stderr = self.invoke(["generate-persisted"])
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("static string", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

    def test_fail_on_warn_preserves_output_for_unrelated_dynamic_document(self) -> None:
        self.schema.write_text("type Query { title: String }", encoding="utf8")
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("valid-id", query)\n'
            "graphql(load_query())\n",
            encoding="utf8",
        )

        code, stdout, stderr = self.invoke(["generate-persisted", "--fail-on-warn"])

        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("Source warnings prevent persisted output", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

    def test_invalid_python_preserves_existing_persisted_output(self) -> None:
        output = self.root / "graphql_desk_generated" / "persisted" / "default.json"
        output.parent.mkdir(parents=True)
        output.write_text("previous manifest\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'persisted_output="graphql_desk_generated/persisted/default.json"\n',
            encoding="utf8",
        )
        (self.root / "operations.py").write_text(
            "from graphql_desk import graphql\n"
            'query = graphql("query Q { title }")\n'
            'graphql.persisted("valid-id", query)\n',
            encoding="utf8",
        )
        (self.root / "broken.py").write_text(
            "this is not valid Python (\n", encoding="utf8"
        )

        code, stdout, stderr = self.invoke(["generate-persisted"])

        self.assertEqual((code, stdout), (1, ""))
        self.assertIn("Incomplete source analysis", stderr)
        self.assertEqual(output.read_text(encoding="utf8"), "previous manifest\n")

    def test_mapping_declarations_use_schema_policy_without_imports_or_writes(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\nenum Color { RED BLUE }\n"
            "input Filter { date: Date color: Color }\n"
            "type Query { date(filter: Filter): Date }",
            encoding="utf8",
        )
        for mappings, ready in (
            ("", False),
            (
                'scalars={Date="external_types.Date"}\nenums={Color="external_types.Color"}',
                True,
            ),
            (
                'scalars={Date="external_types.Date", Missing="PRIVATE_MARKER.Type"}',
                False,
            ),
            (
                'scalars={Date="external_types.Date", Color="external_types.Color"}',
                False,
            ),
            (
                'scalars={Date="external_types.Date"}\nenums={Date="external_types.Date"}',
                False,
            ),
        ):
            with self.subTest(mappings=mappings):
                self.config.write_text(
                    '[tool.graphql-desk]\nschema="schema.graphql"\n'
                    'schema_output="graphql_desk_generated/default.pyi"\n'
                    + mappings
                    + "\n",
                    encoding="utf8",
                )
                before = {
                    p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()
                }
                with patch(
                    "importlib.import_module", side_effect=AssertionError("No imports")
                ):
                    code, out, err = self.invoke(["doctor"])
                self.assertEqual((code, out), (1, ""))
                self.assertIn("schema default: ready", err)
                self.assertIn(
                    "mapping declarations ready"
                    if ready
                    else "mapping declarations unavailable",
                    err,
                )
                self.assertNotIn("PRIVATE_MARKER", err)
                if ready:
                    self.assertIn(
                        "external mapping symbols unverified: 2",
                        err,
                    )
                self.assertEqual(
                    before,
                    {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()},
                )

    def test_doctor_resolves_local_mapping_names_without_importing_project_code(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\nenum Color { RED BLUE }\n"
            "type Query { date: Date color: Color }",
            encoding="utf8",
        )
        local_types = self.root / "local_types.py"
        local_types.write_text(
            "class DateInput: ...\nclass DateOutput: ...\nclass Color: ...\n",
            encoding="utf8",
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date={input="local_types.DateInput",output="local_types.DateOutput"}}\n'
            'enums={Color="local_types.Color"}\n',
            encoding="utf8",
        )
        with patch("importlib.import_module", side_effect=AssertionError("No imports")):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn(
            "captured local mapping symbols resolved (static names only): 3",
            err,
        )
        self.assertNotIn("external mapping symbols unverified", err)
        self.assertNotIn("local_types", sys.modules)

        self.config.write_text(
            self.config.read_text(encoding="utf8").replace(
                "local_types.DateOutput", "local_types.MissingOutput"
            ),
            encoding="utf8",
        )
        with patch("importlib.import_module", side_effect=AssertionError("No imports")):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn(
            "captured local mapping symbols unavailable: missing=1",
            err,
        )

    def test_doctor_resolves_interpreter_stub_types_without_importing_them(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\ntype Query { date: Date }", encoding="utf8"
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date="vendor_types.Date"}\n',
            encoding="utf8",
        )
        with tempfile.TemporaryDirectory() as directory:
            package = Path(directory) / "vendor_types"
            package.mkdir()
            (package / "__init__.pyi").write_text(
                "from .types import Date\n", encoding="utf8"
            )
            (package / "types.pyi").write_text(
                "raise RuntimeError('must not execute')\nclass Date: ...\n",
                encoding="utf8",
            )
            with patch("graphql_desk.cli.sys.path", [directory, *sys.path]):
                code, out, err = self.invoke(["doctor"])

        self.assertEqual((code, out), (1, ""))
        self.assertIn(
            "interpreter mapping symbols resolved (static names only): 1", err
        )
        self.assertNotIn("external mapping symbols unverified", err)

    def test_doctor_resolves_local_type_with_external_stub_base(self) -> None:
        self.schema.write_text(
            "scalar Date\ntype Query { date: Date }", encoding="utf8"
        )
        (self.root / "local_types.py").write_text(
            "from vendor_types import BaseModel\nclass Date(BaseModel): pass\n",
            encoding="utf8",
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date="local_types.Date"}\n',
            encoding="utf8",
        )
        with tempfile.TemporaryDirectory() as directory:
            vendor = Path(directory) / "vendor_types"
            vendor.mkdir()
            (vendor / "__init__.pyi").write_text(
                "from .models import BaseModel\n", encoding="utf8"
            )
            (vendor / "models.pyi").write_text(
                "raise RuntimeError('must not execute')\nclass BaseModel: ...\n",
                encoding="utf8",
            )
            with patch("graphql_desk.cli.sys.path", [directory, *sys.path]):
                code, out, err = self.invoke(["doctor"])

        self.assertEqual((code, out), (1, ""))
        self.assertIn(
            "interpreter mapping symbols resolved (static names only): 1", err
        )
        self.assertNotIn("mapping symbols unavailable", err)
        self.assertNotIn("vendor_types", sys.modules)

    def test_doctor_does_not_verify_site_package_shadowed_by_unselected_project_module(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\ntype Query { date: Date }", encoding="utf8"
        )
        (self.root / "main.py").write_text("pass\n", encoding="utf8")
        (self.root / "vendor_types.py").write_text(
            "class LocalDate: ...\n", encoding="utf8"
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'include=["main.py"]\n'
            'scalars={Date="vendor_types.InstalledDate"}\n',
            encoding="utf8",
        )
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "vendor_types.pyi").write_text(
                "class InstalledDate: ...\n", encoding="utf8"
            )
            with patch("graphql_desk.cli.sys.path", [directory, *sys.path]):
                _code, _out, err = self.invoke(["doctor"])

        self.assertIn("external mapping symbols unverified: 1", err)
        self.assertNotIn("interpreter mapping symbols resolved", err)

    def test_doctor_reports_external_non_type_without_claiming_verification(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\ntype Query { date: Date }", encoding="utf8"
        )
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date="vendor_types.Date"}\n',
            encoding="utf8",
        )
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "vendor_types.py").write_text(
                "raise RuntimeError('must not execute')\nDate = 1\n", encoding="utf8"
            )
            with patch("graphql_desk.cli.sys.path", [directory, *sys.path]):
                code, out, err = self.invoke(["doctor"])

        self.assertEqual((code, out), (1, ""))
        self.assertIn("interpreter mapping symbols unavailable: not-type=1", err)
        self.assertNotIn("interpreter mapping symbols resolved", err)

    def test_doctor_resolves_stub_only_mapping_symbols_and_package_reexports(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\nenum Color { RED BLUE }\n"
            "type Query { date: Date color: Color }",
            encoding="utf8",
        )
        (self.root / "models.pyi").write_text(
            "class DateInput: ...\nclass DateOutput: ...\n", encoding="utf8"
        )
        package = self.root / "colors"
        package.mkdir()
        (package / "__init__.pyi").write_text(
            "from .types import Color as Color\n", encoding="utf8"
        )
        (package / "types.pyi").write_text("class Color: ...\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date={input="models.DateInput",output="models.DateOutput"}}\n'
            'enums={Color="colors.Color"}\n',
            encoding="utf8",
        )
        with patch("importlib.import_module", side_effect=AssertionError("No imports")):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn(
            "captured local mapping symbols resolved (static names only): 3",
            err,
        )
        self.assertNotIn("external mapping symbols unverified", err)
        self.assertNotIn("colors", sys.modules)
        self.assertNotIn("models", sys.modules)

    def test_doctor_prefers_stub_and_reports_missing_or_invalid_stub_exports(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\ntype Query { date: Date }", encoding="utf8"
        )
        implementation = self.root / "models.py"
        implementation.write_text("class Date: ...\n", encoding="utf8")
        stub = self.root / "models.pyi"
        stub.write_text("class Other: ...\n", encoding="utf8")
        self.config.write_text(
            '[tool.graphql-desk]\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
            'scalars={Date="models.Date"}\n',
            encoding="utf8",
        )
        with patch("importlib.import_module", side_effect=AssertionError("No imports")):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn(
            "captured local mapping symbols unavailable: missing=1",
            err,
        )

        stub.write_text("class Date(: ...\n", encoding="utf8")
        with patch("importlib.import_module", side_effect=AssertionError("No imports")):
            _code, _out, err = self.invoke(["doctor"])
        self.assertIn(
            "captured local mapping symbols unavailable: unresolved=1",
            err,
        )

    def test_doctor_follows_submodule_import_aliases_in_stub_packages(self) -> None:
        cases = (
            (
                "relative",
                "relative/__init__.pyi",
                "from . import types as _types\nDate = _types.Date\n",
                "relative/types.pyi",
            ),
            (
                "absolute",
                "absolute/__init__.pyi",
                "from absolute import types as _types\nDate = _types.Date\n",
                "absolute/types.pyi",
            ),
            (
                "nested",
                "nested/child/__init__.pyi",
                "from .. import types as _types\nDate = _types.Date\n",
                "nested/types.pyi",
            ),
        )
        for package, init_path, init_text, types_path in cases:
            with self.subTest(package=package):
                for relative, content in (
                    (init_path, init_text),
                    (types_path, "class Date: ...\n"),
                ):
                    path = self.root / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(content, encoding="utf8")
                self.schema.write_text(
                    "scalar Date\ntype Query { date: Date }", encoding="utf8"
                )
                symbol_module = f"{package}.child" if package == "nested" else package
                self.config.write_text(
                    '[tool.graphql-desk]\nschema="schema.graphql"\n'
                    'schema_output="graphql_desk_generated/default.pyi"\n'
                    f'scalars={{Date="{symbol_module}.Date"}}\n',
                    encoding="utf8",
                )
                with patch(
                    "importlib.import_module",
                    side_effect=AssertionError("No imports"),
                ):
                    _code, _out, err = self.invoke(["doctor"])
                self.assertIn(
                    "captured local mapping symbols resolved (static names only): 1",
                    err,
                )
                self.assertNotIn("external mapping symbols unverified", err)
                self.assertNotIn(package, sys.modules)

    def test_explicit_any_report_preserves_mapping_directions_and_schema_selection(
        self,
    ) -> None:
        self.schema.write_text(
            "scalar Date\nenum Color { RED }\ntype Query { date: Date color: Color }",
            encoding="utf8",
        )
        self.config.write_text(
            '[tool.graphql-desk]\n[[tool.graphql-desk.schemas]]\nname="first"\n'
            'schema="schema.graphql"\nschema_output="graphql_desk_generated/first.pyi"\n'
            'scalars={Date={input="typing.Any",output="local_types.Date"}}\n'
            'enums={Color="typing.Any"}\n'
            '[[tool.graphql-desk.schemas]]\nname="second"\nschema="schema.graphql"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n'
            'scalars={Date={input="local_types.Date",output="typing.Any"}}\n',
            encoding="utf8",
        )
        _code, _out, err = self.invoke(["doctor", "--schema", "first"])
        self.assertIn("schema first: explicit Any scalar input mapping Date", err)
        self.assertIn("schema first: explicit Any enum mapping Color", err)
        self.assertNotIn("scalar output mapping", err)
        self.assertNotIn("schema second:", err)
        _code, _out, err = self.invoke(["doctor", "--schema", "second"])
        self.assertIn("schema second: explicit Any scalar output mapping Date", err)
        self.assertNotIn("scalar input mapping", err)
        self.assertNotIn("schema first:", err)

    def test_actual_http_access_has_one_pass_headers_and_redacted_failures(
        self,
    ) -> None:
        with endpoint() as (url, server):
            self.config.write_text(
                '[tool.graphql-desk]\nschema={url="' + url + '/PRIVATE_MARKER",'
                'headers={"X-Key"="${env:TOKEN}"}}\n'
                'schema_output="graphql_desk_generated/default.pyi"\n'
                'scalars={URL="typing.Any"}\n',
                encoding="utf8",
            )
            with patch.dict(
                os.environ,
                {"TOKEN": "${env:OTHER}", "OTHER": "PRIVATE_MARKER"},
            ):
                for _ in range(2):
                    code, out, err = self.invoke(["doctor"])
                    self.assertEqual((code, out), (1, ""))
                    self.assertIn("schema default: ready", err)
                    self.assertIn("mapping declarations ready", err)
                    self.assertIn("explicit Any scalar input mapping URL", err)
                    self.assertNotIn("PRIVATE_MARKER", err)
            self.assertEqual(len(server.records), 4)
            self.assertEqual(
                [record[1]["X-Key"] for record in server.records], ["${env:OTHER}"] * 4
            )
            without_token = dict(os.environ)
            without_token.pop("TOKEN", None)
            with patch.dict(os.environ, without_token, clear=True):
                _code, _out, err = self.invoke(["doctor"])
                self.assertIn("schema default: unavailable", err)
                self.assertNotIn("mapping declarations", err)
                self.assertNotIn("PRIVATE_MARKER", err)
            self.assertEqual(len(server.records), 4)
            server.mode = "auth"
            with patch.dict(os.environ, {"TOKEN": "PRIVATE_MARKER"}):
                _code, _out, err = self.invoke(["doctor"])
                self.assertIn("schema default: unavailable", err)
                self.assertNotIn("PRIVATE_MARKER", err)
            self.assertEqual(len(server.records), 5)

    def test_missing_distribution_and_module_entrypoint(self) -> None:
        with patch(
            "graphql_desk.cli.metadata.version",
            side_effect=metadata.PackageNotFoundError("PRIVATE_MARKER"),
        ):
            _code, _out, err = self.invoke(["doctor"])
            self.assertIn("installed mypy distribution: unavailable", err)
            self.assertNotIn("PRIVATE_MARKER", err)
        for command, expected in (
            (["--help"], 0),
            (["doctor"], 1),
            (["PRIVATE_MARKER"], 2),
        ):
            result = subprocess.run(
                [sys.executable, "-I", "-m", "graphql_desk", *command],
                cwd=self.root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
            self.assertNotIn("PRIVATE_MARKER", result.stdout + result.stderr)
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-c",
                "import graphql_desk.cli, graphql_desk.__main__; print('inert')",
            ],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "inert\n")
        self.assertEqual(result.stderr, "")

    def test_keyboard_interrupt_is_a_sanitized_exit_code(self) -> None:
        with patch(
            "graphql_desk.doctor.load_local_schema", side_effect=KeyboardInterrupt
        ):
            self.assertEqual(
                self.invoke(["doctor"]),
                (
                    130,
                    "",
                    "GraphQL Desk doctor\nDoctor cancelled.\n",
                ),
            )
