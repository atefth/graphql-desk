import io
import json
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from importlib.metadata import PackageNotFoundError, PathDistribution, distribution
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from graphql_desk import managed_pyright


class ManagedPyrightTests(unittest.TestCase):
    def test_isolated_interpreter_returns_the_pinned_server(self) -> None:
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-m", "graphql_desk.managed_pyright"],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(result.stderr, "")
        server = Path(str(distribution("pyright").locate_file("pyright/dist")))
        self.assertEqual(
            json.loads(result.stdout),
            {
                "version": "1.1.414",
                "sdk": str(Path(managed_pyright.__file__).resolve().parent),
                "server": str(server.resolve() / "langserver.index.js"),
            },
        )

    def assert_unavailable(self) -> None:
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(managed_pyright.main(), 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(
            stderr.getvalue(),
            "GraphQL Desk requires an intact pyright==1.1.414 installation "
            "in the selected Python environment.\n",
        )

    def test_missing_unreadable_or_foreign_environment_does_not_fall_back(self) -> None:
        for error in (PackageNotFoundError("pyright"), PermissionError("private path")):
            with patch.object(managed_pyright, "distribution", side_effect=error):
                self.assert_unavailable()
        with patch("sysconfig.get_path", return_value=tempfile.gettempdir()):
            self.assert_unavailable()
        with patch.object(
            Path,
            "lstat",
            return_value=SimpleNamespace(
                st_mode=stat.S_IFDIR, st_file_attributes=0x400
            ),
        ):
            self.assert_unavailable()

    def test_rejects_modified_javascript_manifest_and_shadow_modules(self) -> None:
        installed = Path(str(distribution("pyright").locate_file("pyright/dist")))
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            root = site / "pyright" / "dist"
            (root / "dist").mkdir(parents=True)
            metadata = site / "pyright-1.1.414.dist-info"
            metadata.mkdir()
            info = metadata / "METADATA"
            info.write_text("Name: pyright\nVersion: 1.1.414\n", encoding="utf-8")
            files = (
                "package.json",
                "langserver.index.js",
                "dist/pyright-langserver.js",
                "dist/pyright-internal.js",
                "dist/vendor.js",
            )
            for name in files:
                shutil.copyfile(installed / name, root / name)
            with (
                patch.object(
                    managed_pyright,
                    "distribution",
                    return_value=PathDistribution(metadata),
                ),
                patch("sysconfig.get_path", return_value=directory),
            ):
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(managed_pyright.main(), 0)
                for name in files:
                    with self.subTest(name=name):
                        with (root / name).open("r+b") as stream:
                            stream.write(b"!")
                        self.assert_unavailable()
                        shutil.copyfile(installed / name, root / name)
                for name in ("dist/pyright-langserver", "dist/package.json"):
                    with self.subTest(name=name):
                        (root / name).touch()
                        self.assert_unavailable()
                        (root / name).unlink()
                with (root / "dist/vendor.js").open("ab") as stream:
                    stream.truncate(4 * 1024 * 1024 + 1)
                self.assert_unavailable()
                shutil.copyfile(installed / "dist/vendor.js", root / "dist/vendor.js")
                info.write_text("Name: pyright\nVersion: 1.1.415\n", encoding="utf-8")
                self.assert_unavailable()
