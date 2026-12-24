"""Run the installed extension with one isolated editor profile and checked wheel."""

import json
import os
import platform
import re
import select
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import threading
from collections.abc import Generator
from contextlib import contextmanager, nullcontext
from pathlib import Path

from scripts.check_distributions import check_repository_path

SOURCE = (
    "from graphql_desk import gql\n"
    'bad = gql("query PackageDiagnostic { desk { noSuchDeskField } }")\n'
    'partial = gql("query PackageCompletion { desk { deskLa } }")\n'
)
SCHEMA = "type Desk { deskLabel: String! }\ntype Query { desk: Desk! }\n"
CONFIG = (
    '[tool.graphql-desk]\nschema="schema.graphql"\n'
    'schema_output="graphql_desk_generated/default.pyi"\n'
)
PYLANCE_TOOLS = {
    "ms-python.python": "2026.10.0",
    "ms-python.vscode-pylance": "2026.4.1",
    "ms-python.debugpy": "2026.6.0",
    "ms-python.vscode-python-envs": "1.40.0",
}
PYLANCE_SOURCE = (
    "from graphql_desk import TypedDocument\n"
    "from graphql_desk_generated.default import graphql\n"
    "from typing import TypeVar\n"
    "R = TypeVar('R')\nV = TypeVar('V')\n\n"
    "def execute(document: TypedDocument[R, V], variables: V) -> R: ...\n\n"
    "doc = graphql('query Pick($limit: Int!) { selected count(limit: $limit) }')\n"
    "result = execute(doc, {'limit': 1})\n"
    "selected = result['selected']\n"
    "needs_str: str = selected\n"
    "wrong = execute(doc, {'limit': 'bad'})\n"
)


def checked_pylance_sources(
    repository: Path, cache: Path
) -> list[tuple[str, str, Path]]:
    machine = platform.machine().lower()
    if sys.platform in {"win32", "linux"} and machine in {"amd64", "x86_64"}:
        platform_suffix = f"{sys.platform}-x64"
    elif sys.platform == "darwin" and machine in {"arm64", "aarch64"}:
        platform_suffix = "darwin-arm64"
    else:
        raise ValueError(
            "Use Windows x64, Linux x64, or macOS Arm64 for this Pylance check"
        )
    check_repository_path(repository, cache)
    published = cache / "extensions"
    if os.path.lexists(published):
        check_repository_path(repository, published)
        cache = published
    sources: list[tuple[str, str, Path]] = []
    for name, version in PYLANCE_TOOLS.items():
        universal = name == "ms-python.vscode-pylance"
        suffix = "" if universal else f"-{platform_suffix}"
        source = cache / f"{name}-{version}{suffix}"
        manifest_path = source / "package.json"
        check_repository_path(cache, manifest_path)
        manifest = json.loads(manifest_path.read_bytes())
        target_platform = manifest.get("__metadata", {}).get("targetPlatform")
        valid_platforms: tuple[str | None, ...]
        if universal:
            valid_platforms = (None, "undefined", "universal")
        elif platform_suffix == "win32-x64":
            # Existing manually extracted Windows caches may lack CLI metadata.
            valid_platforms = (None, platform_suffix)
        else:
            valid_platforms = (platform_suffix,)
        if (
            f"{manifest['publisher']}.{manifest['name']}" != name
            or manifest["version"] != version
            or target_platform not in valid_platforms
            or not set(
                manifest.get("extensionPack", [])
                + manifest.get("extensionDependencies", [])
            )
            <= PYLANCE_TOOLS.keys()
        ):
            raise ValueError(
                f"Provision the exact pinned Pylance tool: {name}@{version}"
            )
        for parent, directories, files in os.walk(source, followlinks=False):
            for child in directories + files:
                check_repository_path(source, Path(parent) / child)
        sources.append((name, version, source))
    return sources


