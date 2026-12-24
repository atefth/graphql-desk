"""Acquire actual configured snapshots without launching or writing project code."""

import json
import tempfile
import threading
import unittest
from collections.abc import Callable, Iterable, Mapping
from dataclasses import FrozenInstanceError, replace
from pathlib import Path
from typing import cast
from unittest.mock import call, patch

from graphql import build_schema, introspection_from_schema

import graphql_desk.editor_snapshot as editor_snapshot
import graphql_desk.source_graph as source_graph
import graphql_desk.source_selection as source_selection
from graphql_desk.config import parse_project_config
from graphql_desk.editor_analysis import (
    analyze_editor_snapshot,
    analyze_editor_snapshot_details,
)
from graphql_desk.editor_snapshot import (
    EditorSnapshot,
    OpenBuffer,
    RemoteSchemaSnapshot,
    acquire_editor_snapshot,
    is_editor_snapshot_current,
    prepare_editor_snapshot,
)
from graphql_desk.fragment_refs import fragment_identity_key
from graphql_desk.project import EffectiveProject, effective_project
from graphql_desk.source_graph import (
    FactoryBinding,
    IncrementalResolver,
    ModuleSnapshot,
    ProjectBindings,
)

_SDL = "type User { id: ID! name: String } type Query { user: User hello: String }"
_BASE = """[tool.graphql-desk]
schema="schema.graphql"
schema_output="graphql_desk_generated/default.pyi"
"""
_QUERY = 'from graphql_desk import graphql\nq=graphql("{ user { id } }")\n'


def graph_inputs(
    snapshot: EditorSnapshot,
) -> tuple[tuple[ModuleSnapshot, ...], tuple[ProjectBindings, ...]]:
    request = snapshot.request
    modules = tuple(
        ModuleSnapshot(
            cast(str, item["project"]),
            cast(str, item["module"]),
            cast(str, item["uri"]),
            cast(int, item["version"]),
            cast(str, item["source"]),
            cast(bool, item["is_package"]),
        )
        for item in cast(list[dict[str, object]], request["modules"])
    )
    bindings = tuple(
        ProjectBindings(
            cast(str, item["project"]),
            tuple(cast(list[str], item["schemas"])),
            cast(str | None, item["default_schema"]),
            tuple(
                FactoryBinding(
                    cast(str, factory["module"]),
                    cast(str, factory["export"]),
                    cast(str | None, factory["schema_name"]),
                    cast(bool, factory["fragment_composition"]),
                )
                for factory in cast(list[dict[str, object]], item["factories"])
            ),
        )
        for item in cast(list[dict[str, object]], request["bindings"])
    )
    return modules, bindings


