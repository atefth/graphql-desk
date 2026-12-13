"""Locate the selected interpreter's pinned language server without importing it."""

import hashlib
import json
import stat
import sys
import sysconfig
from importlib.metadata import distribution
from pathlib import Path

_VERSION = "1.1.414"
# SHA-256 from the pyright wheel pinned in uv.lock, independent of local RECORD.
_FILES = {
    "package.json": "5812294e77125cd0221c5268550df318d8471c26252ff4037c74076831475c3b",
    "langserver.index.js": (
        "f200762078eb9880faf421a5b30f9ef3055b1d85c6f10780d75db4da8d8499f1"
    ),
    "dist/pyright-langserver.js": (
        "467344c79457ec74f7f7b6cb0f52c3c5ebc7ea77bf53edeb6d2dc6217687b507"
    ),
    "dist/pyright-internal.js": (
        "41fb260ad72f2a16c5657e1f2fe837104d7529255d0fcd955f48432b276e7cae"
    ),
    "dist/vendor.js": (
        "1c691bf9e3fa954dec751ace203beb5591b46a73e3848af5d1ee011d62540798"
    ),
}


def _check_path(path: Path, *, directory: bool) -> None:
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise ValueError("Unexpected installation path")


def _server() -> Path:
    package = distribution("pyright")
    if package.version != _VERSION or package.metadata["Name"] != "pyright":
        raise ValueError("Unexpected Pyright distribution")
    site = Path(str(package.locate_file(""))).resolve(strict=True)
    if site not in {
        Path(sysconfig.get_path(key)).resolve() for key in ("purelib", "platlib")
    }:
        raise ValueError("Pyright is outside the selected environment")

    root = site / "pyright" / "dist"
    for directory in (root.parent, root, root / "dist"):
        _check_path(directory, directory=True)
    # The entry point requires ./dist/pyright-langserver without a suffix.
    # Reject an earlier Node resolution target or a nested package scope.
    for name in ("dist/pyright-langserver", "dist/package.json"):
        try:
            (root / name).lstat()
        except FileNotFoundError:
            continue
        raise ValueError("Unexpected Pyright module override")
    for name, digest in _FILES.items():
        path = root / name
        _check_path(path, directory=False)
        with path.open("rb") as stream:
            data = stream.read(4 * 1024 * 1024)
            if stream.read(1) or hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("Pyright package mismatch")
    return root / "langserver.index.js"


def main() -> int:
    try:
        server = _server()
    except Exception:
        print(
            f"GraphQL Desk requires an intact pyright=={_VERSION} installation "
            "in the selected Python environment.",
            file=sys.stderr,
        )
        return 1
    print(
        json.dumps(
            {
                "version": _VERSION,
                "server": str(server),
                "sdk": str(Path(__file__).resolve().parent),
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