def prepare_pylance_tools(
    repository: Path, cache: Path, task: Path
) -> dict[str, dict[str, str]]:
    """Copy the explicit tool pins into a fresh profile, never into the VSIX."""
    sources = checked_pylance_sources(repository, cache)
    result: dict[str, dict[str, str]] = {}
    for name, version, source in sources:
        target = task / "extensions" / source.name
        check_repository_path(task, target)
        shutil.copytree(source, target)
        result[name] = {"version": version, "directory": str(target)}
    return result


def _check_ipc_paths(profile: Path, temporary: Path) -> None:
    if sys.platform not in ("darwin", "linux"):
        return
    # Pinned VS Code 1.141/1.142 shorten only the random part of their socket.
    limit = 103 if sys.platform == "darwin" else 107
    static = [profile / "1.14-xxxxxx.sock"]
    if sys.platform == "linux":
        static.append(temporary / "vscode-00000000-1.14-xxxxxx.sock")
    random = temporary / "vscode-ipc-.sock"
    base_units = len(str(random).encode("utf-16-le")) // 2
    suffix_length = min(36, limit - 1 - base_units)
    if (
        suffix_length < 8
        or len(os.fsencode(random)) + suffix_length >= limit
        or any(len(os.fsencode(path)) >= limit for path in static)
    ):
        raise ValueError("VS Code IPC path is too long; use a shorter checkout path")


def activation_environment(task: Path, env: dict[str, str]) -> dict[str, str]:
    temporary = task / "tmp"
    _check_ipc_paths(task / "profile", temporary)
    temporary.mkdir(parents=True, mode=0o700)
    for name in ("home", "appdata", "localappdata", "cache", "config", "data"):
        (task / name).mkdir()
    result = {
        **{
            key: value
            for key, value in env.items()
            if not key.upper().startswith(("VSCODE_", "ELECTRON_"))
        },
        "HOME": str(task / "home"),
        "USERPROFILE": str(task / "home"),
        "APPDATA": str(task / "appdata"),
        "LOCALAPPDATA": str(task / "localappdata"),
        "XDG_CACHE_HOME": str(task / "cache"),
        "XDG_CONFIG_HOME": str(task / "config"),
        "XDG_DATA_HOME": str(task / "data"),
        "TEMP": str(temporary),
        "TMP": str(temporary),
        "TMPDIR": str(temporary),
    }
    if sys.platform == "linux":
        result["XDG_RUNTIME_DIR"] = str(temporary)
    if sys.platform == "win32":
        result["HOMEDRIVE"] = task.drive
        result["HOMEPATH"] = str(task / "home")[len(task.drive) :]
    return result


def _workspace_contents(root: Path) -> dict[Path, bytes | None]:
    entries: dict[Path, bytes | None] = {}
    for directory, folders, files in os.walk(root, followlinks=False):
        for name in folders + files:
            path = Path(directory) / name
            check_repository_path(root, path)
            entries[path.relative_to(root)] = (
                None if name in folders else path.read_bytes()
            )
    return entries


def isolated_storage_arguments(task: Path) -> list[str]:
    return [
        f"--shared-data-dir={task / 'shared'}",
        f"--extensions-download-dir={task / 'extension-downloads'}",
        f"--agent-plugins-dir={task / 'agent-plugins'}",
        f"--agents-user-data-dir={task / 'agent-data'}",
        f"--agents-extensions-dir={task / 'agent-extensions'}",
        f"--crash-reporter-directory={task / 'crash'}",
    ]


def launch_editor_host(
    desktop: Path,
    flags: list[str],
    task: Path,
    env: dict[str, str],
    *,
    timeout: int = 90,
) -> tuple[int, str]:
    creation_flags = 0
    if sys.platform == "win32":
        creation_flags = subprocess.CREATE_NO_WINDOW
    with (task / "host.log").open("xb") as log:
        process = subprocess.Popen(
            (str(desktop), *flags),
            cwd=task,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=sys.platform != "win32",
            creationflags=creation_flags,
        )
        try:
            status = process.wait(timeout=timeout)
        except BaseException:
            if process.poll() is None:
                if sys.platform == "win32":
                    taskkill = Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"
                    subprocess.run(
                        (str(taskkill), "/T", "/F", "/PID", str(process.pid)),
                        check=False,
                        timeout=10,
                        creationflags=creation_flags,
                    )
                else:
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=15)
            raise
    return status, (task / "host.log").read_text(encoding="utf-8", errors="replace")


