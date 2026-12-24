# Configuration and CLI

Configuration is data in `[tool.graphql-desk]` inside `pyproject.toml`. Discovery
does not import or execute application modules. Relative configuration paths are
relative to that file; a CLI `--output` is relative to the working directory.
`${configDir}` denotes the configuration directory.

An explicit `--config PATH` wins over nearest-project discovery. The editor uses
the nearest configured project within its workspace; malformed nearer settings
fail instead of falling back. `graphqlDesk.project` is a whole-object fallback
when no active project table exists, not a source of individual credentials to
merge with another configuration. Nested projects have independent ownership.

## Managed Pyright preview

In trusted workspaces, GraphQL Desk runs a private Pyright process per active
workspace folder by default. It checks open Python files, including unsaved edits,
using basic type checking and its own import paths. It does not inherit project
Pyright rules or change `stubPath`. Look for **GraphQL Desk Pyright** in Problems.
Editor Doctor checks the current managed reader and its private import files.
An installed package alone does not establish a working reader.

If the checker is missing or fails verification, GraphQL Desk shows setup guidance.
It does not install dependencies or switch automatically to Pylance. In the
Python environment selected for that folder, install the pinned Python package
alongside GraphQL Desk and reload the VS Code window.

```console
python -m pip install pyright==1.1.414
```

The locked development environment already includes the checker. A global npm
installation or the Pylance extension alone cannot supply it.

GraphQL Desk reserves one `.graphql-desk/reader-managed/` directory per folder.
Only one window can own it at a time. Declarations go to the checker in memory.
On normal shutdown the extension waits for the checker to exit before removing
its unchanged import placeholders.

For local crash recovery the extension records the machine, process IDs, relative
file names and a fingerprint of file identities in VS Code workspace storage.
Before reuse it checks that the original extension host and Pyright process are
both gone and the entire inventory matches. Remote sessions, an incomplete
record, a reused process ID, an open file or any unexpected change can block
recovery. GraphQL Desk preserves the files and refuses to create another copy.
Close other windows using the folder and retry. If it stays blocked, inspect
the folder for user changes before any manual cleanup.

### Upgrading from Pylance

The default leaves previous Pylance settings, project configuration and generated
files in place. There is no automatic migration or cleanup of older generations.
If Pylance still points to an old generation, it can show stale types alongside
GraphQL Desk results. Both providers can report the same error. Check the source
in Problems before relying on a diagnostic.

The old Pylance writer has been retired. An existing
`"graphqlDesk.managedPyright": false` setting now disables GraphQL Desk’s live
Python feedback for the window. GraphQL editing still works. Doctor reports that
live typing is off. To enable it, install the pinned checker in the selected
environment, change the setting to `true` and reload the window.

GraphQL Desk no longer rotates `python.analysis.stubPath`, rewrites project
configuration for live typing or restarts Pylance. Old files belong to the
previous setup and may still be in use. Review those paths manually before
removing anything. The [historical ownership notes](../implementation/owned-analysis-stubs.md)
explain how to recognize them.

## Schema, types and source selection

```toml
[tool.graphql-desk]
schema = "schema.graphql"
generated_package = "api_generated"
schema_output = "api_generated/default.pyi"
persisted_output = "persisted-manifest.json"
source_roots = ["."]
include = ["app/**/*.py"]
exclude = ["app/vendor/**"]
```

`generated_package` defaults to `graphql_desk_generated`. Generated schema output
must be a `.pyi` inside that package. Source patterns are project-relative; source
roots stay inside the project unless an explicitly selected CLI configuration
permits external roots. Generated trees, build output, environments and configured
authoring/build paths have additional eligibility rules. See
[source selection](../implementation/source-selection.md) before changing roots or
entrypoints; a matching filename does not override nearest-project ownership.

For multiple schemas, use `schemas` records instead of the single-schema keys:

```toml
[tool.graphql-desk]
generated_package = "api_generated"

[[tool.graphql-desk.schemas]]
name = "catalog"
schema = "catalog.graphql"
schema_output = "api_generated/catalog.pyi"

[[tool.graphql-desk.schemas]]
name = "account"
schema = "account.graphql"
schema_output = "api_generated/account.pyi"
```

Author with `api_generated.catalog.graphql` or
`api_generated.account.graphql`. Use `--schema catalog` to select a named schema
for a command. There is no filename-based or ambiguous default-schema guess.
Projects and schemas cannot share conflicting generated destinations.

Custom types are qualified names, resolved statically during inspection:

```toml
[tool.graphql-desk.scalars]
DateTime = { input = "builtins.str", output = "datetime.datetime" }

[tool.graphql-desk.enums]
State = "app_types.State"
```

