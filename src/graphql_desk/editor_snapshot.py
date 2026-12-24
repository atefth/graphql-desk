"""Read-only acquisition of a finite, caller-authorized editor snapshot."""

import hashlib
import json
import os
import re
import sys
from collections.abc import Callable, Iterable, Mapping, MutableMapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import astuple, dataclass, field, replace
from itertools import groupby
from pathlib import Path
from typing import TypeVar, cast

import tomlkit

from .config import ProjectConfig, SchemaOrigin
from .external_type_sources import (
    capture_external_type_sources,
    external_class_base_symbols,
    interpreter_type_roots,
)
from .project import (
    ProjectConfigDiagnosticError,
    effective_project,
    find_project,
    project_bindings,
    validate_project_ownership,
)
from .source import Span
from .source_graph import GraphDiagnostic, ModuleDependency, ModuleSnapshot
from .source_selection import SourceFile, select_project_sources
from .standalone import (
    MAX_DOCUMENT_BYTES,
    StandaloneDocumentTooLarge,
    read_standalone_document,
)

_Input = TypeVar("_Input")
_Result = TypeVar("_Result")

# Overlap independent Windows I/O without queuing a whole workspace.
_SOURCE_READ_WORKERS: int = 6 if sys.platform == "win32" else 1
_SOURCE_READ_BATCH = 64


def map_source_io(
    read: Callable[[_Input], _Result], items: tuple[_Input, ...]
) -> Iterable[_Result]:
    """Finish each bounded batch in input order before admitting the next."""
    workers = _SOURCE_READ_WORKERS
    if workers == 1 or len(items) < _SOURCE_READ_BATCH:
        return map(read, items)
    rows: list[_Result | None] = [None] * len(items)

    def fill(indices: range) -> tuple[int, Exception] | None:
        for index in indices:
            try:
                rows[index] = read(items[index])
            except Exception as error:
                return index, error
        return None

    with ThreadPoolExecutor(max_workers=workers) as pool:
        for start in range(0, len(items), _SOURCE_READ_BATCH):
            # One task per worker, with adjacent reads in different tasks.
            stop = min(start + _SOURCE_READ_BATCH, len(items))
            stripes = (
                range(first, stop, workers)
                for first in range(start, min(start + workers, stop))
            )
            failures = [f for f in pool.map(fill, stripes) if f is not None]
            if failures:
                raise min(failures, key=lambda failure: failure[0])[1]
    return cast(list[_Result], rows)


@dataclass(frozen=True)
class OpenBuffer:
    path: Path
    version: int
    text: str = field(repr=False)
    is_dirty: bool = False


@dataclass(frozen=True)
class _Observation:
    path: Path
    canonical: Path
    origin: str
    version: int | None
    digest: str | None
    managed_stub_path: str | None = field(default=None, repr=False, compare=False)
    pyright_stub_path: str | None = field(default=None, repr=False, compare=False)
    pyright_stub_path_present: bool = field(default=False, repr=False, compare=False)
    pyright_stub_neutral_digest: str | None = field(
        default=None, repr=False, compare=False
    )
    pyright_stub_absent_digest: str | None = field(
        default=None, repr=False, compare=False
    )


@dataclass(frozen=True)
class LocalSchemaPath:
    project: str
    schema_name: str
    path: Path
    canonical_path: Path


@dataclass(frozen=True)
class RemoteSchemaOrigin:
    project: str
    schema_name: str
    origin: SchemaOrigin = field(repr=False)
    config_token: str = field(repr=False)
    refresh_interval: float = 0


@dataclass(frozen=True)
class RemoteSchemaSnapshot:
    """Explicitly fetched facts; stale last-good text never enters analysis."""

    project: str
    schema_name: str
    config_token: str = field(repr=False)
    credential_token: str = field(repr=False)
    version: int
    token: str
    text: str = field(repr=False)
    stale: bool = False


@dataclass(frozen=True)
class ConfigurationDiagnostic:
    uri: str
    version: int | None
    message: str
    start: tuple[int, int]
    end: tuple[int, int]

    def as_json(self) -> dict[str, object]:
        return {
            "uri": self.uri,
            "version": self.version,
            "code": "graphql-desk.configuration",
            "message": self.message,
            "range": {
                "start": {"line": self.start[0], "character": self.start[1]},
                "end": {"line": self.end[0], "character": self.end[1]},
            },
        }


@dataclass(frozen=True)
class EditorPreparation:
    """Schema targets and redacted private origins; no source/schema contents."""

    local_schemas: tuple[LocalSchemaPath, ...]
    workspace: Path = field(repr=False)
    _candidates: tuple[Path, ...] = field(repr=False)
    _observations: tuple[_Observation, ...] = field(repr=False)
    _configs: tuple[tuple[str, str, str], ...] = field(repr=False)
    configuration_diagnostics: tuple[ConfigurationDiagnostic, ...] = ()
    remote_origins: tuple[RemoteSchemaOrigin, ...] = field(default=(), repr=False)
    project_preferences: tuple[tuple[str, tuple[str, ...]], ...] = ()
    local_documents: tuple[LocalSchemaPath, ...] = ()


