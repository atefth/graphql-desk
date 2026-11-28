"""Installed Pylance uses explicit copied tools and a strict CLI identity list."""

import io
import json
import sys
import unittest
import zipfile
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from unittest.mock import patch

from scripts import check_installed_editor as installed
from scripts import check_vsix
from scripts.check_distributions import task_directory
from scripts.check_vsix import install_vsix


class InstalledEditorTests(unittest.TestCase):
    def setUp(self) -> None:
        cleanup = ExitStack()
        self.addCleanup(cleanup.close)
        repository = Path(__file__).resolve().parents[1]
        self.root = cleanup.enter_context(task_directory(repository))
        self.cache = self.root / "tool-cache"
        for name, (version, directory) in installed.PYLANCE_TOOLS.items():
            source = self.cache / directory
            source.mkdir(parents=True)
            publisher, extension = name.split(".", 1)
            (source / "package.json").write_text(
                json.dumps(
                    {"publisher": publisher, "name": extension, "version": version}
                ),
                encoding="utf-8",
            )
        cleanup.enter_context(patch.object(sys, "platform", "win32"))
        cleanup.enter_context(
            patch(
                "scripts.check_installed_editor.platform.machine", return_value="AMD64"
            )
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
                installed.PYLANCE_TOOLS[name][0],
            )

    def test_rejects_changed_pins_and_unprovided_dependencies(self) -> None:
        name = "ms-python.python"
        source = self.cache / installed.PYLANCE_TOOLS[name][1] / "package.json"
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
        source = self.cache / installed.PYLANCE_TOOLS["ms-python.python"][1]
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
            with self.assertRaisesRegex(ValueError, "Windows x64 only"):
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
