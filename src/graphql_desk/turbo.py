"""Opt-in reuse of a fully verified, unchanged generated type package."""

import hashlib
import json
import re
import sys
from dataclasses import asdict
from pathlib import Path

import graphql

from . import config_files
from .config import ProjectConfig
from .fragments import SchemaContext
from .source_graph import ModuleSnapshot

# Strictly recognize only our own complete v1 indexes before replacing a file.
_INDEX = re.compile(
    rb'\{"graphql-desk-turbo":1,"inputs":"[a-f0-9]{64}",'
    rb'"manifest":"[a-f0-9]{64}"\}\n'
)


def input_key(
    config: ProjectConfig,
    modules: tuple[ModuleSnapshot, ...],
    schemas: list[SchemaContext],
) -> str:
    """Bind all type inputs, including imported fragments and negative lookups."""
    digest = hashlib.sha256()

    def add(value: object) -> None:
        digest.update(json.dumps(value, default=str).encode())
        digest.update(b"\n")

    add((sys.version, graphql.__version__))
    # Development installs and release builds can have the same version.
    for path in sorted(Path(__file__).parent.glob("*.py")):
        add((path.name, hashlib.sha256(path.read_bytes()).hexdigest()))
    add(asdict(config))
    for module in modules:
        add(asdict(module))
    for context in schemas:
        # Standard introspection truncates deeply nested type references.
        add((context.schema_name, graphql.print_schema(context.schema)))
        add(graphql.introspection_from_schema(context.schema))
    return digest.hexdigest()


def index_text(key: str, manifest: str) -> str:
    # Never load executable Python or stub bytes from the cache file.
    return (
        json.dumps(
            {"graphql-desk-turbo": 1, "inputs": key, "manifest": manifest},
            separators=(",", ":"),
        )
        + "\n"
    )


def read_index(path: Path) -> config_files.ConfigSnapshot | None:
    if path.resolve() != path or path.is_symlink():
        raise ValueError("Cache path is redirected")
    if not path.exists():
        return None
    snapshot = config_files.capture_config(path)
    if not _INDEX.fullmatch(snapshot.data):
        raise ValueError("Cache file is not a GraphQL Desk index")
    return snapshot