@dataclass
class _CapturedProjects:
    workspace: Path
    paths: tuple[Path, ...]
    buffers: dict[Path, OpenBuffer]
    observations: dict[tuple[Path, str], _Observation]
    projects: tuple[tuple[ProjectConfig, tuple[SourceFile, ...]], ...]
    config_facts: tuple[tuple[str, str, str], ...]
    configuration_diagnostics: tuple[ConfigurationDiagnostic, ...]
    local_documents: tuple[LocalSchemaPath, ...]


@dataclass(frozen=True)
class StandaloneCapture:
    schema_name: str
    module: ModuleSnapshot
    diagnostic: GraphDiagnostic | None
    disk_digest: str
    live_digest: str


@dataclass(frozen=True)
class EditorSnapshot:
    """A request copy and private immutable freshness facts, not a publish permit."""

    unavailable_schemas: tuple[tuple[str, str], ...]
    workspace: Path = field(repr=False)
    generation: int = field(repr=False)
    _candidates: tuple[Path, ...] = field(repr=False)
    _request_json: str = field(repr=False)
    _observations: tuple[_Observation, ...] = field(repr=False)
    _configs: tuple[tuple[str, str, str], ...] = field(repr=False)
    _disk_modules: tuple[ModuleSnapshot, ...] = field(repr=False)
    _saved_modules: tuple[ModuleSnapshot, ...] = field(repr=False)
    _remote_schemas: tuple[RemoteSchemaSnapshot, ...] = field(default=(), repr=False)
    project_configs: tuple[ProjectConfig, ...] = field(default=(), repr=False)
    external_mapping_modules: tuple[ModuleSnapshot, ...] = field(default=(), repr=False)
    standalone_documents: tuple[StandaloneCapture, ...] = field(default=(), repr=False)

    @property
    def request(self) -> dict[str, object]:
        # A frozen dataclass alone would not freeze a nested caller-mutable dict.
        return cast(dict[str, object], json.loads(self._request_json))

    @property
    def disk_modules(self) -> tuple[ModuleSnapshot, ...]:
        """Disk-origin modules used to reuse unchanged analysis versions."""
        return self._disk_modules

    @property
    def saved_modules(self) -> tuple[ModuleSnapshot, ...]:
        """Backing-file source snapshots, independent of open-buffer overlays."""
        return self._saved_modules

    def config_observation(self, path: Path) -> _Observation | None:
        """Return one captured configuration file fact by exact path."""
        return next(
            (
                item
                for item in self._observations
                if item.path == path and item.origin == "config-disk"
            ),
            None,
        )

    def with_managed_config_observation(
        self, path: Path, digest: str, managed_stub_path: str
    ) -> "EditorSnapshot":
        """Normalize one owner-verified config edit for freshness comparison."""
        observations = tuple(
            replace(item, digest=digest, managed_stub_path=managed_stub_path)
            if item.path == path and item.origin == "config-disk"
            else item
            for item in self._observations
        )
        return replace(self, _observations=observations)

    def disk_source_matcher(
        self,
    ) -> Callable[[ModuleSnapshot, _Observation | None], ModuleSnapshot]:
        """Index this capture for exact disk-version reuse only."""
        old_modules = {
            (item.project, item.module, item.uri): item for item in self._disk_modules
        }
        old_observations = {
            item for item in self._observations if item.origin == "disk"
        }

        def match(
            module: ModuleSnapshot, observation: _Observation | None
        ) -> ModuleSnapshot:
            old = old_modules.get((module.project, module.module, module.uri))
            if (
                old is not None
                and observation in old_observations
                and replace(old, version=module.version) == module
            ):
                return old
            return module

        return match

    def reuse_disk_sources(self, previous: "EditorSnapshot") -> "EditorSnapshot":
        """Retain only exactly matching captured disk module versions."""
        _validate_previous(previous, self.workspace, self.generation)
        match = previous.disk_source_matcher()
        observations = {
            item.path.as_uri(): item
            for item in self._observations
            if item.origin == "disk"
        }
        retained = tuple(
            match(module, observations.get(module.uri)) for module in self._disk_modules
        )
        versions = {
            (item.project, item.module, item.uri): item.version for item in retained
        }
        request = self.request
        for item in cast(list[dict[str, object]], request["modules"]):
            key = (
                cast(str, item["project"]),
                cast(str, item["module"]),
                cast(str, item["uri"]),
            )
            if key in versions:
                item["version"] = versions[key]
        return replace(
            self,
            _request_json=json.dumps(request, ensure_ascii=True),
            _disk_modules=retained,
        )


def _path(path: Path) -> Path:
    try:
        return path.resolve()
    except (OSError, ValueError, RuntimeError):
        raise ValueError("Cannot resolve a snapshot path") from None


def _identity(path: Path) -> Path:
    return Path(os.path.normcase(str(_path(path))))


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read(path: Path) -> tuple[str, str]:
    try:
        data = path.read_bytes()
        return data.decode("utf-8-sig"), _digest(data)
    except (OSError, UnicodeError):
        raise ValueError("Cannot read a selected UTF-8 local file") from None


def _text_digest(text: str) -> str:
    return _digest(text.encode("utf-8", "surrogatepass"))


def _standalone_disk(
    path: Path,
) -> tuple[str, tuple[str, str] | None]:
    try:
        return read_standalone_document(path), None
    except StandaloneDocumentTooLarge as error:
        return "", ("document-too-large", str(error))
    except (OSError, RuntimeError, ValueError):
        return "", (
            "document-unavailable",
            "The configured GraphQL document could not be read.",
        )


