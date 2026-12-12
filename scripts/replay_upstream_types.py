"""Replay static type observations against pinned, offline package archives."""

import argparse
import hashlib
import json
import re
import subprocess
import tempfile
from pathlib import Path

from graphql import build_schema, introspection_from_schema

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "upstream_types"
PACKAGES = (
    (
        "gql.tada",
        "1.11.4",
        "daf61fcf419905a9057c7f2d7e308673682c163b962aa642fd73f2c007919583",
    ),
    (
        "@0no-co/graphql.web",
        "1.3.4",
        "36d35942baceb6842fac14295c18af66dba397c5bde0d446384d74bcc5bd0748",
    ),
    (
        "graphql",
        "16.12.0",
        "773eaea8a59184a68b2017a5c651835f484f5a40f993adc6cbc885058cc69ad2",
    ),
    (
        "typescript",
        "5.9.3",
        "10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3",
    ),
)


def install(directory: Path, work: Path) -> None:
    for name, version, digest in PACKAGES:
        basename = name.removeprefix("@").replace("/", "-")
        archive = f"{basename}-{version}.tgz"
        path = directory / archive
        if path.resolve(strict=True) != path:
            raise ValueError(f"Use regular reference archives: {archive}")
        content = path.read_bytes()
        if hashlib.sha256(content).hexdigest() != digest:
            raise ValueError(f"Unexpected reference archive: {archive}")
        package = work / "node_modules" / name
        package.mkdir(parents=True)
        subprocess.run(
            ["tar", "-xzf", "-", "-C", str(package), "--strip-components", "1"],
            input=content,
            check=True,
        )


def observe(work: Path) -> dict[str, object]:
    source = (FIXTURE / "input.json").read_text(encoding="utf-8")
    inputs = json.loads(source)
    intro = introspection_from_schema(build_schema(inputs["schema"]))
    prelude = f"""import {{ initGraphQLTada, readFragment, ResultOf,
         VariablesOf, FragmentOf }} from "gql.tada";
const graphql = initGraphQLTada<{{ introspection: {json.dumps(intro)} }}>();
const card = graphql({json.dumps(inputs["fragment"])});
const query = graphql({json.dumps(inputs["query"])}, [card]);
declare function variables(value: VariablesOf<typeof query>): void;
declare function reference(value: FragmentOf<typeof card>): void;
declare function text(value: string): void;
declare function integer(value: number): void;
declare const result: ResultOf<typeof query>;
const kept = graphql.persisted("lookup", query);
declare const saved: ResultOf<typeof kept>;
const {{ user, hit }} = result;
"""
    cases: dict[str, list[str]] = inputs["cases"]
    if any(
        len(part.splitlines()) != 1 or "\n" in part or "\r" in part
        for pair in cases.values()
        for part in pair
    ):
        raise ValueError("Each observation must occupy exactly one line")
    lines = dict(enumerate(cases, start=prelude.count("\n") + 1))
    probe = prelude + "".join(f"{ts};\n" for ts, _ in cases.values())
    (work / "probe.ts").write_text(probe, encoding="utf-8")
    (work / "tsconfig.json").write_text(
        json.dumps(
            {
                "compilerOptions": {
                    "strict": True,
                    "types": [],
                    "target": "ES2022",
                    "module": "Node16",
                    "noEmit": True,
                },
                "files": ["probe.ts"],
            }
        ),
        encoding="utf-8",
    )
    result = subprocess.run(
        ["node", "node_modules/typescript/bin/tsc", "--pretty", "false"],
        cwd=work,
        capture_output=True,
        encoding="utf-8",
        timeout=60,
    )
    diagnostics: dict[str, int | None] = dict.fromkeys(cases)
    for line in result.stdout.splitlines():
        if line.startswith("  "):
            continue
        match = re.fullmatch(r"probe\.ts\((\d+),\d+\): error TS(\d+): .*", line)
        if not match or int(match[1]) not in lines:
            raise ValueError(f"Unmapped compiler output: {line[:240]}")
        case = lines[int(match[1])]
        if diagnostics[case] is not None:
            raise ValueError(f"Multiple diagnostics for {case}")
        diagnostics[case] = int(match[2])
    if result.returncode != 2 or not any(diagnostics.values()) or result.stderr:
        raise ValueError(f"Unexpected compiler result: {result.stderr[:240]}")
    return {
        "sourceCommit": "cfe64f433bd29ff6f79e462596389b81c6e01aec",
        "packages": [
            {"name": n, "version": v, "sha256": sha} for n, v, sha in PACKAGES
        ],
        "inputSha256": hashlib.sha256(source.encode()).hexdigest(),
        "diagnostics": diagnostics,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", type=Path)
    parser.add_argument("--print", action="store_true")
    args = parser.parse_args()
    directory = Path(args.archives).resolve(strict=True)
    parent = ROOT / ".tmp"
    if not directory.is_relative_to(ROOT) or parent.resolve() != parent:
        raise ValueError("Keep the archives and scratch directory in the repo")
    parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent, prefix="upstream-types-") as task:
        install(directory, Path(task))
        observed = observe(Path(task))
    if args.print:
        print(json.dumps(observed, indent=2))
    elif observed != json.loads(
        (FIXTURE / "reference.json").read_text(encoding="utf-8")
    ):
        raise ValueError("The pinned upstream type observations changed")
    else:
        print("Verified the pinned upstream type observations.")


if __name__ == "__main__":
    main()
