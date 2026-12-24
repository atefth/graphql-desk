# Getting started from source

GraphQL Desk is an unreleased [MIT-licensed](../../LICENSE) Python package
and VS Code extension. These steps use a source checkout. The
[package checks](../release/installable-artifacts.md#windows-11-offline-verification)
cover local wheel and VSIX installation. Public distribution is separate.

## Install the locked development environment

Use CPython 3.10–3.14 and uv 0.13.2. Put Node.js 22 on `PATH` for the
example verifier and editor development. The verifier runs the bundled
Pyright checker with that binary. The Python CLI alone needs no Node.js.

```console
git clone https://github.com/atefth/graphql-desk.git
cd graphql-desk
uv sync --locked
uv run python -m graphql_desk --help
uv run python examples/typed_client/verify.py
```

The last command requires the existing locked development dependencies, including
the example-only gql client, checkers and wheel builder. It installs nothing. It
copies the fixture and the maintained `scripts/client_bindings.py` adapter into a
disposable directory under this checkout's `.tmp/worked-example`, generates types,
runs real local executions and both checkers, then builds/verifies a persisted
wheel. Tool caches and temporary output are kept in that directory. It does not
launch VS Code, contact a GraphQL server, or prove an installed-editor gate.

For another environment, install this source checkout into the interpreter you
intend to use, for example `python -m pip install -e .`. That installs the Python
package and CLI; it does not install or activate the VS Code extension. Keep the
lock and [support contract](../contracts/support-performance-and-evidence.md) in
view when choosing dependencies. No automatic Ariadne/Turms backend is involved.

## Configure your project

In a new project directory, use an environment with `graphql-desk` on
`PATH`. Save this schema in `schema.graphql`.

```graphql
type Query { greeting: String! }
```

Add the project configuration to `pyproject.toml`.

```toml
[tool.graphql-desk]
schema = "schema.graphql"
schema_output = "graphql_desk_generated/default.pyi"
```

Save the operation in `main.py`. The generator reads this file without
importing it, so the generated module can be absent on the first run.

```python
from graphql_desk_generated.default import graphql

greeting = graphql("query Greeting { greeting }")
```

Run these commands from the same directory. The explicit output path
ensures the whole package is written even when stdout is piped.

```console
graphql-desk generate-output --output graphql_desk_generated/default.pyi
graphql-desk check
python main.py
```

`main.py` constructs the document silently. Its generated types are
`GreetingResult` and `GreetingVariables` in `graphql_desk_generated.sources.main`.
Regenerate after saved edits. To execute the operation against a schema,
see the [typed client example](../../examples/typed_client/authoring/operations.py).

For setup help, `graphql-desk init [directory]` previews a configuration
change and asks before writing. For diagnostics, `graphql-desk doctor`
returns a nonzero exit code when it cannot verify an attached editor.
Both commands are **work in progress**. See [configuration and CLI](configuration-and-cli.md).

## Verify a clean wheel install

Use the [offline build and clean installation replay](../release/installable-artifacts.md#offline-build-and-clean-installation)
after provisioning the locked development environment and repository-local
cache. The replay builds a wheel directly and rebuilds one from the source
archive. It installs each in a fresh environment with only runtime dependencies.
On each install it runs `graphql-desk init` in a disposable project, checks that
an invalid field is reported, repairs the query, generates operation types and
executes the original Python operation against a local schema.

The replay verifies the installed CLI and generated artifacts. The typed-client
example above exercises Pyright, mypy and client bindings. Native editor
lifecycle and public release acceptance have separate checks.

## Run the development editor extension

Select the locked Python environment in VS Code, or install GraphQL Desk
and `pyright==1.1.414` together in the selected environment. The Python
package alone does not install the checker. Build the extension from the checkout.

```console
cd editor
npm ci --ignore-scripts
npm run build
```

Launch a VS Code development window with `--extensionDevelopmentPath` pointing to
the absolute path of that `editor` directory, and open the configured Python
workspace. This runs the extension directly from the checkout.
Use a desktop workspace extension host. Install the Python extension to select
an interpreter. Install Pylance separately through its normal distribution if
you use it. GraphQL Desk bundles neither extension. The
[editor implementation notes](../implementation/editor-providers.md)
describe the pinned host checks and reproduction harness.

A blank `graphqlDesk.pythonPath` uses the Python extension's selected executable.
An override must point to an absolute interpreter path with both packages installed.
The default checker keeps temporary import files in `.graphql-desk/reader-managed/`.
It leaves existing Pylance settings and older generated files in place.
Keep generated files and recovery records intact if a conflict occurs. See
[managed Pyright setup and recovery](configuration-and-cli.md#managed-pyright-preview)
and [upgrading from Pylance](configuration-and-cli.md#upgrading-from-pylance).

Trust is required for interpreter processes, managed writes and remote schema
requests. Untrusted workspaces have limited lexical support. Typing alone does not
fetch a remote schema by default; use **GraphQL Desk: Refresh Schema**. A positive
`schema_refresh_interval` explicitly enables trusted polling.

Run **GraphQL Desk: Doctor** to verify the active checker and current typing
snapshot. A missing checker or stale snapshot prevents a healthy report. Full lifecycle,
reader safety and release acceptance remain open. See the
[compatibility guide](api-and-compatibility.md) before relying on this for a team.
