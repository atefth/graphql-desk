"""Replay Python against gql.tada's persisted CLI and its TypeScript discovery.

After the editor build, use the same archives as the schema CLI fixture:
node scripts/replay_upstream_schema_cli.cjs <archive-directory> --persisted
Add --print to refresh persisted-reference.json after reviewing the observation.
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_REPOSITORY = Path(__file__).resolve().parents[1]
_FIXTURE = _REPOSITORY / "tests" / "fixtures" / "upstream_schema_cli"
_PREVIOUS = b'{"stale":"previous"}\n'
_CONFIG = """
[tool.graphql-desk]
schema = "schema.graphql"
schema_output = "graphql_desk_generated/default.pyi"
"""


class UpstreamPersistedCLIConformanceTests(unittest.TestCase):
    def test_persisted_discovery_and_output_safety(self) -> None:
        fixture = json.loads((_FIXTURE / "persisted.json").read_text(encoding="utf-8"))
        reference = json.loads(
            (_FIXTURE / "persisted-reference.json").read_text(encoding="utf-8")
        )["cases"]
        self.assertEqual(set(reference), {case["name"] for case in fixture["cases"]})
        with tempfile.TemporaryDirectory(
            prefix=".persisted-cli-conformance-", dir=_REPOSITORY
        ) as directory:
            root = Path(directory)
            (root / "pyproject.toml").write_text(_CONFIG, encoding="utf-8")
            (root / "schema.graphql").write_text(fixture["schema"], encoding="utf-8")
            (root / "fields.py").write_text(
                "from graphql_desk import graphql\n"
                f"base = graphql({fixture['base']!r})\n"
                f"card = graphql({fixture['card']!r}, (base,))\n"
                f"cost = graphql({fixture['cost']!r}, (base,))\n",
                encoding="utf-8",
            )
            header = (
                "from graphql_desk import graphql\n"
                "from fields import card, cost\n"
                f"composed = graphql({fixture['composed']!r}, (card, cost))\n"
                f"inline = graphql({fixture['inline']!r})\n"
                "dynamic_id = load_id()\n"
            )
            manifest = root / "manifest.json"
            environment = {
                **os.environ,
                "PYTHONPATH": str(_REPOSITORY / "src"),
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
                    manifest.write_bytes(_PREVIOUS)
                    # The upstream inline operation is registered by typeof inline.
                    # Python resolves that operation through its authored binding.
                    registrations = ""
                    for key, doc in case["entries"]:
                        argument = "dynamic_id" if key is None else repr(key)
                        registrations += f"graphql.persisted({argument}, {doc})\n"
                    (root / "operations.py").write_text(
                        header + registrations, encoding="utf-8"
                    )
                    result = subprocess.run(
                        [
                            sys.executable,
                            "-B",
                            "-m",
                            "graphql_desk",
                            "generate-persisted",
                            "--output",
                            manifest.name,
                            *case["args"],
                        ],
                        cwd=root,
                        env=environment,
                        capture_output=True,
                        encoding="utf-8",
                        timeout=20,
                    )
                    expected = reference[name]
                    actual = manifest.read_bytes()
                    self.assertEqual(result.stdout, "")
                    if name == "dynamic-default":
                        # Only upstream writes the valid subset after a warning.
                        self.assertEqual(expected["code"], 0)
                        self.assertEqual(
                            expected["manifest"],
                            {"valid": reference["normalized"]["manifest"]["opaque/1"]},
                        )
                        self.assertEqual(result.returncode, 1)
                        self.assertIn("static string", result.stderr)
                        self.assertEqual(actual, _PREVIOUS)
                        continue
                    if name == "conflict":
                        # Upstream silently keeps the last document for an ID.
                        self.assertEqual(expected["code"], 0)
                        self.assertEqual(
                            expected["manifest"],
                            {"existing": reference["normalized"]["manifest"]["title"]},
                        )
                        self.assertEqual(result.returncode, 1)
                        self.assertIn("Persisted ID conflicts", result.stderr)
                        self.assertEqual(actual, _PREVIOUS)
                        continue
                    self.assertEqual(result.returncode, expected["code"], result.stderr)
                    if name == "empty":
                        # Python clears stale IDs even when upstream skips writing.
                        self.assertTrue(expected["unchanged"])
                        self.assertEqual(json.loads(actual), {})
                    else:
                        self.assertEqual(actual == _PREVIOUS, expected["unchanged"])
                        self.assertEqual(json.loads(actual), expected["manifest"])
                    if name == "dynamic-strict":
                        self.assertIn("static string", result.stderr)
                    else:
                        self.assertEqual(result.stderr, "")
