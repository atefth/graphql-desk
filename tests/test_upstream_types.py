"""Check the same authored GraphQL and consumer cases as pinned gql.tada."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from graphql_desk.cli import generate_output
from scripts import replay_upstream_types as upstream
from tests import test_factory_generation as factory_tests

FIXTURE = Path(__file__).parent / "fixtures" / "upstream_types"


class UpstreamTypesTests(unittest.TestCase):
    def test_rejects_modified_archive_before_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "gql.tada-1.11.4.tgz").write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError, "Unexpected reference archive"):
                upstream.install(root, root)
            self.assertFalse((root / "node_modules").exists())

    def test_strict_checkers_match_published_acceptance(self) -> None:
        source = (FIXTURE / "input.json").read_text(encoding="utf-8")
        inputs = json.loads(source)
        reference = json.loads((FIXTURE / "reference.json").read_text(encoding="utf-8"))
        self.assertEqual(
            hashlib.sha256(source.encode()).hexdigest(), reference["inputSha256"]
        )
        self.assertEqual(
            reference["packages"],
            [
                {"name": n, "version": v, "sha256": sha}
                for n, v, sha in upstream.PACKAGES
            ],
        )
        cases: dict[str, list[str]] = inputs["cases"]
        diagnostics: dict[str, int | None] = reference["diagnostics"]
        self.assertEqual(cases.keys(), diagnostics.keys())
        prelude = f"""from typing import TypeVar
from graphql_desk import TypedDocument, read_fragment
from generated.default import graphql
from generated.sources.probe import CardFragmentRef, QueryResult, QueryVariables

card = graphql({inputs["fragment"]!r})
query = graphql({inputs["query"]!r}, (card,))

def variables(value: QueryVariables) -> None: pass
def reference(value: CardFragmentRef) -> None: pass
def text(value: str) -> None: pass
def integer(value: int) -> None: pass
def typed(value: TypedDocument[QueryResult, QueryVariables]) -> None: pass
typed(query)

R = TypeVar('R')
def result_of(value: TypedDocument[R, QueryVariables]) -> R:
    raise NotImplementedError

def check() -> None:
    result = result_of(query)
    saved = result_of(graphql.persisted('lookup', query))
    user = result['user']
    hit = result['hit']
"""
        rejected = {
            number
            for number, name in enumerate(cases, start=prelude.count("\n") + 1)
            if diagnostics[name] is not None
        }
        self.assertTrue(0 < len(rejected) < len(cases))
        fixture = prelude + "".join(f"    {py}\n" for _, py in cases.values())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / "pyproject.toml"
            config.write_text(
                '[tool.graphql-desk]\nschema="schema.graphql"\n'
                'generated_package="generated"\nschema_output="generated/default.pyi"\n',
                encoding="utf-8",
            )
            (root / "schema.graphql").write_text(inputs["schema"], encoding="utf-8")
            (root / "probe.py").write_text(fixture, encoding="utf-8")
            generate_output(
                config=config, output=root / "generated/default.pyi", silent=True
            )
            factory_tests.FactoryGenerationTests().check(root, {"probe.py": rejected})