def _owned_pyright_config_digest(
    path: Path, text: str, digest: str, managed_stub_path: str | None
) -> str:
    """Ignore only the exact active GraphQL Desk stubPath value in TOML."""
    if managed_stub_path is None or path.name != "pyproject.toml":
        return digest
    try:
        document = cast(MutableMapping[str, object], tomlkit.parse(text))
        tool = cast(MutableMapping[str, object], document.get("tool", {}))
        pyright = cast(MutableMapping[str, object], tool.get("pyright", {}))
        if pyright.get("stubPath") != managed_stub_path:
            return digest
    except (TypeError, ValueError, KeyError):
        return digest

    lines = text.splitlines(keepends=True)
    section_start = None
    section_end = len(lines)
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped == "[tool.pyright]":
            if section_start is not None:
                return digest
            section_start = index
        elif (
            section_start is not None
            and stripped.startswith("[")
            and stripped.endswith("]")
        ):
            section_end = index
            break
    if section_start is None:
        return digest
    assignment = re.compile(
        r"^(\s*stubPath\s*=\s*)(['\"])([^'\"]*)\2(\s*(?:#.*)?)(\r?\n?)$"
    )
    match_index = None
    match = None
    for index in range(section_start + 1, section_end):
        candidate = assignment.match(lines[index])
        if candidate:
            if match is not None:
                return digest
            match_index, match = index, candidate
    if match is None or match.group(3) != managed_stub_path:
        return digest
    assert match_index is not None
    lines[match_index] = (
        f"{match.group(1)}{match.group(2)}<graphql-desk-managed-stub-path>"
        f"{match.group(2)}{match.group(4)}{match.group(5)}"
    )
    # Preserve a UTF-8 BOM distinction even though the decoded text omits it.
    bom = path.is_file() and path.read_bytes().startswith(b"\xef\xbb\xbf")
    return _digest(bytes([bool(bom)]) + "".join(lines).encode("utf-8", "surrogatepass"))


def _pyright_stub_path(text: str) -> tuple[bool, str | None]:
    try:
        document = cast(MutableMapping[str, object], tomlkit.parse(text))
        tool = cast(MutableMapping[str, object], document.get("tool", {}))
        value = cast(MutableMapping[str, object], tool.get("pyright", {}))
        if "stubPath" not in value:
            return False, None
        path = value["stubPath"]
        return (True, path) if isinstance(path, str) else (False, None)
    except (TypeError, ValueError, KeyError):
        return False, None


def _pyright_stub_absent_digest(path: Path, text: str, digest: str) -> str | None:
    """Digest TOML as if only its root Pyright stubPath had not been added."""
    bom = path.is_file() and path.read_bytes().startswith(b"\xef\xbb\xbf")
    try:
        document = cast(MutableMapping[str, object], tomlkit.parse(text))
        tool = cast(MutableMapping[str, object], document.get("tool", {}))
        pyright = cast(MutableMapping[str, object], tool.get("pyright", {}))
        if "stubPath" not in pyright:
            return _digest(bytes([bool(bom)]) + text.encode("utf-8", "surrogatepass"))
        del pyright["stubPath"]
        if not pyright:
            del tool["pyright"]
        if not tool:
            del document["tool"]
        normalized_text = tomlkit.dumps(document)
        # Removing the newly-added final table leaves its section separator as
        # one extra terminal newline. The prior file never had that separator.
        if normalized_text.endswith("\n\n"):
            normalized_text = normalized_text[:-1]
        normalized = normalized_text.encode("utf-8", "surrogatepass")
    except (TypeError, ValueError, KeyError):
        return None
    return _digest(bytes([bool(bom)]) + normalized)


def _utf16_position(text: str, offset: int) -> tuple[int, int]:
    offset = min(max(offset, 0), len(text))
    line = 0
    start = 0
    for match in re.finditer(r"\r\n|\r|\n", text):
        if match.start() >= offset:
            break
        line += 1
        start = match.end()
    return line, len(text[start:offset].encode("utf-16-le")) // 2


def _check_version(value: object) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("Snapshot versions must be nonnegative integers")


def _validate_previous(
    previous: EditorSnapshot, workspace: Path, generation: int
) -> None:
    _check_version(previous.generation)
    if (
        _identity(previous.workspace) != _identity(workspace)
        or previous.generation > generation
    ):
        raise ValueError(
            "Previous snapshot requires the same workspace and no later generation"
        )


