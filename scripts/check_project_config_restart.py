"""Run two isolated VS Code processes against a persistent workspace database."""

import json
import os
import subprocess
import sys
from pathlib import Path

from scripts.check_installed_editor import (
    activation_environment,
    isolated_storage_arguments,
    launch_editor_host,
)


def main() -> None:
    desktop = Path(sys.argv[1])
    temporary = Path(os.environ["GRAPHQL_DESK_TEST_TEMP_ROOT"])
    workspace = Path(os.environ["GRAPHQL_DESK_TEST_WORKSPACE"])
    profile = Path(os.environ["GRAPHQL_DESK_TEST_PROFILE"])
    result = Path(os.environ["GRAPHQL_DESK_RESULT_PATH"])
    root = temporary / "persistent-host"
    root.mkdir()
    env = activation_environment(root, dict(os.environ))
    flags = [
        *sys.argv[2:],
        "--new-window",
        "--disable-gpu",
        "--no-cached-data",
        "--disable-extension=github.copilot",
        "--disable-extension=github.copilot-chat",
        *isolated_storage_arguments(root),
    ]
    for phase in ("before-restart", "after-restart"):
        phase_dir = root / phase
        phase_dir.mkdir()
        verdict = phase_dir / "verdict.json"
        try:
            status, output = launch_editor_host(
                desktop,
                flags,
                phase_dir,
                {
                    **env,
                    "GRAPHQL_DESK_RESTART_PHASE": phase,
                    "GRAPHQL_DESK_HOST_VERDICT": str(verdict),
                },
                timeout=180,
            )
        except subprocess.TimeoutExpired as error:
            message = (
                verdict.read_text(encoding="utf-8")
                if verdict.is_file()
                else "No verdict"
            )
            with (phase_dir / "host.log").open("rb") as log:
                log.seek(max(0, os.fstat(log.fileno()).st_size - 8192))
                tail = log.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"{phase} host timed out. {message}\n{tail}") from error
        if status or not verdict.is_file():
            raise AssertionError(
                f"{phase} host exited {status} without completing\n{output}"
            )
        message = json.loads(verdict.read_text(encoding="utf-8"))
        if message != "passed":
            raise AssertionError(f"{phase}: {message}")
        evidence = json.loads(result.read_text(encoding="utf-8"))
        assert evidence["outcome"] == "project-config-live-typing-observed"
        if phase == "before-restart":
            selected = evidence["managedConfigGeneration"]
            assert "generations" in Path(selected).parts
            assert (workspace / selected / "complete.json").is_file()
            assert any((profile / "User/workspaceStorage").glob("*/state.vscdb"))
            result.rename(phase_dir / "evidence.json")
        else:
            marker = evidence["persistedWorkspaceState"]
            assert marker["previousProcess"] != marker["currentProcess"]
            assert evidence["failureRestoration"]["dirtySchemaPreserved"] is True
            assert len(evidence["failureRestoration"]["interruptedArtifacts"]) == 2


if __name__ == "__main__":
    main()
