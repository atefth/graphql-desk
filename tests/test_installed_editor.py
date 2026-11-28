"""Installed Pylance uses explicit copied tools and a strict CLI identity list."""

import io
import json
import socket
import subprocess
import sys
import unittest
import zipfile
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from graphql_desk.config import parse_project_config
from scripts import check_installed_editor as installed
from scripts import check_vsix
from scripts.check_distributions import task_directory
from scripts.check_vsix import install_vsix


class RestrictedSchemaTests(unittest.TestCase):
    def test_real_contact_and_workspace_import_are_detected(self) -> None:
        repository = Path(__file__).resolve().parents[1]
        for action, error in (
            ("none", None),
            ("connect", "contacted its configured schema origin"),
            ("import", "imported a workspace scalar module"),
        ):
            with self.subTest(action=action), task_directory(repository) as workspace:
                with ExitStack() as stack:
                    if error:
                        stack.enter_context(self.assertRaisesRegex(ValueError, error))
                    control = stack.enter_context(
                        installed.restricted_schema_probe(workspace)
                    )
                    self.assertEqual(control, "reachable")
                    path = workspace / "pyproject.toml"
                    config = parse_project_config(
                        path.read_text("utf-8"), config_path=path
                    )
                    assert config is not None
                    url = urlsplit(config.schemas[0].origin.url)
                    self.assertEqual(url.hostname, "127.0.0.1")
                    self.assertEqual(url.path, "/graphql")
                    self.assertEqual(
                        config.schemas[0].scalars[0].output,
                        "desk_fixture_scalar.DeskText",
                    )
                    if action == "connect":
                        assert url.port is not None
                        with socket.create_connection(
                            ("127.0.0.1", url.port), timeout=3
                        ):
                            pass
                    elif action == "import":
                        subprocess.run(
                            [sys.executable, "-B", "-c", "import desk_fixture_scalar"],
                            cwd=workspace,
                            check=True,
                        )