def _capture_projects(
    workspace: Path,
    candidates: tuple[Path, ...],
    buffers: tuple[OpenBuffer, ...],
    editor_fallback: Mapping[str, object] | None,
    managed_pyright_config_path: str | None = None,
    managed_pyright_stub_path: str | None = None,
    standalone_candidates: tuple[Path, ...] = (),
    standalone_excluded_roots: tuple[Path, ...] = (),
) -> _CapturedProjects:
    base = _path(workspace)
    if not base.is_dir():
        raise ValueError("Editor workspace must be a directory")
    if any(_path(root) != root for root in standalone_excluded_roots):
        raise ValueError("Standalone workspace boundaries changed during capture")

    def owns_standalone(path: Path) -> bool:
        return not any(path.is_relative_to(root) for root in standalone_excluded_roots)

    open_files: dict[Path, OpenBuffer] = {}
    for buffer in buffers:
        _check_version(buffer.version)
        key = _identity(base / buffer.path)
        existing = open_files.get(key)
        normalized = OpenBuffer(key, buffer.version, buffer.text, buffer.is_dirty)
        if existing is not None and existing != normalized:
            raise ValueError("Conflicting open buffers for one canonical file")
        open_files[key] = normalized
    paths = tuple(dict.fromkeys(base / candidate for candidate in candidates))
    resolved_paths = tuple(map_source_io(_path, paths))
    if any(not path.is_relative_to(base) for path in resolved_paths):
        raise ValueError("Editor source candidate escapes its workspace")
    directories = dict.fromkeys(path.parent for path in resolved_paths)
    standalone_paths: set[Path] = set()
    for path in standalone_candidates:
        if path.suffix.lower() != ".graphql" or not path.is_relative_to(workspace):
            continue
        resolved = _path(path)
        if (
            resolved.is_relative_to(base)
            and resolved.suffix.lower() == ".graphql"
            and owns_standalone(resolved)
        ):
            standalone_paths.add(resolved)
    observations: dict[tuple[Path, str], _Observation] = {}
    configs: dict[Path, ProjectConfig] = {}
    config_facts: dict[str, tuple[str, str, str]] = {}
    config_errors: dict[Path, ProjectConfigDiagnosticError] = {}

    config_texts: dict[Path, str | None] = {}

    def capture_config(path: Path) -> None:
        canonical = _identity(path)
        if not canonical.is_relative_to(_identity(base)):
            raise ValueError("Project configuration escapes its workspace")
        if canonical in config_texts:
            return
        if not path.is_file() and (path.exists() or path.is_symlink()):
            raise ValueError("Project configuration must be a file")
        buffer = open_files.get(canonical)
        if buffer is not None:
            text: str | None = buffer.text
            digest = _text_digest(buffer.text)
            origin = "config-buffer"
        elif path.is_file():
            text, digest = _read(path)
            origin = "config-disk"
        else:
            text = digest = None
            origin = "config-disk"
        config_texts[canonical] = text
        managed_config = (
            managed_pyright_config_path is not None
            and path == base / managed_pyright_config_path
        )
        captured_stub_present, captured_stub_path = (False, None)
        neutral_digest = None
        absent_digest = None
        if (
            text is not None
            and digest is not None
            and origin == "config-disk"
            and path.name == "pyproject.toml"
        ):
            captured_stub_present, captured_stub_path = _pyright_stub_path(text)
            if captured_stub_present and captured_stub_path is not None:
                neutral_digest = _owned_pyright_config_digest(
                    path, text, digest, captured_stub_path
                )
            absent_digest = _pyright_stub_absent_digest(path, text, digest)
        observation_digest = digest
        if (
            text is not None
            and digest is not None
            and origin == "config-disk"
            and managed_config
        ):
            observation_digest = _owned_pyright_config_digest(
                path, text, digest, managed_pyright_stub_path
            )
        observations[(path, "config")] = _Observation(
            path,
            canonical,
            origin,
            buffer.version if buffer else None,
            observation_digest,
            managed_pyright_stub_path if managed_config else None,
            captured_stub_path if captured_stub_present else None,
            captured_stub_present,
            neutral_digest,
            absent_digest,
        )

    # Open GraphQL paths locate configs without authorizing document reads.
    # Complete the closed capture before any discovery or ownership helper runs.
    discovery = dict.fromkeys(
        (*directories, *(path.parent for path in sorted(standalone_paths)), base)
    )
    for directory in discovery:
        current = _path(directory)
        while True:
            capture_config(current / "pyproject.toml")
            if current == base:
                break
            current = current.parent

    def recheck(pair: tuple[Path, Path]) -> None:
        path, resolved = pair
        if _path(path) != resolved:
            raise ValueError(
                "Editor source candidate changed during configuration capture"
            )

    tuple(map_source_io(recheck, tuple(zip(paths, resolved_paths, strict=True))))
    for directory in discovery:
        try:
            selected = effective_project(
                directory,
                workspace=base,
                editor_fallback=editor_fallback,
                config_texts=config_texts,
            )
        except ProjectConfigDiagnosticError as caught_error:
            config_errors.setdefault(_identity(caught_error.path), caught_error)
            continue
        if selected is None:
            continue
        config = selected.config
        if directory not in directories and not any(
            owns_standalone(path) and (directory == base or path in standalone_paths)
            for schema in config.schemas
            for path in schema.documents
        ):
            continue
        if config.source_scope != "project":
            raise ValueError("Editor acquisition cannot authorize explicit CLI scope")
        identity = _identity(config.path)
        if identity in configs and configs[identity] != config:
            raise ValueError("Conflicting project facts during acquisition")
        configs[identity] = config
        project_id = config.path.as_uri()
        # Full validated facts are hashed privately, including redacted repr fields.
        config_facts[project_id] = (
            project_id,
            selected.origin,
            _text_digest(repr(astuple(config))),
        )
    validate_project_ownership(configs.values())
    local_documents: list[LocalSchemaPath] = []
    for config in configs.values():
        for schema in config.schemas:
            for path in schema.documents:
                # Another registered workspace owns this executable input.
                if not owns_standalone(path):
                    continue
                # The config's resolved declaration is the only read authority.
                if _path(path) != path or not path.is_relative_to(config.root):
                    raise ValueError(
                        "Standalone document changed during configuration capture"
                    )
                directory = path.parent
                while True:
                    capture_config(directory / "pyproject.toml")
                    if directory == config.root:
                        break
                    directory = directory.parent
                try:
                    nearest = find_project(
                        path.parent,
                        workspace=config.root,
                        config_texts=config_texts,
                    )
                except ProjectConfigDiagnosticError as caught_error:
                    config_errors.setdefault(_identity(caught_error.path), caught_error)
                    continue
                if nearest is None or nearest.path == config.path:
                    local_documents.append(
                        LocalSchemaPath(
                            config.path.as_uri(), schema.name, path, _identity(path)
                        )
                    )
    captured_paths = {
        str(path): str(resolved)
        for path, resolved in zip(paths, resolved_paths, strict=True)
    }
    projects = tuple(
        (
            config,
            select_project_sources(
                config,
                paths,
                workspace=base,
                config_texts=config_texts,
                _captured_paths=captured_paths,
                _map_candidates=map_source_io,
            ),
        )
        for config in sorted(configs.values(), key=lambda item: str(item.path))
    )
    config_diagnostics: list[ConfigurationDiagnostic] = []
    for path, diagnostic_error in sorted(
        config_errors.items(), key=lambda item: str(item[0])
    ):
        text = config_texts.get(path)
        observation = next(
            (
                item
                for item in observations.values()
                if item.canonical == path and item.origin.startswith("config-")
            ),
            None,
        )
        if text is None or observation is None:
            continue
        start = min(max(diagnostic_error.start, 0), len(text))
        end = min(max(diagnostic_error.end, start), len(text))
        config_diagnostics.append(
            ConfigurationDiagnostic(
                observation.path.as_uri(),
                observation.version,
                diagnostic_error.message,
                _utf16_position(text, start),
                _utf16_position(text, end),
            )
        )
    return _CapturedProjects(
        base,
        paths,
        open_files,
        observations,
        projects,
        tuple(sorted(config_facts.values())),
        tuple(config_diagnostics),
        tuple(local_documents),
    )