@contextmanager
def restricted_schema_probe(workspace: Path) -> Generator[str, None, None]:
    """Observe a configured loopback origin and a workspace scalar import."""
    contact = threading.Event()

    class ObserveConnection(socketserver.BaseRequestHandler):
        def handle(self) -> None:
            contact.set()

    host = "127.0.0.1"
    with socketserver.TCPServer((host, 0), ObserveConnection) as server:
        port = server.server_address[1]
        monitor = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}
        )
        monitor.start()
        try:
            try:
                with socket.create_connection((host, port), timeout=3):
                    if not contact.wait(3):
                        raise ValueError("Restricted schema monitor missed its control")
                control = "reachable"
            except PermissionError:
                # The hosted outbound policies may deny even the loopback control.
                if sys.platform not in {"darwin", "win32"}:
                    raise
                control = "loopback denied by OS"
            contact.clear()
            (workspace / "pyproject.toml").write_text(
                f'[tool.graphql-desk]\nschema="http://{host}:{port}/graphql"\n'
                'schema_output="graphql_desk_generated/default.pyi"\n'
                'scalars={String="desk_fixture_scalar.DeskText"}\n',
                encoding="utf-8",
            )
            (workspace / "desk_fixture_scalar.py").write_text(
                "from pathlib import Path\n"
                'Path(__file__).with_name("desk-scalar-imported").write_bytes(b"imported")\n'
                "DeskText = str\n",
                encoding="utf-8",
            )
            (workspace / "main.py").write_text(
                "from desk_fixture_scalar import DeskText\n" + SOURCE,
                encoding="utf-8",
            )
            yield control
        finally:
            server.shutdown()
            monitor.join()
        if contact.is_set() or select.select([server], [], [], 0)[0]:
            raise ValueError("Restricted editor contacted its configured schema origin")
    if (workspace / "desk-scalar-imported").exists():
        raise ValueError("Restricted editor imported a workspace scalar module")


