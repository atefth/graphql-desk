"""Compare the experimental scan with executable upstream observations."""

import json
import tempfile
import unittest
from itertools import groupby
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

from graphql_desk.scan import scan_project
from graphql_desk.scan_reporting import json_report

_REPOSITORY = Path(__file__).resolve().parents[1]
_FIXTURE = _REPOSITORY / "tests" / "fixtures" / "upstream_scan"
_CONFIG = """
[tool.graphql-desk]
schema = "schema.graphql"
schema_output = "graphql_desk_generated/default.pyi"
"""


def _module(filename: str) -> str:
    return filename.removesuffix("/__init__.py").removesuffix(".py").replace("/", ".")


def _python_source(filename: str, source: dict[str, Any]) -> str:
    imports = [f"import {_module(dep)}" for dep in source.get("imports", ())]
    documents: list[str] = []
    for document in source.get("documents", ()):
        fragments: list[str] = []
        for reference in document.get("fragments", ()):
            dependency, binding = reference.split(":", 1)
            if dependency != filename:
                imports.append(f"from {_module(dependency)} import {binding}")
            fragments.append(binding)
        arguments = f", [{', '.join(fragments)}]" if fragments else ""
        documents.append(
            f"{document['name']} = graphql({document['source']!r}{arguments})"
        )
    if documents:
        imports.append("from graphql_desk_generated.default import graphql")
    return "\n".join([*dict.fromkeys(imports), *documents]) + "\n"


def _definitions(report: dict[str, Any]) -> list[dict[str, Any]]:
    return [*report["operations"], *report["fragments"]]


def _definition_facts(report: dict[str, Any]) -> dict[str, tuple[object, ...]]:
    return {
        item["name"]: (
            item.get("kind", "fragment"),
            _module(item["module"]),
            item.get("typeCondition"),
            item.get("variables", []),
            item["fragmentSpreads"],
            item["hash"],
        )
        for item in _definitions(report)
    }


def _rule_ref(ref: dict[str, Any], identities: dict[str, str]) -> str:
    if "coordinate" in ref:
        return str(ref["coordinate"])
    if "typeName" in ref:
        return f"{ref['typeName']}.{ref['fieldName']}"
    for key in ("id", "operationId", "fragmentId"):
        if key in ref:
            return identities[ref[key]]
    return str(ref.get("directiveName", ref.get("name")))


def _rule_facts(
    report: dict[str, Any], rule: str
) -> list[tuple[str, int | None, dict[str, Any]]]:
    identities = {item["id"]: item["name"] for item in _definitions(report)}
    result: list[tuple[str, int | None, dict[str, Any]]] = []
    for point in report["rules"][rule]:
        data = point["data"].copy()
        data.pop("project", None)
        data.pop("schemaName", None)
        if "module" in data:
            data["module"] = _module(data["module"])
        if "operations" in data:
            data["operations"] = sorted(identities[item] for item in data["operations"])
        if "directUsages" in data:
            data["directUsages"] = sorted(
                (identities[item["defId"]], _module(item["module"]))
                for item in data["directUsages"]
            )
        if "reach" in data:
            reach = data["reach"]
            data["reach"] = {
                key: len(cast(list[object], value))
                if key != "areas" and isinstance(value, list)
                else value
                for key, value in reach.items()
            }
        result.append((_rule_ref(point["ref"], identities), point.get("weight"), data))
    if rule == "operation-complexity":
        # Upstream keeps traversal order for equal scores; Python sorts by identity.
        return [
            point
            for _, tie in groupby(result, key=lambda item: item[1])
            for point in sorted(tie, key=lambda item: item[0])
        ]
    return result


def _graph_edges(graph: dict[str, Any]) -> set[tuple[str, str, str]]:
    names = {
        node["id"]: node["kind"] + ":" + node["label"].partition(": ")[0]
        for node in graph["nodes"]
    }
    return {
        (edge["kind"], names[edge["from"]], names[edge["to"]])
        for edge in graph["edges"]
    }


class UpstreamScanConformanceTests(unittest.TestCase):
    def test_graph_rules_and_printed_definition_fingerprints(self) -> None:
        input_ = json.loads((_FIXTURE / "input.json").read_text(encoding="utf-8"))
        reference = json.loads(
            (_FIXTURE / "reference.json").read_text(encoding="utf-8")
        )
        with tempfile.TemporaryDirectory(
            prefix=".scan-conformance-", dir=_REPOSITORY
        ) as directory:
            root = Path(directory)
            (root / "pyproject.toml").write_text(_CONFIG, encoding="utf-8")
            (root / "schema.graphql").write_text(input_["schema"], encoding="utf-8")
            for filename, source in input_["files"].items():
                target = root / filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(_python_source(filename, source), encoding="utf-8")
            with patch.object(Path, "cwd", return_value=root):
                report = scan_project()

        desk = json.loads(json_report(report))
        upstream = reference["report"]
        self.assertEqual(desk["version"], upstream["version"])
        self.assertEqual(desk["warnings"], [])
        for key in ("operations", "fragments", "coverage", "operationsByKind"):
            self.assertEqual(desk["overview"][key], upstream["overview"][key])
        self.assertEqual(desk["overview"]["modules"], len(input_["files"]))
        self.assertEqual(
            _definition_facts(desk),
            _definition_facts(upstream),
        )
        self.assertEqual(set(desk["rules"]), set(upstream["rules"]))
        for rule in upstream["rules"]:
            with self.subTest(rule=rule):
                self.assertEqual(_rule_facts(desk, rule), _rule_facts(upstream, rule))
        desk_edges = _graph_edges(json.loads(json_report(report, graph=True)))
        upstream_edges = _graph_edges(reference["graph"])
        self.assertEqual(upstream_edges - desk_edges, set())
        self.assertEqual(
            desk_edges - upstream_edges,
            {
                ("imports", "module:app.py", "module:feature/__init__.py"),
                ("imports", "module:feature/bridge.py", "module:feature/__init__.py"),
                ("imports", "module:feature/queries.py", "module:shared/__init__.py"),
                ("onType", "fragment:Card", "schemaType:User"),
                ("onType", "fragment:Identity", "schemaType:User"),
                ("onType", "fragment:Orphan", "schemaType:User"),
            },
        )