def _check_observations(observations: Iterable[_Observation]) -> None:
    facts = tuple(observations)
    saved_disk = {
        (fact.path, fact.canonical, fact.digest)
        for fact in facts
        if fact.origin == "saved-disk"
    }

    def check(observation: _Observation) -> None:
        if _identity(observation.path) != observation.canonical:
            raise ValueError("Inputs changed during snapshot acquisition")
        if observation.origin == "config-disk":
            if observation.path.is_file():
                text, digest = _read(observation.path)
                digest = _owned_pyright_config_digest(
                    observation.path, text, digest, observation.managed_stub_path
                )
            else:
                digest = None
            if digest != observation.digest:
                raise ValueError("Inputs changed during snapshot acquisition")
        elif observation.origin == "saved-disk":
            if not observation.path.is_file():
                raise ValueError("Inputs changed during snapshot acquisition")
            if _read(observation.path)[1] != observation.digest:
                raise ValueError("Inputs changed during snapshot acquisition")
        elif observation.origin == "saved-missing":
            if observation.path.exists() or observation.path.is_symlink():
                raise ValueError("Inputs changed during snapshot acquisition")
        elif observation.origin == "standalone-disk":
            text, failure = _standalone_disk(observation.path)
            if (failure[0] if failure else _text_digest(text)) != observation.digest:
                raise ValueError("Inputs changed during snapshot acquisition")
        elif (
            observation.origin == "disk"
            and _read(observation.path)[1] != observation.digest
        ):
            raise ValueError("Inputs changed during snapshot acquisition")

    # The matching saved view already rechecks identity, file kind and bytes.
    checks = (
        fact
        for fact in facts
        if fact.origin != "disk"
        or (fact.path, fact.canonical, fact.digest) not in saved_disk
    )
    for saved, group in groupby(checks, key=lambda fact: fact.origin == "saved-disk"):
        if saved:
            tuple(map_source_io(check, tuple(group)))
        else:
            for fact in group:
                check(fact)


def _preparation(captured: _CapturedProjects) -> EditorPreparation:
    observations = tuple(
        sorted(
            captured.observations.values(),
            key=lambda item: (str(item.path), item.origin),
        )
    )
    return EditorPreparation(
        tuple(
            LocalSchemaPath(
                config.path.as_uri(),
                schema.name,
                schema.origin.local_path,
                _identity(schema.origin.local_path),
            )
            for config, _ in captured.projects
            for schema in config.schemas
            if schema.origin.local_path is not None
        ),
        captured.workspace,
        tuple(sorted(set(captured.paths), key=str)),
        observations,
        captured.config_facts,
        captured.configuration_diagnostics,
        tuple(
            RemoteSchemaOrigin(
                config.path.as_uri(),
                schema.name,
                schema.origin,
                _text_digest(
                    repr(
                        (
                            astuple(config),
                            tuple(
                                item
                                for item in observations
                                if item.canonical == _identity(config.path)
                            ),
                        )
                    )
                ),
                config.schema_refresh_interval,
            )
            for config, _ in captured.projects
            for schema in config.schemas
            if schema.origin.url is not None
        ),
        tuple(
            (config.path.as_uri(), tuple(dict.fromkeys(config.client_directives)))
            for config, _ in captured.projects
        ),
        captured.local_documents,
    )


