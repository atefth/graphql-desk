# Installable artifact checks

These checks build and inspect the Python wheel, source distribution, and VS Code
extension archive. They also check fresh installs from the artifacts. Release
acceptance and publication remain separate. [Issue #78](https://github.com/atefth/graphql-desk/issues/78)

## Maintained package inputs

Hatchling 1.32.4 remains the build backend. The project SPDX expression is `MIT`.
`project.license-files` includes the root [LICENSE](../../LICENSE), the
[third-party notices](third-party-notices.md),
[candidate dependency inventory](runtime-dependencies.json), and their verbatim
license/notice files using Hatch's native PEP 639 handling. The checker requires
`License-Expression: MIT` and the exact root license bytes in both Python archives.
The inventory also describes Node
candidates; including their notices does not bundle those packages in the Python
wheel. Wheel notice paths preserve the relative links between these documents.

The wheel contains only the maintained `graphql_desk` package, including
`py.typed`, and its distribution metadata, console entry point, notices and
`RECORD`. Dependencies are installed separately from the locked requirements.
Tests, editor sources, installed extensions, caches, profiles and private fixtures
are not wheel contents.

The source distribution deliberately contains a minimal, buildable source set:

| Root | Purpose |
| --- | --- |
| `src/graphql_desk` | Maintained package sources and type marker |
| `docs/release` | Release documentation, inventory and required notices |
| `pyproject.toml` | Build and package metadata |
| `README.md` | Package description |
| `LICENSE` | Owner-approved MIT grant |

The staged build also creates exactly two empty regular `.gitignore` and
`.hgignore` files with exclusive creation. Hatch searches for these files up its
parent directories and automatically includes whichever it finds; the local
empty files stop that search before repository or ancestor data becomes an
input. They are purpose-built build configuration metadata, not copies of
tracked project or private ignore files. The source archive requires both with
exactly zero bytes; missing or nonempty controls fail inspection. They are absent
from the wheel. This adds no VCS repository, build hook or archive packer.

Tests, general research/audits, editor development sources and development
environments stay in the repository rather than this source archive. This is an
explicit source-package policy, not a claim that ordinary open source projects
must exclude tests or documentation.

`scripts/check_distributions.py` obtains regular tracked files from exactly those
roots and copies their current bytes into a fresh, repository-contained build
directory. Unresolved index entries, Git symlinks, filesystem links/reparse
points and known cache/private directories are refused. Untracked project files are
never inputs, even if they sit inside `src/graphql_desk`. Hatch's explicit source
inclusion policy also prevents unrelated repository roots from entering a direct
build; use the staged checker for protection against untracked files within the
selected roots. Build outputs are outside the staged inputs, so they cannot be
included recursively. The existing `dist` directory is not read or overwritten.

## Offline build and clean installation

Provision the existing locked development environment first, with a
repository-owned `UV_CACHE_DIR` already configured. The checker exports hashed
runtime requirements from that same lock into its own fresh temporary directory.
A Windows replay, after selecting the repository as the current directory, is:

```powershell
$env:UV_CACHE_DIR = Join-Path (Get-Location) '.graphql-desk-local/cache/uv'
$env:TEMP = Join-Path (Get-Location) '.tmp'
$env:TMP = $env:TEMP
$env:UV_PYTHON_DOWNLOADS = 'never'
New-Item -ItemType Directory -Force -Path $env:UV_CACHE_DIR, $env:TEMP | Out-Null
uv sync --locked
./.venv/Scripts/python.exe -B scripts/check_distributions.py
```

On POSIX, set the same absolute cache/temp variables before `uv sync` and invoke
`.venv/bin/python -B scripts/check_distributions.py`. Use an already installed
supported interpreter. Provisioning may need network access. Every build,
environment creation and installation performed by the checker passes
`--offline`; Python downloads are disabled. The checker refuses a missing,
external or redirected cache. It preserves the inherited provisioned cache,
rather than substituting an empty cache and claiming offline success. Missing
cached dependencies cause failure; there is no download or wheelhouse fallback.

The checker performs these steps:

1. Export locked, non-development runtime requirements offline into its fresh
   task directory with official `uv export`, then run the existing runtime-license
   inventory check. A leftover repository-root `runtime-requirements.txt` is
   neither trusted nor modified.
2. Build a source archive and an independent wheel directly from the staged
   sources with explicit official `uv build --sdist` and `uv build --wheel`, the
   installed pinned Hatch backend and build isolation disabled. The default
   combined build would instead build its first wheel from the source archive.
3. Inspect actual archive members and bytes without importing or extracting them.
   Require exact filenames, source/notices, metadata, runtime requirements,
   `py.typed`, entry points, wheel tags, and every SHA-256/size in `RECORD`.
   Reject unexpected, duplicate, traversing and linked members. Before reading a
   payload, require its declared source/notice size to match the known input;
   bound generated metadata by the known text and member count, with small fixed
   format overhead. Reads are limited to the declared allowance plus one byte.
4. Rebuild a second wheel from the verified source archive with the same official
   tooling, then inspect that wheel too.
5. Create two fresh environments, install hashed locked runtime dependencies and
   each wheel offline, and run `uv pip check`. Check the installed package path
   and type marker with isolated Python, then run both the installed console
   command and module help. No checkout import or editable install counts.

The private official export contains the full locked runtime dependency closure.
Its installation uses `--no-deps` to install that export directly instead of
resolving the dependency graph again; `--require-hashes` remains enabled and the
subsequent `uv pip check` verifies the installed dependencies.

Child processes use task-contained temp directories and the existing uv cache;
`PYTHONPATH`/`PYTHONHOME` are removed and bytecode writes disabled. The checker
removes only its freshly created task directory after success or failure. It
checks the task root's identity and rejects link/reparse ancestors before
cleanup; an unverifiable or replaced root is preserved and reported. This is
not an operating-system guarantee against arbitrary concurrent filesystem or
tool changes. Platform/tool components can still write outside configured paths.
The shared provisioned cache is intentionally retained for reuse.

CI sets the same repository-owned cache before `uv sync`. A separate online
provisioning step exports the full locked runtime requirements and reinstalls
them with hash checking into the disposable CI environment to prime the registry
cache. The checker then creates its own fresh export; its artifact builds and
proof installations remain offline. No standalone build into `dist` is needed.
The focused unit tests use synthetic archives and mocked official build/install
commands; passing those tests alone is not evidence of an offline install.

## VS Code extension archive

The verifier uses Microsoft’s `@vscode/vsce` packer from the separate
`editor/packaging` lock. It stages regular tracked application inputs, builds
the TypeScript with the editor’s locked compiler, and verifies the VSIX against
the staged JavaScript, MIT grant, reviewed notices, and locked Node runtime
packages. Python, Pylance, and VS Code are installed separately. The packer and
compiler stay in the build environment. [VS Code packaging documentation](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#packaging-extensions)

Use Node 22, the project’s locked Python environment, and the provisioned VS Code
1.141.0 and 1.142.0 executables. In PowerShell, set the existing cache and the
paths to the two downloaded executables, then run the verifier from the repo.

```powershell
$env:NPM_CONFIG_CACHE = Join-Path (Get-Location) '.graphql-desk-local/cache/npm'
./.venv/Scripts/python.exe -B -m scripts.check_vsix --provision --code $code141 --code $code142
./.venv/Scripts/python.exe -B -m scripts.check_vsix --code $code141 --code $code142
```

The first invocation provisions the locked npm cache and audits both dependency
graphs. Each proof install uses npm’s offline mode and a local VSIX. The verifier
creates disposable user-data, extensions, and shared-data directories for each
VS Code version and checks the installed files and version. On POSIX, use
`.venv/bin/python` and the matching `bin/code` executables. The task directory is
removed after verification. The provisioned npm cache stays available for later
runs.

The CLI checks installability and installed contents. Extension-host activation
and OS-level network isolation still require separate acceptance runs.

## Package verification history

The local Windows replay with CPython 3.13.7 and uv 0.8.19 passed against reviewed candidate
tree `64a04a8911193abb881a769679a7a9b503c0070e`. It built an independent direct
wheel and source archive with Hatch, rebuilt the second wheel from that archive,
passed the strict contents/bytes/metadata/notices/`RECORD` checks including the two
empty source controls, and installed both wheels into fresh environments offline.
Both installed dependency checks, isolated imports, console help and module help
passed. Cleanup left no new `distribution-check-*` directories. The local log is
`.tmp/issue78-distributions/official-replay-closed-export-20261106.log`.

The three active hash-pinned runtime dependencies were provisioned once online
into a separate task-owned temporary target before this replay, using the same
repository cache. That provisioning is outside the offline claim; both proof
installations afterward were offline. Both wheels had SHA-256
`6b6dc7b5d3cdcb37e4ad5f24ded2b841e98795426354ee84710010807c2dc374`.
This establishes equality within this local run. Cross-platform reproducibility
remains unverified. Hosted validation of the final PR tree, including this evidence
update, is recorded in that PR's exact-head checks; broader platform acceptance
remains open.

A later cold-cache reproduction used the pinned uv 0.13.2: ordinary locked sync
alone did not prepare the cache for the offline proof, while the explicit online,
hash-checked runtime reinstall did. This does not change the earlier replay's
tool version or establish a uv defect. Subsequent artifact checks use the pinned
tool version.

The subsequent MIT-bearing replay used pinned uv 0.13.2 and CPython 3.13.7 on
Windows against reviewed candidate tree
`f6f14e2cb9ec0bf5e8f7ccee285cd3ed01cf1b8c`, based on corrected packaging commit
`8f6f06270a54cd7739ffd46ab264436f9d00e38b`. Independent direct/source-rebuilt
wheels and the source archive passed the strict checks, including
`License-Expression: MIT`, the exact root grant and third-party notice bytes.
Both fresh offline installations passed dependency checks, isolated imports and
console/module help. Both wheel SHA-256 values were
`c1e7ef8f82cd416bbc9502263fccf651cb156f24d46a7b60b6bc017ca436f089`.

Separate hash-pinned online runtime preparation preceded that offline replay;
its temporary target was removed. No `distribution-check-*` directories remained.
The candidate record and logs are
`.tmp/issue79-notices/mit-replay-candidate.json`,
`mit-cache-preparation-20261106.log` and `mit-official-replay-20261106.log` in the
same directory. This establishes the scoped local MIT artifact result, not
cross-platform reproducibility or full release acceptance. Hosted checks must
still validate the final follow-up tree, including this evidence update. The
editor manifest and root lock metadata also declare MIT; later VSIX staging can
reuse the root license rather than maintaining a duplicate.

Existing local `dist` outputs were stale and are not release evidence: one wheel
declared an older GraphQL-core pin and lacked tomlkit; an old source archive
included `.venv-alt`. They were preserved rather than reused or overwritten.

The Ubuntu 24.04 and macOS 15 Arm64 CI jobs run the packaged activation check
with both pinned VS Code versions. The check starts fresh trusted and
restricted profiles using the local VSIX and the separately checked Python
wheel. Trusted mode requires schema diagnostics and completion from the
installed worker. Restricted mode requires lexical highlighting, zero GraphQL
workers, and an unchanged fixture. The restricted fixture configures a loopback
schema origin and imports a workspace scalar module that records execution.
Opening the source, requesting completion, and invoking Refresh must leave
the origin untouched and the import marker absent. The test records whether
its loopback connection control succeeded or an outbound policy denied it.

The Ubuntu job prepares the locked uv and npm caches and downloads the pinned
editors online. Wheel and VSIX builds, fresh installs, and packaged activation
then run once as the ordinary runner user in a Linux network namespace with
only loopback, no capabilities, and privilege escalation disabled. A direct
TCP connection to the public npm registry must succeed outside the namespace
and be unreachable at the same address inside it before verification starts.
On the macOS 15 Arm64 runner, provisioning and the direct registry control
also run first. The package checks and both installed editors then run under
a per-process macOS profile that denies outbound IP connections. The check
requires a permission error at the same public address before launching the
verifier. Local Unix sockets remain available to the editors.

On the Windows Server 2025 CI runner, the verifier runs as a temporary
standard user with an outbound firewall rule scoped to that user. Both the
runner and the test user must reach the same public address before the rule
is applied. During verification, the runner must still reach that address
and the test user must receive a permission error. The package checks then
install the wheel and VSIX and run both editors in trusted and restricted
workspaces.

## Windows 11 offline verification

On 2026-12-12, a disposable Windows 11 Enterprise x64 guest (build 26100)
passed the installed package tests at [1b85198](https://github.com/atefth/graphql-desk/commit/1b851980e382db597fc351c1300780ba8174b3c5).
The guest used CPython 3.13.7, uv 0.13.2 and Node 22.17.1. The host could
connect directly to the npm registry on port 443. Before and after verification,
the guest had no active non-loopback interface and the same IPv4 endpoint
returned `NetworkUnreachable`.

To replay, provision the pinned tools, locked caches and a clean checkout before
starting [Windows Sandbox](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file)
with `<Networking>Disable</Networking>`. Copy the inputs from a read-only share
to guest-local storage. Set `UV_CACHE_DIR` and `NPM_CONFIG_CACHE` inside the
guest checkout. Confirm the network controls above, run `uv sync --frozen --offline`
and `npm --prefix editor ci --offline --ignore-scripts --no-fund --no-audit`,
then build the fixtures and run the installed Pylance check below. Repeat the
network controls before discarding the guest.

Both the direct wheel and the wheel rebuilt from the source distribution
installed in clean environments and passed the CLI checks. The VSIX verifier
matched 1,218 files and 16 runtime packages. SHA-256 values for this run only:

| Artifact | SHA-256 |
| --- | --- |
| Both wheels | `e171060c7a62bc684c117a3608a9a21f9e43dcd6cbc804590e31ca0986faf72e` |
| VSIX | `d237ff0e7898758c5a9082b32039bdbf26f50ca6a5ce5404647d723ad64ab353` |

On VS Code 1.141.0 and 1.142.0, trusted activation produced the expected
diagnostic and completion. Restricted activation highlighted six spans,
launched no processes, made no workspace writes and imported no scalar module.
The loopback control succeeded and the schema server received no product
connections.

On both editors Pylance inferred `String`, rejected a string for an integer
variable and resolved the definition inside the active generation. Doctor
reported ready without writes. Deactivation restored the settings and preserved
source and neighboring files. Two verified generations remained in each fixture
with no foreign paths. Retirement during rapid edits is tracked in
[#355](https://github.com/atefth/graphql-desk/issues/355).

[Hosted checks](https://github.com/atefth/graphql-desk/actions/runs/48986301437)
cover the Python matrix, installed Pylance on Ubuntu and macOS, and
network-blocked installation on Windows Server. The package checks establish
installation and startup behavior. Publication requires a fresh review of the
actual release artifacts and advisories.

## Installed Pylance replay

Build the editor host fixtures with npm --prefix editor run build after installing the locked editor dependencies.

To repeat the installed Pylance check on Windows x64, Ubuntu x64 or macOS
Arm64, pass
`--pylance-extensions <absolute-repository-cache>` to
`python -m scripts.check_vsix --activate` and supply one `--code <Code.exe>`
for each pinned editor on Windows, or the native desktop executable on Linux
and macOS. To create a repository-local cache online, run
`python -m scripts.check_vsix --provision-only` with that cache path and one
pinned `--code`. The native VS Code CLI provisions exactly
`ms-python.python@2026.10.0`, `ms-python.vscode-pylance@2026.4.1`,
`ms-python.debugpy@2026.6.0`, and `ms-python.vscode-python-envs@1.40.0`.
The same provisioning step caches the locked Pyright and nodeenv wheels in
the repository-local `UV_CACHE_DIR`. Keep that cache for the offline run. With
`--pylance-extensions`, the verifier installs these hash-checked dependencies
offline into the disposable wheel environment. This checks GraphQL Desk’s
managed Pyright hover and variable error with Pylance active, verifies Doctor
and confirms that existing settings and files are preserved after shutdown.
Native Pylance publication results above are historical.

The verifier checks the installed target platform for native tools, copies
the verified directories into a disposable profile, and checks each tool’s
ID, version and location before and after the test. The Ubuntu and macOS jobs
provision these tools before applying their existing network isolation.
The GraphQL Desk VSIX contains its own extension and runtime dependencies.

The release contract targets CPython 3.10–3.14, VS Code 1.141/1.142, Windows 11
x64, Ubuntu 24.04 x64 and macOS 15 Arm64. Windows 11 editor checks require a
native Windows 11 host. SSH, WSL and container hosts remain unverified and outside the support claim.

### Other editors and remote hosts

The extension uses a Node entry point and starts a Python worker on the
workspace host. Browser-only VS Code cannot run this package. A browser
connected to a remote Node host can use a workspace extension, but GraphQL
Desk still needs installed-package tests on that host. There, a `file:` URI
can name a file on the remote machine. [VS Code web extensions](https://code.visualstudio.com/api/extension-guides/web-extensions)
and [remote extensions](https://code.visualstudio.com/api/advanced-topics/remote-extensions).

At revision `458def2`, an independent stdio client on Node 22.17.1
initialized the fragment rename server. The server advertised incremental
text synchronization and rename with prepare support. Rename requires a client
that implements the GraphQL Desk planning requests. With those callbacks
missing, prepare returned null. A fixture implementing them received one
versioned edit for a current document and none for stale or closed documents.
The controller also preserved synthetic remote and virtual URIs and launched
zero analysis workers for those inputs.

Another editor would need its own integration for Python typing, diagnostics,
completion and hover. Support for SSH, WSL and containers requires testing
real workspace paths, interpreter selection, unsaved typing and cleanup in
each host. The stdio and URI checks cover the adapter boundary only.

For packaged-editor checks, updates must be disabled in the fresh profile's user
settings using the installed schema (`extensions.autoUpdate: "off"` in 1.142),
and all four tool versions verified again at the end. Existing older host modes
that only check initial versions do not establish that final-version guarantee.

The application source-omission checker in
`src/graphql_desk/release_artifacts.py` remains a separate workflow for application
wheels. It is unchanged by the core-package archive checks described here.