class EditorSnapshotTests(unittest.TestCase):
    def test_fragment_identity_changes_only_with_its_project_inputs(self) -> None:
        source_text = (
            "from graphql_desk import graphql\n"
            'card=graphql("fragment Card on User { id }")\n'
        )
        candidates = tuple(
            self.write(f"{name}/fragments.py", source_text)
            for name in ("alpha", "beta")
        )
        config = {
            name: _BASE.replace("graphql_desk_generated", f"generated_{name}")
            + f'generated_package="generated_{name}"\n'
            for name in ("alpha", "beta")
        }
        alpha = self.project("alpha/", config["alpha"])
        beta = self.project("beta/", config["beta"])

        def identities(snapshot: EditorSnapshot) -> dict[str, str]:
            result: dict[str, str] = {}
            for document in analyze_editor_snapshot_details(
                snapshot.request
            ).index.documents:
                assert document.primary_fragment is not None
                result[document.call.module.project] = fragment_identity_key(
                    document, document.primary_fragment
                )
            return result

        first = acquire_editor_snapshot(
            workspace=self.root, candidates=candidates, generation=1
        )
        baseline = identities(first)
        alpha_id = (alpha / "pyproject.toml").as_uri()
        beta_id = (beta / "pyproject.toml").as_uri()
        self.assertNotEqual(baseline[alpha_id], baseline[beta_id])
        buffers = (
            OpenBuffer(
                alpha / "schema.graphql", 4, _SDL.replace("ID!", "String!"), True
            ),
        )
        edited = acquire_editor_snapshot(
            workspace=self.root,
            candidates=candidates,
            generation=2,
            previous=first,
            buffers=buffers,
        )
        changed = identities(edited)
        self.assertNotEqual(baseline[alpha_id], changed[alpha_id])
        self.assertEqual(baseline[beta_id], changed[beta_id])
        self.assertFalse(
            is_editor_snapshot_current(first, candidates=candidates, buffers=buffers)
        )

        self.write(
            "beta/pyproject.toml", config["beta"] + 'client_directives=["local"]\n'
        )
        configured = acquire_editor_snapshot(
            workspace=self.root,
            candidates=candidates,
            generation=3,
            previous=edited,
            buffers=buffers,
        )
        reconfigured = identities(configured)
        self.assertEqual(changed[alpha_id], reconfigured[alpha_id])
        self.assertNotEqual(changed[beta_id], reconfigured[beta_id])

        self.write("beta/fragments.py", source_text.replace("{ id }", "{ name }"))
        changed_source = acquire_editor_snapshot(
            workspace=self.root,
            candidates=candidates,
            generation=4,
            previous=configured,
            buffers=buffers,
        )
        self.assertNotEqual(reconfigured[beta_id], identities(changed_source)[beta_id])

    def test_interpreter_mapping_sources_are_captured_and_refresh_the_snapshot(
        self,
    ) -> None:
        mapping_config = (
            _BASE
            + 'scalars={Date={input="vendor_types.DateInput", '
            + 'output="vendor_types.DateOutput"}}\n'
        )
        self.project(text=mapping_config)
        self.write("schema.graphql", "scalar Date\ntype Query { date: Date }")
        source = self.write(
            "main.py", 'from graphql_desk import gql\nq=gql("{ date }")\n'
        )
        external_root = self.root / "interpreter" / "site-packages"
        external_root.mkdir(parents=True)
        external = external_root / "vendor_types.pyi"
        external.write_text(
            "class DateInput: ...\nclass DateOutput: ...\n", encoding="utf8"
        )
        with patch(
            "graphql_desk.editor_snapshot.interpreter_type_roots",
            return_value=(external_root,),
        ):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source,), generation=1
            )
            self.assertEqual(
                [item.module for item in snapshot.external_mapping_modules],
                ["vendor_types"],
            )
            result = analyze_editor_snapshot(
                snapshot.request,
                external_mapping_modules=snapshot.external_mapping_modules,
            )
            self.assertEqual(result["diagnostics"], [])
            self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(source,)))

            external.write_text(
                "class DateInput: ...\nclass Renamed: ...\n", encoding="utf8"
            )
            self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
            self.write("vendor_types.py", "class LocalDate: ...\n")
            shadowed = acquire_editor_snapshot(
                workspace=self.root, candidates=(source,), generation=2
            )
            self.assertEqual(shadowed.external_mapping_modules, ())
            shadowed_result = analyze_editor_snapshot(
                shadowed.request,
                external_mapping_modules=shadowed.external_mapping_modules,
            )
            diagnostics = cast(list[dict[str, object]], shadowed_result["diagnostics"])
            diagnostic = diagnostics[0]
            self.assertEqual(diagnostic["code"], "mapping-unverified")

    def test_interpreter_stub_class_bases_resolve_local_mapped_types(self) -> None:
        self.project(
            text=(
                _BASE
                + 'scalars={Date={input="local_types.Date", '
                + 'output="local_types.Date"}}\n'
            )
        )
        self.write("schema.graphql", "scalar Date\ntype Query { date: Date }")
        local = self.write(
            "local_types.py",
            "from vendor_types import BaseModel\nclass Date(BaseModel): pass\n",
        )
        source = self.write(
            "main.py",
            "from graphql_desk import gql\nfrom local_types import Date\n"
            'q=gql("{ date }")\n',
        )
        external_root = self.root / "interpreter" / "site-packages"
        vendor = external_root / "vendor_types"
        vendor.mkdir(parents=True)
        (vendor / "__init__.pyi").write_text(
            "from .models import BaseModel\n", encoding="utf8"
        )
        (vendor / "models.pyi").write_text(
            "raise RuntimeError('must not execute')\nclass BaseModel: ...\n",
            encoding="utf8",
        )
        with patch(
            "graphql_desk.editor_snapshot.interpreter_type_roots",
            return_value=(external_root,),
        ):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source, local), generation=1
            )
        self.assertIn(local.as_uri(), {item.uri for item in snapshot.disk_modules})
        self.assertEqual(
            {item.module for item in snapshot.external_mapping_modules},
            {"vendor_types", "vendor_types.models"},
        )
        result = analyze_editor_snapshot(
            snapshot.request,
            external_mapping_modules=snapshot.external_mapping_modules,
        )
        self.assertEqual(result["diagnostics"], [])

    def test_large_class_base_capture_does_not_drop_mapped_type_capture(self) -> None:
        self.project(
            text=(
                _BASE
                + 'scalars={Date="direct_types.Date", '
                + 'Other="local_types.Other"}\n'
            )
        )
        self.write(
            "schema.graphql",
            "scalar Date\nscalar Other\ntype Query { date: Date other: Other }",
        )
        local = self.write(
            "local_types.py",
            "from largepkg import BaseModel\nclass Other(BaseModel): pass\n",
        )
        source = self.write(
            "main.py", 'from graphql_desk import gql\nq=gql("{ date other }")\n'
        )
        external_root = self.root / "interpreter" / "site-packages"
        external_root.mkdir(parents=True)
        (external_root / "direct_types.pyi").write_text(
            "class Date: ...\n", encoding="utf8"
        )
        large = external_root / "largepkg"
        large.mkdir()
        (large / "__init__.pyi").write_text(
            "from .models import BaseModel\n", encoding="utf8"
        )
        (large / "models.pyi").write_text("class BaseModel: ...\n", encoding="utf8")
        with (
            patch(
                "graphql_desk.editor_snapshot.interpreter_type_roots",
                return_value=(external_root,),
            ),
            patch("graphql_desk.external_type_sources._MAX_MODULES", 1),
        ):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source, local), generation=1
            )

        self.assertEqual(
            {item.module for item in snapshot.external_mapping_modules},
            {"direct_types"},
        )
        result = analyze_editor_snapshot(
            snapshot.request,
            external_mapping_modules=snapshot.external_mapping_modules,
        )
        diagnostics = cast(list[dict[str, object]], result["diagnostics"])
        self.assertEqual(
            [item["code"] for item in diagnostics],
            ["mapping-unresolved", "mapping-unresolved"],
        )

    def test_supplied_remote_facts_are_explicit_current_and_stale_safe(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "main.py"
            source.write_text(_QUERY, encoding="utf8")
            config = root / "pyproject.toml"
            config.write_text(
                '[tool.graphql-desk]\nschema={url="https://example.test/PRIVATE",'
                'headers={Authorization="PRIVATE"}}\n'
                'schema_output="graphql_desk_generated/default.pyi"\n',
                encoding="utf8",
            )
            prepared = prepare_editor_snapshot(workspace=root, candidates=(source,))
            origin = prepared.remote_origins[0]
            self.assertNotIn("PRIVATE", repr(prepared))
            text = json.dumps(introspection_from_schema(build_schema(_SDL)))
            remote = RemoteSchemaSnapshot(
                origin.project,
                origin.schema_name,
                origin.config_token,
                "credential-token",
                1,
                "opaque-token",
                text,
            )
            plain = acquire_editor_snapshot(
                workspace=root, candidates=(source,), generation=1
            )
            self.assertTrue(plain.unavailable_schemas)
            captured = acquire_editor_snapshot(
                workspace=root,
                candidates=(source,),
                generation=2,
                preparation=prepared,
                remote_schemas=(remote,),
            )
            self.assertFalse(captured.unavailable_schemas)
            self.assertNotIn("PRIVATE", json.dumps(captured.request))
            self.assertTrue(
                is_editor_snapshot_current(
                    captured, candidates=(source,), remote_schemas=(remote,)
                )
            )
            self.assertFalse(is_editor_snapshot_current(captured, candidates=(source,)))
            self.assertFalse(
                is_editor_snapshot_current(
                    captured,
                    candidates=(source,),
                    remote_schemas=(replace(remote, credential_token="changed"),),
                )
            )
            stale = acquire_editor_snapshot(
                workspace=root,
                candidates=(source,),
                generation=3,
                remote_schemas=(replace(remote, stale=True),),
            )
            self.assertTrue(stale.unavailable_schemas)
            self.assertEqual(stale.request["schemas"], [])
            for records in (
                (remote, remote),
                (replace(remote, config_token="foreign"),),
                (replace(remote, project="foreign"),),
            ):
                with self.assertRaises(ValueError):
                    acquire_editor_snapshot(
                        workspace=root,
                        candidates=(source,),
                        generation=4,
                        remote_schemas=records,
                    )

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    def write(self, name: str, text: str) -> Path:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))
        return path

    def project(self, prefix: str = "", text: str = _BASE) -> Path:
        self.write(prefix + "pyproject.toml", text)
        self.write(prefix + "schema.graphql", _SDL)
        return self.root / prefix

    def test_actual_project_to_analyzer_and_request_copy_isolation(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=7
        )
        request = snapshot.request
        result = analyze_editor_snapshot(request)
        self.assertEqual(result["request_id"], "7")
        self.assertEqual(result["diagnostics"], [])
        modules = cast(list[dict[str, object]], request["modules"])
        self.assertEqual(modules[0]["version"], 7)
        self.assertEqual(modules[0]["module"], "q")
        self.assertEqual(modules[0]["uri"], source.as_uri())
        binding = cast(list[dict[str, object]], request["bindings"])[0]
        self.assertEqual(
            binding["type_mappings"],
            [{"schema_name": "default", "scalars": [], "enums": []}],
        )
        self.assertEqual(set(request), {"request_id", "modules", "schemas", "bindings"})
        modules.clear()
        self.assertTrue(snapshot.request["modules"])
        with self.assertRaises(FrozenInstanceError):
            setattr(snapshot, "generation", 8)
        self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(source,)))

    def test_open_imported_fragment_and_new_buffer_override_saved_sources(self) -> None:
        self.project()
        leaf = self.write(
            "leaf.py",
            'from graphql_desk import graphql\nf=graphql("fragment F on User { id }")',
        )
        query = self.write(
            "q.py",
            "from graphql_desk import graphql\nfrom leaf import f\n"
            'q=graphql("{ user { ...F } }",[f])',
        )
        new = self.root / "new.py"
        buffers = (
            OpenBuffer(
                leaf,
                4,
                "from graphql_desk import graphql\n"
                'f=graphql("fragment F on User { name }")',
                True,
            ),
            OpenBuffer(new, 2, _QUERY, True),
        )
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(leaf, query, new),
            buffers=buffers,
            generation=9,
        )
        result = analyze_editor_snapshot(snapshot.request)
        self.assertEqual(result["diagnostics"], [])
        self.assertIn("name", json.dumps(result))
        self.assertFalse(new.exists())
        self.assertIn("{ id }", leaf.read_text(encoding="utf-8"))
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot, candidates=(leaf, query, new), buffers=buffers
            )
        )
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(leaf, query, new),
                buffers=(replace(buffers[0], version=5), buffers[1]),
            )
        )
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot, candidates=(leaf, query, new), buffers=()
            )
        )

    def test_nearest_nested_projects_and_whole_object_fallback(self) -> None:
        self.project()
        self.project("child/")
        one = self.write("one.py", _QUERY)
        two = self.write("child/two.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(one, two),
            generation=1,
            editor_fallback={"unknown": True},
        )
        result = analyze_editor_snapshot(snapshot.request)
        self.assertEqual(result["diagnostics"], [])
        bindings = cast(list[dict[str, object]], snapshot.request["bindings"])
        self.assertEqual(len(bindings), 2)
        self.assertNotEqual(bindings[0]["project"], bindings[1]["project"])
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot,
                candidates=(one, two),
                editor_fallback={"another invalid unused key": False},
            )
        )

    def test_dirty_root_and_new_nested_config_buffers_are_authoritative(
        self,
    ) -> None:
        self.project()
        source = self.write("child/q.py", _QUERY)
        config = self.root / "pyproject.toml"
        self.write("child/schema.graphql", _SDL)
        for buffer in (
            OpenBuffer(config, 2, _BASE, True),
            OpenBuffer(config, 2, _BASE + "\n", False),
            OpenBuffer(source.parent / "pyproject.toml", 1, _BASE, True),
            OpenBuffer(source.parent / "pyproject.toml", 1, _BASE, False),
        ):
            with self.subTest(buffer=buffer.path):
                captured = acquire_editor_snapshot(
                    workspace=self.root,
                    candidates=(source,),
                    buffers=(buffer,),
                    generation=1,
                )
                self.assertEqual(
                    analyze_editor_snapshot(captured.request)["diagnostics"], []
                )
        matching = OpenBuffer(config, 3, _BASE)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(matching,), generation=1
        )
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot, candidates=(source,), buffers=(matching,)
            )
        )
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                buffers=(replace(matching, version=4),),
            )
        )

    def test_invalid_nearer_config_and_new_disk_config_invalidate(self) -> None:
        self.project()
        source = self.write("child/q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        self.write("child/pyproject.toml", "[tool.graphql-desk]\nunknown=true")
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
        invalid = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=2
        )
        self.assertEqual(invalid.request["modules"], [])
        self.project("child/")
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))

    def test_unsaved_local_schema_and_json_snapshot_use_existing_loader(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY.replace("{ id }", "{ added }"))
        schema = self.root / "schema.graphql"
        buffer = OpenBuffer(
            schema, 12, _SDL.replace("id: ID!", "id: ID! added: Int"), True
        )
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(buffer,), generation=1
        )
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
        self.write("pyproject.toml", _BASE.replace("schema.graphql", "schema.json"))
        data = introspection_from_schema(build_schema(buffer.text))
        self.write("schema.json", json.dumps(data))
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=2
        )
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        self.assertEqual(
            cast(list[dict[str, object]], snapshot.request["schemas"])[0]["format"],
            "introspection",
        )

    def test_explicit_external_schema_allowed_but_external_source_rejected(
        self,
    ) -> None:
        project = self.project(
            "project/", _BASE.replace("schema.graphql", "../shared.graphql")
        )
        schema = self.write("shared.graphql", _SDL)
        source = self.write("project/q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=project,
            candidates=(source,),
            buffers=(OpenBuffer(schema, 3, _SDL, True),),
            generation=1,
        )
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        with self.assertRaisesRegex(ValueError, "escapes"):
            acquire_editor_snapshot(
                workspace=project,
                candidates=(self.write("outside.py", _QUERY),),
                generation=1,
            )

    def test_remote_schema_and_fallback_credentials_never_serialize(self) -> None:
        source = self.write("q.py", _QUERY)
        fallback: dict[str, object] = {
            "schema": {
                "url": "https://private.example.invalid/graphql",
                "headers": {"Authorization": "Bearer TOP_SECRET"},
            },
            "schema_output": "graphql_desk_generated/default.pyi",
        }
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            editor_fallback=fallback,
            generation=1,
        )
        self.assertEqual(len(snapshot.unavailable_schemas), 1)
        self.assertEqual(snapshot.request["schemas"], [])
        serialized = json.dumps(snapshot.request) + repr(snapshot)
        for secret in ("TOP_SECRET", "private.example.invalid", "Authorization"):
            self.assertNotIn(secret, serialized)
        result = analyze_editor_snapshot(snapshot.request)
        self.assertIn("missing-schema-context", json.dumps(result))
        changed = dict(fallback)
        changed["schema"] = {
            "url": "https://private.example.invalid/graphql",
            "headers": {"Authorization": "Bearer CHANGED"},
        }
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot, candidates=(source,), editor_fallback=changed
            )
        )

    def test_excluded_generated_sources_not_read_and_entrypoints_need_full_input(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        excluded = self.root / "graphql_desk_generated" / "default.py"
        original_read = Path.read_bytes

        def checked(path: Path) -> bytes:
            if path == excluded:
                raise AssertionError("Excluded source was read")
            return original_read(path)

        with patch.object(Path, "read_bytes", checked):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source, excluded), generation=1
            )
        self.assertEqual(
            len(cast(list[dict[str, object]], snapshot.request["modules"])), 1
        )
        self.write("pyproject.toml", _BASE + 'entrypoints=["q.py"]\n')
        other = self.write("other.py", _QUERY)
        with self.assertRaisesRegex(ValueError, "Entrypoint"):
            acquire_editor_snapshot(
                workspace=self.root, candidates=(other,), generation=2
            )

    def test_content_close_delete_candidates_and_schema_changes_invalidate(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        source.write_bytes(_QUERY.replace("{ id }", "{ name }").encode())
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
        source.write_bytes(_QUERY.encode())
        self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(source,)))
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot, candidates=(source, self.root / "extra.py")
            )
        )
        self.write("schema.graphql", _SDL + "\n")
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
        self.write("schema.graphql", _SDL)
        source.unlink()
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))

    def test_crlf_unicode_bom_and_duplicate_open_identity(self) -> None:
        self.project()
        text = "# café \U0001f600\r\n" + _QUERY.replace("\n", "\r\n")
        source = self.write("q.py", text)
        source.write_bytes(b"\xef\xbb\xbf" + source.read_bytes())
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        self.assertEqual(
            cast(list[dict[str, object]], snapshot.request["modules"])[0]["source"],
            text,
        )
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        with self.assertRaisesRegex(ValueError, "Conflicting"):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                generation=1,
                buffers=(OpenBuffer(source, 1, text), OpenBuffer(source, 2, text)),
            )

    def test_source_symlink_escape_and_retarget_invalidate(self) -> None:
        self.project(text=_BASE + 'source_roots=["src"]\n')
        source = self.write("src/q.py", _QUERY)
        outside = self.write("outside.py", _QUERY)
        alias = source.parent / "alias.py"
        try:
            alias.symlink_to(source)
        except OSError as error:
            self.skipTest(f"Host does not permit symlink fixtures: {error}")
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(alias,), generation=1
        )
        self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(alias,)))
        alias.unlink()
        alias.symlink_to(outside)
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(alias,)))
        with self.assertRaisesRegex(ValueError, "symlink"):
            acquire_editor_snapshot(
                workspace=self.root, candidates=(alias,), generation=2
            )

    def test_inputs_retargeted_after_selection_are_rejected_before_read(self) -> None:
        identity = cast(Callable[[Path], Path], getattr(editor_snapshot, "_identity"))
        read = getattr(editor_snapshot, "_read")

        for kind, selected_name, foreign_text in (
            ("source", "src/q.py", "# outside the selected source root\n"),
            ("schema", "schema.graphql", "type Query { unexpected: String }"),
        ):
            with self.subTest(kind=kind):
                workspace = self.project(kind + "/", _BASE + 'source_roots=["src"]\n')
                source = self.write(kind + "/src/q.py", _QUERY)
                selected = workspace / selected_name
                foreign = self.write("foreign" + selected.suffix, foreign_text)
                alias = selected.with_suffix(".link")
                try:
                    alias.symlink_to(foreign)
                except OSError as error:
                    self.skipTest(f"Host does not permit symlink fixtures: {error}")

                def retarget(path: Path) -> Path:
                    if path == selected and alias.is_symlink():
                        alias.replace(selected)
                    return identity(path)

                with (
                    patch.object(editor_snapshot, "_identity", side_effect=retarget),
                    patch.object(editor_snapshot, "_read", wraps=read) as observe_read,
                    self.assertRaisesRegex(ValueError, "changed during snapshot"),
                ):
                    acquire_editor_snapshot(
                        workspace=workspace, candidates=(source,), generation=1
                    )
                self.assertNotIn(call(selected), observe_read.call_args_list)
                self.assertNotIn(call(foreign), observe_read.call_args_list)
                self.assertTrue(selected.is_symlink())

    def test_generation_and_buffer_versions_require_actual_integers(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        for invalid in (1.5, True, -1):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(ValueError, "integers"):
                    acquire_editor_snapshot(
                        workspace=self.root,
                        candidates=(source,),
                        generation=cast(int, invalid),
                    )
                with self.assertRaisesRegex(ValueError, "integers"):
                    acquire_editor_snapshot(
                        workspace=self.root,
                        candidates=(source,),
                        generation=1,
                        buffers=(OpenBuffer(source, cast(int, invalid), _QUERY),),
                    )

    def test_config_aba_helpers_use_the_same_captured_text(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        config = self.root / "pyproject.toml"
        self.write("other.graphql", _SDL)

        def swap(
            directory: Path,
            *,
            workspace: Path,
            editor_fallback: object,
            config_texts: Mapping[Path, str | None],
        ) -> EffectiveProject | None:
            self.assertIsNone(editor_fallback)
            config.write_bytes(
                _BASE.replace("schema.graphql", "other.graphql").encode()
            )
            try:
                return effective_project(
                    directory, workspace=workspace, config_texts=config_texts
                )
            finally:
                config.write_bytes(_BASE.encode())

        with patch("graphql_desk.editor_snapshot.effective_project", side_effect=swap):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source,), generation=1
            )
        # Helpers see captured A even while the disk temporarily contains B.
        schemas = cast(list[dict[str, object]], snapshot.request["schemas"])
        self.assertEqual(schemas[0]["uri"], (self.root / "schema.graphql").as_uri())
        self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(source,)))
        config.write_bytes(_BASE.replace("schema.graphql", "other.graphql").encode())
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))

    def test_change_during_acquisition_is_rejected(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        original_read = Path.read_bytes
        reads = 0

        def changing(path: Path) -> bytes:
            nonlocal reads
            data = original_read(path)
            if path == source:
                reads += 1
                if reads == 1:
                    source.write_bytes(_QUERY.replace("{ id }", "{ name }").encode())
            return data

        with (
            patch.object(Path, "read_bytes", changing),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            acquire_editor_snapshot(
                workspace=self.root, candidates=(source,), generation=1
            )

    def test_parallel_source_reads_preserve_order_and_both_buffer_views(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i:03}.py", f"# {i}\n{_QUERY}") for i in range(65))
        overlay = OpenBuffer(paths[-1], 8, "# edited\n" + _QUERY, True)

        def capture() -> EditorSnapshot:
            return acquire_editor_snapshot(
                workspace=self.root,
                candidates=paths[::-1],
                buffers=(overlay,),
                generation=3,
            )

        with patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 1):
            serial = capture()
        original = Path.read_bytes
        second = threading.Event()

        def reordered(path: Path) -> bytes:
            if path == paths[0]:
                self.assertTrue(second.wait(5))
            data = original(path)
            if path == paths[1]:
                second.set()
            return data

        with (
            patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2),
            patch.object(Path, "read_bytes", reordered),
        ):
            self.assertEqual(serial, capture())
            self.assertTrue(second.is_set())
            paths[-1].write_text("changed on disk", encoding="utf-8")
            self.assertFalse(
                is_editor_snapshot_current(serial, candidates=paths, buffers=(overlay,))
            )

    def test_parallel_io_reports_first_input_failure_across_stripes(self) -> None:
        later = threading.Event()
        visited: list[int] = []

        def read(index: int) -> int:
            visited.append(index)
            if index == 2:
                later.set()
                raise ValueError("later input")
            if index == 1:
                self.assertTrue(later.wait(5))
                raise ValueError("earlier input")
            return index

        with (
            patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2),
            self.assertRaisesRegex(ValueError, "earlier input"),
        ):
            tuple(editor_snapshot.map_source_io(read, tuple(range(65))))
        self.assertNotIn(64, visited)

    def test_parallel_rechecks_overlap_and_reject_a_changed_saved_file(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i:03}.py", _QUERY) for i in range(65))
        original = Path.read_bytes
        calls = dict.fromkeys(paths, 0)
        second = threading.Event()

        def recheck(path: Path) -> bytes:
            if path in calls:
                calls[path] += 1
                if calls[path] == 2:
                    if path == paths[1]:
                        second.set()
                    if path == paths[0]:
                        self.assertTrue(second.wait(5))
                        path.write_text("# changed", encoding="utf-8")
            return original(path)

        with (
            patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2),
            patch.object(Path, "read_bytes", recheck),
            self.assertRaisesRegex(ValueError, "changed during snapshot"),
        ):
            acquire_editor_snapshot(workspace=self.root, candidates=paths, generation=1)
        self.assertTrue(second.is_set())
        self.assertEqual(calls[paths[-1]], 1)

    def test_selection_rechecks_each_candidate_and_shares_captured_owners(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i}.py", _QUERY) for i in range(8))
        nested = self.write("pkg/extra.py", _QUERY)
        candidates = (*paths, nested)
        with (
            patch.object(
                source_selection,
                "find_project",
                wraps=getattr(source_selection, "find_project"),
            ) as lookup,
            patch.object(
                source_selection,
                "_resolved",
                wraps=getattr(source_selection, "_resolved"),
            ) as resolved,
        ):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=candidates, generation=1
            )
        self.assertEqual(len(snapshot.disk_modules), len(candidates))
        self.assertEqual(lookup.call_count, 2)
        for candidate in candidates:
            self.assertEqual(resolved.call_args_list.count(call(candidate)), 1)

    def test_retarget_between_config_capture_and_selection_rejects_before_read(
        self,
    ) -> None:
        self.project()
        first = self.write("before.py", _QUERY)
        second = self.write("after.py", _QUERY)
        original = cast(Callable[[Path], Path], getattr(source_selection, "_resolved"))

        def moved(path: Path) -> Path:
            return second if path == first else original(path)

        with (
            patch.object(source_selection, "_resolved", side_effect=moved),
            patch.object(
                editor_snapshot, "_read", wraps=getattr(editor_snapshot, "_read")
            ) as read,
            self.assertRaisesRegex(ValueError, "candidate changed during selection"),
        ):
            acquire_editor_snapshot(
                workspace=self.root, candidates=(first,), generation=1
            )
        self.assertNotIn(call(first), read.call_args_list)
        self.assertNotIn(call(second), read.call_args_list)

    def test_parallel_paths_recheck_in_order_after_config_capture(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i:03}.py", _QUERY) for i in range(65))
        original = Path.resolve
        calls = dict.fromkeys(paths, 0)

        def changed(path: Path, strict: bool = False) -> Path:
            if path in calls:
                calls[path] += 1
                if calls[path] == 2:
                    if path == paths[0]:
                        return paths[-1]
                    if path == paths[1]:
                        raise OSError("later failure")
            return original(path, strict=strict)

        with (
            patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2),
            patch.object(Path, "resolve", changed),
            self.assertRaisesRegex(ValueError, "candidate changed"),
        ):
            prepare_editor_snapshot(workspace=self.root, candidates=paths)
        self.assertEqual(calls[paths[-1]], 1)

    def test_parallel_selection_rejects_retarget_before_source_reads(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i:03}.py", _QUERY) for i in range(65))
        resolve = cast(Callable[[Path], Path], getattr(source_selection, "_resolved"))
        second = threading.Event()

        def recheck(path: Path) -> Path:
            if path == paths[0]:
                self.assertTrue(second.wait(5))
                return paths[-1]
            if path == paths[1]:
                second.set()
            return resolve(path)

        with (
            patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2),
            patch.object(source_selection, "_resolved", side_effect=recheck) as check,
            patch.object(
                editor_snapshot, "_read", wraps=getattr(editor_snapshot, "_read")
            ) as read,
            self.assertRaisesRegex(ValueError, "candidate changed during selection"),
        ):
            acquire_editor_snapshot(workspace=self.root, candidates=paths, generation=1)
        self.assertNotIn(call(paths[-1]), check.call_args_list)
        self.assertFalse(any(call(path) in read.call_args_list for path in paths))

    def test_parallel_source_reads_reject_changes_and_stop_on_failure(self) -> None:
        self.project()
        paths = tuple(self.write(f"q{i:03}.py", _QUERY) for i in range(65))
        original = Path.read_bytes
        first = paths[0]

        def changing(path: Path) -> bytes:
            data = original(path)
            if path == first:
                path.write_bytes(b"changed")
            return data

        with patch.object(editor_snapshot, "_SOURCE_READ_WORKERS", 2):
            with (
                patch.object(Path, "read_bytes", changing),
                self.assertRaisesRegex(ValueError, "changed during snapshot"),
            ):
                acquire_editor_snapshot(
                    workspace=self.root, candidates=paths, generation=1
                )
            first.write_bytes(b"\xff")
            with (
                patch.object(
                    Path, "read_bytes", autospec=True, side_effect=original
                ) as reads,
                self.assertRaisesRegex(ValueError, "UTF-8"),
            ):
                acquire_editor_snapshot(
                    workspace=self.root, candidates=paths, generation=2
                )
            self.assertNotIn(call(paths[-1]), reads.call_args_list)

    def test_matching_disk_and_saved_views_share_one_capture_and_check(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        original_read = Path.read_bytes
        reads = 0

        def count_source(path: Path) -> bytes:
            nonlocal reads
            reads += path == source
            return original_read(path)

        with (
            patch.object(Path, "read_bytes", count_source),
            patch.object(
                editor_snapshot,
                "_identity",
                wraps=getattr(editor_snapshot, "_identity"),
            ) as resolve,
        ):
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=(source,), generation=1
            )
            self.assertEqual(reads, 2)
            self.assertEqual(resolve.call_args_list.count(call(source)), 2)
            self.assertTrue(is_editor_snapshot_current(snapshot, candidates=(source,)))
        self.assertEqual(reads, 4)
        self.assertEqual(resolve.call_args_list.count(call(source)), 4)

    def test_saved_source_change_during_dirty_overlay_acquisition_is_rejected(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        buffer = OpenBuffer(source, 3, _QUERY.replace("{ id }", "{ name }"), True)
        original_read = Path.read_bytes
        reads = 0

        def changing(path: Path) -> bytes:
            nonlocal reads
            data = original_read(path)
            if path == source:
                reads += 1
                if reads == 1:
                    source.write_bytes(_QUERY.replace("{ id }", "{ name }").encode())
            return data

        with (
            patch.object(Path, "read_bytes", changing),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(buffer,),
                generation=1,
            )

    def test_dirty_source_retarget_rejects_before_backing_read(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        other = self.write("z_other.py", _QUERY)
        buffer = OpenBuffer(source, 3, _QUERY + "\n# dirty", True)
        other_buffer = OpenBuffer(other, 5, _QUERY)
        identity = cast(Callable[[Path], Path], getattr(editor_snapshot, "_identity"))
        digest = cast(Callable[[str], str], getattr(editor_snapshot, "_text_digest"))
        retargeted = False

        def observe_buffer(text: str) -> str:
            nonlocal retargeted
            retargeted |= text == buffer.text
            return digest(text)

        def resolve(path: Path) -> Path:
            return identity(other) if retargeted and path == source else identity(path)

        with (
            patch.object(editor_snapshot, "_text_digest", side_effect=observe_buffer),
            patch.object(editor_snapshot, "_identity", side_effect=resolve),
            patch.object(
                Path, "read_bytes", autospec=True, side_effect=Path.read_bytes
            ) as read,
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source, other),
                buffers=(buffer, other_buffer),
                generation=1,
            )
        self.assertNotIn(call(other), read.call_args_list)

    def test_saved_missing_source_appearing_during_acquisition_is_rejected(
        self,
    ) -> None:
        self.project()
        source = self.root / "q.py"
        buffer = OpenBuffer(source, 3, _QUERY, True)
        original_check = getattr(editor_snapshot, "_check_observations")

        def appearing(
            observations: Iterable[object],
        ) -> None:
            captured = tuple(observations)
            if any(
                getattr(observation, "path", None) == source
                and getattr(observation, "origin", None) == "saved-missing"
                for observation in captured
            ):
                source.write_bytes(_QUERY.encode())
            original_check(captured)

        with (
            patch.object(editor_snapshot, "_check_observations", appearing),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(buffer,),
                generation=1,
            )

    def test_dirty_root_config_changes_module_and_schema_routing(self) -> None:
        self.project()
        source = self.write("src/q.py", _QUERY.replace("{ id }", "{ added }"))
        other = self.write(
            "other.graphql", _SDL.replace("id: ID!", "id: ID! added: Int")
        )
        text = (
            _BASE.replace("schema.graphql", "other.graphql") + 'source_roots=["src"]\n'
        )
        buffer = OpenBuffer(self.root / "pyproject.toml", 9, text, True)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(buffer,), generation=1
        )
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        self.assertEqual(
            cast(list[dict[str, object]], snapshot.request["modules"])[0]["module"], "q"
        )
        self.assertEqual(
            cast(list[dict[str, object]], snapshot.request["schemas"])[0]["uri"],
            other.as_uri(),
        )
        self.assertFalse(is_editor_snapshot_current(snapshot, candidates=(source,)))
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot, candidates=(source,), buffers=(buffer,)
            )
        )

    def test_new_nested_config_and_unsaved_inactive_table_select_consistently(
        self,
    ) -> None:
        self.project()
        source = self.write("child/q.py", _QUERY)
        self.write("child/schema.graphql", _SDL)
        path = source.parent / "pyproject.toml"
        buffer = OpenBuffer(path, 1, _BASE, True)
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(buffer,), generation=1
        )
        modules = cast(list[dict[str, object]], snapshot.request["modules"])
        self.assertEqual(modules[0]["module"], "q")
        self.assertEqual(modules[0]["project"], path.as_uri())
        self.assertEqual(analyze_editor_snapshot(snapshot.request)["diagnostics"], [])
        self.assertFalse(path.exists())
        inactive = replace(buffer, version=2, text="[project]\nname='inactive'")
        next_snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(inactive,), generation=2
        )
        modules = cast(list[dict[str, object]], next_snapshot.request["modules"])
        self.assertEqual(modules[0]["module"], "child.q")
        self.assertEqual(modules[0]["project"], (self.root / "pyproject.toml").as_uri())
        invalid = replace(buffer, text="[tool.graphql-desk]\nunknown=true")
        invalid_snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            buffers=(invalid,),
            generation=3,
        )
        self.assertEqual(invalid_snapshot.request["modules"], [])

    def test_buffered_config_cannot_adopt_a_directory_or_broken_symlink(self) -> None:
        source = self.write("q.py", _QUERY)
        config = self.root / "pyproject.toml"
        config.mkdir()
        buffer = OpenBuffer(config, 1, _BASE, True)
        with self.assertRaisesRegex(ValueError, "must be a file"):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(buffer,),
                generation=1,
            )
        config.rmdir()
        try:
            config.symlink_to(self.root / "missing.toml")
        except OSError as error:
            self.skipTest(f"Host does not permit symlink fixtures: {error}")
        with self.assertRaisesRegex(ValueError, "must be a file"):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(buffer,),
                generation=2,
            )

    def test_previous_snapshot_reuses_actual_incremental_project_across_generations(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        resolver = IncrementalResolver()
        modules, bindings = graph_inputs(first)
        expected = resolver.resolve(modules, bindings=bindings)
        with (
            patch.object(
                source_graph, "_parse", wraps=getattr(source_graph, "_parse")
            ) as parse,
            patch.object(
                source_graph, "_resolve", wraps=getattr(source_graph, "_resolve")
            ) as resolve,
        ):
            previous = first
            for generation in (2, 3, 4):
                current = acquire_editor_snapshot(
                    workspace=self.root,
                    candidates=(source,),
                    generation=generation,
                    previous=previous,
                )
                modules, bindings = graph_inputs(current)
                self.assertEqual(modules[0].version, 1)
                self.assertEqual(resolver.resolve(modules, bindings=bindings), expected)
                self.assertTrue(
                    is_editor_snapshot_current(current, candidates=(source,))
                )
                self.assertNotEqual(
                    current.request["request_id"], previous.request["request_id"]
                )
                self.assertNotEqual(
                    current.request["schemas"], previous.request["schemas"]
                )
                previous = current
            self.assertEqual((parse.call_count, resolve.call_count), (0, 0))

    def test_warm_capture_serializes_once_after_disk_version_reuse(self) -> None:
        self.project()
        disk = self.write("disk.py", _QUERY)
        edited = self.write("edited.py", _QUERY)
        candidates = (disk, edited)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=candidates, generation=1
        )
        buffers = (OpenBuffer(edited, 8, _QUERY.replace("id", "name")),)
        fresh = acquire_editor_snapshot(
            workspace=self.root, candidates=candidates, generation=2, buffers=buffers
        )
        with patch.object(editor_snapshot, "json", wraps=json) as codec:
            warm = acquire_editor_snapshot(
                workspace=self.root,
                candidates=candidates,
                generation=2,
                buffers=buffers,
                previous=first,
            )
        codec.loads.assert_not_called()
        codec.dumps.assert_called_once()
        self.assertEqual(warm, fresh.reuse_disk_sources(first))
        self.assertIs(warm.disk_modules[0], first.disk_modules[0])
        self.assertEqual([item.version for item in graph_inputs(warm)[0]], [1, 8])

    def test_previous_snapshot_changed_project_leaves_other_project_reusable(
        self,
    ) -> None:
        self.project("one/")
        self.project("two/")
        one = self.write("one/q.py", _QUERY)
        two = self.write("two/q.py", _QUERY)
        candidates = (one, two)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=candidates, generation=1
        )
        resolver = IncrementalResolver()
        modules, bindings = graph_inputs(first)
        resolver.resolve(modules, bindings=bindings)
        self.write("one/q.py", _QUERY.replace("id", "name"))
        second = acquire_editor_snapshot(
            workspace=self.root, candidates=candidates, generation=2, previous=first
        )
        modules, bindings = graph_inputs(second)
        self.assertEqual([item.version for item in modules], [2, 1])
        with (
            patch.object(
                source_graph, "_parse", wraps=getattr(source_graph, "_parse")
            ) as parse,
            patch.object(
                source_graph, "_resolve", wraps=getattr(source_graph, "_resolve")
            ) as resolve,
        ):
            resolver.resolve(modules, bindings=bindings)
            self.assertEqual((parse.call_count, resolve.call_count), (1, 1))
        self.assertFalse(is_editor_snapshot_current(first, candidates=candidates))
        self.assertTrue(is_editor_snapshot_current(second, candidates=candidates))

    def test_previous_snapshot_preserves_origin_and_exact_disk_byte_guards(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        # BOM-only change decodes to identical source but is a new disk observation.
        source.write_bytes(b"\xef\xbb\xbf" + _QUERY.encode())
        second = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=2, previous=first
        )
        self.assertEqual(graph_inputs(second)[0][0].version, 2)
        self.assertFalse(is_editor_snapshot_current(first, candidates=(source,)))
        buffer = OpenBuffer(source, 17, _QUERY)
        opened = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            buffers=(buffer,),
            generation=3,
            previous=second,
        )
        self.assertEqual(graph_inputs(opened)[0][0].version, 17)
        changed = replace(buffer, text=_QUERY.replace("id", "name"))
        self.assertFalse(
            is_editor_snapshot_current(opened, candidates=(source,), buffers=(changed,))
        )
        closed = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=4, previous=opened
        )
        self.assertEqual(graph_inputs(closed)[0][0].version, 4)
        self.assertFalse(is_editor_snapshot_current(opened, candidates=(source,)))
        self.assertFalse(
            is_editor_snapshot_current(closed, candidates=(source,), buffers=(buffer,))
        )

    def test_previous_snapshot_does_not_hide_schema_config_or_ownership_changes(
        self,
    ) -> None:
        self.project()
        source = self.write("nested/q.py", _QUERY)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=1
        )
        self.write("schema.graphql", _SDL + "\nscalar Extra")
        second = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=2, previous=first
        )
        self.assertEqual(graph_inputs(second)[0], graph_inputs(first)[0])
        self.assertFalse(is_editor_snapshot_current(first, candidates=(source,)))
        self.write("pyproject.toml", _BASE + "# changed config capture\n")
        third = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=3, previous=second
        )
        self.assertEqual(graph_inputs(third)[0], graph_inputs(second)[0])
        self.assertFalse(is_editor_snapshot_current(second, candidates=(source,)))
        self.project("nested/")
        fourth = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=4, previous=third
        )
        self.assertNotEqual(
            graph_inputs(fourth)[0][0].project, graph_inputs(third)[0][0].project
        )
        self.assertEqual(graph_inputs(fourth)[0][0].version, 4)
        self.assertFalse(is_editor_snapshot_current(third, candidates=(source,)))

    def test_owned_pyright_stub_rotation_is_snapshot_neutral_but_user_edits_are_not(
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
        project_text = (
            _BASE
            + '[tool.pyright]\nstubPath = "'
            + first_path
            + '"\nextraPaths = ["vendor", "custom-stubs"]\n'
        )
        self.project(text=project_text)
        source = self.write("q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            generation=1,
            managed_pyright_config_path="pyproject.toml",
            managed_pyright_stub_path=first_path,
        )
        rotated = project_text.replace(first_path, next_path)
        self.write("pyproject.toml", rotated)
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=next_path,
            ),
            "Only the exact owner-supplied generation path is ignored",
        )
        self.write("pyproject.toml", rotated + 'typeCheckingMode = "strict"\n')
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=next_path,
            ),
            "Changes outside the exact managed stubPath remain freshness-relevant",
        )
        user_replacement = rotated.replace(next_path, "custom-stubs")
        self.write("pyproject.toml", user_replacement)
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=next_path,
            ),
            "A user replacement of the active stubPath remains freshness-relevant",
        )

    def test_owned_project_stub_path_takeover_preserves_config_freshness(self) -> None:
        original_path = "custom-stubs"
        managed_path = ".graphql-desk/live-typings"
        project_text = (
            _BASE
            + '[tool.pyright]\nstubPath = "'
            + original_path
            + '"\nextraPaths = ["vendor", "custom-stubs"]\n'
        )
        self.project(text=project_text)
        source = self.write("q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            generation=1,
            managed_pyright_config_path="pyproject.toml",
        )
        self.write(
            "pyproject.toml",
            project_text.replace(
                f'stubPath = "{original_path}"', f'stubPath = "{managed_path}"'
            ),
        )
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=managed_path,
                managed_pyright_previous_stub_path=original_path,
                managed_pyright_previous_stub_path_present=True,
                managed_pyright_previous_stub_path_known=True,
            ),
            "Exact owner takeover is neutral while the other TOML bytes match",
        )
        self.write(
            "pyproject.toml",
            project_text.replace(
                f'stubPath = "{original_path}"', f'stubPath = "{managed_path}"'
            )
            + 'typeCheckingMode = "strict"\n',
        )
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=managed_path,
                managed_pyright_previous_stub_path=original_path,
                managed_pyright_previous_stub_path_present=True,
                managed_pyright_previous_stub_path_known=True,
            ),
            "Unrelated TOML changes remain stale during takeover",
        )

    def test_owned_project_stub_path_takeover_from_unset_preserves_config_freshness(
        self,
    ) -> None:
        project_text = _BASE
        managed_path = ".graphql-desk/live-typings"
        self.project(text=project_text)
        source = self.write("q.py", _QUERY)
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            generation=1,
            managed_pyright_config_path="pyproject.toml",
        )
        self.write(
            "pyproject.toml",
            project_text + f'\n[tool.pyright]\nstubPath = "{managed_path}"\n',
        )
        self.assertTrue(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=managed_path,
                managed_pyright_previous_stub_path_present=False,
                managed_pyright_previous_stub_path_known=True,
            ),
            "The exact owner-verified takeover from an absent setting is neutral",
        )
        self.write(
            "pyproject.toml",
            project_text
            + f'\n[tool.pyright]\nstubPath = "{managed_path}"\n'
            + 'typeCheckingMode = "strict"\n',
        )
        self.assertFalse(
            is_editor_snapshot_current(
                snapshot,
                candidates=(source,),
                managed_pyright_config_path="pyproject.toml",
                managed_pyright_stub_path=managed_path,
                managed_pyright_previous_stub_path_present=False,
                managed_pyright_previous_stub_path_known=True,
            ),
            "Unrelated TOML changes remain stale when taking over an absent setting",
        )

    def test_previous_snapshot_baseline_validation_and_no_baseline_behavior(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        first = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=5
        )
        for previous in (
            replace(first, workspace=self.root / "other"),
            replace(first, generation=6),
        ):
            with self.subTest(previous=previous):
                with self.assertRaisesRegex(ValueError, "Previous snapshot"):
                    acquire_editor_snapshot(
                        workspace=self.root,
                        candidates=(source,),
                        generation=5,
                        previous=previous,
                    )
        no_baseline = acquire_editor_snapshot(
            workspace=self.root, candidates=(source,), generation=6
        )
        self.assertEqual(graph_inputs(no_baseline)[0][0].version, 6)
        empty = acquire_editor_snapshot(
            workspace=self.root, candidates=(), generation=7, previous=first
        )
        self.assertEqual(graph_inputs(empty), ((), ()))
        self.assertTrue(is_editor_snapshot_current(empty, candidates=()))

    def test_snapshot_reuses_config_parsing_for_sources_in_one_directory(self) -> None:
        self.project()
        sources = tuple(self.write(f"q{index}.py", _QUERY) for index in range(8))
        with patch(
            "graphql_desk.project.parse_project_config", wraps=parse_project_config
        ) as parse:
            snapshot = acquire_editor_snapshot(
                workspace=self.root, candidates=sources, generation=1
            )
        self.assertEqual(parse.call_count, 2)
        modules, _ = graph_inputs(snapshot)
        self.assertEqual(
            tuple(item.uri for item in modules),
            tuple(path.as_uri() for path in sources),
        )

    def test_prepare_rejects_source_retargeted_during_config_capture(self) -> None:
        self.write("pyproject.toml", "[project]\nname='inactive'\n")
        first = self.write("docs/q.py", _QUERY)
        second = self.write("editor/q.py", _QUERY)
        alias = self.root / "alias.py"
        config = OpenBuffer(second.parent / "pyproject.toml", 1, _BASE, True)
        resolve = cast(Callable[[Path], Path], getattr(editor_snapshot, "_path"))
        read = cast(
            Callable[[Path], tuple[str, str]], getattr(editor_snapshot, "_read")
        )
        target = first

        def resolve_source(path: Path) -> Path:
            return resolve(target if path == alias else path)

        def read_config(path: Path) -> tuple[str, str]:
            nonlocal target
            result = read(path)
            if path == self.root / "pyproject.toml":
                target = second
            return result

        with (
            patch.object(editor_snapshot, "_path", side_effect=resolve_source),
            patch.object(source_selection, "_resolved", side_effect=resolve_source),
            patch.object(editor_snapshot, "_read", side_effect=read_config),
        ):
            with self.assertRaisesRegex(ValueError, "changed during configuration"):
                prepare_editor_snapshot(
                    workspace=self.root, candidates=(alias,), buffers=(config,)
                )
            retry = prepare_editor_snapshot(
                workspace=self.root, candidates=(alias,), buffers=(config,)
            )
        self.assertEqual(len(retry.local_schemas), 1)

    def test_preparation_lists_external_missing_schema_without_reading_contents(
        self,
    ) -> None:
        for suffix, schema_text in (
            (".graphql", _SDL),
            (".json", json.dumps(introspection_from_schema(build_schema(_SDL)))),
        ):
            with self.subTest(suffix=suffix):
                external = self.root.parent / (self.root.name + "-missing" + suffix)
                self.project(text=_BASE.replace("schema.graphql", external.as_posix()))
                source = self.root / "new.py"
                with patch.object(
                    editor_snapshot, "_read", wraps=getattr(editor_snapshot, "_read")
                ) as read:
                    prepared = prepare_editor_snapshot(
                        workspace=self.root, candidates=(source,)
                    )
                    self.assertTrue(
                        all(
                            call.args[0].name == "pyproject.toml"
                            for call in read.call_args_list
                        )
                    )
                self.assertEqual(len(prepared.local_schemas), 1)
                schema = prepared.local_schemas[0]
                self.assertEqual(
                    (schema.path, schema.canonical_path),
                    (external.resolve(), external.resolve()),
                )
                self.assertEqual(schema.schema_name, "default")
                self.assertEqual(
                    schema.project, (self.root / "pyproject.toml").as_uri()
                )
                with self.assertRaises(FrozenInstanceError):
                    setattr(prepared, "local_schemas", ())
                buffers = (
                    OpenBuffer(source, 1, _QUERY, True),
                    OpenBuffer(external, 9, schema_text, True),
                )
                snapshot = acquire_editor_snapshot(
                    workspace=self.root,
                    candidates=(source,),
                    buffers=buffers,
                    generation=1,
                    preparation=prepared,
                )
                self.assertEqual(
                    analyze_editor_snapshot(snapshot.request)["diagnostics"], []
                )
                self.assertFalse(source.exists())
                self.assertFalse(external.exists())
                with self.assertRaisesRegex(ValueError, "Cannot read"):
                    acquire_editor_snapshot(
                        workspace=self.root,
                        candidates=(source,),
                        buffers=(buffers[0],),
                        generation=2,
                        preparation=prepared,
                    )

    def test_preparation_named_dirty_config_and_unsupported_schema_manifest(
        self,
    ) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        config = """[tool.graphql-desk]
[[tool.graphql-desk.schemas]]
name="local"
schema="missing.unsupported"
schema_output="graphql_desk_generated/local.pyi"
[[tool.graphql-desk.schemas]]
name="second"
schema="second.json"
schema_output="graphql_desk_generated/second.pyi"
[[tool.graphql-desk.schemas]]
name="remote"
schema={url="https://example.test/SECRET", headers={Authorization="TOP_SECRET"}}
schema_output="graphql_desk_generated/remote.pyi"
"""
        buffer = OpenBuffer(self.root / "pyproject.toml", 2, config, True)
        prepared = prepare_editor_snapshot(
            workspace=self.root, candidates=(source,), buffers=(buffer,)
        )
        self.assertEqual(
            [item.schema_name for item in prepared.local_schemas], ["local", "second"]
        )
        self.assertEqual(
            [item.path.name for item in prepared.local_schemas],
            ["missing.unsupported", "second.json"],
        )
        self.assertNotIn("SECRET", repr(prepared))
        with self.assertRaisesRegex(ValueError, "Unsupported local schema format"):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(buffer,),
                generation=1,
                preparation=prepared,
            )

    def test_preparation_rejects_config_phase_changes_before_source_reads(self) -> None:
        self.project()
        source = self.write("q.py", _QUERY)
        prepared = prepare_editor_snapshot(workspace=self.root, candidates=(source,))
        self.write("pyproject.toml", _BASE + "# new capture\n")
        with patch.object(
            editor_snapshot, "_read", wraps=getattr(editor_snapshot, "_read")
        ) as read:
            with self.assertRaisesRegex(
                ValueError, "Prepared editor configuration changed"
            ):
                acquire_editor_snapshot(
                    workspace=self.root,
                    candidates=(source,),
                    generation=1,
                    preparation=prepared,
                )
            self.assertTrue(
                all(
                    call.args[0].name == "pyproject.toml"
                    for call in read.call_args_list
                )
            )
        # Same text from a newly opened config buffer is still a changed origin.
        self.write("pyproject.toml", _BASE)
        with self.assertRaisesRegex(
            ValueError, "Prepared editor configuration changed"
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(OpenBuffer(self.root / "pyproject.toml", 1, _BASE),),
                generation=1,
                preparation=prepared,
            )

    def test_preparation_schema_syntax_is_analyzer_work_and_new_nested_config_rejects(
        self,
    ) -> None:
        self.project()
        source = self.write("nested/q.py", _QUERY)
        self.write("schema.graphql", "not valid SDL")
        prepared = prepare_editor_snapshot(workspace=self.root, candidates=(source,))
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            generation=1,
            preparation=prepared,
        )
        with self.assertRaisesRegex(ValueError, "Invalid supplied local schema"):
            analyze_editor_snapshot(snapshot.request)
        nested = OpenBuffer(self.root / "nested/pyproject.toml", 1, _BASE, True)
        with self.assertRaisesRegex(
            ValueError, "Prepared editor configuration changed"
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                buffers=(nested,),
                generation=2,
                preparation=prepared,
            )

    def test_preparation_preserves_fallback_validation_and_credential_changes(
        self,
    ) -> None:
        source = self.write("q.py", _QUERY)
        fallback: dict[str, object] = {
            "schema": {
                "url": "https://example.test/SECRET",
                "headers": {"Authorization": "SECRET"},
            },
            "schema_output": "graphql_desk_generated/default.pyi",
        }
        prepared = prepare_editor_snapshot(
            workspace=self.root, candidates=(source,), editor_fallback=fallback
        )
        self.assertEqual(prepared.local_schemas, ())
        self.assertNotIn("SECRET", repr(prepared))
        snapshot = acquire_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            editor_fallback=fallback,
            preparation=prepared,
            generation=1,
        )
        self.assertEqual(snapshot.unavailable_schemas[0][1], "default")
        changed = {
            **fallback,
            "schema": {
                "url": "https://example.test/SECRET",
                "headers": {"Authorization": "CHANGED"},
            },
        }
        with self.assertRaisesRegex(
            ValueError, "Prepared editor configuration changed"
        ):
            acquire_editor_snapshot(
                workspace=self.root,
                candidates=(source,),
                editor_fallback=changed,
                preparation=prepared,
                generation=2,
            )
        config = self.write("pyproject.toml", "[tool.graphql-desk]\nunknown=true")
        prepared = prepare_editor_snapshot(workspace=self.root, candidates=(source,))
        diagnostic = prepared.configuration_diagnostics[0]
        self.assertEqual(diagnostic.uri, config.as_uri())
        self.assertIsNone(diagnostic.version)
        self.assertEqual(
            diagnostic.message, "Invalid GraphQL Desk project configuration"
        )
        self.assertEqual(diagnostic.start, (0, 0))
        self.assertEqual(diagnostic.end, (0, len("[tool.graphql-desk]")))

    def test_configuration_diagnostics_use_toml_location_and_buffer_version(
        self,
    ) -> None:
        source = self.write("q.py", _QUERY)
        config = self.write("pyproject.toml", _BASE)
        text = "# 😀\r\n[tool.graphql-desk]\r\nschema = ]\r\n"
        prepared = prepare_editor_snapshot(
            workspace=self.root,
            candidates=(source,),
            buffers=(OpenBuffer(config, 9, text, True),),
        )
        diagnostic = prepared.configuration_diagnostics[0]
        self.assertEqual(diagnostic.uri, config.as_uri())
        self.assertEqual(diagnostic.version, 9)
        self.assertEqual(diagnostic.message, "Invalid pyproject TOML")
        self.assertEqual(diagnostic.start[0], 2)
        self.assertEqual(diagnostic.start[1], len("schema = "))
        self.assertEqual(diagnostic.end, (2, len("schema = ") + 1))
        self.assertNotIn("xxx", diagnostic.message)

    def test_invalid_project_does_not_hide_an_unrelated_valid_project(self) -> None:
        bad_source = self.write("bad/q.py", _QUERY)
        bad_config = self.write(
            "bad/pyproject.toml", "[tool.graphql-desk]\nunknown=true"
        )
        good_source = self.write("good/q.py", _QUERY)
        self.write(
            "good/pyproject.toml", _BASE.replace("schema.graphql", "../schema.graphql")
        )
        self.write("schema.graphql", _SDL)

        prepared = prepare_editor_snapshot(
            workspace=self.root, candidates=(bad_source, good_source)
        )
        snapshot = acquire_editor_snapshot(
            workspace=self.root, candidates=(bad_source, good_source), generation=1
        )
        self.assertEqual(
            [item.uri for item in prepared.configuration_diagnostics],
            [bad_config.as_uri()],
        )
        modules = cast(list[dict[str, object]], snapshot.request["modules"])
        self.assertEqual([item["uri"] for item in modules], [good_source.as_uri()])


if __name__ == "__main__":
    unittest.main()