def prepare_editor_snapshot(
    *,
    workspace: Path,
    candidates: tuple[Path, ...],
    buffers: tuple[OpenBuffer, ...] = (),
    editor_fallback: Mapping[str, object] | None = None,
    managed_pyright_config_path: str | None = None,
    managed_pyright_stub_path: str | None = None,
    standalone_candidates: tuple[Path, ...] = (),
    standalone_excluded_roots: tuple[Path, ...] = (),
) -> EditorPreparation:
    """List configured local schema paths before reading source/schema contents.

    The trusted caller supplies finite source candidates and captured config
    buffers. Paths are the shared parser's resolved paths, not original TOML
    spellings. Missing files and unsupported suffixes remain in the manifest so
    the caller can capture open buffers before full acquisition. This does not
    prove complete enumeration, trust, freshness or schema validity.
    """
    captured = _capture_projects(
        workspace,
        candidates,
        buffers,
        editor_fallback,
        managed_pyright_config_path,
        managed_pyright_stub_path,
        standalone_candidates,
        standalone_excluded_roots,
    )
    _check_observations(captured.observations.values())
    return _preparation(captured)


def acquire_editor_snapshot(
    *,
    workspace: Path,
    candidates: tuple[Path, ...],
    buffers: tuple[OpenBuffer, ...] = (),
    generation: int,
    editor_fallback: Mapping[str, object] | None = None,
    previous: EditorSnapshot | None = None,
    preparation: EditorPreparation | None = None,
    remote_schemas: tuple[RemoteSchemaSnapshot, ...] = (),
    managed_pyright_config_path: str | None = None,
    managed_pyright_stub_path: str | None = None,
    standalone_candidates: tuple[Path, ...] = (),
    standalone_excluded_roots: tuple[Path, ...] = (),
) -> EditorSnapshot:
    """Acquire exact analyzer facts without processes, imports, writes or fetching.

    The trusted caller must authorize these finite local candidates and supply a
    new monotonic generation for every acquisition. No directory enumeration or
    complete-project discovery is implied. An optional previous snapshot retains
    exact unchanged disk-source versions; it grants no publication permission.
    Local schema paths explicitly selected by config may be outside the workspace;
    Python source candidates may not.
    Open source/schema/config buffers override disk, including new configs. One
    closed config-text capture governs discovery and source ownership throughout.
    A supplied preparation must match that capture before source/schema reads.
    Before publishing, recheck newly captured buffers/candidates/fallback and the
    caller's latest-job guard. Source/schema reads remain best effort, not atomic.
    Remote schemas must be explicitly supplied from the same captured config;
    callers own credential revision and refresh/cancellation. Stale last-good
    records remain unavailable and never provide trusted analyzer contexts.
    """
    _check_version(generation)
    captured = _capture_projects(
        workspace,
        candidates,
        buffers,
        editor_fallback,
        managed_pyright_config_path,
        managed_pyright_stub_path,
        standalone_candidates,
        standalone_excluded_roots,
    )
    base, paths = captured.workspace, captured.paths
    if previous is not None:
        _validate_previous(previous, base, generation)
    if preparation is not None and preparation != _preparation(captured):
        raise ValueError("Prepared editor configuration changed before acquisition")
    remote = {(item.project, item.schema_name): item for item in remote_schemas}
    origins = {
        (item.project, item.schema_name): item
        for item in _preparation(captured).remote_origins
    }
    if len(remote) != len(remote_schemas):
        raise ValueError("Duplicate remote schema snapshot")
    remote_schemas = tuple(remote[key] for key in sorted(remote))
    for key, item in remote.items():
        _check_version(item.version)
        if (
            key not in origins
            or item.config_token != origins[key].config_token
            or not item.credential_token
            or not re.fullmatch(r"[A-Za-z0-9_-]+", item.token)
            or not item.text
        ):
            raise ValueError("Remote schema capture differs from configuration")
    open_files = captured.buffers
    observations = captured.observations
    match_disk = previous.disk_source_matcher() if previous is not None else None
    disk_modules: list[ModuleSnapshot] = []
    saved_modules: list[ModuleSnapshot] = []
    modules: list[dict[str, object]] = []
    bindings: list[dict[str, object]] = []
    schemas: list[dict[str, object]] = []
    unavailable: list[tuple[str, str]] = []
    external_mapping_modules: list[ModuleSnapshot] = []
    standalone_documents: list[StandaloneCapture] = []

    def contents(path: Path) -> tuple[str, int, _Observation]:
        key = _identity(path)
        # Callers pass selected, resolved paths. A new target was never selected.
        if key != Path(os.path.normcase(str(path))):
            raise ValueError("Inputs changed during snapshot acquisition")
        buffer = open_files.get(key)
        if buffer is not None:
            observation = _Observation(
                path, key, "buffer", buffer.version, _text_digest(buffer.text)
            )
            return buffer.text, buffer.version, observation
        text, digest = _read(path)
        observation = _Observation(path, key, "disk", None, digest)
        return text, generation, observation

    for config, selected_files in captured.projects:
        project_id = config.path.as_uri()
        project_type_sources: list[ModuleSnapshot] = []
        mapping_symbols = tuple(
            sorted(
                {
                    symbol
                    for schema in config.schemas
                    for mapping in schema.scalars
                    for symbol in (mapping.input, mapping.output)
                }
                | {symbol for schema in config.schemas for _, symbol in schema.enums}
            )
        )
        facts = project_bindings(config, project_id=project_id)
        bindings.append(
            {
                "project": facts.project,
                "schemas": list(facts.schemas),
                "default_schema": facts.default_schema,
                "factories": [
                    {
                        "module": f.module,
                        "export": f.export,
                        "schema_name": f.schema_name,
                        "fragment_composition": f.fragment_composition,
                    }
                    for f in facts.factories
                ],
                "type_mappings": [
                    {
                        "schema_name": schema.name,
                        "scalars": [
                            {
                                "name": item.name,
                                "input": item.input,
                                "output": item.output,
                            }
                            for item in schema.scalars
                        ],
                        "enums": [
                            {"name": name, "type": symbol}
                            for name, symbol in schema.enums
                        ],
                    }
                    for schema in config.schemas
                ],
            }
        )
        for source, (text, version, observation) in zip(
            selected_files,
            map_source_io(contents, tuple(source.path for source in selected_files)),
            strict=True,
        ):
            observations[(source.path, "text")] = observation
            saved_key = (source.path, "saved-source")
            saved_path = observation.canonical
            if observation.origin == "buffer":
                if _identity(source.path) != saved_path:
                    raise ValueError("Inputs changed during snapshot acquisition")
                if not saved_path.is_relative_to(_identity(base)):
                    raise ValueError("Saved source escapes its workspace")
                saved_text, saved_digest = (
                    _read(saved_path) if saved_path.is_file() else (None, None)
                )
            else:
                saved_text, saved_digest = text, observation.digest
            observations[saved_key] = _Observation(
                source.path,
                saved_path,
                "saved-disk" if saved_text is not None else "saved-missing",
                None,
                saved_digest,
            )
            uri = source.path.as_uri()
            if saved_text is not None:
                saved_modules.append(
                    ModuleSnapshot(
                        project_id,
                        source.module,
                        uri,
                        generation,
                        saved_text,
                        source.is_package,
                    )
                )
            module_fact = ModuleSnapshot(
                project_id,
                source.module,
                uri,
                version,
                text,
                source.is_package,
            )
            project_type_sources.append(module_fact)
            if observation.origin == "disk":
                # Retain exact versions before freezing the request to JSON.
                if match_disk is not None:
                    module_fact = match_disk(module_fact, observation)
                disk_modules.append(module_fact)
            modules.append(
                {
                    "project": project_id,
                    "module": source.module,
                    "uri": uri,
                    "version": module_fact.version,
                    "source": text,
                    "is_package": source.is_package,
                }
            )
        if mapping_symbols:
            shadow_roots = (base, config.root, *config.source_roots)
            try:
                roots = interpreter_type_roots(
                    sys.path,
                    excluded_roots=(base, config.root, *config.source_roots),
                )
                external_mapping_modules.extend(
                    capture_external_type_sources(
                        mapping_symbols,
                        search_roots=roots,
                        project_id=project_id + "#interpreter",
                        shadow_roots=shadow_roots,
                    )
                )
            except (OSError, RuntimeError, ValueError):
                # Missing, ambiguous, or oversized external packages stay unverified.
                roots = ()
            base_symbols = external_class_base_symbols(tuple(project_type_sources))
            if base_symbols and roots:
                try:
                    external_bases = capture_external_type_sources(
                        base_symbols,
                        search_roots=roots,
                        project_id=project_id + "#interpreter",
                        shadow_roots=shadow_roots,
                    )
                except (OSError, RuntimeError, ValueError):
                    # An oversized unrelated base graph must not erase mapping facts.
                    pass
                else:
                    captured_external_names = {
                        item.module
                        for item in external_mapping_modules
                        if item.project == project_id + "#interpreter"
                    }
                    external_mapping_modules.extend(
                        item
                        for item in external_bases
                        if item.module not in captured_external_names
                    )
        for schema in config.schemas:
            if schema.origin.local_path is None:
                supplied = remote.get((project_id, schema.name))
                if supplied is None or supplied.stale:
                    unavailable.append((project_id, schema.name))
                    continue
                schemas.append(
                    {
                        "project": project_id,
                        "schema_name": schema.name,
                        "uri": f"untitled:/graphql-desk/remote/{supplied.token}",
                        "version": supplied.version,
                        "token": supplied.token,
                        "format": "introspection",
                        "text": supplied.text,
                    }
                )
                continue
            schema_path = schema.origin.local_path
            suffix = schema_path.suffix.lower()
            if suffix not in {".graphql", ".gql", ".sdl", ".json"}:
                raise ValueError("Unsupported local schema format")
            text, version, observations[(schema_path, "text")] = contents(schema_path)
            format_ = "introspection" if suffix == ".json" else "sdl"
            schema_uri = schema_path.as_uri()
            # Use local typing inputs only. Full configuration facts stay private.
            token = _text_digest(
                repr(
                    (
                        project_id,
                        schema.name,
                        schema_uri,
                        format_,
                        _text_digest(text),
                        schema.scalars,
                        schema.enums,
                        schema.disable_masking,
                        config.client_directives,
                    )
                )
            )
            schemas.append(
                {
                    "project": project_id,
                    "schema_name": schema.name,
                    "uri": schema_uri,
                    "version": version,
                    "token": token,
                    "format": format_,
                    "text": text,
                }
            )
    project_roots = {
        config.path.as_uri(): config.root for config, _ in captured.projects
    }
    for document in captured.local_documents:
        path, canonical_path = document.path, document.canonical_path
        buffer = open_files.get(canonical_path)
        text, failure = _standalone_disk(path)
        disk_digest = failure[0] if failure else _text_digest(text)
        live_digest = disk_digest
        observations[(path, "standalone-disk")] = _Observation(
            path,
            canonical_path,
            "standalone-disk",
            None,
            disk_digest,
        )
        version = generation
        if buffer is not None:
            text = buffer.text
            failure = (
                ("document-too-large", "The configured GraphQL document exceeds 8 MiB.")
                if len(text) > MAX_DOCUMENT_BYTES
                or len(text.encode("utf-8", "surrogatepass")) > MAX_DOCUMENT_BYTES
                else None
            )
            version = buffer.version
            live_digest = failure[0] if failure else _text_digest(text)
            observations[(path, "standalone-buffer")] = _Observation(
                path,
                canonical_path,
                "standalone-buffer",
                version,
                live_digest,
            )
        relative = path.relative_to(project_roots[document.project]).as_posix()
        module = ModuleSnapshot(
            document.project,
            f"graphql:{relative}",
            path.as_uri(),
            version,
            "" if failure else text,
            source_format="graphql",
        )
        diagnostic = (
            GraphDiagnostic(
                ModuleDependency(
                    module.project, module.module, module.uri, module.version
                ),
                *failure,
                Span(0, 0),
            )
            if failure
            else None
        )
        standalone_documents.append(
            StandaloneCapture(
                document.schema_name, module, diagnostic, disk_digest, live_digest
            )
        )
    # Helpers consumed one captured config map; remaining reads are best effort.
    # Mandatory full reacquisition and the latest-job guard still govern publish.
    _check_observations(observations.values())
    request = {
        "request_id": str(generation),
        "modules": modules,
        "bindings": bindings,
        "schemas": schemas,
    }
    snapshot = EditorSnapshot(
        tuple(unavailable),
        base,
        generation,
        tuple(sorted(set(map_source_io(_path, paths)), key=str)),
        json.dumps(request, ensure_ascii=True),
        tuple(
            sorted(
                observations.values(), key=lambda item: (str(item.path), item.origin)
            )
        ),
        captured.config_facts,
        tuple(disk_modules),
        tuple(saved_modules),
        remote_schemas,
        tuple(config for config, _ in captured.projects),
        tuple(external_mapping_modules),
        tuple(standalone_documents),
    )
    if previous is not None:
        _validate_previous(previous, base, generation)
    return snapshot


