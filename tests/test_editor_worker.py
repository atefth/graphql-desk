"""Real read-only worker protocol, schema capture and stale-job boundaries."""

import base64
import gzip
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable, Mapping, Sequence
from copy import deepcopy
from pathlib import Path
from typing import cast
from unittest.mock import call, patch
from uuid import UUID

from graphql import GraphQLSchema, build_schema, introspection_from_schema, parse

import graphql_desk.editor_worker as editor_worker
from graphql_desk.config import SchemaOrigin
from graphql_desk.editor_worker import MAX_LINE_BYTES, EditorWorker, serve
from graphql_desk.factory_generation import EditorSchemaCache
from graphql_desk.operation_types import render_indexed_operation_types
from graphql_desk.schema_loading import load_from_sdl
from graphql_desk.standalone import read_standalone_document
from graphql_desk.validation import validate_document
from tests import test_factory_generation as factory_tests
from tests.test_schema_url import endpoint


class EditorWorkerTests(unittest.TestCase):
    def test_idle_quarantine_retires_authority_but_preserves_inputs(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])
        message: dict[str, object] = {
            "op": "quarantine",
            "workspace": str(self.root),
            "id": "quarantine-test",
            "projects": [],
            "invalidated_owners": [],
        }
        current: dict[str, object] = {
            "op": "current",
            **capture,
            "id": identity,
            "schema_buffers": [],
        }
        self.assertTrue(self.worker.handle(message)["ok"])
        self.assertTrue(self.worker.handle(current)["current"])
        self.assertTrue(self.worker.handle({**message, "retire_job": True})["ok"])
        self.assertFalse(self.worker.handle(current)["ok"])

    def test_artifacts_revalidate_only_changed_fragment_closures(self) -> None:
        self.worker = EditorWorker(compact_operations=True)
        fragment = self.root / "fields.py"
        sibling = self.root / "sibling.py"
        header = "from graphql_desk_generated.default import graphql\n"
        self.source.write_text(
            header + 'from fields import f\nq=graphql("{...Fields}", (f,))\n',
            encoding="utf8",
        )
        sibling.write_text(
            header + 'other=graphql("{ copy: disk }")\n', encoding="utf8"
        )
        fragment.write_text(header + 'f=graphql("fragment Fields on Query { disk }")\n')
        capture = self.capture()
        capture["candidates"] = [str(path) for path in (self.source, fragment, sibling)]

        def generate(expected: int, *, compact: bool = True) -> object:
            identity = self.prepare(capture)
            analyzed = self.analyze(capture, identity)
            self.assertTrue(analyzed["ok"], analyzed)
            response = cast(dict[str, object], analyzed["response"])
            calls = cast(list[dict[str, object]], response["calls"])
            query = next(c for c in calls if c["source"] == "{...Fields}")
            entry = cast(dict[str, object], query["index"])
            operation, imported = cast(list[dict[str, object]], entry["definitions"])
            self.assertEqual(operation, entry["selected_operation"])
            self.assertEqual("printed" in operation, not compact)
            self.assertIn("printed", imported)
            with (
                patch(
                    "graphql_desk.document_validation.validate_document",
                    wraps=validate_document,
                ) as validate,
                patch("graphql_desk.document_validation.print_ast") as reprint,
            ):
                result = self.worker.handle(
                    {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
                )
            reprint.assert_not_called()
            self.assertTrue(result["ok"], result)
            self.assertEqual(validate.call_count, expected)
            return result["projects"]

        cold = generate(3)
        with patch.object(self, "worker", EditorWorker()):
            self.assertEqual(cold, generate(3, compact=False))
        self.assertTrue(
            self.worker.handle(
                {
                    "op": "quarantine",
                    "workspace": str(self.root),
                    "id": "source-edit",
                    "projects": [],
                    "invalidated_owners": [],
                    "retire_job": True,
                }
            )["ok"]
        )
        self.assertEqual(generate(0), cold)
        capture["documents"] = [self.document(fragment)]
        for field in ("disk", "gone", "gone", "disk"):
            # Reopened buffers can reuse the same version, range and file name.
            capture["buffers"] = [
                self.buffer(
                    fragment,
                    header + f'f=graphql("fragment Fields on Query {{ {field} }}")\n',
                )
            ]
            warm = generate(2)
            with patch.object(self, "worker", EditorWorker()):
                self.assertEqual(warm, generate(3, compact=False))
        self.assertEqual(generate(0), warm)
        self.worker.invalidate()
        generate(3)

    def test_edit_renders_only_dependent_declarations_in_one_schema(self) -> None:
        header = "from graphql_desk_generated.default import graphql\n"
        fragment = self.root / "fields.py"
        sibling = self.root / "sibling.py"
        fragment.write_text(header + 'f=graphql("fragment Fields on Query { disk }")\n')
        self.source.write_text(
            header + 'from fields import f\nq=graphql("{ ...Fields }", (f,))\n'
        )
        neighbors = [f"other{i}" for i in range(8)]
        sibling.write_text(
            header
            + "".join(
                f'{name}=graphql("query Q{name} {{ copy: disk }}")\n'
                for name in neighbors
            )
        )
        capture = self.capture()
        capture["candidates"] = [str(path) for path in (self.source, fragment, sibling)]
        capture["documents"] = [self.document(fragment)]

        def generate(alias: str, expected: list[str]) -> object:
            capture["buffers"] = [
                self.buffer(
                    fragment,
                    header
                    + f'f=graphql("fragment Fields on Query {{ {alias}: disk }}")\n',
                )
            ]
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            with patch(
                "graphql_desk.factory_generation.render_indexed_operation_types",
                wraps=render_indexed_operation_types,
            ) as render:
                reply = self.worker.handle(
                    {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
                )
            self.assertTrue(reply["ok"], reply)
            self.assertCountEqual(
                [c.args[1].call.binding for c in render.call_args_list], expected
            )
            return reply["projects"]

        cold = generate("first", ["q", *neighbors])
        for alias in ("other", "third"):
            warm = generate(alias, ["q"])
            self.assertNotEqual(cold, warm)
            with patch.object(self, "worker", EditorWorker()):
                self.assertEqual(warm, generate(alias, ["q", *neighbors]))

    def test_artifact_validation_rechecks_directives_and_schema(self) -> None:
        self.source.write_text(
            "from graphql_desk_generated.default import graphql\n"
            'q=graphql("{ disk @local }")\n',
            encoding="utf8",
        )
        original = self.config.read_text(encoding="utf8")
        capture = self.capture()

        def unavailable() -> bool:
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            result = self.worker.handle(
                {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
            )
            self.assertTrue(result["ok"], result)
            project = cast(list[dict[str, object]], result["projects"])[0]
            return bool(project["diagnostics"])

        local = original + 'client_directives=["local"]\n'
        self.config.write_text(local, encoding="utf8")
        self.assertFalse(unavailable())
        self.config.write_text(original, encoding="utf8")
        self.assertTrue(unavailable())
        self.config.write_text(local, encoding="utf8")
        self.assertFalse(unavailable())
        self.schema.write_text("type Query { gone: String }", encoding="utf8")
        self.assertTrue(unavailable())

    def test_fragment_reuse_does_not_authorize_old_jobs_and_clears_on_failure(
        self,
    ) -> None:
        capture = self.capture()
        first = self.prepare(capture)
        self.assertTrue(self.analyze(capture, first)["ok"])

        second = self.prepare(capture)
        self.assertNotEqual(second, first)
        with (
            patch("graphql_desk.fragments.parse", wraps=parse) as parse_graphql,
            patch(
                "graphql_desk.editor_analysis.load_from_sdl", wraps=load_from_sdl
            ) as load_schema,
        ):
            self.assertTrue(self.analyze(capture, second)["ok"])
        parse_graphql.assert_not_called()
        load_schema.assert_not_called()
        stale = self.worker.handle(
            {"op": "current", **capture, "id": first, "schema_buffers": []}
        )
        self.assertFalse(stale["ok"])

        third = self.prepare(capture)
        with (
            patch("graphql_desk.fragments.parse", wraps=parse) as parse_graphql,
            patch(
                "graphql_desk.editor_analysis.load_from_sdl", wraps=load_from_sdl
            ) as load_schema,
        ):
            self.assertTrue(self.analyze(capture, third)["ok"])
        parse_graphql.assert_called_once()
        load_schema.assert_called_once()

    def test_pyright_config_edit_preserves_toml_comments_and_existing_paths(
        self,
    ) -> None:
        text = (
            "# top comment\n[tool.pyright]\n"
            'stubPath = "custom-stubs" # keep this\n'
            'extraPaths = ["vendor",] # keep this too\n'
            "\n[tool.other]\nvalue = 1\n"
        )
        request: dict[str, object] = {
            "op": "pyright_config",
            "workspace": str(Path.cwd().resolve()),
            "text": text,
            "action": "add",
            "managed_path": ".graphql-desk/live-typings",
            "ownership": {"top_level": False, "execution_environment_roots": []},
        }
        added = EditorWorker().handle(request)
        self.assertTrue(added["ok"], added)
        self.assertTrue(added["found"])
        self.assertEqual(added["stub_path"], "custom-stubs")
        self.assertEqual(added["extra_paths"], ["vendor", ".graphql-desk/live-typings"])
        added_text = cast(str, added["text"])
        self.assertIn("# top comment", added_text)
        self.assertIn("# keep this", added_text)
        self.assertIn("# keep this too", added_text)
        self.assertIn("[tool.other]\nvalue = 1", added_text)
        removed = EditorWorker().handle(
            {
                **request,
                "text": added_text,
                "action": "remove",
                "ownership": added["ownership"],
            }
        )
        self.assertTrue(removed["ok"], removed)
        self.assertEqual(removed["extra_paths"], ["vendor"])
        self.assertNotIn(".graphql-desk/live-typings", cast(str, removed["text"]))
        self.assertIn("custom-stubs", cast(str, removed["text"]))

    def test_pyright_config_reports_execution_environments_and_rejects_bad_values(
        self,
    ) -> None:
        request: dict[str, object] = {
            "op": "pyright_config",
            "workspace": str(Path.cwd().resolve()),
            "text": '[tool.pyright]\nexecutionEnvironments = [{ root = "src" }]\n',
            "action": "inspect",
            "managed_path": ".graphql-desk/live-typings",
            "ownership": {"top_level": False, "execution_environment_roots": []},
        }
        result = EditorWorker().handle(request)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["has_execution_environments"])
        result_environments = cast(
            list[dict[str, object]], result["execution_environments"]
        )
        self.assertEqual(result_environments[0]["root"], "src")
        invalid = EditorWorker().handle(
            {**request, "text": '[tool.pyright]\nextraPaths = "wrong"\n'}
        )
        self.assertFalse(invalid["ok"])

    def test_pyproject_execution_environment_paths_are_added_and_restored(self) -> None:
        request: dict[str, object] = {
            "op": "pyright_config",
            "workspace": str(Path.cwd().resolve()),
            "text": (
                '[tool.pyright]\nextraPaths = ["vendor"]\n'
                '[[tool.pyright.executionEnvironments]]\nroot = "."\n'
                'extraPaths = ["env-vendor"]\n'
                '[[tool.pyright.executionEnvironments]]\nroot = "src"\n'
                'pythonVersion = "3.12"\n'
            ),
            "action": "add",
            "managed_path": ".graphql-desk/live-typings",
            "ownership": {"top_level": False, "execution_environment_roots": []},
        }
        added = EditorWorker().handle(request)
        self.assertTrue(added["ok"], added)
        self.assertEqual(added["extra_paths"], ["vendor", ".graphql-desk/live-typings"])
        self.assertEqual(
            added["ownership"],
            {"top_level": False, "execution_environment_roots": ["src"]},
        )
        added_environments = cast(
            list[dict[str, object]], added["execution_environments"]
        )
        self.assertEqual(
            [item["extra_paths"] for item in added_environments],
            [
                ["env-vendor", ".graphql-desk/live-typings"],
                [".graphql-desk/live-typings"],
            ],
        )
        removed = EditorWorker().handle(
            {
                **request,
                "text": added["text"],
                "action": "remove",
                "ownership": added["ownership"],
            }
        )
        self.assertTrue(removed["ok"], removed)
        self.assertEqual(removed["extra_paths"], ["vendor"])
        removed_environments = cast(
            list[dict[str, object]], removed["execution_environments"]
        )
        self.assertEqual(
            [item["extra_paths"] for item in removed_environments], [["env-vendor"], []]
        )
        self.assertFalse(removed_environments[1]["has_extra_paths"])

    def test_pyproject_stub_path_prepare_rotate_and_release_preserves_user_search_paths(
        self,
    ) -> None:
        text = (
            "# keep this comment\n[tool.pyright]\n"
            'stubPath = "custom-stubs" # original\n'
            'extraPaths = ["vendor"] # preserve\n'
            "\n[tool.other]\nvalue = 1\n"
        )
        base = {
            "op": "pyright_config",
            "workspace": str(Path.cwd().resolve()),
            "managed_path": ".graphql-desk/live-typings",
        }
        prepared = EditorWorker().handle(
            {
                **base,
                "text": text,
                "action": "prepare_stub_path",
                "ownership": {
                    "top_level": False,
                    "execution_environment_roots": [],
                    "expected_stub_path_present": True,
                    "expected_stub_path": "custom-stubs",
                    "custom_stub_path": "custom-stubs",
                    "custom_stub_path_added": True,
                    "remove_extra_paths_key": False,
                    "remove_managed_paths": False,
                    "legacy_top_level": False,
                    "legacy_execution_environment_roots": [],
                },
            }
        )
        self.assertTrue(prepared["ok"], prepared)
        self.assertEqual(prepared["stub_path"], ".graphql-desk/live-typings")
        self.assertTrue(prepared["has_stub_path"])
        self.assertEqual(prepared["extra_paths"], ["vendor", "custom-stubs"])
        self.assertIn("# keep this comment", cast(str, prepared["text"]))
        self.assertIn("# original", cast(str, prepared["text"]))
        self.assertIn("# preserve", cast(str, prepared["text"]))
        self.assertIn("[tool.other]\nvalue = 1", cast(str, prepared["text"]))

        generation = (
            ".graphql-desk/live-typings/generations/"
            "g-7-01234567-89ab-cdef-0123-456789abcdef"
        )
        rotated = EditorWorker().handle(
            {
                **base,
                "text": cast(str, prepared["text"]),
                "managed_path": generation,
                "action": "set_stub_path",
                "ownership": {
                    "top_level": False,
                    "execution_environment_roots": [],
                    "expected_stub_path_present": True,
                    "expected_stub_path": ".graphql-desk/live-typings",
                },
            }
        )
        self.assertTrue(rotated["ok"], rotated)
        self.assertEqual(rotated["stub_path"], generation)
        for invalid_generation in (
            "../vendor/stubs",
            ".graphql-desk/live-typings/generations/../../vendor/stubs",
            ".graphql-desk/other/generations/g-7-01234567-89ab-cdef-0123-456789abcdef",
        ):
            invalid_rotation = EditorWorker().handle(
                {
                    **base,
                    "text": cast(str, prepared["text"]),
                    "managed_path": invalid_generation,
                    "action": "set_stub_path",
                    "ownership": {
                        "top_level": False,
                        "execution_environment_roots": [],
                        "expected_stub_path_present": True,
                        "expected_stub_path": ".graphql-desk/live-typings",
                    },
                }
            )
            self.assertFalse(invalid_rotation["ok"], invalid_rotation)

        released = EditorWorker().handle(
            {
                **base,
                "text": cast(str, rotated["text"]),
                "action": "release_stub_path",
                "ownership": {
                    "top_level": False,
                    "execution_environment_roots": [],
                    "expected_stub_path_present": True,
                    "expected_stub_path": generation,
                    "custom_stub_path": "custom-stubs",
                    "custom_stub_path_added": True,
                    "remove_extra_paths_key": False,
                    "original_stub_path_present": True,
                    "original_stub_path": "custom-stubs",
                },
            }
        )
        self.assertTrue(released["ok"], released)
        self.assertEqual(released["stub_path"], "custom-stubs")
        self.assertEqual(released["extra_paths"], ["vendor"])
        self.assertIn("# keep this comment", cast(str, released["text"]))

    def test_pyproject_custom_stubs_preserve_explicit_environment_search_paths(
        self,
    ) -> None:
        text = (
            "# user comment\n[tool.pyright]\n"
            'stubPath="custom-stubs"\nextraPaths=["vendor"]\n'
            '[[tool.pyright.executionEnvironments]]\nroot="src"\n'
            'extraPaths=["environment-vendor"] # keep\n'
            '[[tool.pyright.executionEnvironments]]\nroot="existing"\n'
            'extraPaths=["custom-stubs","keep"]\n'
            '[[tool.pyright.executionEnvironments]]\nroot="empty"\nextraPaths=[]\n'
            '[[tool.pyright.executionEnvironments]]\nroot="inherited"\n'
        )
        base = {
            "op": "pyright_config",
            "workspace": str(Path.cwd().resolve()),
            "managed_path": ".graphql-desk/live-typings",
        }
        ownership = {
            "top_level": False,
            "execution_environment_roots": ["src", "empty"],
            "expected_stub_path_present": True,
            "expected_stub_path": "custom-stubs",
            "custom_stub_path": "custom-stubs",
            "custom_stub_path_added": True,
            "remove_extra_paths_key": False,
        }
        prepare = {
            **ownership,
            "remove_managed_paths": False,
            "legacy_top_level": False,
            "legacy_execution_environment_roots": [],
        }
        prepared = EditorWorker().handle(
            {
                **base,
                "action": "prepare_stub_path",
                "text": text,
                "ownership": prepare,
            }
        )
        self.assertTrue(prepared["ok"], prepared)
        environments = cast(list[dict[str, object]], prepared["execution_environments"])
        self.assertEqual(
            [environment["extra_paths"] for environment in environments],
            [
                ["environment-vendor", "custom-stubs"],
                ["custom-stubs", "keep"],
                ["custom-stubs"],
                [],
            ],
        )
        self.assertFalse(environments[-1]["has_extra_paths"])
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            for directory in ("src", "custom-stubs", "environment-vendor"):
                (root / directory).mkdir()
            (root / "custom-stubs" / "legacy.pyi").write_text(
                "def existing() -> str: ...\n", encoding="utf-8"
            )
            (root / "environment-vendor" / "legacy.py").write_text(
                'def existing() -> object:\n    return "runtime"\n', encoding="utf-8"
            )
            consumer = root / "src" / "consumer.py"
            consumer.write_text(
                "from legacy import existing\nvalue: str = existing()\n",
                encoding="utf-8",
            )
            for configuration in (text, cast(str, prepared["text"])):
                (root / "pyproject.toml").write_text(configuration, encoding="utf-8")
                checked = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "pyright",
                        "--pythonpath",
                        sys.executable,
                        str(consumer),
                    ],
                    cwd=root,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        released = EditorWorker().handle(
            {
                **base,
                "action": "release_stub_path",
                "text": prepared["text"],
                "ownership": {
                    **ownership,
                    "expected_stub_path": ".graphql-desk/live-typings",
                    "original_stub_path_present": True,
                    "original_stub_path": "custom-stubs",
                },
            }
        )
        self.assertTrue(released["ok"], released)
        restored = cast(list[dict[str, object]], released["execution_environments"])
        self.assertEqual(
            [environment["extra_paths"] for environment in restored],
            [["environment-vendor"], ["custom-stubs", "keep"], [], []],
        )
        self.assertTrue(restored[2]["has_extra_paths"])
        self.assertFalse(restored[3]["has_extra_paths"])
        self.assertIn("# user comment", cast(str, released["text"]))
        self.assertIn("# keep", cast(str, released["text"]))
        for roots in (["src", "src"], ["missing"], ["existing"]):
            with self.subTest(roots=roots):
                invalid = EditorWorker().handle(
                    {
                        **base,
                        "action": "prepare_stub_path",
                        "text": text,
                        "ownership": {**prepare, "execution_environment_roots": roots},
                    }
                )
                self.assertFalse(invalid["ok"], invalid)

    def test_worker_accepts_exact_owned_pyproject_stub_rotation(
        self,
    ) -> None:
        first_path = (
            ".graphql-desk/live-typings/generations/"
            "g-1-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        )
        next_path = (
            ".graphql-desk/live-typings/generations/"
            "g-2-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        )
        original = self.config.read_text(encoding="utf8") + (
            '[tool.pyright]\nstubPath = "' + first_path + '"\nextraPaths = ["vendor"]\n'
        )
        self.config.write_text(original, encoding="utf8")
        owner = {
            "managed_pyright_config_path": "pyproject.toml",
            "managed_pyright_stub_path": first_path,
        }
        prepared = self.worker.handle(
            {
                "op": "prepare",
                **self.capture(),
                **owner,
                "remote_revisions": [],
            }
        )
        self.assertTrue(prepared["ok"], prepared)
        analyzed = self.worker.handle(
            {
                "op": "analyze",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(analyzed["ok"], analyzed)

        self.config.write_text(original.replace(first_path, next_path), encoding="utf8")
        current = self.worker.handle(
            {
                "op": "current",
                **self.capture(),
                "managed_pyright_config_path": "pyproject.toml",
                "managed_pyright_stub_path": next_path,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(current["current"], current)
        rotated = self.worker.handle(
            {
                "op": "artifacts",
                **self.capture(),
                "managed_pyright_config_path": "pyproject.toml",
                "managed_pyright_stub_path": next_path,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(rotated["ok"], rotated)

        invalid = EditorWorker().handle(
            {
                "op": "prepare",
                **self.capture(),
                "managed_pyright_config_path": "../pyproject.toml",
                "managed_pyright_stub_path": next_path,
                "remote_revisions": [],
            }
        )
        self.assertFalse(invalid["ok"])

    def test_worker_accepts_owned_project_stub_path_takeover_but_not_other_edits(
        self,
    ) -> None:
        original_path = "custom-stubs"
        managed_path = ".graphql-desk/live-typings"
        original = self.config.read_text(encoding="utf8") + (
            '[tool.pyright]\nstubPath = "'
            + original_path
            + '"\nextraPaths = ["vendor"]\n'
        )
        self.config.write_text(original, encoding="utf8")
        prepared = self.worker.handle(
            {"op": "prepare", **self.capture(), "remote_revisions": []}
        )
        self.assertTrue(prepared["ok"], prepared)
        analyzed = self.worker.handle(
            {
                "op": "analyze",
                **self.capture(),
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(analyzed["ok"], analyzed)

        replacement = original.replace(
            f'stubPath = "{original_path}"', f'stubPath = "{managed_path}"'
        )
        self.config.write_text(replacement, encoding="utf8")
        owner = {
            "managed_pyright_config_path": "pyproject.toml",
            "managed_pyright_stub_path": managed_path,
            "managed_pyright_previous_stub_path": original_path,
            "managed_pyright_previous_stub_path_present": True,
        }
        current = self.worker.handle(
            {
                "op": "current",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(current["current"], current)
        artifacts = self.worker.handle(
            {
                "op": "artifacts",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(artifacts["ok"], artifacts)

        self.config.write_text(
            replacement + 'typeCheckingMode = "strict"\n',
            encoding="utf8",
        )
        changed = self.worker.handle(
            {
                "op": "current",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(changed["ok"], changed)
        self.assertFalse(changed["current"])

    def test_worker_accepts_owned_project_stub_path_takeover_from_unset(self) -> None:
        original = self.config.read_text(encoding="utf8")
        managed_path = ".graphql-desk/live-typings"
        self.config.write_text(
            original + f'\n[tool.pyright]\nstubPath = "{managed_path}"\n',
            encoding="utf8",
        )
        owner = {
            "managed_pyright_config_path": "pyproject.toml",
            "managed_pyright_stub_path": managed_path,
            "managed_pyright_previous_stub_path_present": False,
        }
        prepared = self.worker.handle(
            {"op": "prepare", **self.capture(), **owner, "remote_revisions": []}
        )
        self.assertTrue(prepared["ok"], prepared)
        analyzed = self.worker.handle(
            {
                "op": "analyze",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(analyzed["ok"], analyzed)

        current = self.worker.handle(
            {
                "op": "current",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(current["ok"], current)
        self.assertTrue(current["current"], current)

        self.config.write_text(
            original
            + f'\n[tool.pyright]\nstubPath = "{managed_path}"\n'
            + 'typeCheckingMode = "strict"\n',
            encoding="utf8",
        )
        changed = self.worker.handle(
            {
                "op": "current",
                **self.capture(),
                **owner,
                "id": prepared["id"],
                "schema_buffers": [],
                "remote_revisions": [],
            }
        )
        self.assertTrue(changed["ok"], changed)
        self.assertFalse(changed["current"])

    def test_pyright_stub_path_setup_rejects_changed_value_without_editing(
        self,
    ) -> None:
        text = '[tool.pyright]\nstubPath = "user-edit"\n'
        result = EditorWorker().handle(
            {
                "op": "pyright_config",
                "workspace": str(Path.cwd().resolve()),
                "text": text,
                "action": "prepare_stub_path",
                "managed_path": ".graphql-desk/live-typings",
                "ownership": {
                    "top_level": False,
                    "execution_environment_roots": [],
                    "expected_stub_path_present": True,
                    "expected_stub_path": "old-value",
                    "custom_stub_path": "old-value",
                    "custom_stub_path_added": True,
                    "remove_extra_paths_key": True,
                    "remove_managed_paths": False,
                    "legacy_top_level": False,
                    "legacy_execution_environment_roots": [],
                },
            }
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "editor-request-failed")

    def test_field_usage_uses_captured_project_configuration(self) -> None:
        self.schema.write_text(
            "type Query { name: String email: String }", encoding="utf8"
        )
        self.source.write_text(
            "from graphql_desk import gql\n"
            "from graphql_desk.testing import read_result\n"
            "query=gql('{ name email }')\n"
            "result=read_result(query, {})\nprint(result['name'])\n",
            encoding="utf8",
        )
        base = self.config.read_text(encoding="utf8")
        for setting, expected in (
            ("", ["52005"]),
            ("track_field_usage=false\n", []),
            ('reserved_keys=["email"]\n', []),
        ):
            with self.subTest(setting=setting):
                self.config.write_text(base + setting, encoding="utf8")
                capture = self.capture()
                result = self.analyze(capture, self.prepare(capture))
                self.assertTrue(result["ok"], result)
                response = cast(dict[str, object], result["response"])
                diagnostics = cast(list[dict[str, object]], response["diagnostics"])
                self.assertEqual([item["code"] for item in diagnostics], expected)

    def test_quarantine_round_trip_preserves_unrelated_project(self) -> None:
        def owner(project: str, offset: int) -> dict[str, object]:
            return {
                "module": {
                    "project": project,
                    "module": "queries",
                    "uri": f"file:///{project}.py",
                    "version": 1,
                },
                "codepoint": {"start": offset, "end": offset + 8},
                "utf16": {"start": offset, "end": offset + 8},
            }

        def group(
            project: str, package: str, symbol: str, identity: dict[str, object]
        ) -> dict[str, object]:
            return {
                "project": project,
                "generated_package": package,
                "files": [
                    {
                        "relative_path": f"{package}/docs.pyi",
                        "text": (
                            "from graphql_desk.fragment_refs import FixtureDocument as "
                            "__graphql_desk_FixtureDocument\n"
                            f"class {symbol}(__graphql_desk_FixtureDocument["
                            f"{symbol}Result, {symbol}Variables, {symbol}Input]): ...\n"
                        ),
                    }
                ],
                "provenance": [
                    {
                        "owner": identity,
                        "canonical_owner": identity,
                        "declaration_path": f"{package}/docs.pyi",
                        "declaration_symbol": symbol,
                        "status": "precise",
                    }
                ],
            }

        selected_owner = owner("first", 1)
        first = group("first", "generated_first", "FirstDocument", selected_owner)
        second = group(
            "second", "generated_second", "SecondDocument", owner("second", 20)
        )
        request: dict[str, object] = {
            "op": "quarantine",
            "id": "quarantine-test",
            "workspace": str(Path.cwd()),
            "projects": [first, second],
            "invalidated_owners": [selected_owner],
        }

        result = EditorWorker().handle(request)

        self.assertTrue(result["ok"], result)
        projects = cast(list[dict[str, object]], result["projects"])
        first_text = cast(
            str, cast(list[dict[str, object]], projects[0]["files"])[0]["text"]
        )
        second_text = cast(
            str, cast(list[dict[str, object]], projects[1]["files"])[0]["text"]
        )
        second_files = cast(list[dict[str, object]], second["files"])
        self.assertIn(
            "FixtureDocument[__graphql_desk_Q, __graphql_desk_Q, "
            "__graphql_desk_QuarantineMapping[str, __graphql_desk_Q]]",
            first_text,
        )
        self.assertEqual(second_text, cast(str, second_files[0]["text"]))

    def test_quarantine_rejects_unmatched_owner(self) -> None:
        worker = EditorWorker()
        owner = {
            "module": {
                "project": "p",
                "module": "q",
                "uri": "file:///q.py",
                "version": 1,
            },
            "codepoint": {"start": 1, "end": 2},
            "utf16": {"start": 1, "end": 2},
        }
        request: dict[str, object] = {
            "op": "quarantine",
            "id": "quarantine-missing-owner",
            "workspace": str(Path.cwd()),
            "projects": [
                {
                    "project": "p",
                    "generated_package": "generated",
                    "files": [],
                    "provenance": [],
                }
            ],
            "invalidated_owners": [owner],
        }

        self.assertEqual(
            worker.handle(request),
            {"ok": False, "error": "editor-request-failed"},
        )

    def test_analysis_fingerprint_tracks_source_config_and_schema_content(self) -> None:
        def fingerprint() -> str:
            capture = self.capture()
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            result = self.worker.handle(
                {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
            )
            self.assertTrue(result["ok"], result)
            value = cast(str, result["input_fingerprint"])
            self.assertRegex(value, r"^[a-f0-9]{64}$")
            return value

        self.source.write_text(
            'from graphql_desk import gql\nq=gql("{ disk }")\n', encoding="utf8"
        )
        baseline = fingerprint()
        self.assertEqual(fingerprint(), baseline)

        self.source.write_text(
            self.source.read_text() + "# source change\n", encoding="utf8"
        )
        source_change = fingerprint()
        self.assertNotEqual(source_change, baseline)

        self.config.write_text(
            self.config.read_text() + 'client_directives=["local"]\n', encoding="utf8"
        )
        config_change = fingerprint()
        self.assertNotEqual(config_change, source_change)

        self.config.write_text(
            self.config.read_text()
            + 'template="templates.graphql"\n'
            + "template_fragment_composition=true\n",
            encoding="utf8",
        )
        composition_change = fingerprint()
        self.assertNotEqual(composition_change, config_change)

        self.schema.write_text("type Query { disk: Int }", encoding="utf8")
        self.assertNotEqual(fingerprint(), composition_change)

    def test_analysis_fingerprint_does_not_expose_remote_credentials(self) -> None:
        self.config.write_text(
            '[tool.graphql-desk]\nschema={url="https://example.test/graphql?token=PRIVATE",'
            'headers={Authorization="PRIVATE"}}\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        capture = self.capture()
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])
        result = self.worker.handle(
            {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertTrue(result["ok"], result)
        self.assertRegex(cast(str, result["input_fingerprint"]), r"^[a-f0-9]{64}$")
        self.assertNotIn("PRIVATE", json.dumps(result))

    def test_saved_source_fingerprint_excludes_live_source_overlays(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])
        baseline = self.worker.handle(
            {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertTrue(baseline["ok"], baseline)
        baseline_projects = cast(list[dict[str, object]], baseline["projects"])
        baseline_files = cast(list[dict[str, str]], baseline_projects[0]["files"])
        paths = {file["relative_path"] for file in baseline_files}
        runtime_paths = {path for path in paths if path.endswith(".py")}
        self.assertTrue(runtime_paths)
        self.assertTrue(all(f"{path}i" in paths for path in runtime_paths))

        overlay = self.buffer(
            self.source,
            self.source.read_text(encoding="utf8") + '\nq=gql("{ overlay }")\n',
            version=3,
        )
        live_capture = {**capture, "buffers": [overlay]}
        live_capture["documents"] = [self.document(self.source, version=3)]
        live_identity = self.prepare(live_capture)
        self.assertTrue(self.analyze(live_capture, live_identity)["ok"])
        live = self.worker.handle(
            {
                "op": "artifacts",
                **live_capture,
                "id": live_identity,
                "schema_buffers": [],
            }
        )
        self.assertTrue(live["ok"], live)
        self.assertNotEqual(live["input_fingerprint"], baseline["input_fingerprint"])
        self.assertEqual(
            live["saved_source_fingerprint"], baseline["saved_source_fingerprint"]
        )

    def test_backing_source_change_invalidates_a_live_overlay_snapshot(self) -> None:
        capture = self.capture()
        overlay = self.buffer(
            self.source,
            self.source.read_text(encoding="utf8") + "\n# unsaved overlay\n",
            version=3,
        )
        capture["buffers"] = [overlay]
        capture["documents"] = [self.document(self.source, version=3)]
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])

        self.source.write_text(
            self.source.read_text(encoding="utf8") + "\n# external disk edit\n",
            encoding="utf8",
        )
        self.assertEqual(
            self.worker.handle(
                {
                    "op": "current",
                    **capture,
                    "id": identity,
                    "schema_buffers": [],
                }
            ),
            {"ok": True, "current": False},
        )

    def remote_capture(self, url: str) -> tuple[dict[str, object], str, str]:
        self.config.write_text(
            '[tool.graphql-desk]\nschema={url="' + url + '/PRIVATE_MARKER",'
            'headers={"X-Key"="${env:TOKEN}"}}\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        self.source.write_text(
            'from graphql_desk import gql\nq=gql("{title}")\n', encoding="utf8"
        )
        capture = self.capture()
        return capture, self.prepare(capture), self.config.as_uri()

    def refresh(
        self,
        capture: dict[str, object],
        identity: str,
        project: str,
        revision: str = "credentials-1",
        token: str = "PRIVATE_MARKER",
        schema_name: str = "default",
    ) -> dict[str, object]:
        result = self.worker.handle(
            {
                "op": "refresh",
                **capture,
                "id": identity,
                "schema_buffers": [],
                "project": project,
                "schema_name": schema_name,
                "credential_revision": revision,
                "environment": {"TOKEN": token},
            }
        )
        self.assertNotIn("PRIVATE_MARKER", json.dumps(result))
        return result

    def test_prepare_retains_remote_only_with_matching_config_and_revision(
        self,
    ) -> None:
        with endpoint() as (url, server):
            capture, identity, project = self.remote_capture(url)
            loaded = self.refresh(capture, identity, project)
            revisions = [
                {
                    "project": project,
                    "schema_name": "default",
                    "revision": "credentials-1",
                }
            ]
            self.source.write_text(
                'from graphql_desk import gql\nq=gql("{title}") # edit\n',
                encoding="utf8",
            )
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": revisions}
            )
            self.assertTrue(prepared["ok"], prepared)
            self.assertEqual(prepared["remote_revisions"], revisions)
            self.assertEqual(
                prepared["remote_schemas"],
                [
                    {
                        "project": project,
                        "schema_name": "default",
                        "environment_names": ["TOKEN"],
                        "refresh_interval": 0,
                    }
                ],
            )
            self.assertEqual(
                prepared["project_preferences"],
                [{"project": project, "client_directives": []}],
            )
            analyzed = self.worker.handle(
                {
                    "op": "analyze",
                    **capture,
                    "id": prepared["id"],
                    "schema_buffers": [],
                    "remote_revisions": revisions,
                }
            )
            self.assertTrue(analyzed["ok"], analyzed)
            self.assertEqual(
                len(cast(dict[str, list[object]], analyzed["request"])["schemas"]), 1
            )
            self.assertEqual(len(server.records), 2)
            nested = self.root / "nested"
            nested.mkdir()
            dependency = nested / "extra.py"
            dependency.write_text("value=1\n", encoding="utf8")
            expanded = {**capture, "candidates": [str(self.source), str(dependency)]}
            prepared = self.worker.handle(
                {"op": "prepare", **expanded, "remote_revisions": revisions}
            )
            self.assertEqual(prepared["remote_revisions"], revisions)
            self.assertEqual(len(server.records), 2)
            nested_config = nested / "pyproject.toml"
            nested_config.write_text(self.config.read_text(), encoding="utf8")
            prepared = self.worker.handle(
                {"op": "prepare", **expanded, "remote_revisions": revisions}
            )
            self.assertEqual(prepared["remote_revisions"], revisions)
            expanded_result = self.worker.handle(
                {
                    "op": "analyze",
                    **expanded,
                    "id": prepared["id"],
                    "schema_buffers": [],
                    "remote_revisions": revisions,
                }
            )
            self.assertEqual(
                len(
                    cast(dict[str, list[object]], expanded_result["request"])["schemas"]
                ),
                1,
            )
            self.assertIn(
                (nested_config.as_uri(), "default"),
                cast(
                    tuple[tuple[str, str], ...], expanded_result["unavailable_schemas"]
                ),
            )
            self.assertEqual(len(server.records), 2)
            changed = [{**revisions[0], "revision": "credentials-2"}]
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": changed}
            )
            self.assertEqual(prepared["remote_revisions"], [])
            analyzed = self.worker.handle(
                {
                    "op": "analyze",
                    **capture,
                    "id": prepared["id"],
                    "schema_buffers": [],
                    "remote_revisions": [],
                }
            )
            self.assertEqual(
                cast(dict[str, list[object]], analyzed["request"])["schemas"], []
            )
            self.assertEqual(len(server.records), 2)
            # A fresh explicit refresh, then a real configuration change, also drops it.
            loaded = self.refresh(capture, cast(str, prepared["id"]), project)
            self.assertTrue(loaded["ok"], loaded)
            self.config.write_text(
                self.config.read_text().replace(
                    "schema_output=",
                    'client_directives=["local","local"]\nschema_output=',
                ),
                encoding="utf8",
            )
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": revisions}
            )
            self.assertEqual(prepared["remote_revisions"], [])
            self.assertEqual(
                prepared["project_preferences"],
                [{"project": project, "client_directives": ["local"]}],
            )
            self.assertNotIn("PRIVATE_MARKER", json.dumps(prepared))

    def test_prepare_exposes_validated_polling_interval_without_network_or_secrets(
        self,
    ) -> None:
        with endpoint() as (url, server):
            capture, _, project = self.remote_capture(url)
            original = self.config.read_text(encoding="utf8")
            for interval in (0.125, 1e308, 0):
                self.config.write_text(
                    original + f"\nschema_refresh_interval={interval}\n",
                    encoding="utf8",
                )
                prepared = self.worker.handle(
                    {"op": "prepare", **capture, "remote_revisions": []}
                )
                self.assertTrue(prepared["ok"], prepared)
                self.assertEqual(
                    prepared["remote_schemas"],
                    [
                        {
                            "project": project,
                            "schema_name": "default",
                            "environment_names": ["TOKEN"],
                            "refresh_interval": interval,
                        }
                    ],
                )
                self.assertNotIn("PRIVATE_MARKER", json.dumps(prepared))
            self.assertEqual(server.records, [])

    def test_missed_disk_source_change_rebinds_remote_cache_without_http(self) -> None:
        with endpoint() as (url, server):
            capture, identity, project = self.remote_capture(url)
            loaded = self.refresh(capture, identity, project)
            revisions = [
                {
                    "project": project,
                    "schema_name": "default",
                    "revision": "credentials-1",
                }
            ]
            request = {
                **capture,
                "id": loaded["id"],
                "schema_buffers": [],
                "remote_revisions": revisions,
            }
            self.assertTrue(self.worker.handle({"op": "analyze", **request})["ok"])
            self.source.write_text(
                self.source.read_text() + "# missed watcher edit\n", encoding="utf8"
            )
            self.assertEqual(
                self.worker.handle({"op": "current", **request}),
                {"ok": True, "current": False},
            )
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": revisions}
            )
            self.assertNotEqual(prepared["id"], loaded["id"])
            self.assertEqual(prepared["remote_revisions"], revisions)
            rebound = self.worker.handle(
                {"op": "analyze", **request, "id": prepared["id"]}
            )
            self.assertEqual(
                len(cast(dict[str, list[object]], rebound["request"])["schemas"]), 1
            )
            self.assertEqual(len(server.records), 2)
            # An old-ID protocol violation still invokes full invalidation.
            self.assertFalse(self.worker.handle({"op": "current", **request})["ok"])
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": revisions}
            )
            self.assertEqual(prepared["remote_revisions"], [])

    def test_prepare_retained_stale_remote_never_enters_analysis(self) -> None:
        with endpoint() as (url, server):
            capture, identity, project = self.remote_capture(url)
            loaded = self.refresh(capture, identity, project)
            server.mode = "auth"
            stale = self.refresh(capture, cast(str, loaded["id"]), project)
            self.assertEqual(stale["status"], "stale")
            revisions = [
                {
                    "project": project,
                    "schema_name": "default",
                    "revision": "credentials-1",
                }
            ]
            prepared = self.worker.handle(
                {"op": "prepare", **capture, "remote_revisions": revisions}
            )
            self.assertEqual(prepared["remote_revisions"], revisions)
            analyzed = self.worker.handle(
                {
                    "op": "analyze",
                    **capture,
                    "id": prepared["id"],
                    "schema_buffers": [],
                    "remote_revisions": revisions,
                }
            )
            self.assertEqual(
                cast(dict[str, list[object]], analyzed["request"])["schemas"], []
            )
            self.assertEqual(
                cast(list[dict[str, object]], analyzed["remote_schemas"])[0]["status"],
                "stale",
            )

    def test_explicit_http_refresh_analysis_and_visible_stale_last_good(self) -> None:
        with endpoint() as (url, server):
            capture, identity, project = self.remote_capture(url)
            self.assertEqual(server.records, [])
            initial = self.analyze(capture, identity)
            self.assertEqual(cast(dict[str, object], initial["request"])["schemas"], [])
            loaded = self.refresh(capture, identity, project)
            self.assertEqual(loaded["status"], "ready")
            self.assertNotEqual(loaded["id"], identity)
            self.assertEqual(len(server.records), 2)
            revisions = [
                {
                    "project": project,
                    "schema_name": "default",
                    "revision": "credentials-1",
                }
            ]
            request = {
                "op": "analyze",
                **capture,
                "id": loaded["id"],
                "schema_buffers": [],
                "remote_revisions": revisions,
            }
            analyzed = self.worker.handle(request)
            self.assertTrue(analyzed["ok"], analyzed)
            facts = cast(dict[str, object], analyzed["request"])
            schemas = cast(list[dict[str, object]], facts["schemas"])
            self.assertEqual(len(schemas), 1)
            self.assertTrue(str(schemas[0]["uri"]).startswith("untitled:"))
            response = cast(dict[str, object], analyzed["response"])
            self.assertEqual(len(cast(list[object], response["schemas"])), 1)
            self.assertNotIn("PRIVATE_MARKER", json.dumps(analyzed))
            self.assertEqual(
                self.worker.handle({**request, "op": "current"}),
                {"ok": True, "current": True},
            )
            self.assertEqual(len(server.records), 2)
            server.mode = "auth"
            stale = self.refresh(capture, cast(str, loaded["id"]), project)
            self.assertEqual(stale["status"], "stale")
            self.assertTrue(stale["last_good"])
            self.assertEqual(stale["error"], "schema-refresh-failed")
            analyzed = self.worker.handle({**request, "id": stale["id"]})
            self.assertTrue(analyzed["ok"], analyzed)
            self.assertEqual(
                cast(dict[str, object], analyzed["request"])["schemas"], []
            )
            self.assertEqual(
                analyzed["remote_schemas"],
                [{"project": project, "schema_name": "default", "status": "stale"}],
            )
            # Different explicit credentials never inherit the previous last-good.
            failed = self.refresh(
                capture,
                cast(str, stale["id"]),
                project,
                revision="credentials-2",
                token="changed",
            )
            self.assertEqual(failed["status"], "unavailable")
            self.assertFalse(failed["last_good"])
            self.assertFalse(self.worker.handle({**request, "id": failed["id"]})["ok"])

    def test_refresh_rejects_changed_config_and_old_jobs(self) -> None:
        from graphql_desk.schema_url import load_from_url

        with endpoint() as (url, _server):
            capture, identity, project = self.remote_capture(url)
            loaded = self.refresh(capture, identity, project)
            self.assertFalse(self.analyze(capture, identity)["ok"])
            capture, identity, project = self.remote_capture(url)

            def change_config(
                origin: SchemaOrigin, *, environment: Mapping[str, str]
            ) -> GraphQLSchema:
                result = load_from_url(origin, environment=environment)
                self.config.write_text(
                    self.config.read_text(encoding="utf8") + "# changed during fetch\n",
                    encoding="utf8",
                )
                return result

            with patch(
                "graphql_desk.editor_worker.load_from_url", side_effect=change_config
            ):
                result = self.refresh(capture, identity, project)
            self.assertEqual(result, {"ok": False, "error": "editor-request-failed"})
            self.assertNotEqual(loaded["id"], identity)

    def test_last_good_never_crosses_environment_or_config_capture(self) -> None:
        with endpoint() as (url, server):
            capture, identity, project = self.remote_capture(url)
            loaded = self.refresh(capture, identity, project)
            server.mode = "auth"
            changed = self.refresh(
                capture,
                cast(str, loaded["id"]),
                project,
                token="changed-with-same-revision",
            )
            self.assertEqual(changed["status"], "unavailable")
            self.assertFalse(changed["last_good"])
            self.config.write_text(
                self.config.read_text(encoding="utf8") + "# new closed capture\n",
                encoding="utf8",
            )
            identity = self.prepare(capture)
            failed = self.refresh(capture, identity, project)
            self.assertEqual(failed["status"], "unavailable")
            self.assertFalse(failed["last_good"])

    def test_remote_target_must_be_prepared_before_network(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        with patch("graphql_desk.editor_worker.load_from_url") as loader:
            result = self.refresh(capture, identity, self.config.as_uri())
            self.assertFalse(result["ok"])
            loader.assert_not_called()

    def test_failed_named_schema_never_substitutes_another_ready_schema(self) -> None:
        with endpoint() as (url, server):
            self.config.write_text(
                "[tool.graphql-desk]\n"
                + "".join(
                    '[[tool.graphql-desk.schemas]]\nname="' + name + '"\n'
                    'schema="'
                    + url
                    + '"\nschema_output="graphql_desk_generated/'
                    + name
                    + '.pyi"\n'
                    for name in ("alpha", "beta")
                ),
                encoding="utf8",
            )
            self.source.write_text(
                "from graphql_desk_generated.alpha import graphql as a\n"
                "from graphql_desk_generated.beta import graphql as b\n"
                'first=a("{title}")\nsecond=b("{title}")\n',
                encoding="utf8",
            )
            capture, project = self.capture(), self.config.as_uri()
            loaded = self.refresh(
                capture, self.prepare(capture), project, schema_name="alpha"
            )
            server.mode = "auth"
            failed = self.refresh(
                capture, cast(str, loaded["id"]), project, schema_name="beta"
            )
            self.assertEqual(failed["status"], "unavailable")
            result = self.worker.handle(
                {
                    "op": "analyze",
                    **capture,
                    "id": failed["id"],
                    "schema_buffers": [],
                    "remote_revisions": [
                        {
                            "project": project,
                            "schema_name": name,
                            "revision": "credentials-1",
                        }
                        for name in ("alpha", "beta")
                    ],
                }
            )
            self.assertTrue(result["ok"], result)
            schemas = cast(
                list[dict[str, object]],
                cast(dict[str, object], result["request"])["schemas"],
            )
            self.assertEqual([schema["schema_name"] for schema in schemas], ["alpha"])
            self.assertEqual(result["unavailable_schemas"], ((project, "beta"),))

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.root = self.base / "workspace"
        self.root.mkdir()
        self.schema = self.base / "outside.graphql"
        self.schema.write_text("type Query { disk: String }", encoding="utf8")
        self.source = self.root / "main.py"
        self.source.write_text(
            'raise RuntimeError("DO_NOT_EXECUTE")\n'
            'from graphql_desk import gql\nq=gql("{ value }")\n',
            encoding="utf8",
        )
        self.config = self.root / "pyproject.toml"
        self.config.write_text(
            '[tool.graphql-desk]\nschema="../outside.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        self.worker = EditorWorker()

    def capture(self) -> dict[str, object]:
        return {
            "workspace": str(self.root),
            "candidates": [str(self.source)],
            "buffers": [],
            "documents": [],
            "editor_fallback": None,
        }

    def document(self, path: Path, version: int = 2) -> dict[str, object]:
        return {
            "id": "schema",
            "path": str(path),
            "version": version,
            "is_dirty": True,
        }

    def buffer(self, path: Path, text: str, version: int = 2) -> dict[str, object]:
        return {
            "path": str(path),
            "version": version,
            "text": text,
            "is_dirty": True,
        }

    def prepare(self, capture: dict[str, object]) -> str:
        result = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(result["ok"], result)
        return cast(str, result["id"])

    def analyze(
        self,
        capture: dict[str, object],
        identity: str,
        buffers: list[dict[str, object]] | None = None,
    ) -> dict[str, object]:
        return self.worker.handle(
            {
                "op": "analyze",
                **capture,
                "id": identity,
                "schema_buffers": buffers or [],
            }
        )

    def test_graphql_only_workspace_captures_declared_dirty_documents(self) -> None:
        operation = self.root / "operation.graphql"
        fragment = self.root / "fragment.graphql"
        undeclared = self.root / "undeclared.graphql"
        disk = b"query OnDisk { disk }\r\n"
        operation.write_bytes(disk)
        fragment.write_text("fragment Fields on Query { disk }", encoding="utf8")
        undeclared.write_text("query Private { disk }", encoding="utf8")
        config = (
            self.config.read_text(encoding="utf8")
            + 'documents=["operation.graphql","fragment.graphql"]\n'
        )
        text = "# 😀\r\nquery Draft { ...Fields missing }\r\n"
        capture = {
            **self.capture(),
            "candidates": [],
            "buffers": [self.buffer(self.config, config)],
            "documents": [
                {**self.document(self.config), "id": "config"},
                {**self.document(operation, 7), "id": "operation"},
                {**self.document(undeclared), "id": "undeclared"},
            ],
        }
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        self.assertEqual(prepared["required_buffers"], ["operation"])
        self.assertEqual(
            {
                entry["path"]
                for entry in cast(list[dict[str, str]], prepared["local_documents"])
            },
            {str(operation), str(fragment)},
        )
        identifier = cast(str, prepared["id"])
        unauthorized = self.analyze(
            capture, identifier, [self.buffer(undeclared, "query Private { disk }")]
        )
        self.assertFalse(unauthorized["ok"], unauthorized)
        identifier = self.prepare(capture)
        analyzed = self.analyze(capture, identifier, [self.buffer(operation, text, 7)])
        self.assertTrue(analyzed["ok"], analyzed)
        response = cast(dict[str, object], analyzed["response"])
        request = cast(dict[str, object], analyzed["request"])
        modules = cast(list[dict[str, object]], request["modules"])
        captured = {module["module"]: module for module in modules}
        self.assertEqual(
            set(captured), {"graphql:operation.graphql", "graphql:fragment.graphql"}
        )
        self.assertEqual(captured["graphql:operation.graphql"]["source"], text)
        self.assertEqual(captured["graphql:operation.graphql"]["version"], 7)
        calls = cast(list[dict[str, object]], response["calls"])
        call = next(
            item for item in calls if str(item["source"]).startswith("query Draft")
        )
        self.assertIsNone(call["extract"])
        self.assertEqual(len(cast(list[object], call["fragments"])), 1)
        mapping = cast(dict[str, list[dict[str, object]]], call["map"])
        expected = text.index("query Draft")
        end = text.index("}") + 1
        codepoint_host = cast(dict[str, object], mapping["codepoint"][0]["host"])
        utf16_host = cast(dict[str, object], mapping["utf16"][0]["host"])
        self.assertEqual(codepoint_host["range"], {"start": expected, "end": end})
        self.assertEqual(utf16_host["range"], {"start": expected + 1, "end": end + 1})
        self.assertEqual(operation.read_bytes(), disk)
        self.assertNotIn("documents", self.config.read_text(encoding="utf8"))
        current = {
            "op": "current",
            **capture,
            "id": identifier,
            "schema_buffers": [self.buffer(operation, text, 7)],
        }
        result = self.worker.handle(current)
        self.assertTrue(result["current"], result)
        fragment.write_text("fragment Fields on Query { changed }", encoding="utf8")
        self.assertEqual(self.worker.handle(current), {"ok": True, "current": False})

    def test_invalid_standalone_source_leaves_embedded_typing_precise(self) -> None:
        self.source.write_text(
            'from graphql_desk import gql\nquery=gql("{ disk }")\n', encoding="utf8"
        )
        malformed = self.root / "malformed.graphql"
        malformed.write_text("query Broken {", encoding="utf8")
        self.config.write_text(
            self.config.read_text(encoding="utf8")
            + 'documents=["malformed.graphql"]\n',
            encoding="utf8",
        )
        capture = self.capture()
        identifier = self.prepare(capture)
        analyzed = self.analyze(capture, identifier)
        self.assertTrue(analyzed["ok"], analyzed)
        response = cast(dict[str, object], analyzed["response"])
        diagnostics = cast(list[dict[str, object]], response["diagnostics"])
        self.assertEqual([item["code"] for item in diagnostics], ["graphql-syntax"])
        artifacts = self.worker.handle(
            {"op": "artifacts", **capture, "id": identifier, "schema_buffers": []}
        )
        self.assertTrue(artifacts["ok"], artifacts)
        projects = cast(list[dict[str, object]], artifacts["projects"])
        rows = cast(list[dict[str, object]], projects[0]["provenance"])
        self.assertEqual([row["status"] for row in rows], ["precise"])

    def test_dirty_nested_config_cannot_authorize_foreign_graphql_source(self) -> None:
        nested = self.root / "nested"
        nested.mkdir()
        operation = nested / "operation.graphql"
        operation.write_text("query Q { disk }", encoding="utf8")
        self.config.write_text(
            self.config.read_text(encoding="utf8")
            + 'documents=["nested/operation.graphql"]\n',
            encoding="utf8",
        )
        nested_config = nested / "pyproject.toml"
        text = (
            '[tool.graphql-desk]\nschema="../../outside.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n'
        )
        capture = {
            **self.capture(),
            "candidates": [],
            "documents": [self.document(nested_config)],
            "buffers": [self.buffer(nested_config, text)],
        }
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        self.assertNotIn("local_documents", prepared)
        analyzed = self.analyze(capture, cast(str, prepared["id"]))
        self.assertTrue(analyzed["ok"], analyzed)
        self.assertEqual(cast(dict[str, object], analyzed["request"])["modules"], [])
        self.assertFalse(nested_config.exists())

    def test_graphql_only_nested_project_requires_a_declared_open_path(self) -> None:
        nested = self.root / "nested"
        foreign_root = self.base / "foreign"
        for directory in (nested, foreign_root):
            directory.mkdir()
            (directory / "pyproject.toml").write_text(
                self.config.read_text(encoding="utf8").replace("../outside", "schema")
                + 'documents=["viewer.graphql"]\n',
                encoding="utf8",
            )
            (directory / "schema.graphql").write_text(
                "type Query { disk: String! }", encoding="utf8"
            )
            (directory / "viewer.graphql").write_text(
                "query Viewer { disk }", encoding="utf8"
            )
        hidden = nested / "unlisted.graphql"
        hidden.write_text("query NotDeclared { disk }", encoding="utf8")
        foreign = foreign_root / "viewer.graphql"
        rejected = [
            {**self.document(path), "id": path.as_uri()} for path in (hidden, foreign)
        ]
        viewer = nested / "viewer.graphql"
        capture: dict[str, object] = {
            **self.capture(),
            "candidates": [],
            "documents": [*rejected, {**self.document(viewer), "id": viewer.as_uri()}],
        }
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        self.assertNotIn("local_documents", prepared)
        self.assertEqual(prepared["local_schemas"], [])
        self.assertEqual(prepared["required_buffers"], [])

        for hints in ([foreign.as_uri()], ["unknown"], [viewer.as_uri()] * 2):
            with self.subTest(hints=hints):
                prepared = self.worker.handle(
                    {"op": "prepare", **capture, "standalone_candidate_ids": hints}
                )
                self.assertFalse(prepared["ok"], prepared)
        prepared = self.worker.handle(
            {"op": "prepare", **capture, "standalone_candidate_ids": [hidden.as_uri()]}
        )
        self.assertTrue(prepared["ok"], prepared)
        self.assertNotIn("local_documents", prepared)
        self.assertEqual(prepared["local_schemas"], [])

        capture["standalone_candidate_ids"] = [viewer.as_uri()]
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        documents = cast(list[dict[str, object]], prepared["local_documents"])
        self.assertEqual([item["path"] for item in documents], [str(viewer)])
        self.assertEqual(prepared["required_buffers"], [viewer.as_uri()])
        buffers = [self.buffer(viewer, "query Viewer { live: disk }")]
        identity = cast(str, prepared["id"])
        analyzed = self.analyze(capture, identity, buffers)
        self.assertTrue(analyzed["ok"], analyzed)
        request = cast(dict[str, list[dict[str, object]]], analyzed["request"])
        self.assertEqual(
            [(item["project"], item["uri"]) for item in request["modules"]],
            [((nested / "pyproject.toml").as_uri(), viewer.as_uri())],
        )
        current = {
            "op": "current",
            **capture,
            "id": identity,
            "schema_buffers": buffers,
        }
        self.assertTrue(self.worker.handle(current)["current"])
        (nested / "pyproject.toml").unlink()
        self.assertEqual(self.worker.handle(current), {"ok": True, "current": False})

    def test_standalone_fingerprints_distinguish_same_span_edits_across_restarts(
        self,
    ) -> None:
        self.schema.write_text("type Query { item(id: Int!): String }", encoding="utf8")
        self.config.write_text(
            self.config.read_text(encoding="utf8") + 'documents=["viewer.graphql"]\n',
            encoding="utf8",
        )
        viewer = self.root / "viewer.graphql"
        first = "query Viewer { item(id: 1) }"
        second = "query Viewer { item(id: 2) }"
        viewer.write_text(first, encoding="utf8")
        capture: dict[str, object] = {**self.capture(), "candidates": []}

        def artifact(overlay: str | None = None) -> dict[str, object]:
            self.worker = EditorWorker()
            request = deepcopy(capture)
            buffers = []
            if overlay is not None:
                request["documents"] = [self.document(viewer)]
                buffers = [self.buffer(viewer, overlay)]
            identity = self.prepare(request)
            result = self.analyze(request, identity, buffers)
            self.assertTrue(result["ok"], result)
            result = self.worker.handle(
                {
                    "op": "artifacts",
                    **request,
                    "id": identity,
                    "schema_buffers": buffers,
                }
            )
            self.assertTrue(result["ok"], result)
            return result

        baseline = artifact()
        live = artifact(second)
        viewer.write_text(second, encoding="utf8")
        saved = artifact()
        self.assertEqual(
            baseline["saved_source_fingerprint"], live["saved_source_fingerprint"]
        )
        self.assertNotEqual(baseline["input_fingerprint"], live["input_fingerprint"])
        self.assertEqual(live["input_fingerprint"], saved["input_fingerprint"])
        self.assertNotEqual(
            live["saved_source_fingerprint"], saved["saved_source_fingerprint"]
        )
        original, revised = (
            cast(list[dict[str, object]], result["projects"])[0]
            for result in (baseline, saved)
        )
        self.assertEqual(original["provenance"], revised["provenance"])
        self.assertNotEqual(original["files"], revised["files"])

    def test_registered_nested_workspaces_exclude_closed_standalone_documents_only(
        self,
    ) -> None:
        child = self.root / "child"
        unconfigured = self.root / "unconfigured"
        for directory in (child, unconfigured):
            directory.mkdir()
        child_config = child / "pyproject.toml"
        child_config.write_text(
            '[tool.graphql-desk]\nschema="child-schema.graphql"\n'
            'generated_package="child_types"\nschema_output="child_types/default.pyi"\n'
            'documents=["viewer.graphql"]\n',
            encoding="utf8",
        )
        child_schema = child / "child-schema.graphql"
        child_schema.write_text("type Query { child: Boolean }", encoding="utf8")
        child_source = child / "source.py"
        child_source.write_text(
            'from graphql_desk import gql\nquery = gql("{ child }")\n', encoding="utf8"
        )
        child_document = child / "viewer.graphql"
        child_document.write_text("query Child { child }", encoding="utf8")
        parent_declaration = unconfigured / "parent-declared.graphql"
        parent_declaration.write_text("query Parent { disk }", encoding="utf8")
        sibling = self.root / "sibling.graphql"
        sibling.write_text("query Sibling { disk }", encoding="utf8")
        self.source.write_text(
            'from graphql_desk import gql\nquery = gql("{ disk }")\n', encoding="utf8"
        )
        self.config.write_text(
            self.config.read_text(encoding="utf8")
            + 'documents=["unconfigured/parent-declared.graphql","sibling.graphql"]\n',
            encoding="utf8",
        )
        capture: dict[str, object] = {
            **self.capture(),
            "candidates": [str(self.source), str(child_source)],
            "standalone_excluded_roots": [str(child), str(unconfigured)],
        }
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        documents = cast(list[dict[str, object]], prepared["local_documents"])
        self.assertEqual([item["path"] for item in documents], [str(sibling)])
        schemas = cast(list[dict[str, object]], prepared["local_schemas"])
        self.assertCountEqual(
            [item["path"] for item in schemas], [str(self.schema), str(child_schema)]
        )
        identity = cast(str, prepared["id"])
        with patch(
            "graphql_desk.editor_snapshot.read_standalone_document",
            wraps=read_standalone_document,
        ) as read_document:
            analyzed = self.analyze(capture, identity)
        self.assertTrue(read_document.call_count)
        self.assertEqual(
            {item.args[0] for item in read_document.call_args_list}, {sibling}
        )
        self.assertTrue(analyzed["ok"], analyzed)
        modules = cast(dict[str, list[dict[str, object]]], analyzed["request"])[
            "modules"
        ]
        self.assertCountEqual(
            [item["uri"] for item in modules],
            [self.source.as_uri(), child_source.as_uri(), sibling.as_uri()],
        )
        artifacts = self.worker.handle(
            {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertTrue(artifacts["ok"], artifacts)
        projects = cast(list[dict[str, object]], artifacts["projects"])
        exported = {
            file["relative_path"]: file["text"]
            for project in projects
            for file in cast(list[dict[str, str]], project["files"])
            if "/documents/" in file["relative_path"]
        }
        self.assertEqual(
            set(exported),
            {
                "graphql_desk_generated/documents/__init__.py",
                "graphql_desk_generated/documents/__init__.pyi",
                "graphql_desk_generated/documents/default.py",
                "graphql_desk_generated/documents/default.pyi",
            },
        )
        named = exported["graphql_desk_generated/documents/default.pyi"]
        self.assertIn("Operation_SiblingResult", named)
        self.assertNotIn("Operation_ParentResult", named)
        for invalid_root in (self.root, self.base, child_document):
            with self.subTest(invalid_root=invalid_root):
                self.assertFalse(
                    self.worker.handle(
                        {
                            "op": "prepare",
                            **capture,
                            "standalone_excluded_roots": [str(invalid_root)],
                        }
                    )["ok"]
                )
        self.assertFalse(
            self.worker.handle(
                {
                    "op": "prepare",
                    **capture,
                    "standalone_candidate_ids": [child_document.as_uri()],
                    "documents": [
                        {**self.document(child_document), "id": child_document.as_uri()}
                    ],
                }
            )["ok"]
        )

    def test_dirty_standalone_operation_refreshes_named_python_carrier(self) -> None:
        self.schema.write_text(
            "type Query { disk: String! count: Int! }", encoding="utf8"
        )
        operation = self.root / "operation.graphql"
        disk = "query Draft { selected: disk }"
        edited = "query Draft { selected: count }"
        operation.write_text(disk, encoding="utf8")
        self.config.write_text(
            self.config.read_text(encoding="utf8")
            + 'documents=["operation.graphql"]\n',
            encoding="utf8",
        )
        capture: dict[str, object] = {**self.capture(), "candidates": []}

        def artifacts(
            snapshot: dict[str, object], buffers: list[dict[str, object]]
        ) -> tuple[dict[str, str], list[dict[str, object]]]:
            identity = self.prepare(snapshot)
            analyzed = self.analyze(snapshot, identity, buffers)
            self.assertTrue(analyzed["ok"], analyzed)
            result = self.worker.handle(
                {
                    "op": "artifacts",
                    **snapshot,
                    "id": identity,
                    "schema_buffers": buffers,
                }
            )
            self.assertTrue(result["ok"], result)
            project = cast(list[dict[str, object]], result["projects"])[0]
            files = cast(list[dict[str, str]], project["files"])
            return (
                {file["relative_path"]: file["text"] for file in files},
                cast(list[dict[str, object]], project["provenance"]),
            )

        baseline, _ = artifacts(capture, [])
        live, rows = artifacts(
            {**capture, "documents": [self.document(operation, 7)]},
            [self.buffer(operation, edited, 7)],
        )
        export_path = "graphql_desk_generated/documents/default.pyi"
        self.assertIn("operation_Draft:", live[export_path])
        self.assertEqual(baseline[export_path], live[export_path])
        declaration = cast(str, rows[0]["declaration_path"])
        self.assertIn("'selected': 'String'", baseline[declaration])
        self.assertIn("'selected': 'Int'", live[declaration])
        owner = cast(dict[str, dict[str, object]], rows[0]["owner"])
        self.assertEqual(owner["module"]["version"], 7)
        invalid, _ = artifacts(
            {**capture, "documents": [self.document(operation, 8)]},
            [self.buffer(operation, "query Draft {", 8)],
        )
        self.assertNotIn(export_path, invalid)
        self.assertEqual(operation.read_text(encoding="utf8"), disk)
        proof = self.base / "typing-proof"
        for path, text in live.items():
            path_object = proof / path
            path_object.parent.mkdir(parents=True, exist_ok=True)
            path_object.write_text(text, encoding="utf8")
        (proof / "consumer.py").write_text(
            """from typing import TypeVar
from typing_extensions import assert_type
from graphql_desk import TypedDocument
from graphql_desk_generated.documents.default import operation_Draft
R = TypeVar("R")
V = TypeVar("V")
def execute(document: TypedDocument[R, V]) -> R:
    raise NotImplementedError
assert_type(execute(operation_Draft)["selected"], int)
""",
            encoding="utf8",
        )
        factory_tests.FactoryGenerationTests().check(proof)

    def test_captured_factory_artifacts_reuse_analysis_and_type_original_source(
        self,
    ) -> None:
        config = (
            self.config.read_text(encoding="utf8")
            + 'scalars={Token={input="builtins.str",output="builtins.int"}}\n'
        )
        source = """# 😀 source offsets must retain editor UTF-16 positions
from typing import TYPE_CHECKING,TypeVar
from typing_extensions import assert_type
from graphql_desk import TypedDocument
from graphql_desk_generated.default import graphql
doc=graphql("query Q { selected token }")
if TYPE_CHECKING:
 R=TypeVar("R")
 V=TypeVar("V")
 def execute(document:TypedDocument[R,V])->R: raise RuntimeError
 assert_type(execute(doc)["selected"],str|None)
 assert_type(execute(doc)["token"],int)
"""
        capture = self.capture()
        capture["documents"] = [
            {**self.document(self.source), "id": "source"},
            {**self.document(self.config), "id": "config"},
            self.document(self.schema),
        ]
        capture["buffers"] = [
            self.buffer(self.source, source),
            self.buffer(self.config, config),
        ]
        buffers = [
            self.buffer(
                self.schema, "scalar Token type Query {selected:String token:Token!}"
            )
        ]
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity, buffers)["ok"])
        original = {
            path: path.read_bytes() for path in (self.source, self.schema, self.config)
        }
        with (
            patch(
                "graphql_desk.editor_analysis.resolve_project",
                side_effect=AssertionError("duplicate resolver"),
            ),
            patch(
                "graphql_desk.editor_analysis.index_fragments",
                side_effect=AssertionError("duplicate index"),
            ),
        ):
            result = self.worker.handle(
                {
                    "op": "artifacts",
                    **capture,
                    "id": identity,
                    "schema_buffers": buffers,
                }
            )
        self.assertTrue(result["ok"], result)
        projects = cast(list[dict[str, object]], result["projects"])
        self.assertEqual(len(projects), 1)
        self.assertEqual(projects[0]["project"], self.config.as_uri())
        self.assertEqual(projects[0]["diagnostics"], [])
        provenance = cast(list[dict[str, object]], projects[0]["provenance"])
        self.assertEqual(len(provenance), 1)
        self.assertEqual(provenance[0]["status"], "precise")
        owner = cast(dict[str, object], provenance[0]["owner"])
        owner_module = cast(dict[str, object], owner["module"])
        self.assertEqual(owner_module["module"], "main")
        codepoint = cast(dict[str, int], owner["codepoint"])
        utf16 = cast(dict[str, int], owner["utf16"])
        self.assertEqual(codepoint["start"], source.index("graphql("))
        self.assertEqual(utf16, {key: value + 1 for key, value in codepoint.items()})
        dependencies = cast(list[dict[str, object]], provenance[0]["dependencies"])
        self.assertIn("main", [item["module"] for item in dependencies])
        files = cast(list[dict[str, str]], projects[0]["files"])
        self.assertIn(
            "graphql_desk_generated/default.pyi",
            {file["relative_path"] for file in files},
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for file in files:
                path = root / file["relative_path"]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(file["text"], encoding="utf8")
            (root / "main.py").write_text(source, encoding="utf8")
            factory_tests.FactoryGenerationTests().check(root)
            runtime = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import main; assert main.doc.schema_name=='default'",
                ],
                cwd=root,
                capture_output=True,
                text=True,
            )
            self.assertEqual(runtime.returncode, 0, runtime.stderr)
        for path, content in original.items():
            self.assertEqual(path.read_bytes(), content)
        self.assertFalse((self.root / "graphql_desk_generated").exists())

    def test_parser_companions_publish_runtime_and_live_literal_overloads(self) -> None:
        source = (
            "from typing import Literal\n"
            "from typing_extensions import assert_type\n"
            "from graphql_desk_generated.parsers.main import parse\n"
            "from graphql_desk import parse as root_parse\n"
            "document = parse('query Q { disk }')\n"
            "root_document = root_parse('query Root { root }')\n"
            "assert_type(document.definitions[0].name.value, Literal['Q'])\n"
            "assert_type(\n"
            "    document.definitions[0].selection_set.selections[0].name.value,\n"
            "    Literal['disk'],\n"
            ")\n"
        )
        self.source.write_text(source, encoding="utf8")
        capture = self.capture()
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])
        result = self.worker.handle(
            {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertTrue(result["ok"], result)
        overlay_items = cast(list[dict[str, str]], result["parser_overlay"])
        overlay = {item["relative_path"]: item["text"] for item in overlay_items}
        self.assertIn(
            "Literal['query Root { root }']", overlay["graphql_desk-stubs/__init__.pyi"]
        )
        self.assertNotIn(
            "Literal['query Q { disk }']", overlay["graphql_desk-stubs/__init__.pyi"]
        )
        self.assertIn(
            "class TypedDocument(_Generic[_Result, _Variables]):",
            overlay["graphql_desk-stubs/typed_document.pyi"],
        )
        self.assertIn(
            "@_dataclass(frozen=True)",
            overlay["graphql_desk-stubs/typed_document.pyi"],
        )
        self.assertIn(
            "class FixtureDocument(TypedDocument[_Result, _Variables],",
            overlay["graphql_desk-stubs/fragment_refs.pyi"],
        )
        self.assertIn(
            "from graphql_desk import mask_fragments as mask_fragments\n",
            overlay["graphql_desk-stubs/testing.pyi"],
        )
        self.assertEqual(overlay["graphql_desk-stubs/py.typed"], "partial\n")
        project = cast(list[dict[str, object]], result["projects"])[0]
        self.assertEqual(project["diagnostics"], [])
        files = cast(list[dict[str, str]], project["files"])
        by_path = {file["relative_path"]: file["text"] for file in files}
        runtime_path = "graphql_desk_generated/parsers/main.py"
        stub_path = "graphql_desk_generated/parsers/main.pyi"
        self.assertEqual(
            by_path[runtime_path], "from graphql_desk import parse as parse\n"
        )
        self.assertIn("Literal['query Q { disk }']", by_path[stub_path])

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative, text in by_path.items():
                destination = root / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_text(text, encoding="utf8")
            (root / "main.py").write_text(source, encoding="utf8")
            factory_tests.FactoryGenerationTests().check(root)
            runtime = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import graphql_desk; import main; "
                    "assert main.parse is graphql_desk.parse",
                ],
                cwd=root,
                env={
                    **os.environ,
                    "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")
                    + os.pathsep
                    + os.environ.get("PYTHONPATH", ""),
                },
                capture_output=True,
                text=True,
            )
            self.assertEqual(runtime.returncode, 0, runtime.stderr)

    def test_factory_artifacts_invalid_and_repaired_calls_preserve_diagnostics(
        self,
    ) -> None:
        self.schema.write_text("type Query {value:String!}", encoding="utf8")
        for selected in ("value", "missing", "value"):
            source = (
                'from graphql_desk_generated.default import graphql\nq=graphql("{ '
                + selected
                + ' }")\n'
            )
            capture = self.capture()
            capture["documents"] = [self.document(self.source)]
            capture["buffers"] = [self.buffer(self.source, source)]
            identity = self.prepare(capture)
            analyzed = self.analyze(capture, identity)
            self.assertTrue(analyzed["ok"], analyzed)
            result = self.worker.handle(
                {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
            )
            self.assertTrue(result["ok"], result)
            project = cast(list[dict[str, object]], result["projects"])[0]
            files = cast(list[dict[str, str]], project["files"])
            factory = next(
                file["text"]
                for file in files
                if file["relative_path"].endswith("/default.pyi")
            )
            self.assertEqual("GraphqlDeskUnavailable" in factory, selected == "missing")
            codes = [
                item["code"]
                for item in cast(list[dict[str, object]], project["diagnostics"])
            ]
            self.assertEqual(
                codes,
                ["graphql-validation", "factory-unavailable"]
                if selected == "missing"
                else [],
            )

    def test_syntax_error_keeps_sibling_types_and_repair_restores_them(self) -> None:
        self.schema.write_text("type Query {value:String!}", encoding="utf8")
        source = """from typing import TYPE_CHECKING, TypeVar
from typing_extensions import assert_type
from graphql_desk import TypedDocument
from graphql_desk_generated.default import graphql
from graphql_desk_generated.sources.main import GoodResult, GoodVariables
broken=graphql("query Broken { value")
good=graphql("query Good { value }")
if TYPE_CHECKING:
 R=TypeVar("R")
 V=TypeVar("V")
 def execute(document:TypedDocument[R,V],variables:V)->R: raise RuntimeError
 assert_type(execute(good,GoodVariables()),GoodResult)
 execute(broken,GoodVariables()) # error
"""

        def typecheck(text: str, *, expect_broken_error: bool) -> None:
            version = 2 if expect_broken_error else 3
            self.source.write_text(text, encoding="utf8")
            capture = self.capture()
            capture["documents"] = [self.document(self.source, version)]
            capture["buffers"] = [self.buffer(self.source, text, version)]
            identity = self.prepare(capture)
            analyzed = self.analyze(capture, identity)
            self.assertTrue(analyzed["ok"], analyzed)
            result = self.worker.handle(
                {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
            )
            self.assertTrue(result["ok"], result)
            project = cast(list[dict[str, object]], result["projects"])[0]
            diagnostics = cast(list[dict[str, object]], project["diagnostics"])
            self.assertEqual(
                [item["code"] for item in diagnostics],
                ["invalid-fragments"] if expect_broken_error else [],
            )
            files = cast(list[dict[str, str]], project["files"])
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                for file in files:
                    path = root / file["relative_path"]
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(file["text"], encoding="utf8")
                (root / "main.py").write_text(text, encoding="utf8")
                errors = (
                    {
                        "main.py": {
                            next(
                                number
                                for number, line in enumerate(text.splitlines(), 1)
                                if "execute(broken" in line
                            )
                        }
                    }
                    if expect_broken_error
                    else None
                )
                factory_tests.FactoryGenerationTests().check(root, errors)

        typecheck(source, expect_broken_error=True)
        repaired = (
            source.replace(
                'broken=graphql("query Broken { value")',
                'broken=graphql("query Broken { value }")',
            )
            .replace(
                "from graphql_desk_generated.sources.main import "
                "GoodResult, GoodVariables\n",
                "from graphql_desk_generated.sources.main import "
                "GoodResult, GoodVariables, BrokenResult\n",
            )
            .replace(
                " execute(broken,GoodVariables()) # error",
                " assert_type(execute(broken,GoodVariables()),BrokenResult)",
            )
        )
        typecheck(repaired, expect_broken_error=False)

    def test_factory_artifacts_require_exact_current_analyzed_capture(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        request: dict[str, object] = {
            "op": "artifacts",
            **capture,
            "id": identity,
            "schema_buffers": [],
        }
        self.assertFalse(self.worker.handle(request)["ok"])
        for mutation in ("source", "config", "snapshot", "generation"):
            capture = self.capture()
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            request = {
                "op": "artifacts",
                **capture,
                "id": identity,
                "schema_buffers": [],
            }
            if mutation == "source":
                self.source.write_text(
                    self.source.read_text(encoding="utf8") + "# changed\n",
                    encoding="utf8",
                )
            elif mutation == "config":
                self.config.write_text(
                    self.config.read_text(encoding="utf8") + "disable_masking=true\n",
                    encoding="utf8",
                )
            elif mutation == "snapshot":
                request["schema_buffers"] = [
                    self.buffer(self.schema, "type Query {changed:Int}")
                ]
            else:
                self.prepare(capture)
            result = self.worker.handle(request)
            if mutation in {"source", "config"}:
                self.assertEqual(
                    result,
                    {"ok": True, "id": identity, "current": False},
                    mutation,
                )
            else:
                self.assertFalse(result["ok"], mutation)

    def test_factory_artifacts_preserve_healthy_project_beside_unfetched_remote(
        self,
    ) -> None:
        self.source.write_text(
            'from graphql_desk_generated.default import graphql\nq=graphql("{disk}")\n',
            encoding="utf8",
        )
        nested = self.root / "nested"
        nested.mkdir()
        nested_config = nested / "pyproject.toml"
        nested_config.write_text(
            '[tool.graphql-desk]\nschema={url="http://127.0.0.1:1/graphql"}\nschema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        nested_source = nested / "main.py"
        nested_source.write_text(
            "from graphql_desk_generated.default import graphql\n"
            'q=graphql("{missing}")\n',
            encoding="utf8",
        )
        capture = self.capture()
        capture["candidates"] = [str(self.source), str(nested_source)]
        with patch("graphql_desk.editor_worker.load_from_url") as loader:
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            result = self.worker.handle(
                {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
            )
            loader.assert_not_called()
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            result["unavailable_schemas"], ((nested_config.as_uri(), "default"),)
        )
        projects = {
            project["project"]: project
            for project in cast(list[dict[str, object]], result["projects"])
        }
        self.assertTrue(projects[self.config.as_uri()]["files"])
        self.assertEqual(projects[self.config.as_uri()]["diagnostics"], [])
        self.assertEqual(projects[nested_config.as_uri()]["files"], [])
        self.assertEqual(
            [
                diagnostic["code"]
                for diagnostic in cast(
                    list[dict[str, object]],
                    projects[nested_config.as_uri()]["diagnostics"],
                )
            ],
            ["missing-schema-context"],
        )

    def configure_named_schemas(self) -> None:
        (self.base / "alpha.graphql").write_text(
            "type Query { alpha: String! }", encoding="utf8"
        )
        (self.base / "beta.graphql").write_text(
            "type Query { beta: Int! }", encoding="utf8"
        )
        self.config.write_text(
            "[tool.graphql-desk]\n"
            '[[tool.graphql-desk.schemas]]\nname="alpha"\n'
            'schema="../alpha.graphql"\n'
            'schema_output="graphql_desk_generated/alpha.pyi"\n'
            '[[tool.graphql-desk.schemas]]\nname="beta"\n'
            'schema="../beta.graphql"\n'
            'schema_output="graphql_desk_generated/beta.pyi"\n',
            encoding="utf8",
        )

    def test_editor_renders_only_changed_schemas_and_reassembles_projects(self) -> None:
        self.configure_named_schemas()
        sibling = self.root / "other.py"
        sibling.write_text(
            "from graphql_desk_generated.beta import graphql\n"
            'b=graphql("{ beta }")\nc=graphql("{ copy: beta }")\n'
        )
        header = "from graphql_desk_generated.alpha import graphql\n"
        self.source.write_text(header + 'a=graphql("{ alpha }")\n')
        capture = self.capture()
        capture["candidates"] = [str(self.source), str(sibling)]

        def generate(*schemas: str) -> object:
            identity = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identity)["ok"])
            with patch(
                "graphql_desk.factory_generation.render_indexed_operation_types",
                wraps=render_indexed_operation_types,
            ) as render:
                reply = self.worker.handle(
                    {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
                )
            self.assertTrue(reply["ok"], reply)
            self.assertEqual(
                [item.args[0].schema_name for item in render.call_args_list],
                list(schemas),
            )
            return [
                project["files"]
                for project in cast(list[dict[str, object]], reply["projects"])
            ]

        initial = generate("alpha", "beta", "beta")
        limited = EditorSchemaCache(replay_budget=1)
        with patch.object(editor_worker, "EditorSchemaCache", return_value=limited):
            self.assertEqual(generate(), initial)
        self.assertTrue(limited.parts)
        self.assertFalse(any(part.renders for _, _, part in limited.parts.values()))
        self.assertEqual(generate(), initial)
        # A cache miss for lack of space must not truncate the current reply.
        with patch.object(
            editor_worker,
            "EditorSchemaCache",
            return_value=EditorSchemaCache(remaining=1),
        ):
            self.assertEqual(generate(), initial)
        self.assertEqual(generate("alpha", "beta", "beta"), initial)
        capture["documents"] = [self.document(self.source)]
        warm = initial
        for alias in ("first", "other"):
            capture["buffers"] = [
                self.buffer(
                    self.source, header + f'a=graphql("{{ {alias}: alpha }}")\n'
                )
            ]
            warm = generate("alpha")
            self.assertNotEqual(warm, initial)
            with patch.object(self, "worker", EditorWorker()):
                self.assertEqual(warm, generate("alpha", "beta", "beta"))

        # Packing is a project-wide decision, even for an untouched schema.
        with patch.object(editor_worker, "MAX_GENERATION_FILES", 1):
            packed = generate("alpha", "beta", "beta")
            self.assertNotEqual(packed, warm)
            self.assertEqual(generate(), packed)
        self.assertEqual(generate("alpha", "beta", "beta"), warm)
        self.worker.invalidate()
        generate("alpha", "beta", "beta")
        (self.base / "beta.graphql").write_text("type Query { beta: String }")
        changed = generate("beta", "beta")
        self.assertNotEqual(changed, warm)
        with patch.object(self, "worker", EditorWorker()):
            self.assertEqual(changed, generate("alpha", "beta", "beta"))

    def test_factory_artifacts_generate_all_named_schemas_for_one_project(self) -> None:
        self.configure_named_schemas()
        self.source.write_text(
            "from graphql_desk_generated.alpha import graphql as alpha\n"
            "from graphql_desk_generated.beta import graphql as beta\n"
            'a=alpha("{ alpha }")\nb=beta("{ beta }")\n',
            encoding="utf8",
        )
        capture = self.capture()
        identity = self.prepare(capture)
        analyzed = self.analyze(capture, identity)
        self.assertTrue(analyzed["ok"], analyzed)
        result = self.worker.handle(
            {"op": "artifacts", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertTrue(result["ok"], result)
        projects = cast(list[dict[str, object]], result["projects"])
        self.assertEqual(len(projects), 1)
        files = cast(list[dict[str, object]], projects[0]["files"])
        paths = {cast(str, file["relative_path"]) for file in files}
        self.assertIn("graphql_desk_generated/alpha.pyi", paths)
        self.assertIn("graphql_desk_generated/beta.pyi", paths)
        self.assertEqual(result["unavailable_schemas"], ())

    def test_dirty_external_sdl_and_final_recheck(self) -> None:
        capture = self.capture()
        capture["documents"] = [self.document(self.schema)]
        result = self.worker.handle({"op": "prepare", **capture})
        self.assertEqual(result["required_buffers"], ["schema"])
        buffers = [self.buffer(self.schema, "# 😀\ntype Query { value: String }")]
        identity = cast(str, result["id"])
        analyzed = self.analyze(capture, identity, buffers)
        self.assertTrue(analyzed["ok"], analyzed)
        request = cast(dict[str, object], analyzed["request"])
        schema = cast(list[dict[str, object]], request["schemas"])[0]
        self.assertEqual(schema["text"], buffers[0]["text"])
        self.assertEqual(schema["version"], 2)
        current = {
            "op": "current",
            **capture,
            "id": identity,
            "schema_buffers": buffers,
        }
        self.assertEqual(self.worker.handle(current), {"ok": True, "current": True})
        self.source.write_text("# changed", encoding="utf8")
        self.assertEqual(self.worker.handle(current), {"ok": True, "current": False})
        self.assertFalse(self.worker.handle(current)["ok"])
        self.assertEqual(
            self.schema.read_text(encoding="utf8"), "type Query { disk: String }"
        )

    def test_missing_external_introspection_from_buffer(self) -> None:
        schema = self.base / "missing.json"
        self.config.write_text(
            self.config.read_text(encoding="utf8").replace(
                "outside.graphql", "missing.json"
            ),
            encoding="utf8",
        )
        capture = self.capture()
        capture["documents"] = [self.document(schema)]
        identity = self.prepare(capture)
        text = json.dumps(
            introspection_from_schema(build_schema("type Query { value: String }"))
        )
        result = self.analyze(capture, identity, [self.buffer(schema, text)])
        self.assertTrue(result["ok"], result)
        self.assertFalse(schema.exists())

    def test_missing_invalid_and_named_schema_paths_in_preparation(self) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\n[[tool.graphql-desk.schemas]]\n"
            'name="first"\nschema="../missing.graphql"\n'
            'schema_output="graphql_desk_generated/first.pyi"\n'
            "[[tool.graphql-desk.schemas]]\n"
            'name="second"\nschema="../invalid.xyz"\n'
            'schema_output="graphql_desk_generated/second.pyi"\n',
            encoding="utf8",
        )
        result = self.worker.handle({"op": "prepare", **self.capture()})
        self.assertTrue(result["ok"], result)
        paths = cast(list[dict[str, object]], result["local_schemas"])
        self.assertEqual({entry["schema_name"] for entry in paths}, {"first", "second"})
        failed = self.analyze(self.capture(), cast(str, result["id"]))
        self.assertEqual(failed, {"ok": False, "error": "editor-request-failed"})

    def test_schema_text_metadata_and_complete_open_set_required(self) -> None:
        for mutation in ("missing", "version", "extra", "new-open", "dirty"):
            with self.subTest(mutation=mutation):
                capture = self.capture()
                capture["documents"] = [self.document(self.schema)]
                identity = self.prepare(capture)
                buffers = [self.buffer(self.schema, "type Query { value: String }")]
                if mutation == "missing":
                    buffers = []
                elif mutation == "version":
                    buffers[0]["version"] = 3
                elif mutation == "extra":
                    buffers.append(
                        self.buffer(self.base / "unrelated.graphql", "PRIVATE")
                    )
                elif mutation == "new-open":
                    capture["documents"] = []
                else:
                    buffers[0]["is_dirty"] = False
                self.assertFalse(self.analyze(capture, identity, buffers)["ok"])

    def test_changed_config_source_buffer_and_workspace(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        self.config.write_text(
            self.config.read_text(encoding="utf8") + "disable_masking=true\n",
            encoding="utf8",
        )
        self.assertFalse(self.analyze(capture, identity)["ok"])
        capture["documents"] = [self.document(self.source)]
        capture["buffers"] = [self.buffer(self.source, "# unsaved")]
        identity = self.prepare(capture)
        changed = deepcopy(capture)
        cast(list[dict[str, object]], changed["buffers"])[0]["text"] = "# changed"
        self.assertFalse(self.analyze(changed, identity)["ok"])
        changed["workspace"] = str(self.base)
        self.assertFalse(self.worker.handle({"op": "prepare", **changed})["ok"])

    def test_ids_supersession_failure_restart_and_previous_versions(self) -> None:
        capture = self.capture()
        first = self.prepare(capture)
        initial = self.analyze(capture, first)
        self.assertTrue(initial["ok"])
        second = self.prepare(capture)
        result = self.analyze(capture, second)
        self.assertTrue(result["ok"])
        before = cast(dict[str, object], initial["request"])
        after = cast(dict[str, object], result["request"])
        self.assertEqual(before["modules"], after["modules"])
        self.assertNotEqual(before["request_id"], after["request_id"])
        self.assertFalse(self.analyze(capture, first)["ok"])
        self.assertFalse(self.analyze(capture, second)["ok"])
        self.worker = EditorWorker()
        self.assertFalse(self.analyze(capture, second)["ok"])
        self.assertNotEqual(self.prepare(capture), second)

    def test_strict_capture_and_unrelated_buffer_rejection(self) -> None:
        for field, value in (
            ("workspace", "."),
            ("candidates", ["relative.py"]),
            ("documents", [{**self.document(self.schema), "version": True}]),
            ("buffers", [self.buffer(self.schema, "SECRET")]),
            ("editor_fallback", []),
        ):
            with self.subTest(field=field):
                self.assertFalse(
                    self.worker.handle(
                        {"op": "prepare", **self.capture(), field: value}
                    )["ok"]
                )
        self.assertFalse(self.worker.handle({"op": []})["ok"])

    def test_capture_checks_config_ancestors_only_for_non_sources(self) -> None:
        nested = self.root / "nested"
        nested.mkdir()
        sources = (self.source, *(nested / f"source{i}.py" for i in range(10)))
        for source in sources[1:]:
            source.write_text("# source\n", encoding="utf8")
        nested_config = nested / "pyproject.toml"
        candidates = [str(source) for source in sources]
        request = {
            "op": "prepare",
            **self.capture(),
            "candidates": candidates,
            "documents": [self.document(sources[-1])],
            "buffers": [self.buffer(sources[-1], "# unsaved\n")],
        }
        config_request = {
            **request,
            "documents": [self.document(nested_config)],
            "buffers": [self.buffer(nested_config, '[project]\nname="nested"\n')],
        }
        schema_request = {
            **request,
            "documents": [self.document(self.schema)],
            "buffers": [],
        }
        for capture, source_reads, config_reads in (
            (request, 1, 0),
            (config_request, 2, 2),
            (schema_request, 2, 2),
        ):
            with patch.object(
                editor_worker, "_canonical", wraps=getattr(editor_worker, "_canonical")
            ) as resolve:
                self.assertTrue(self.worker.handle(capture)["ok"])
            self.assertEqual(
                resolve.call_args_list.count(call(self.config)), config_reads
            )
            if capture is schema_request:
                self.assertEqual(resolve.call_args_list.count(call(nested_config)), 2)
            for source in sources[:-1] if capture is request else sources:
                self.assertEqual(
                    resolve.call_args_list.count(call(source)), source_reads
                )

        unrelated = nested / "unrequested.py"
        invalid: tuple[dict[str, object], ...] = (
            {"candidates": [*candidates, str(self.base / "outside.py")]},
            {"buffers": []},
            {
                "documents": [self.document(unrelated)],
                "buffers": [self.buffer(unrelated, "# unrequested\n")],
            },
        )
        for changes in invalid:
            self.assertFalse(self.worker.handle({**request, **changes})["ok"])

    def test_retargeted_config_cannot_authorize_either_buffer(self) -> None:
        second_source = self.root / "second.py"
        second_source.write_text("# source\n", encoding="utf8")
        first, second = self.root / "first.toml", self.root / "second.toml"
        canonical = cast(Callable[[Path], Path], getattr(editor_worker, "_canonical"))

        def retarget(path: Path) -> Path:
            return next(targets) if path == self.config else canonical(path)

        for document in (None, first, second):
            targets = iter((first, second))
            buffers: list[dict[str, object]] = []
            if document is not None:
                buffers.append(self.buffer(document, ""))
            with patch.object(
                editor_worker, "_canonical", side_effect=retarget
            ) as check:
                result = self.worker.handle(
                    {
                        "op": "prepare",
                        **self.capture(),
                        "candidates": [str(self.source), str(second_source)],
                        "documents": [self.document(document or second)],
                        "buffers": buffers,
                    }
                )
            self.assertEqual(result, {"ok": False, "error": "editor-request-failed"})
            self.assertEqual(check.call_args_list.count(call(self.config)), 2)

    def test_candidate_retarget_during_config_buffer_check_is_rejected(self) -> None:
        second = self.root / "second.py"
        second.write_text("# second source\n", encoding="utf8")
        alias = self.root / "alias.py"
        pending = self.root / "alias.link"
        try:
            alias.symlink_to(self.source)
            pending.symlink_to(second)
        except OSError:
            self.skipTest("File symlink creation unavailable")
        canonical = cast(Callable[[Path], Path], getattr(editor_worker, "_canonical"))

        def retarget(path: Path) -> Path:
            observed = canonical(path)
            if path == alias and pending.is_symlink():
                pending.replace(alias)
            return observed

        with patch.object(editor_worker, "_canonical", side_effect=retarget):
            result = self.worker.handle(
                {
                    "op": "prepare",
                    **self.capture(),
                    "candidates": [str(alias)],
                    "documents": [self.document(self.config)],
                    "buffers": [
                        self.buffer(self.config, self.config.read_text(encoding="utf8"))
                    ],
                }
            )
        self.assertEqual(result, {"ok": False, "error": "editor-request-failed"})
        self.assertEqual(alias.resolve(), second)

    def test_canonical_schema_aliases_and_conflicting_metadata(self) -> None:
        alias = self.base / "alias.graphql"
        try:
            alias.symlink_to(self.schema)
        except OSError:
            self.skipTest("File symlink creation unavailable")
        capture = self.capture()
        capture["documents"] = [self.document(alias)]
        identity = self.prepare(capture)
        self.assertTrue(
            self.analyze(
                capture, identity, [self.buffer(alias, "type Query { value: String }")]
            )["ok"]
        )
        capture["documents"] = [
            self.document(alias),
            {**self.document(self.schema), "id": "other"},
        ]
        self.assertFalse(self.worker.handle({"op": "prepare", **capture})["ok"])

    def test_final_open_set_and_schema_origin_changes_invalidate(self) -> None:
        capture = self.capture()
        identity = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identity)["ok"])
        capture["documents"] = [self.document(self.schema)]
        result = self.worker.handle(
            {"op": "current", **capture, "id": identity, "schema_buffers": []}
        )
        self.assertFalse(result["ok"])
        capture = self.capture()
        capture["documents"] = [self.document(self.schema)]
        identity = self.prepare(capture)
        buffers = [self.buffer(self.schema, "type Query { value: String }")]
        self.assertTrue(self.analyze(capture, identity, buffers)["ok"])
        buffers[0]["text"] = "type Query { replacement: String }"
        self.assertEqual(
            self.worker.handle(
                {"op": "current", **capture, "id": identity, "schema_buffers": buffers}
            ),
            {"ok": True, "current": False},
        )

    def test_remote_unavailable_and_invalid_schema_error_redaction(self) -> None:
        self.config.write_text(
            "[tool.graphql-desk]\n"
            'schema={url="https://example.test/PRIVATE_MARKER",'
            'headers={Authorization="PRIVATE_MARKER"}}\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        capture = self.capture()
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"])
        self.assertEqual(prepared["local_schemas"], [])
        result = self.analyze(capture, cast(str, prepared["id"]))
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["unavailable_schemas"])
        self.assertNotIn("PRIVATE_MARKER", json.dumps(result))
        self.config.write_text(
            '[tool.graphql-desk]\nschema="../outside.graphql"\n'
            'schema_output="graphql_desk_generated/default.pyi"\n',
            encoding="utf8",
        )
        self.schema.write_text("PRIVATE_MARKER {", encoding="utf8")
        result = self.analyze(capture, self.prepare(capture))
        self.assertEqual(result, {"ok": False, "error": "editor-request-failed"})

    def test_configuration_diagnostics_are_captured_redacted_and_recover(self) -> None:
        malformed = "# 😀\r\n[tool.graphql-desk]\r\nschema = ]\r\n"
        valid_text = self.config.read_text(encoding="utf8")
        self.config.write_bytes(malformed.encode("utf-8"))
        capture = self.capture()
        prepared = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(prepared["ok"], prepared)
        diagnostics = cast(
            list[dict[str, object]], prepared["configuration_diagnostics"]
        )
        self.assertEqual(len(diagnostics), 1)
        diagnostic = diagnostics[0]
        self.assertEqual(
            set(diagnostic), {"uri", "version", "code", "message", "range"}
        )
        self.assertEqual(diagnostic["uri"], self.config.as_uri())
        self.assertIsNone(diagnostic["version"])
        self.assertEqual(diagnostic["code"], "graphql-desk.configuration")
        self.assertEqual(diagnostic["message"], "Invalid pyproject TOML")
        self.assertNotIn("]", cast(str, diagnostic["message"]))
        self.assertEqual(
            diagnostic["range"],
            {
                "start": {"line": 2, "character": len("schema = ")},
                "end": {"line": 2, "character": len("schema = ") + 1},
            },
        )
        invalid_analysis = self.analyze(capture, cast(str, prepared["id"]))
        self.assertTrue(invalid_analysis["ok"], invalid_analysis)
        invalid_request = cast(dict[str, object], invalid_analysis["request"])
        self.assertEqual(invalid_request["modules"], [])

        semantic = valid_text + 'unknown_option="PRIVATE_MARKER"\n'
        capture["documents"] = [self.document(self.config, 7)]
        capture["buffers"] = [self.buffer(self.config, semantic, 7)]
        buffered = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(buffered["ok"], buffered)
        semantic_diagnostic = cast(
            list[dict[str, object]], buffered["configuration_diagnostics"]
        )[0]
        self.assertEqual(semantic_diagnostic["uri"], self.config.as_uri())
        self.assertEqual(semantic_diagnostic["version"], 7)
        self.assertEqual(
            semantic_diagnostic["message"],
            "Invalid GraphQL Desk project configuration",
        )
        self.assertNotIn("PRIVATE_MARKER", json.dumps(semantic_diagnostic))
        invalid_buffer_analysis = self.analyze(capture, cast(str, buffered["id"]))
        self.assertTrue(invalid_buffer_analysis["ok"], invalid_buffer_analysis)
        invalid_buffer_request = cast(
            dict[str, object], invalid_buffer_analysis["request"]
        )
        self.assertEqual(invalid_buffer_request["modules"], [])

        capture["buffers"] = [self.buffer(self.config, valid_text, 8)]
        capture["documents"] = [self.document(self.config, 8)]
        recovered = self.worker.handle({"op": "prepare", **capture})
        self.assertTrue(recovered["ok"], recovered)
        self.assertEqual(recovered["configuration_diagnostics"], [])
        analysis = self.analyze(capture, cast(str, recovered["id"]))
        self.assertTrue(analysis["ok"], analysis)
        recovered_request = cast(dict[str, object], analysis["request"])
        self.assertEqual(
            [
                item["uri"]
                for item in cast(list[dict[str, object]], recovered_request["modules"])
            ],
            [self.source.as_uri()],
        )

    def test_bounded_json_protocol_redacts_and_recovers(self) -> None:
        prepare = json.dumps({"op": "prepare", **self.capture()}).encode()
        inputs = [
            b'{"op":"PRIVATE_MARKER","op":"prepare"}',
            b'{"PRIVATE_MARKER":NaN}',
            b'{"PRIVATE_MARKER":1e999}',
            b"\xffPRIVATE_MARKER",
            b" " * MAX_LINE_BYTES + b"PRIVATE_MARKER",
            prepare,
        ]
        writer = io.BytesIO()
        serve(io.BytesIO(b"\n".join(inputs) + b"\n"), writer)
        lines = writer.getvalue().splitlines()
        self.assertEqual(len(lines), 6)
        for line in lines[:-1]:
            self.assertEqual(
                json.loads(line), {"ok": False, "error": "editor-request-failed"}
            )
        self.assertTrue(json.loads(lines[-1])["ok"])
        self.assertNotIn(b"PRIVATE_MARKER", writer.getvalue())

    def test_disk_analysis_response_bound_invalidates_job(self) -> None:
        self.source.write_text("# " + "x" * 4096, encoding="utf8")
        capture = self.capture()
        identity = UUID(int=1)
        messages: list[dict[str, object]] = [
            {"op": "prepare", **capture},
            {"op": "analyze", **capture, "id": identity.hex, "schema_buffers": []},
            {"op": "current", **capture, "id": identity.hex, "schema_buffers": []},
        ]
        data = b"".join((json.dumps(item) + "\n").encode() for item in messages)
        writer = io.BytesIO()
        with (
            patch.multiple(
                editor_worker,
                MAX_LINE_BYTES=2048,
                REPLY_PAGE_BYTES=1024,
                MAX_REPLY_PAGES=4,
            ),
            patch("graphql_desk.editor_worker.uuid4", return_value=identity),
        ):
            serve(io.BytesIO(data), writer)
        lines = writer.getvalue().splitlines()
        self.assertEqual(len(lines), 3)
        self.assertTrue(json.loads(lines[0])["ok"])
        for line in lines[1:]:
            self.assertEqual(
                json.loads(line), {"ok": False, "error": "editor-request-failed"}
            )
        self.assertTrue(all(len(line) + 1 <= 2048 for line in lines))
        self.assertNotIn(b"x" * 100, writer.getvalue())

    def test_only_oversized_successful_analysis_uses_exact_indexed_pages(self) -> None:
        module = {
            "project": "p",
            "module": "q",
            "uri": "file:///workspace/café.py",
            "version": 7,
        }
        codepoint = {"start": 0, "end": 1}
        utf16 = {"start": 0, "end": 2}
        reply = {
            "ok": True,
            "request": {"modules": [module] * 9, "calls": [{"raw": "é"}]},
            "response": {
                "modules": [module],
                "calls": [
                    {
                        "map": {
                            name: [
                                {
                                    "decoded": span,
                                    "host": {"module": module, "range": span},
                                    "linear": True,
                                }
                            ]
                            for name, span in (
                                ("codepoint", codepoint),
                                ("utf16", utf16),
                            )
                        }
                    }
                ]
                * 17,
            },
            "text": " café 😀\r\n" * 100,
        }
        raw = (json.dumps(reply, ensure_ascii=True) + "\n").encode("ascii")
        indexed = json.loads(raw)
        for entry in indexed["response"]["calls"]:
            for atoms in entry["map"].values():
                atoms[0]["host"]["module"] = 0
        compact = (
            json.dumps(indexed, ensure_ascii=True, separators=(",", ":")) + "\n"
        ).encode("ascii")
        page_bytes = 512
        page_count = (len(compact) + page_bytes - 1) // page_bytes
        bad_owner = json.loads(raw)
        bad_owner["response"]["calls"][-1]["map"]["utf16"][0]["host"]["module"][
            "version"
        ] = 8
        self.assertGreater(len(raw), 2048)
        for op, result, frame_limit, page_limit, accepted in (
            ("analyze", reply, 2048, page_count, True),
            ("analyze", reply, 2048, page_count - 1, False),
            ("artifacts", reply, 2048, page_count, False),
            ("analyze", {**reply, "ok": False}, 2048, page_count, False),
            ("analyze", bad_owner, 2048, page_count, False),
            ("analyze", reply, len(raw), page_count, True),
        ):
            with self.subTest(
                op=op, frame_limit=frame_limit, page_limit=page_limit, accepted=accepted
            ):
                reader = io.BytesIO((json.dumps({"op": op}) + "\n").encode())
                writer = io.BytesIO()
                with (
                    patch.object(EditorWorker, "handle", return_value=result),
                    patch.object(EditorWorker, "invalidate") as invalidate,
                    patch.multiple(
                        editor_worker,
                        MAX_LINE_BYTES=frame_limit,
                        REPLY_PAGE_BYTES=page_bytes,
                        MAX_REPLY_PAGES=page_limit,
                    ),
                ):
                    serve(reader, writer)
                if not accepted:
                    self.assertEqual(
                        writer.getvalue(),
                        b'{"ok": false, "error": "editor-request-failed"}\n',
                    )
                    invalidate.assert_called_once_with()
                    continue
                invalidate.assert_not_called()
                if len(raw) <= frame_limit:
                    self.assertEqual(writer.getvalue(), raw)
                    continue
                frames = writer.getvalue().splitlines(keepends=True)
                self.assertEqual(len(frames), page_count)
                restored = bytearray()
                for index, frame in enumerate(frames):
                    self.assertLessEqual(len(frame), frame_limit)
                    tag, number, count, encoded = json.loads(frame)
                    self.assertEqual(
                        (tag, number, count), ("gzip-analysis-page", index, page_count)
                    )
                    compressed = base64.b64decode(encoded, validate=True)
                    self.assertEqual(base64.b64encode(compressed).decode(), encoded)
                    page = gzip.decompress(compressed)
                    self.assertEqual(
                        len(page), min(page_bytes, len(compact) - index * page_bytes)
                    )
                    restored.extend(page)
                self.assertEqual(restored, compact)
                self.assertEqual(
                    (json.dumps(reply, ensure_ascii=True) + "\n").encode("ascii"), raw
                )

    def test_artifact_paging_preserves_exact_line_and_page_boundaries(self) -> None:
        blank = {"ok": True, "projects": [{"text": ""}]}
        overhead = len(json.dumps(blank, separators=(",", ":"))) + 1
        for size in (1024, 1025, 1536, 2048, 2049):
            result = {"ok": True, "projects": [{"text": "x" * (size - overhead)}]}
            raw = (json.dumps(result, separators=(",", ":")) + "\n").encode()
            writer = io.BytesIO()
            with (
                self.subTest(size=size),
                patch.object(EditorWorker, "handle", return_value=result),
                patch.multiple(
                    editor_worker,
                    MAX_LINE_BYTES=1024,
                    REPLY_PAGE_BYTES=512,
                    MAX_REPLY_PAGES=4,
                ),
            ):
                serve(io.BytesIO(b'{"op":"artifacts"}\n'), writer)
                if size == 1024:
                    self.assertEqual(writer.getvalue(), raw)
                elif size > 2048:
                    self.assertEqual(
                        json.loads(writer.getvalue()),
                        {"ok": False, "error": "editor-request-failed"},
                    )
                else:
                    frames = writer.getvalue().splitlines()
                    self.assertEqual(len(frames), (size + 511) // 512)
                    for index, frame in enumerate(frames):
                        tag, position, count, data = json.loads(frame)
                        self.assertEqual(
                            (tag, position, count),
                            ("gzip-artifacts-page", index, len(frames)),
                        )
                        self.assertEqual(
                            gzip.decompress(base64.b64decode(data, validate=True)),
                            raw[index * 512 : (index + 1) * 512],
                        )

    def test_artifact_replies_cross_frames_and_reject_oversize_without_partial_output(
        self,
    ) -> None:
        result = {"ok": True, "projects": [{"text": "café 😀\r\n" * 100}]}
        raw = (json.dumps(result, separators=(",", ":")) + "\n").encode("ascii")
        count = (len(raw) + 511) // 512
        for maximum in (count, count - 1):
            writer = io.BytesIO()
            with (
                patch.object(EditorWorker, "handle", return_value=result),
                patch.object(EditorWorker, "invalidate") as invalidate,
                patch.multiple(
                    editor_worker,
                    MAX_LINE_BYTES=1024,
                    REPLY_PAGE_BYTES=512,
                    MAX_REPLY_PAGES=maximum,
                ),
            ):
                serve(io.BytesIO(b'{"op":"artifacts"}\n'), writer)
            if maximum < count:
                self.assertEqual(
                    json.loads(writer.getvalue()),
                    {"ok": False, "error": "editor-request-failed"},
                )
                invalidate.assert_called_once_with()
                continue
            invalidate.assert_not_called()
            lines = writer.getvalue().splitlines(keepends=True)
            self.assertEqual(len(lines), count)
            restored = bytearray()
            for index, line in enumerate(lines):
                tag, number, total, encoded = json.loads(line)
                self.assertEqual(
                    (tag, number, total), ("gzip-artifacts-page", index, count)
                )
                self.assertLessEqual(len(line), 1024)
                restored.extend(
                    gzip.decompress(base64.b64decode(encoded, validate=True))
                )
            self.assertEqual(restored, raw)

    def test_worker_replies_never_share_mutable_provenance_with_cached_types(
        self,
    ) -> None:
        self.config.write_text(
            self.config.read_text(encoding="utf8")
            + 'scalars={Token={input="builtins.str",output="builtins.int"}}\n',
            encoding="utf8",
        )
        self.schema.write_text("scalar Token type Query { token: Token }")
        self.source.write_text(
            "from graphql_desk_generated.default import graphql\n"
            "doc = graphql('query Read { token }')\n"
        )
        capture = self.capture()
        identifier = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identifier)["ok"])
        request: dict[str, object] = {
            "op": "artifacts",
            **capture,
            "id": identifier,
            "schema_buffers": [],
        }
        reply = self.worker.handle(request)
        expected = deepcopy(reply)
        (project,) = cast(list[dict[str, object]], reply["projects"])
        (row,) = cast(list[dict[str, object]], project["provenance"])
        self.assertEqual(row["status"], "precise")
        for key in (
            "dependencies",
            "source_exports",
            "schema_dependencies",
            "mapping_dependencies",
            "config_dependencies",
        ):
            items = cast(Sequence[dict[str, object]], row[key])
            items[0].clear()
        row.clear()
        self.assertEqual(self.worker.handle(request), expected)

    def test_wire_reuses_schema_facts_only_within_one_reply(self) -> None:
        self.source.write_text(
            "from graphql_desk_generated.default import graphql\n"
            "one = graphql('query One { disk }')\n"
            "two = graphql('query Two { other: disk }')\n"
        )
        capture = self.capture()

        def schema_rows(identifier: str) -> list[tuple[dict[str, object], ...]]:
            reply = self.worker.handle(
                {"op": "artifacts", **capture, "id": identifier, "schema_buffers": []}
            )
            (project,) = cast(list[dict[str, object]], reply["projects"])
            rows = cast(list[dict[str, object]], project["provenance"])
            return [
                cast(tuple[dict[str, object], ...], row["schema_dependencies"])
                for row in rows
            ]

        for wire in (False, True):
            self.worker = EditorWorker(_wire=wire)
            identifier = self.prepare(capture)
            self.assertTrue(self.analyze(capture, identifier)["ok"])
            first, second = schema_rows(identifier)
            self.assertTrue(first)
            self.assertEqual(first, second)
            self.assertEqual(first[0] is second[0], wire)
            expected = deepcopy(first)
            first[0].clear()
            self.assertEqual(schema_rows(identifier), [expected, expected])

    def test_provenance_preflight_counts_only_known_fingerprint_bytes(self) -> None:
        oversized = cast(
            Callable[[object], bool],
            getattr(editor_worker, "_legacy_provenance_too_large"),
        )
        item = {"coordinate": "field:Query.disk", "fingerprint": '😀"'}
        projects = [
            {"provenance": [{"schema_dependencies": "unknown"}]},
            {"provenance": [{"schema_dependencies": (item,)}]},
            {"provenance": [{"schema_dependencies": [item]}]},
        ]
        minimum = 2 * len('{"fingerprint":""}') + 2 * len(item["fingerprint"])
        with patch.object(
            editor_worker, "MAX_LEGACY_ARTIFACT_PROVENANCE_BYTES", minimum
        ):
            self.assertFalse(oversized(projects))
        with patch.object(
            editor_worker, "MAX_LEGACY_ARTIFACT_PROVENANCE_BYTES", minimum - 1
        ):
            self.assertTrue(oversized(projects))
            self.assertFalse(oversized([{"provenance": {"rows": [item]}}]))

    def test_large_artifact_provenance_replays_in_the_original_wire_shape(self) -> None:
        fragment = self.root / "fragment.py"
        fragment.write_text(
            "from graphql_desk_generated.default import graphql\n"
            'card = graphql("fragment Card on Query { disk }")\n',
            encoding="utf8",
        )
        self.source.write_text(
            "from graphql_desk_generated.default import graphql\n"
            "from fragment import card\n"
            'résultat = graphql("query Q { ...Card }", (card,))\n'
            'broken = graphql("query Broken { missing }")\n',
            encoding="utf8",
        )
        capture = self.capture()
        capture["candidates"] = [str(self.source), str(fragment)]
        identifier = self.prepare(capture)
        self.assertTrue(self.analyze(capture, identifier)["ok"])
        result = self.worker.handle(
            {"op": "artifacts", **capture, "id": identifier, "schema_buffers": []}
        )
        self.assertTrue(result["ok"], result)
        projects = cast(list[dict[str, object]], result["projects"])
        self.assertEqual(
            list(projects[0]),
            ["project", "generated_package", "files", "diagnostics", "provenance"],
        )
        files = cast(list[dict[str, str]], projects[0]["files"])
        files.append(
            {
                "relative_path": "graphql_desk_generated/extra.pyi",
                "text": "# café 😀\r\n" * 400,
            }
        )
        legacy = (json.dumps(result, separators=(",", ":")) + "\n").encode("ascii")

        def reply() -> bytes:
            writer = io.BytesIO()
            with patch.object(EditorWorker, "handle", return_value=result):
                serve(io.BytesIO(b'{"op":"artifacts"}\n'), writer)
            return writer.getvalue()

        self.assertEqual(reply(), legacy)
        provenance = projects[0]["provenance"]
        unescaped_bytes = len(
            json.dumps(provenance, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8"
            )
        )
        self.assertGreater(
            len(json.dumps(provenance, separators=(",", ":"))), unescaped_bytes
        )
        with patch.object(
            editor_worker, "MAX_LEGACY_ARTIFACT_PROVENANCE_BYTES", unescaped_bytes
        ):
            self.assertEqual(reply(), legacy)
        with patch.multiple(
            editor_worker,
            MAX_LEGACY_ARTIFACT_PROVENANCE_BYTES=100,
            MAX_LINE_BYTES=8192,
            REPLY_PAGE_BYTES=4096,
        ):
            with patch.object(
                editor_worker,
                "_ReplyBuffer",
                wraps=getattr(editor_worker, "_ReplyBuffer"),
            ) as buffers:
                compact = reply()
            buffers.assert_called_once_with()
            with patch.object(
                editor_worker, "_legacy_provenance_too_large", return_value=False
            ):
                self.assertEqual(reply(), compact)
        frames = compact.splitlines(keepends=True)
        self.assertGreater(len(frames), 1)
        restored = bytearray()
        for index, frame in enumerate(frames):
            tag, number, count, encoded = json.loads(frame)
            self.assertLessEqual(len(frame), 8192)
            self.assertEqual(
                (tag, number, count), ("gzip-artifacts-page", index, len(frames))
            )
            restored.extend(gzip.decompress(base64.b64decode(encoded, validate=True)))

        self.assertLess(len(restored), len(legacy))
        with patch.multiple(
            editor_worker,
            REPLY_PAGE_BYTES=len(legacy) - 1,
            MAX_REPLY_PAGES=1,
        ):
            self.assertEqual(reply(), restored)
        with patch.multiple(
            editor_worker,
            REPLY_PAGE_BYTES=len(restored) - 1,
            MAX_REPLY_PAGES=1,
        ):
            self.assertEqual(
                json.loads(reply()), {"ok": False, "error": "editor-request-failed"}
            )

        received = cast(dict[str, object], json.loads(restored))
        decoded_projects = cast(list[dict[str, object]], received["projects"])
        encoded_provenance = cast(dict[str, object], decoded_projects[0]["provenance"])
        self.assertEqual(
            set(encoded_provenance), {"format", "coordinates", "modules", "rows"}
        )
        self.assertEqual(encoded_provenance["format"], 1)
        modules = cast(list[object], encoded_provenance["modules"])
        coordinates = cast(list[object], encoded_provenance["coordinates"])
        rows = cast(list[dict[str, object]], encoded_provenance["rows"])
        self.assertEqual(len(modules), 2)
        self.assertEqual(cast(dict[str, object], rows[0]["owner"])["module"], 0)
        self.assertTrue(coordinates)
        self.assertTrue(any(row["schema_dependencies"] == "unknown" for row in rows))
        self.assertTrue(any(row["direct_fragments"] for row in rows))

        def expand(identity: object) -> None:
            item = cast(dict[str, object], identity)
            item["module"] = modules[cast(int, item["module"])]

        for row in rows:
            for field in ("owner", "canonical_owner"):
                if row[field] is not None:
                    expand(row[field])
            for field in ("direct_fragments", "definition_owners"):
                if row[field] is not None:
                    for identity in cast(list[object], row[field]):
                        expand(identity)
            for field, table in (
                ("dependencies", modules),
                ("mapping_dependencies", modules),
                ("schema_dependencies", coordinates),
            ):
                if row[field] != "unknown":
                    row[field] = [table[index] for index in cast(list[int], row[field])]
        decoded_projects[0]["provenance"] = rows
        self.assertEqual(received, json.loads(legacy))
        self.assertEqual(reply(), legacy)

    def test_private_capture_repr_hides_fallback_credentials(self) -> None:
        capture = self.capture()
        capture["editor_fallback"] = {
            "schema": {
                "url": "https://example.test/graphql",
                "headers": {"Authorization": "PRIVATE_MARKER"},
            },
            "schema_output": "graphql_desk_generated/default.pyi",
        }
        self.prepare(capture)
        self.assertNotIn("PRIVATE_MARKER", repr(vars(self.worker)["_capture"]))

    def test_real_isolated_utf8_persistent_subprocess(self) -> None:
        process = subprocess.Popen(
            [sys.executable, "-I", "-X", "utf8", "-m", "graphql_desk.editor_worker"],
            env={**os.environ, "GRAPHQL_DESK_COMPACT_OPERATIONS": "1"},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=self.base,
        )

        def cleanup() -> None:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=10)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None:
                    stream.close()

        self.addCleanup(cleanup)
        assert process.stdin is not None and process.stdout is not None
        capture = self.capture()
        capture["documents"] = [self.document(self.schema)]

        def exchange(message: dict[str, object]) -> dict[str, object]:
            assert process.stdin is not None and process.stdout is not None
            process.stdin.write(
                (json.dumps(message, ensure_ascii=False) + "\n").encode()
            )
            process.stdin.flush()
            return cast(dict[str, object], json.loads(process.stdout.readline()))

        prepared = exchange({"op": "prepare", **capture})
        buffers = [self.buffer(self.schema, "# 😀\ntype Query { value: String }")]
        request = {**capture, "id": prepared["id"], "schema_buffers": buffers}
        analyzed = exchange({"op": "analyze", **request})
        self.assertTrue(analyzed["ok"], analyzed)
        response = cast(dict[str, object], analyzed["response"])
        (query,) = cast(list[dict[str, object]], response["calls"])
        entry = cast(dict[str, object], query["index"])
        self.assertNotIn(
            "printed", cast(dict[str, object], entry["selected_operation"])
        )
        schema = cast(
            list[dict[str, object]],
            cast(dict[str, object], analyzed["request"])["schemas"],
        )[0]
        self.assertEqual(schema["text"], buffers[0]["text"])
        self.assertEqual(
            exchange({"op": "current", **request}), {"ok": True, "current": True}
        )
        for malformed in (
            b'{"op":"PRIVATE_MARKER","op":"prepare"}\n',
            b" " * MAX_LINE_BYTES + b"PRIVATE_MARKER\n",
        ):
            process.stdin.write(malformed)
            process.stdin.flush()
            self.assertEqual(
                json.loads(process.stdout.readline()),
                {"ok": False, "error": "editor-request-failed"},
            )
        self.assertFalse(exchange({"op": "current", **request})["ok"])
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0)
        assert process.stderr is not None
        self.assertEqual(process.stderr.read(), b"")
        process.stdout.close()
        process.stderr.close()


if __name__ == "__main__":
    unittest.main()