A single scalar string applies to input and output. Generation does not decode
values into those classes. Your application must arrange serialization/decoding
and runtime imports where required. Missing custom-scalar mappings are errors;
explicit `typing.Any` mappings remain visible in doctor.

Other implemented settings:

| Setting | Behavior |
| --- | --- |
| `disable_masking` | Preview. Defaults to false. Set true to expose fragment fields across the schema. |
| `track_field_usage`, `reserved_keys` | Enable the same-file usage heuristic (default true) and additional exemptions. |
| `check_colocated_fragments` | Defaults true; diagnoses imported colocated fragments that are not supplied. |
| `client_directives` | Extra directive names without `@`; does not implement their server behavior. |
| `template` | Additional exact imported factory identity; no evaluation by name alone. |
| `template_fragment_composition` | Explicitly asserts that a custom template supports `source=`/`fragments=` composition for extraction edits; generated factories already satisfy it. |
| `entrypoints` | Project-relative Python entrypoints for project analysis. |
| `authoring_roots` | Dedicated selected source roots excluded from a source-free persisted build. |
| `schema_refresh_interval` | Zero by default; positive seconds enable trusted remote polling. |
| `disable_preprocessing` | Accepted generation metadata; current Python output types/bytes do not change. |
| `cache_enabled`, `cache_output` | [Optional saved type cache](#saved-type-cache). Disabled by default. When enabled, each schema needs a distinct project-local JSON path outside the generated package. |

Unknown keys and substitutions are rejected. Python uses call expressions, not
tagged templates; `templateIsCallExpression=false` is rejected. The
[configuration implementation](../implementation/configuration.md) and
[canonical contract](../contracts/config-cli-and-lifecycle.md) give the complete
validation and precedence rules.

## Saved type cache

For repeated generation on an unchanged project, add these settings under
`[tool.graphql-desk]` alongside your existing schema and output settings.

```toml
cache_enabled = true
cache_output = ".graphql-desk/cache/default.json"
```

With named schemas keep `cache_enabled` at project level and put a different
`cache_output` in each schema entry. Warm the package and its indexes together.
For a project with `schema_output = "api_generated/default.pyi"`, run

```console
graphql-desk turbo -c pyproject.toml -o .graphql-desk/cache/default.json -w
graphql-desk generate-output --output api_generated/default.pyi
```

`generate turbo` is an alias for `turbo`. Use `--config` (`-c`) to select the
project. Omit `--output` (`-o`) to write all selected indexes, even when stdout
is redirected. An explicit path must match one configured cache destination.
Use `--schema` to select one schema. As with ordinary generation, that selection
replaces the whole owned package. Use the same selection on subsequent calls.

`turbo` generates the type package and records its manifest digest and a combined
input digest in each versioned JSON index. Generation verifies the package files
against the manifest before reuse. The input digest covers the generator source,
Python and graphql-core versions, effective configuration including scalar mappings,
schema contents and every selected Python and standalone source including fragments.
Schema loading still occurs. A change to any input invalidates the package as a
unit. The index contains no Python code, schema text, operations or credentials.

After a change, ordinary generation falls back to rendering. Run `turbo` again to
refresh the indexes. Missing or corrupt indexes also fall back to rendering.
An unrecognized cache file or a changed generated file is preserved. Cache
publication can fail after package publication. Fix the destination and run
`turbo` again. The terminal `doctor` reports index availability without writing.
Only generation verifies freshness.

Errors prevent warming. Warnings skip publication and `--fail-on-warn` (`-w`)
makes them fail the command. If caching is disabled, `turbo` reports that it
is disabled. Remove `cache_enabled` to return to ordinary generation.
Redirected single-stub output, live typing and inference work without the index.

## Optional standalone GraphQL documents

Add exact, project-relative `.graphql` paths to `documents` under
`[tool.graphql-desk]` for a single schema or under the corresponding
`[[tool.graphql-desk.schemas]]` record for named schemas.

```toml
documents = ["queries/GetUser.graphql", "queries/UserDetails.graphql"]
```

The list is empty by default. Each file belongs to one schema and its nearest
configured project. Use `check --schema NAME` to select one schema's documents.
Keep these paths separate from local schemas, generated files, and CLI reports.
Listed documents are protected from explicit command outputs across schemas.

`check` reports syntax errors, schema validation errors, and deprecations at the
saved file's locations, with the same JSON, annotation, and warning policies as
embedded documents. Spread fragments by name across the files declared for the
same schema. Each fragment name must have one definition in that list. Unlisted
files and documents assigned to another schema do not supply fragments. Named
operations must also have unique names within each schema. Each saved operation
is checked independently, including when a file contains several named operations.

The limit is 8 MiB per document. A file that changes while being read is
reported as unavailable. Named operations and fragments also receive saved
Python imports from `<generated_package>.documents.<schema>` after
`generate-output --output` materializes the generated package. For example a
GraphQL query named `GetUser` exports `operation_GetUser` with
`Operation_GetUserResult` and `Operation_GetUserVariables` types. A named
fragment `UserDetails` exports `fragment_UserDetails` for `read_fragment`.
Anonymous operations can be checked but have no named Python import.

Explicitly register a named standalone operation with the same schema's
`graphql.persisted("id", operation_GetUser)` in Python. Declaring a document
does not add it to a persisted manifest. GraphQL Desk derives the same manifest
bytes and ID-only Python binding used for an embedded declaration.

Keep source-bearing documents out of an omitted release wheel and import only the
ID-only bindings in application code. The artifact checker verifies standalone
GraphQL assets in the built wheel and allows schema-only SDL.

In a trusted VS Code workspace, open a declared document for diagnostics,
completion, hover, and navigation to schema fields and fragments. The editor
uses the open buffer for live analysis. Saved Python files and generated
packages stay intact during edits. With the default checker, open the Python
consumer to see updated types as the named operation changes. Use fragment
rename and extraction from embedded Python documents.

The experimental `scan` report lists declared operations and fragments at
their GraphQL file locations. Its graph links Python imports of generated
named operations to the corresponding declared files.

## Remote schemas

```toml
[tool.graphql-desk]
schema = { url = "https://example.invalid/graphql", headers = { Authorization = "Bearer ${env:GRAPHQL_TOKEN}" } }
schema_output = "graphql_desk_generated/default.pyi"
```

Set the named variable in the invoking environment. Expansion is one pass; header
values and URL details are redacted from failures. Schema loading uses bounded
HTTP/TLS behavior. CLI generation and explicit terminal schema checks can fetch
the configured endpoint. Typing and the captured editor doctor do not fetch by
themselves. In the trusted editor use **GraphQL Desk: Refresh Schema**, or opt into
polling with a positive interval. An unavailable or stale remote schema is not
reported as current merely because a previous generation exists.

## Commands and outputs

All commands accept `--help`. `--config` and `--schema` are available globally or
on the applicable subcommand; `init` instead takes an existing directory.

| Command | Purpose and output |
| --- | --- |
| `init [directory]` | WIP interactive setup with preview/confirmation. Preserves unrelated TOML; no installs or generated package creation. |
| `generate-output --output api_generated/default.pyi` | Generates the configured schema/factory/result/variable/source companions. Explicit output must match the selected schema path. |
| `turbo`, `generate turbo` | [Warm the saved type cache](#saved-type-cache) and generate the selected package. |
| `generate-schema INPUT [--output schema.graphql]` | Converts SDL/introspection JSON or downloads a URL to SDL. Repeat `--header 'Name: value'` when needed. |
| `generate-persisted` | Writes configured server manifests and ID-only typed bindings; see the release guide. |
| `check` | Source/schema diagnostics. `--level` filters display only; errors still fail. `--fail-on-warn` also fails warnings. |
| `scan` | Experimental project insights. Terminal defaults to text; a pipe/file defaults to JSON. `--graph` selects graph JSON. Findings alone do not fail; `--fail-on-warn` applies to discovery/parse warnings. |
| `doctor` | WIP setup diagnostics. The terminal command reports degraded health and exits nonzero when it cannot verify a live editor. |

Without explicit `--output`, redirected `generate-output` writes one selected
schema stub to stdout rather than the whole package. Use an explicit configured
output path in automation. `generate-schema` also supports clean redirected SDL;
protect the source when converting JSON by choosing a different destination.

`check --format json` emits structured diagnostics on stdout. Text diagnostics go
to stderr; in GitHub Actions text mode also emits escaped workflow annotations on
stdout. `--annotations-output PATH` separates annotation output from JSON. Errors
exit 1; invalid arguments exit 2; interruption exits 130. Display filtering cannot
turn a validation failure into success. See [check details](../implementation/cli-check.md)
and [scan semantics](../implementation/scan-graph.md).

Generated output is owned by a manifest. Modified or foreign files cause a
conflict instead of being overwritten. Follow a reported recovery location or
**GraphQL Desk: Review Interrupted Config Write**; do not erase ownership state,
save over a dirty buffer, or treat an old folder as fresh typing. The terminal
doctor can report installed distributions and its interpreter but cannot establish
an active checker. The editor doctor uses its own current session and can still
be degraded when publication verification is unavailable. Read the current
[doctor contract](../implementation/doctor.md); activation is not a per-generation
Pylance acknowledgement.
