# API, compatibility and migration

This is development software targeting full gql.tada 1.11.4 plus the pinned
GraphQLSP feature set. Public-looking names are documented here; this is not a
stable-release or full-parity guarantee. The
[canonical contract](../contracts/api-and-types.md) is normative, and
[current status](../feature-status.md) distinguishes evidence from remaining work.

## Runtime and generated imports

| Import or member | Responsibility |
| --- | --- |
| `graphql_desk.TypedDocument[R, V]` | Frozen carrier of a normal graphql-core AST and selected operation; does not validate caller-supplied generic annotations or freeze mutable AST internals. |
| `graphql`, `gql` | Identical untyped runtime constructors; parse/compose executable documents and select operations. |
| `init_graphql(name)` | Runtime schema-name binding; does not load a schema or replace generated overloads. |
| `graphql.scalar(name, value)` | Identity scalar helper; generated schema bindings add input-type overloads. |
| `graphql.persisted(id, document)` | Retained typed document with persisted metadata and unchanged AST. |
| `PersistedDocument[R, V]`, `persisted_id(id)` | Source-free ID carrier and constructor; not an AST executor or APQ client. |
| `parse` | graphql-core parser; generated companions/overlays add supported exact literal views. |
| `read_fragment`, `read_fragment_passthrough` | Exact known-reference reading versus an explicit wider passthrough view; both preserve identity. |
| `mask_fragments` | Identity fixture helper with generated fixed-tuple registry typing. |
| `unsafe_read_result` | Root export and `graphql_desk.testing` export are the same identity helper; masked data is deliberately unchecked. |
| `graphql_desk.testing.read_result` | Identity helper with generated call-site registry/closure typing. |
| `<package>.<schema>.graphql` | Precise generated factory import; source/operation/fragment-specific overloads. |
| `<package>.sources.<module>` | Result, variable, fragment-reference, fixture and bound reader aliases. |
| `<package>.parsers.<module>.parse` | Captured module's opt-in exact parser companion. |
| `<package>.persisted.<schema>` | ID constants and type-only persisted result/variable declarations. |

Discovery and generation do not import project Python. Importing generated runtime
modules is ordinary application execution and can import configured mapping types.
An arbitrary client method does not infer these generics automatically; use an
explicit typed adapter such as the [worked bindings](../../scripts/client_bindings.py).

The callable CLI surface in `graphql_desk.cli` includes `check`, `generate_output`,
`generate_persisted`, `generate_schema`, `generate_turbo`, their structured errors, and
`main(argv) -> int`. `check` returns diagnostics; generators return `None` or raise
sanitized structured errors. `graphql_desk.scan.scan_project` returns an
experimental project report. Imports do not dispatch commands.

`generate_turbo(config=None, schema=None, output=None, fail_on_warn=False, environment=None)`
takes keyword arguments and raises `OutputGenerationError` on failure.
Its `diagnostics` tuple includes setup errors for disabled or unavailable caching.

## Advanced internal utilities

`graphql_desk.internal` is an advanced surface without a stability promise. Use
the complete [internal export correspondence and examples](../implementation/internal-api.md)
and the actual [`__all__` declaration](../../src/graphql_desk/internal.py) rather
than copying TypeScript compiler objects into Python. Its groups include:

- Loaders/references: `load_from_sdl`, `load_from_url`, `load`, `load_ref`,
  `SchemaLoader`, `SchemaLoaderResult`, `SchemaRef`, load/input records and typed
  update/error callbacks.
- Configuration: `parse_config`, `load_config`, `load_configs`, `find_config_file`,
  `read_config_file`, `resolve_project_root`, schema-name selection and unique
  output ownership validation; these reuse the existing Python configuration model.
- Introspection: `minify_introspection`, `preprocess_introspection`, `SchemaMap`,
  `output_introspection_file`, and `extract_introspection_header`.
- Marker/error types: `FragmentIdentity`, `FragmentRef`, `FragmentDocument`,
  `GraphQLDeskError`, `CheckerDiagnostic`, `CheckerIntegrationError`, plus the
  standard parser/document and schema/scalar records.

