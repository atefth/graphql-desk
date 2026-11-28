"""Configuration facts remain deterministic, immutable and free of execution."""

import tempfile
import unittest
from dataclasses import FrozenInstanceError
from pathlib import Path
from types import MappingProxyType
from unittest.mock import patch

from graphql_desk.config import (
    SchemaOrigin,
    load_project_config,
    parse_project_config,
    parse_project_settings,
    resolve_schema_headers,
)

_BASE = """[tool.graphql-desk]
schema = "schema.graphql"
schema_output = "graphql_desk_generated/default.pyi"
"""


class ConfigTests(unittest.TestCase):
    def test_reserved_field_keys_are_validated_graphql_names(self) -> None:
        config = parse_project_config(
            _BASE + 'reserved_keys=["key", "createdAt"]\n', config_path=self.path
        )
        assert config is not None
        self.assertEqual(config.reserved_keys, ("key", "createdAt"))
        for value in ('"key"', '["user.name"]', '["@id"]', "[12]"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_project_config(
                    _BASE + f"reserved_keys={value}\n", config_path=self.path
                )

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.path = self.root / "pyproject.toml"

    def test_standalone_document_paths_are_explicit_and_schema_scoped(self) -> None:
        default = parse_project_config(_BASE, config_path=self.path)
        assert default is not None
        self.assertEqual(default.schemas[0].documents, ())
        config = parse_project_config(
            _BASE + 'documents = ["queries/get.graphql"]\n', config_path=self.path
        )
        assert config is not None
        self.assertEqual(
            config.schemas[0].documents, (self.root / "queries" / "get.graphql",)
        )
        for path in (
            "/query.graphql",
            "C:query.graphql",
            "../query.graphql",
            "queries/**/*.graphql",
            "queries/get.gql",
        ):
            with (
                self.subTest(path=path),
                self.assertRaisesRegex(ValueError, "exact project-relative"),
            ):
                parse_project_config(
                    _BASE + f'documents = ["{path}"]\n', config_path=self.path
                )

    def test_standalone_document_routes_cannot_collide(self) -> None:
        named = (
            "[tool.graphql-desk]\n"
            "[[tool.graphql-desk.schemas]]\n"
            'name = "default"\nschema = "schema.graphql"\n'
            'schema_output = "graphql_desk_generated/default.pyi"\n'
            'documents = ["queries/get.graphql"]\n'
            "[[tool.graphql-desk.schemas]]\n"
            'name = "admin"\nschema = "admin.graphql"\n'
            'schema_output = "graphql_desk_generated/admin.pyi"\n'
        )
        for text in (
            _BASE + 'documents = ["schema.graphql"]\n',
            _BASE + 'documents = ["graphql_desk_generated/query.graphql"]\n',
            _BASE + 'documents = ["build/graphql-desk/query.graphql"]\n',
            _BASE + 'documents = ["query.graphql", "./query.graphql"]\n',
            _BASE
            + 'documents = ["query.graphql"]\npersisted_output = "query.graphql"\n',
            named + 'documents = ["./queries/get.graphql"]\n',
            named.replace('"queries/get.graphql"', '"admin.graphql"'),
        ):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "collide"):
                parse_project_config(text, config_path=self.path)

    def test_standalone_document_symlink_cannot_escape_the_project(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.root.parent) as directory:
            external = Path(directory) / "query.graphql"
            external.write_text("query { title }", encoding="utf-8")
            try:
                (self.root / "alias.graphql").symlink_to(external)
            except (OSError, NotImplementedError):
                self.skipTest("File symlinks are unavailable")
            with self.assertRaisesRegex(ValueError, "owning directory"):
                parse_project_config(
                    _BASE + 'documents = ["alias.graphql"]\n',
                    config_path=self.path,
                    source_scope="explicit_cli",
                )

    def test_local_origin_retains_lexical_path_and_canonical_identity(self) -> None:
        config = parse_project_config(
            _BASE.replace("schema.graphql", "${configDir}/schemas/../schema.graphql"),
            config_path=self.path,
        )
        assert config is not None
        origin = config.schemas[0].origin
        self.assertEqual(origin.local_path, self.root / "schema.graphql")
        self.assertEqual(
            origin.configured_local_path,
            self.root / "schemas" / ".." / "schema.graphql",
        )
        self.assertEqual(origin, SchemaOrigin(local_path=self.root / "schema.graphql"))
        self.assertNotIn("configured_local_path", repr(origin))

    def test_external_source_roots_require_explicit_non_toml_scope(self) -> None:
        text = (
            _BASE + 'source_roots=["../external"]\n'
            'authoring_roots=["../external/declarations"]\n'
        )
        with self.assertRaisesRegex(ValueError, "source_roots"):
            parse_project_config(text, config_path=self.path)
        config = parse_project_config(
            text, config_path=self.path, source_scope="explicit_cli"
        )
        assert config is not None
        self.assertEqual(config.source_scope, "explicit_cli")
        self.assertEqual(config.source_roots, (self.root.parent / "external",))
        self.path.write_text(text, encoding="utf-8")
        self.assertEqual(
            load_project_config(self.path, source_scope=config.source_scope), config
        )
        with self.assertRaises(ValueError):
            parse_project_config(
                _BASE + 'source_scope="explicit_cli"', config_path=self.path
            )
        for extra in (
            'schema_output="../outside.pyi"',
            'generated_package="../outside"',
        ):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                parse_project_config(
                    text.replace(
                        'schema_output = "graphql_desk_generated/default.pyi"', extra
                    )
                    if extra.startswith("schema_output")
                    else text + extra,
                    config_path=self.path,
                    source_scope="explicit_cli",
                )

    def test_parser_companion_namespace_is_reserved_for_generated_types(self) -> None:
        text = (
            "[tool.graphql-desk]\n"
            'generated_package = "graphql_desk_generated"\n'
            'schemas = [{ name = "parsers", schema = "schema.graphql", '
            'schema_output = "graphql_desk_generated/parsers.pyi" }]\n'
        )
        with self.assertRaisesRegex(ValueError, "generated namespace"):
            parse_project_config(text, config_path=self.path)

    def test_inactive_project_and_default_facts(self) -> None:
        self.assertIsNone(
            parse_project_config('[project]\nname="other"', config_path=self.path)
        )
        config = parse_project_config(_BASE, config_path=self.path)
        assert config is not None
        self.assertEqual(config.root, self.root)
        self.assertEqual(config.generated_package, "graphql_desk_generated")
        self.assertEqual(len(config.schemas), 1)
        schema = config.schemas[0]
        self.assertEqual(schema.name, "default")
        self.assertEqual(schema.origin.local_path, self.root / "schema.graphql")
        self.assertIsNone(schema.origin.url)
        self.assertIsNone(schema.persisted_output)
        self.assertIsNone(schema.cache_output)
        self.assertEqual(schema.scalars, ())
        self.assertEqual(schema.enums, ())
        self.assertFalse(schema.disable_masking)
        self.assertFalse(config.cache_enabled)
        self.assertFalse(config.disable_preprocessing)
        self.assertTrue(config.track_field_usage)
        self.assertEqual(config.reserved_keys, ())
        self.assertTrue(config.check_colocated_fragments)
        self.assertEqual(config.client_directives, ())
        self.assertEqual(config.schema_refresh_interval, 0)
        self.assertIsNone(config.template)
        self.assertEqual(config.source_roots, (self.root,))
        self.assertEqual(config.include, ("**/*.py",))
        self.assertEqual(
            config.exclude,
            (
                "**/.git/**",
                "**/.venv/**",
                "**/venv/**",
                "**/__pycache__/**",
                "**/site-packages/**",
                "**/build/**",
                "**/dist/**",
            ),
        )
        self.assertIsNone(config.entrypoints)
        self.assertEqual(config.authoring_roots, ())
        with self.assertRaises(FrozenInstanceError):
            setattr(config, "generated_package", "other")

    def test_editor_mapping_uses_identical_nested_validation_without_coercion(
        self,
    ) -> None:
        origin: dict[str, object] = {"url": "https://example.test", "headers": {}}
        settings: dict[str, object] = {
            "schema": MappingProxyType(origin),
            "schema_output": "graphql_desk_generated/default.pyi",
            "scalars": {
                "Date": {"input": "builtins.str", "output": "datetime.datetime"}
            },
        }
        config = parse_project_settings(
            MappingProxyType(settings), config_path=self.path
        )
        self.assertEqual(config.schemas[0].scalars[0].output, "datetime.datetime")
        settings["schema_output"] = "changed"
        self.assertEqual(config.schemas[0].schema_output.name, "default.pyi")
        for invalid in (
            {"schema": {"url": "https://example.test", "headers": {"Auth": 1}}},
            {"track_field_usage": "true"},
            {"schema_refresh_interval": True},
            {"source_roots": (".",)},
            {"scalars": {"Date": {"input": "builtins.str"}}},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_project_settings(
                    {
                        "schema": "schema.graphql",
                        "schema_output": "graphql_desk_generated/default.pyi",
                        **invalid,
                    },
                    config_path=self.path,
                )

    def test_header_environment_resolution_is_explicit_once_and_redacted(self) -> None:
        origin = SchemaOrigin(
            url="https://example.test?token=SECRET",
            headers=(
                ("Authorization", "Bearer ${env:TOKEN}:${env:EMPTY}:${env:TOKEN}"),
                ("Literal", "unchanged"),
            ),
        )
        resolved = resolve_schema_headers(
            origin,
            environment={
                "TOKEN": "SECRET ${env:OTHER}",
                "EMPTY": "",
                "OTHER": "not-expanded",
            },
        )
        self.assertEqual(
            resolved.headers[0][1], "Bearer SECRET ${env:OTHER}::SECRET ${env:OTHER}"
        )
        self.assertEqual(resolved.headers[1], ("Literal", "unchanged"))
        self.assertEqual(
            origin.headers[0][1], "Bearer ${env:TOKEN}:${env:EMPTY}:${env:TOKEN}"
        )
        self.assertIsNot(resolved, origin)
        self.assertNotIn("SECRET", repr(resolved))
        self.assertNotIn("OTHER", repr(resolved))
        with patch.dict("os.environ", {"TOKEN": "PROCESS_SECRET"}):
            with self.assertRaisesRegex(
                ValueError, "Missing environment variable: TOKEN"
            ):
                resolve_schema_headers(origin, environment={})

    def test_header_environment_rejects_injection_without_exposing_secrets(
        self,
    ) -> None:
        origin = SchemaOrigin(headers=(("Authorization", "Bearer ${env:TOKEN}"),))
        for value in ("SECRET\rX: evil", "SECRET\nX: evil", "SECRET\x00"):
            with self.subTest(value=value), self.assertRaises(ValueError) as caught:
                resolve_schema_headers(origin, environment={"TOKEN": value})
            self.assertIn("TOKEN", str(caught.exception))
            self.assertNotIn("SECRET", str(caught.exception))
        for invalid in (
            SchemaOrigin(headers=(("Authorization", "${other:SECRET}"),)),
            SchemaOrigin(headers=(("bad\nname", "SECRET"),)),
            SchemaOrigin(headers=(("Authorization", "SECRET\r\n"),)),
        ):
            with self.assertRaises(ValueError) as caught:
                resolve_schema_headers(invalid, environment={})
            self.assertNotIn("SECRET", str(caught.exception))

    def test_read_explicit_config_and_resolve_config_dir(self) -> None:
        self.path.write_text(
            _BASE.replace('"schema.graphql"', '"${configDir}/schema.graphql"')
        )
        config = load_project_config(self.path)
        assert config is not None
        self.assertEqual(
            config.schemas[0].origin.local_path, self.root / "schema.graphql"
        )
        self.assertFalse((self.root / "graphql_desk_generated").exists())

    def test_remote_headers_are_unresolved_and_redacted(self) -> None:
        text = _BASE.replace(
            '"schema.graphql"',
            '{url="https://example.test/graphql?token=SECRET", '
            'headers={Authorization="Bearer SECRET ${env:TOKEN}", Empty=""}}',
        )
        with patch.dict("os.environ", {}, clear=True):
            config = parse_project_config(text, config_path=self.path)
        assert config is not None
        origin = config.schemas[0].origin
        self.assertIsNone(origin.local_path)
        self.assertEqual(
            origin.headers,
            (("Authorization", "Bearer SECRET ${env:TOKEN}"), ("Empty", "")),
        )
        self.assertNotIn("SECRET", repr(config))
        self.assertNotIn("TOKEN", repr(config))

    def test_named_schema_records_and_all_project_controls(self) -> None:
        text = """[tool.graphql-desk]
generated_package = "generated.types"
template = "queries.custom"
track_field_usage = false
check_colocated_fragments = false
client_directives = ["client", "defer"]
schema_refresh_interval = 1.5
disable_preprocessing = true
source_roots = ["src", "src/."]
include = ["**/*.py", "one?.py"]
exclude = []
entrypoints = ["queries.py"]
authoring_roots = ["src/queries"]
templateIsCallExpression = true
[[tool.graphql-desk.schemas]]
name = "first"
schema = "schema.graphql"
schema_output = "generated/types/first.pyi"
persisted_output = "persisted/first.json"
cache_output = "cache/first.json"
disable_masking = true
scalars = {Date = {input="builtins.str", output="datetime.datetime"}}
enums = {Color = "domain.Color"}
[[tool.graphql-desk.schemas]]
name = "second"
schema = "https://example.test/graphql"
schema_output = "generated/types/second.pyi"
scalars = {ID = "builtins.str"}
"""
        config = parse_project_config(text, config_path=self.path)
        assert config is not None
        self.assertEqual(tuple(s.name for s in config.schemas), ("first", "second"))
        self.assertEqual(config.schemas[0].scalars[0].output, "datetime.datetime")
        self.assertEqual(config.schemas[1].scalars[0].input, "builtins.str")
        self.assertEqual(config.schemas[0].enums, (("Color", "domain.Color"),))
        self.assertTrue(config.schemas[0].disable_masking)
        self.assertEqual(config.source_roots, (self.root / "src",))
        self.assertEqual(config.authoring_roots, (self.root / "src/queries",))
        self.assertEqual(config.entrypoints, ("queries.py",))
        self.assertEqual(config.schema_refresh_interval, 1.5)
        self.assertTrue(config.disable_preprocessing)
        self.assertFalse(config.track_field_usage)
        self.assertFalse(config.check_colocated_fragments)
        self.assertEqual(config.template, "queries.custom")

    def test_invalid_project_controls(self) -> None:
        additions = (
            "unknown = true",
            "global = true",
            "editorContributed = true",
            "cache_enabled = true",
            'cache_enabled = "false"',
            "templateIsCallExpression = false",
            'template = "unqualified"',
            'generated_package = "../outside"',
            'generated_package = "class"',
            'generated_package = "𝑩ook"',
            "track_field_usage = 1",
            'check_colocated_fragments = "true"',
            "disable_preprocessing = 0",
            "disable_masking = 1",
            "schema_refresh_interval = -1",
            "schema_refresh_interval = nan",
            "schema_refresh_interval = inf",
            "schema_refresh_interval = true",
            'client_directives = ["@client"]',
            'client_directives = "client"',
            'include = ["!file.py"]',
            'exclude = ["[a-z].py"]',
            'include = ["../*.py"]',
            'source_roots = ["../outside"]',
            'authoring_roots = ["../outside"]',
            'entrypoints = ["*.py"]',
            'entrypoints = ["../outside.py"]',
            'scalars = {Date = {input="builtins.str"}}',
            'scalars = {Date = {input="builtins.str", '
            'output="datetime.datetime", extra=1}}',
            'scalars = {Date = "str"}',
            'enums = {Color = {input="domain.Color"}}',
            'scalars = {Date = "danger.run()"}',
        )
        for addition in additions:
            with self.subTest(addition=addition), self.assertRaises(ValueError):
                parse_project_config(_BASE + addition, config_path=self.path)

    def test_invalid_schema_origins_never_echo_credentials(self) -> None:
        for origin in (
            '{url="schema.graphql"}',
            '{url="ftp://host/SECRET"}',
            '{url="https://host/SECRET", headers={Authorization=12}}',
            '{url="https://host/SECRET", headers={Authorization="${other:SECRET}"}}',
            '{url="https://host/SECRET", headers={"bad header"="SECRET"}}',
            '{url="https://host/SECRET", unknown="SECRET"}',
            '"http://"',
            '"https://host:bad/SECRET"',
            '"${env:SECRET}/schema.graphql"',
            '"ftp://host/SECRET"',
        ):
            with self.subTest(origin=origin), self.assertRaises(ValueError) as caught:
                parse_project_config(
                    _BASE.replace('"schema.graphql"', origin), config_path=self.path
                )
            self.assertNotIn("SECRET", str(caught.exception))

    def test_named_schema_and_output_collisions(self) -> None:
        for text in (
            _BASE + "schemas = []",
            "[tool.graphql-desk]\nschemas=[]",
            _BASE.replace("default.pyi", "other.pyi"),
            _BASE + 'persisted_output="graphql_desk_generated/default.py"',
            _BASE + 'persisted_output="pyproject.toml"',
            _BASE + 'persisted_output="schema.graphql"',
            _BASE + 'persisted_output="graphql_desk_generated/__init__.py"',
            _BASE + 'persisted_output="graphql_desk_generated"',
            _BASE + 'persisted_output="same.json"\ncache_output="same.json"',
            """[tool.graphql-desk]
schemas = [
 {name="x",schema="x.graphql",schema_output="graphql_desk_generated/x.pyi"},
 {name="x",schema="x.graphql",schema_output="graphql_desk_generated/x.pyi"}]
""",
            '[tool.graphql-desk]\nschemas = [{name="sources", '
            'schema="schema.graphql", '
            'schema_output="graphql_desk_generated/sources.pyi"}]',
            '[tool.graphql-desk]\nschemas = [{name="café", '
            'schema="schema.graphql", '
            'schema_output="graphql_desk_generated/café.pyi"}]',
        ):
            with self.subTest(text=text), self.assertRaises(ValueError):
                parse_project_config(text, config_path=self.path)

    def test_symlink_package_cannot_escape_project(self) -> None:
        with tempfile.TemporaryDirectory() as external:
            link = self.root / "graphql_desk_generated"
            try:
                link.symlink_to(external, target_is_directory=True)
            except OSError:
                self.skipTest("Creating symlinks is not permitted on this host")
            with self.assertRaises(ValueError):
                parse_project_config(_BASE, config_path=self.path)

    def test_package_symlink_cannot_claim_the_project_root(self) -> None:
        link = self.root / "alias"
        try:
            link.symlink_to(self.root, target_is_directory=True)
        except OSError:
            self.skipTest("Creating symlinks is not permitted on this host")
        text = _BASE.replace(
            "graphql_desk_generated/default.pyi", "alias/child/default.pyi"
        )
        text += 'generated_package="alias.child"'
        with self.assertRaises(ValueError):
            parse_project_config(text, config_path=self.path)

    def test_companion_and_initializer_symlinks_cannot_escape_or_collide(self) -> None:
        package = self.root / "graphql_desk_generated"
        package.mkdir()
        destination = self.root / "out.json"
        destination.write_text("untouched")
        for filename in ("default.py", "__init__.py", "__init__.pyi"):
            link = package / filename
            try:
                link.symlink_to(destination)
            except OSError:
                self.skipTest("Creating symlinks is not permitted on this host")
            try:
                with self.assertRaises(ValueError):
                    parse_project_config(
                        _BASE + 'persisted_output="out.json"', config_path=self.path
                    )
                self.assertEqual(destination.read_text(), "untouched")
            finally:
                link.unlink()

    def test_invalid_toml_is_redacted_and_no_user_symbol_is_imported(self) -> None:
        with self.assertRaisesRegex(ValueError, "Invalid pyproject TOML") as caught:
            parse_project_config('SECRET = "', config_path=self.path)
        self.assertNotIn("SECRET", str(caught.exception))
        config = parse_project_config(
            _BASE + 'scalars={Date="nonexistent.module.Type"}', config_path=self.path
        )
        assert config is not None
        self.assertEqual(config.schemas[0].scalars[0].input, "nonexistent.module.Type")


if __name__ == "__main__":
    unittest.main()