class InstalledEditorTests(unittest.TestCase):
    def setUp(self) -> None:
        cleanup = ExitStack()
        self.addCleanup(cleanup.close)
        repository = Path(__file__).resolve().parents[1]
        self.root = cleanup.enter_context(task_directory(repository))
        self.cache = self.root / "tool-cache"
        self.write_tools(self.cache, "win32-x64", native_metadata=False)
        cleanup.enter_context(patch.object(sys, "platform", "win32"))
        cleanup.enter_context(
            patch(
                "scripts.check_installed_editor.platform.machine", return_value="AMD64"
            )
        )

    @staticmethod
    def write_tools(cache: Path, target: str, *, native_metadata: bool = True) -> None:
        for name, version in installed.PYLANCE_TOOLS.items():
            universal = name == "ms-python.vscode-pylance"
            suffix = "" if universal else f"-{target}"
            source = cache / f"{name}-{version}{suffix}"
            source.mkdir(parents=True)
            publisher, extension = name.split(".", 1)
            manifest: dict[str, object] = {
                "publisher": publisher,
                "name": extension,
                "version": version,
            }
            if native_metadata:
                manifest["__metadata"] = {
                    "targetPlatform": "undefined" if universal else target
                }
            (source / "package.json").write_text(
                json.dumps(manifest),
                encoding="utf-8",
            )

    def test_copies_only_the_preprovisioned_pinned_tools(self) -> None:
        task = self.root / "case"
        task.mkdir()
        tools = installed.prepare_pylance_tools(self.root, self.cache, task)
        self.assertEqual(set(tools), set(installed.PYLANCE_TOOLS))
        for name, tool in tools.items():
            target = Path(tool["directory"])
            self.assertEqual(target.parent, task / "extensions")
            self.assertEqual(
                json.loads((target / "package.json").read_bytes())["version"],
                installed.PYLANCE_TOOLS[name],
            )

    def test_unix_pylance_tools_require_the_exact_native_target(self) -> None:
        for host, machine, target in (
            ("linux", "x86_64", "linux-x64"),
            ("darwin", "arm64", "darwin-arm64"),
        ):
            cache = self.root / target
            task = self.root / f"{target}-case"
            self.write_tools(cache, target)
            with (
                self.subTest(target=target),
                patch.object(sys, "platform", host),
                patch(
                    "scripts.check_installed_editor.platform.machine",
                    return_value=machine,
                ),
            ):
                tools = installed.prepare_pylance_tools(self.root, cache, task)
                name = "ms-python.python"
                directory = f"{name}-{installed.PYLANCE_TOOLS[name]}-{target}"
                self.assertEqual(
                    Path(tools[name]["directory"]), task / "extensions" / directory
                )
                path = cache / directory / "package.json"
                manifest = json.loads(path.read_bytes())
                manifest["__metadata"]["targetPlatform"] = "win32-x64"
                path.write_text(json.dumps(manifest), encoding="utf-8")
                rejected = self.root / f"{target}-rejected"
                with self.assertRaisesRegex(ValueError, "exact pinned"):
                    installed.prepare_pylance_tools(self.root, cache, rejected)
                self.assertFalse(rejected.exists())

    def test_rejects_changed_pins_and_unprovided_dependencies(self) -> None:
        name = "ms-python.python"
        source = (
            self.cache
            / f"{name}-{installed.PYLANCE_TOOLS[name]}-win32-x64"
            / "package.json"
        )
        manifest = json.loads(source.read_bytes())
        for change in (
            {"version": "0.0.0"},
            {"extensionDependencies": ["unprovided.tool"]},
        ):
            with self.subTest(change=change):
                source.write_text(json.dumps({**manifest, **change}), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "exact pinned"):
                    installed.prepare_pylance_tools(
                        self.root, self.cache, self.root / "case"
                    )
                self.assertFalse((self.root / "case").exists())

    def test_rejects_links_in_the_tool_cache(self) -> None:
        source = self.cache / (
            f"ms-python.python-{installed.PYLANCE_TOOLS['ms-python.python']}-win32-x64"
        )
        link = source / "linked-file"
        target = self.root / "keep.txt"
        target.write_text("keep", encoding="utf-8")
        try:
            link.symlink_to(target)
        except OSError:
            self.skipTest("Creating a link is unavailable on this runner")
        with self.assertRaises(ValueError):
            installed.prepare_pylance_tools(self.root, self.cache, self.root / "case")
        self.assertEqual(target.read_text(encoding="utf-8"), "keep")
        self.assertFalse((self.root / "case").exists())

    def test_does_not_claim_an_unverified_pylance_platform(self) -> None:
        with patch.object(sys, "platform", "darwin"):
            with self.assertRaisesRegex(ValueError, "macOS Arm64"):
                installed.prepare_pylance_tools(
                    self.root, self.cache, self.root / "case"
                )

    def test_pylance_requires_the_explicit_activation_mode(self) -> None:
        with (
            patch.object(
                sys,
                "argv",
                ["check", "--code", "unused", "--pylance-extensions", str(self.cache)],
            ),
            redirect_stderr(io.StringIO()),
        ):
            with self.assertRaises(SystemExit) as failure:
                check_vsix.main()
        self.assertEqual(failure.exception.code, 2)

    def test_provisions_exact_extensions_into_an_exclusive_cache(self) -> None:
        desktop = self.root / "Code.exe"
        desktop.write_bytes(b"fixture")
        cli = self.root / "resources/app/out/cli.js"
        cli.parent.mkdir(parents=True)
        cli.write_bytes(b"fixture")
        cache = self.root / "provisioned"
        pins = [
            f"{name}@{version}" for name, version in installed.PYLANCE_TOOLS.items()
        ]

        def run(*command: str, cwd: Path, env: dict[str, str]) -> str:
            if "--version" in command:
                return "1.141.0\nfixture\nx64\n"
            if "--install-extension" in command:
                self.assertIn("--do-not-include-pack-dependencies", command)
                self.assertCountEqual(
                    [
                        command[index + 1]
                        for index, argument in enumerate(command)
                        if argument == "--install-extension"
                    ],
                    pins,
                )
                self.assertIn(f"--extensions-dir={cwd / 'extensions'}", command)
                self.write_tools(cwd / "extensions", "win32-x64")
                return ""
            self.assertIn("--list-extensions", command)
            return "\n".join(pins)

        rename = Path.rename
        moves = 0

        def fail_second_move(source: Path, target: Path) -> Path:
            nonlocal moves
            moves += 1
            if moves == 2:
                self.assertEqual(target.parent.name, "checked-tools")
                self.assertFalse(cache.exists())
                raise OSError("interrupted while staging Pylance tools")
            return rename(source, target)

        def fail_publication(source: Path, target: Path) -> Path:
            if target == cache / "extensions":
                raise OSError("interrupted while publishing Pylance tools")
            return rename(source, target)

        competing = self.root / "other-cache"
        foreign = competing / "keep.txt"

        def claim_competing_cache(source: Path, target: Path) -> Path:
            if target.name.startswith("ms-python.vscode-python-envs-"):
                competing.mkdir()
                foreign.write_text("keep", encoding="utf-8")
            return rename(source, target)

        with (
            patch.object(check_vsix, "_desktop_cli", return_value=desktop),
            patch.object(check_vsix, "_run", side_effect=run) as calls,
        ):
            for fault in (fail_second_move, fail_publication):
                with (
                    patch.object(Path, "rename", fault),
                    self.assertRaisesRegex(OSError, "interrupted"),
                ):
                    check_vsix.provision_pylance_tools(
                        self.root, "node", desktop, cache, {}
                    )
                self.assertFalse(cache.exists())
            with (
                patch.object(Path, "rename", claim_competing_cache),
                self.assertRaises(FileExistsError),
            ):
                check_vsix.provision_pylance_tools(
                    self.root, "node", desktop, competing, {}
                )
            self.assertEqual(foreign.read_text(encoding="utf-8"), "keep")
            self.assertEqual(list(competing.iterdir()), [foreign])
            check_vsix.provision_pylance_tools(self.root, "node", desktop, cache, {})
            self.assertEqual(calls.call_count, 12)
            with self.assertRaisesRegex(ValueError, "new repository-local cache"):
                check_vsix.provision_pylance_tools(
                    self.root, "node", desktop, cache, {}
                )
            self.assertEqual(calls.call_count, 12)
        self.assertEqual(list(cache.iterdir()), [cache / "extensions"])
        self.assertEqual(len(installed.checked_pylance_sources(self.root, cache)), 4)

    def test_cli_requires_exact_product_and_tool_versions(self) -> None:
        code = self.root / "Code.exe"
        code.write_bytes(b"fixture")
        cli = self.root / "resources/app/out/cli.js"
        cli.parent.mkdir(parents=True)
        cli.write_bytes(b"fixture")
        product = {
            "publisher": "graphql-desk",
            "name": "graphql-desk-editor",
            "version": "0.1.0",
        }
        identifier = "graphql-desk.graphql-desk-editor"
        archive = self.root / "product.vsix"
        with zipfile.ZipFile(archive, "w") as package:
            package.writestr("extension/package.json", json.dumps(product))
            package.writestr(
                "extension/src/extension.js", b"exports.activate = () => {};"
            )
        for mode in ("exact", "missing", "foreign"):
            with self.subTest(mode=mode):
                task = self.root / mode
                task.mkdir()
                tools = installed.prepare_pylance_tools(self.root, self.cache, task)
                versions = [f"{identifier}@0.1.0"] + [
                    f"{name}@{tool['version']}" for name, tool in tools.items()
                ]
                if mode == "missing":
                    versions.pop()
                elif mode == "foreign":
                    versions.append("unexpected.tool@1.0.0")

                def run(*command: str, cwd: Path, env: dict[str, str]) -> str:
                    if "--install-extension" in command:
                        target = task / "extensions" / f"{identifier}-0.1.0"
                        (target / "src").mkdir(parents=True)
                        (target / "package.json").write_text(
                            json.dumps(product), encoding="utf-8"
                        )
                        (target / "src/extension.js").write_bytes(
                            b"exports.activate = () => {};"
                        )
                    return (
                        "1.141.0\nfixture\nx64\n"
                        if "--version" in command
                        else "\n".join(versions)
                    )

                with patch.object(check_vsix, "_run", run):
                    if mode == "exact":
                        self.assertEqual(
                            install_vsix(code, archive, task, {}, pylance_tools=tools),
                            "1.141.0",
                        )
                    else:
                        with self.assertRaisesRegex(
                            ValueError, "Unexpected extensions"
                        ):
                            install_vsix(code, archive, task, {}, pylance_tools=tools)