Loader construction/import is inert. Explicit loads can read or fetch; explicit
subscriptions start background update work and must be unsubscribed. Failed
reloads do not present a stale schema as current. Output utilities return text;
callers own writes, trust, lifetime and freshness. Internal `load_from_sdl(path)`
creates a loader; the lower-level schema-loading function of that name parses
text. Keep that distinction when migrating callers.

## Migrate from untyped Python or gql.tada

Keep your existing execution client. For example, a graphql-core caller
with a configured `schema` might currently pass a plain dictionary.

```python
from graphql import execute_sync, parse

book_query = parse("query Book($id: ID!) { book(id: $id) { id title tags } }")
response = execute_sync(schema, book_query, variable_values={"id": "1"})
```

In the [worked project](../../examples/typed_client/pyproject.toml),
`authoring/operations.py` uses the generated factory and the
[typed adapter](../../scripts/client_bindings.py) for that same executor.
The query selects the same fields. Moving `title` and `tags` into a fragment
makes the fragment reader responsible for exposing them.

```python
from client_bindings import execute_core_sync
from demo_generated.default import graphql
from demo_generated.sources.authoring.operations import BookQueryVariables
from graphql_desk import read_fragment

book_fields = graphql("fragment BookFields on Book { title tags }")
book_query = graphql(
    "query Book($id: ID!) { book(id: $id) { id ...BookFields } }", (book_fields,)
)
response = execute_core_sync(schema, book_query, BookQueryVariables(id="1"))
if response.data is not None:
    card = read_fragment(book_fields, response.data["book"])
    title = card["title"]
```

Run `uv run python examples/typed_client/verify.py` from the repository root.
It generates the bindings, runs the [complete module](../../examples/typed_client/authoring/operations.py)
with local resolvers and checks that both type checkers reject a missing
or integer `id` and direct access to the masked title. Keep handling
`response.errors` even when data is present.

For source-free deployment, move queries into dedicated authoring roots
and import the generated IDs in your [application](../../examples/typed_client/app.py).
Check the [manifest differences and omitted build](persisted-and-releases.md)
before switching transports.

Python has no tagged templates, declaration merging or JavaScript `undefined`.
Use calls, declarative configuration, generated aliases and omitted dictionary
keys. Do not insert an undefined sentinel, wrap JSON to implement masking, or
assume Python's runtime can verify a phantom reference. Default enum strings and
separate scalar input/output mappings do not coerce response values. Named
multi-operation documents use explicit `operation="Name"`; a fragment-only
document's first definition is its primary fragment.

Do not switch to ID-only imports while still using an AST-only transport. Do not
make `unsafe_read_result` a substitute for response validation. Do not expect
mypy to read Pylance's managed `stubPath`; its SDK-overlay path remains explicit.
The [fragment notes](../implementation/fragment-refs.md) describe conservative
abstract/nullable/absence cases and raw structural-input limits.

## Maturity and platform boundaries

GraphQL Desk requires Python 3.10 or later. CI exercises CPython 3.10–3.14.
The [installed package checks](../release/installable-artifacts.md#windows-11-offline-verification)
cover VS Code desktop 1.141.0 and 1.142.0 on Windows 11 x64, Ubuntu 24.04 x64
and macOS 15 Arm64 with pinned Python and Pylance extensions. Those checks
verify installation and startup. They do not test every Python minor on
every host or establish Marketplace availability.

Remote SSH/WSL/container hosts need their own path/URI and interpreter evidence;
other editors and browser-only VS Code are not initial support promises. Keep
Pylance user-installed under its normal terms. See the exact pins and budgets in
the [support contract](../contracts/support-performance-and-evidence.md).

Those installation checks do not establish live feedback on every platform.
For the default checker, follow the [managed Pyright setup](configuration-and-cli.md#managed-pyright-preview).
If you previously used Pylance, see [upgrade guidance](configuration-and-cli.md#upgrading-from-pylance).
The old writer is retired. Turning off GraphQL Desk’s checker leaves GraphQL
editing available without live Python feedback from GraphQL Desk.

To opt into standalone `.graphql` files, [list them in the project configuration](configuration-and-cli.md#optional-standalone-graphql-documents).
The [saved type cache](configuration-and-cli.md#saved-type-cache) is optional. The
[saved model evaluation](../../examples/saved-generator-evaluation/evidence.json)
is separate from core generation. Neither Ariadne Codegen nor Turms is a
required backend.
