"""Compare real Python schema CLI dispatch with the published gql.tada bin."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

from graphql import parse

_REPOSITORY = Path(__file__).resolve().parents[1]
_FIXTURE = _REPOSITORY / "tests" / "fixtures" / "upstream_schema_cli"
_CONFIG = """
[tool.graphql-desk]
schema = "configured.graphql"
schema_output = "graphql_desk_generated/default.pyi"
"""


def _write_project(project: Path, fixture: dict[str, Any]) -> None:
    project.mkdir()
    files = {
        "configured.graphql": fixture["configured"],
        "source.graphql": fixture["schema"],
        "invalid.graphql": fixture["invalid"],
        "raw.json": json.dumps(fixture["introspection"]),
        "wrapped.json": json.dumps({"data": fixture["introspection"]}),
        "pyproject.toml": _CONFIG,
    }
    for name, contents in files.items():
        (project / name).write_text(contents, encoding="utf-8")


class UpstreamSchemaCLIConformanceTests(unittest.TestCase):
    def assert_schema_equal(self, observed: str, upstream: str) -> None:
        self.assertEqual(
            parse(observed, no_location=True), parse(upstream, no_location=True)
        )

    def test_generate_schema_destination_inputs_and_status(self) -> None:
        fixture = json.loads((_FIXTURE / "input.json").read_text(encoding="utf-8"))
        reference = json.loads(
            (_FIXTURE / "reference.json").read_text(encoding="utf-8")
        )["cases"]
        self.assertEqual(set(reference), {case["name"] for case in fixture["cases"]})
        with tempfile.TemporaryDirectory(
            prefix=".schema-cli-conformance-", dir=_REPOSITORY
        ) as directory:
            root = Path(directory)
            environment = {
                **os.environ,
                "PYTHONPATH": str(_REPOSITORY / "src"),
                "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONIOENCODING": "utf-8",
                "TEMP": directory,
                "TMP": directory,
                "TMPDIR": directory,
            }
            for variable in ("CI", "GITHUB_ACTIONS", "FORCE_COLOR"):
                environment.pop(variable, None)

            for case in fixture["cases"]:
                name = case["name"]
                with self.subTest(case=name):
                    env = dict(environment)
                    if case.get("github"):
                        env.update(GITHUB_ACTIONS="true", CI="true")
                    project = root / name
                    _write_project(project, fixture)
                    result = subprocess.run(
                        [sys.executable, "-B", "-m", "graphql_desk", *case["args"]],
                        cwd=project,
                        env=env,
                        capture_output=True,
                        encoding="utf-8",
                        check=False,
                        timeout=20,
                    )
                    self.assert_outcome(result, project, name, fixture, reference)

    def assert_outcome(
        self,
        result: subprocess.CompletedProcess[str],
        project: Path,
        name: str,
        fixture: dict[str, Any],
        reference: dict[str, Any],
    ) -> None:
        upstream = reference[name]
        configured = fixture["configured"]
        explicit = project / "explicit.graphql"
        self.assertEqual(
            (project / "configured.graphql").read_text("utf-8"), configured
        )

        if name in ("captured-default", "github-default"):
            # Python treats a capture of both streams as stdout destination.
            self.assertNotEqual(upstream["configured"], configured)
            self.assertFalse(explicit.exists())
            self.assertEqual(result.returncode, upstream["code"])
            self.assert_schema_equal(result.stdout, upstream["configured"])
        else:
            self.assertEqual(upstream["configured"], configured)
            self.assertEqual(result.stdout, "")
            if name == "wrapped-introspection":
                self.assertEqual(upstream["code"], 1)
                self.assertIsNone(upstream["explicit"])
                self.assertEqual(result.returncode, 0)
                self.assert_schema_equal(
                    explicit.read_text("utf-8"),
                    reference["raw-introspection"]["explicit"],
                )
            else:
                self.assertEqual(result.returncode, upstream["code"])
                if upstream["explicit"] is None:
                    self.assertFalse(explicit.exists())
                else:
                    self.assert_schema_equal(
                        explicit.read_text("utf-8"), upstream["explicit"]
                    )

        if result.returncode:
            self.assertIn("GraphQL Desk command failed", result.stderr)
            self.assertNotIn(str(project), result.stderr)
        else:
            self.assertEqual(result.stderr, "Schema generated.\n")