def is_editor_snapshot_current(
    snapshot: EditorSnapshot,
    *,
    candidates: tuple[Path, ...],
    buffers: tuple[OpenBuffer, ...] = (),
    editor_fallback: Mapping[str, object] | None = None,
    remote_schemas: tuple[RemoteSchemaSnapshot, ...] = (),
    managed_pyright_config_path: str | None = None,
    managed_pyright_stub_path: str | None = None,
    managed_pyright_previous_stub_path: str | None = None,
    managed_pyright_previous_stub_path_present: bool = False,
    managed_pyright_previous_stub_path_known: bool = False,
    standalone_candidates: tuple[Path, ...] = (),
    standalone_excluded_roots: tuple[Path, ...] = (),
) -> bool:
    """Reobserve finite inputs; a true result still needs the latest-job guard."""
    try:
        observed = acquire_editor_snapshot(
            workspace=snapshot.workspace,
            candidates=candidates,
            buffers=buffers,
            generation=snapshot.generation,
            editor_fallback=editor_fallback,
            previous=snapshot,
            remote_schemas=remote_schemas,
            managed_pyright_config_path=managed_pyright_config_path,
            managed_pyright_stub_path=managed_pyright_stub_path,
            standalone_candidates=standalone_candidates,
            standalone_excluded_roots=standalone_excluded_roots,
        )
    except (OSError, ValueError, RuntimeError):
        return False
    if (
        managed_pyright_config_path == "pyproject.toml"
        and managed_pyright_stub_path is not None
        and managed_pyright_previous_stub_path_known
    ):
        config_path = snapshot.workspace / managed_pyright_config_path
        previous = snapshot.config_observation(config_path)
        current = observed.config_observation(config_path)
        if (
            previous is not None
            and current is not None
            and current.digest is not None
            and current.pyright_stub_path_present
            and current.pyright_stub_path == managed_pyright_stub_path
            and previous.pyright_stub_path_present
            == managed_pyright_previous_stub_path_present
            and (
                previous.pyright_stub_path == managed_pyright_previous_stub_path
                if managed_pyright_previous_stub_path_present
                else managed_pyright_previous_stub_path is None
                and previous.pyright_stub_path is None
            )
            and (
                previous.pyright_stub_neutral_digest
                == current.pyright_stub_neutral_digest
                if managed_pyright_previous_stub_path_present
                else previous.pyright_stub_absent_digest
                == current.pyright_stub_absent_digest
            )
        ):
            snapshot = snapshot.with_managed_config_observation(
                config_path, current.digest, managed_pyright_stub_path
            )
    return observed == snapshot