def check_activation(
    repository: Path,
    desktop: Path,
    python: Path,
    task: Path,
    env: dict[str, str],
    version: str,
    *,
    trusted: bool,
    pylance_tools: dict[str, dict[str, str]] | None = None,
) -> None:
    if pylance_tools and not trusted:
        raise ValueError("Installed Pylance requires its separate trusted profile")
    workspace = task / "workspace"
    (workspace / ".vscode").mkdir(parents=True)
    (workspace / "main.py").write_bytes(
        (PYLANCE_SOURCE if pylance_tools else SOURCE).encode()
    )
    (workspace / "schema.graphql").write_bytes(
        (
            "type Query { selected: String! count(limit: Int!): Int! }\n"
            if pylance_tools
            else SCHEMA
        ).encode()
    )
    (workspace / "pyproject.toml").write_bytes(CONFIG.encode())
    settings: dict[str, object] = {
        "graphqlDesk.pythonPath": str(python),
        "files.autoSave": "off",
    }
    if pylance_tools:
        (workspace / "custom-stubs").mkdir()
        (workspace / "custom-stubs/neighbor.txt").write_bytes(b"preserve\n")
        (workspace / "pyrightconfig.json").write_bytes(
            json.dumps(
                {
                    "stubPath": "custom-stubs",
                    "typeCheckingMode": "strict",
                    "include": ["main.py"],
                },
                indent=2,
            ).encode()
        )
        settings.update(
            {
                "graphqlDesk.managedPyright": False,
                "python.defaultInterpreterPath": str(python),
                "python.analysis.stubPath": "custom-stubs",
                "python.analysis.typeCheckingMode": "strict",
                "python.analysis.aiHoverSummaries": False,
                "python.experiments.enabled": False,
            }
        )
    (workspace / ".vscode/settings.json").write_bytes(
        json.dumps(settings, indent=2 if pylance_tools else None).encode()
    )
    profile = task / "profile"
    settings_path = profile / "User/settings.json"
    settings = json.loads(settings_path.read_bytes())
    settings.update(
        {
            "git.enabled": False,
            "security.workspace.trust.enabled": True,
            "security.workspace.trust.startupPrompt": "never",
            "security.workspace.trust.banner": "never",
            "window.restoreWindows": "none",
            "workbench.startupEditor": "none",
        }
    )
    settings_path.write_bytes(json.dumps(settings).encode())

    extensions = task / "extensions"
    (product_manifest,) = extensions.glob(
        "graphql-desk.graphql-desk-editor-*/package.json"
    )
    check_repository_path(task, product_manifest)
    product = json.loads(product_manifest.read_bytes())
    probe = task / "probe"
    probe.mkdir()
    (probe / "package.json").write_bytes(
        json.dumps(
            {
                "name": "installed-artifacts-observer",
                "publisher": "graphql-desk-tests",
                "version": "0.0.0",
                "engines": {"vscode": "^1.141.0"},
            }
        ).encode()
    )
    check = probe / (
        "installedPylance.host.cjs" if pylance_tools else "installedArtifacts.host.cjs"
    )
    source_path = repository / "editor/test" / check.name
    check_repository_path(repository, source_path)
    check.write_bytes(source_path.read_bytes())
    (probe / "expectations.json").write_bytes(
        json.dumps(
            {
                "task": str(task),
                "workspace": str(workspace),
                "python": str(python),
                "productId": f"{product['publisher']}.{product['name']}",
                "productVersion": product["version"],
                "product": str(product_manifest.parent),
                "tmp": env["TEMP"],
                "trusted": trusted,
                "vscode": version,
                "pylanceTools": pylance_tools,
            }
        ).encode()
    )
    # test-electron disables workspace trust. Preserve it in the restricted case.
    flags = [
        str(workspace),
        f"--user-data-dir={profile}",
        f"--extensions-dir={extensions}",
        *isolated_storage_arguments(task),
        f"--extensionDevelopmentPath={probe}",
        f"--extensionTestsPath={check}",
        "--disable-updates",
        "--disable-telemetry",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--no-cached-data",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-extension=github.copilot-chat",
        "--disable-extension=github.copilot",
        "--disable-extension=vscode.github-authentication",
    ]
    if trusted:
        flags.append("--disable-workspace-trust")
    probe_context = nullcontext(None) if trusted else restricted_schema_probe(workspace)
    with probe_context as loopback_control:
        before = _workspace_contents(workspace)
        status, log = launch_editor_host(desktop, flags, task, env)
    evidence_file = task / "host-evidence.json"
    evidence: dict[str, object] = (
        json.loads(evidence_file.read_bytes()) if evidence_file.is_file() else {}
    )
    if status or evidence.get("passed") is not True:
        raise ValueError(
            f"Installed VS Code {version} activation failed:\n{log[-4096:]}"
        )
    if not re.search(
        r"Creating shared storage database at ':memory:'", log
    ) or re.search(r"Creating shared storage database at (?!':memory:')", log):
        raise ValueError("Editor host opened persistent shared storage")
    after = _workspace_contents(workspace)
    owned_config: set[Path] = (
        {Path("pyrightconfig.json"), Path(".vscode/settings.json")}
        if pylance_tools
        else set()
    )
    if any(
        after.get(path) != value
        for path, value in before.items()
        if path not in owned_config
    ):
        raise ValueError("Editor host changed a fixture source file or setting")
    for path in owned_config:
        original = before[path]
        restored = after.get(path)
        if (
            original is None
            or restored is None
            or json.loads(restored) != json.loads(original)
        ):
            raise ValueError("Installed Pylance did not restore its config settings")
    if not trusted and after != before:
        raise ValueError("Restricted editor host created workspace files")
    if not trusted:
        evidence["restrictedSchema"] = {
            "loopbackControl": loopback_control,
            "connections": 0,
            "workspaceScalarImported": False,
        }
    print(json.dumps(evidence), flush=True)
