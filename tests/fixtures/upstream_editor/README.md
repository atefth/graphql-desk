# Editor comparisons against GraphQLSP source

The replay executes selected functions from
[GraphQLSP 5f277f3](https://github.com/0no-co/GraphQLSP/tree/5f277f3fd444af4e7175c3e9afefd73cad465b5d).
Its manifest says 1.17.5, but the [published package differs from the source](../../../docs/audits/graphqlsp-source-audit.md).
The fixtures and schemas in `reference.json` are adapted from that repository
under its [MIT license](LICENSE).

The replay verifies the SHA-256 digest of each archive before extracting it.
It transpiles the selected modules with the editor's locked TypeScript 5.9.3
and uses the same GraphQL 16.12.0 and graphql-language-service 5.7.0 as Desk.
It loads each project's tsconfig and builds a TypeScript program from the
fixture sources at the paths used by upstream tests. The plugin functions
receive the project config and a language service exposing `getProgram`.
Two upstream test files and ten completion probes define the scenarios.
The recorded values come from direct calls to the pinned source functions.

- [Completions](https://github.com/0no-co/GraphQLSP/blob/5f277f3fd444af4e7175c3e9afefd73cad465b5d/packages/graphqlsp/src/autoComplete.ts)
  use the code-fixes schema and a new fixture with a cursor marked by `|`.
  The replay calls `getGraphQLCompletions` at each cursor and records the
  ordered insertion strings. The paired test checks the entire Python token
  range, including the rest of the name after the cursor. Desk preserves a
  colon already present in an argument and inserts a single name after
  `...` when upstream offers both a bare name and a prefixed variant.
  Desk checks siblings in the enclosing selection or argument list so an
  alias elsewhere cannot hide a valid choice. The separate editor tests
  cover blank positions, directives and imports.
- [Code fixes](https://github.com/0no-co/GraphQLSP/blob/5f277f3fd444af4e7175c3e9afefd73cad465b5d/test/e2e/code-fixes.test.ts)
  cover two misspelled fields and three deprecated fields. The comparison
  maps Desk's validation and deprecation codes to 52001 and 52004. It checks
  the diagnostic token, exact replacement span, action titles and ordered
  replacements, including a choice of two suggestions and a deprecation
  with no suggestion. It trims surrounding diagnostic whitespace upstream.
- [Fragment references](https://github.com/0no-co/GraphQLSP/blob/5f277f3fd444af4e7175c3e9afefd73cad465b5d/test/e2e/references.test.ts)
  cover a definition, local spread, imported spread, second independent
  definition with the same name and its spread. Those are indices 0 through
  4 in `targets`. At each location the replay checks the rename trigger span
  and verifies that references and rename return the same set of name spans.

The editor test runs the Python analysis worker on equivalent `gql` calls
and invokes Desk's language features on those snapshots. Completion probes keep their
original spacing. The other cases strip GraphQL whitespace and comments
before embedding the documents in Python. Fragment arguments use tuples
and Python imports. The test verifies the module,
document version and span of every returned fragment location. This covers
service behavior only. It does not start tsserver or VS Code, apply edits to
the workspace, or test the published GraphQLSP package.

## Reproduce

From the repository root with the Python development environment installed,
Node 22.17.1 and `tar`, run the paired test against the checked-in observations.

```text
npm --prefix editor ci --ignore-scripts --no-fund --no-audit --cache .graphql-desk-local/cache/npm --logs-max=0
npm --prefix editor run build
node --test editor/test/upstreamEditor.test.cjs
```

To reproduce the upstream observations, create the empty repository-local
directory `.tmp/upstream-editor-archives` and fetch these six inputs. Use
`curl.exe` on Windows PowerShell. Once the archives are present, the replay
runs offline and removes its extracted files.

```text
curl -fLsS https://codeload.github.com/0no-co/GraphQLSP/tar.gz/5f277f3fd444af4e7175c3e9afefd73cad465b5d -o .tmp/upstream-editor-archives/graphqlsp.tar.gz
npm --cache .graphql-desk-local/cache/npm --logs-max=0 pack --ignore-scripts --pack-destination .tmp/upstream-editor-archives gql.tada@1.11.4 @gql.tada/internal@1.2.2 @0no-co/graphql.web@1.3.4 @sindresorhus/fnv1a@3.1.0 lru-cache@11.5.1
node scripts/replay_upstream_editor.cjs .tmp/upstream-editor-archives
```

Pass `--print` to emit a candidate reference instead of comparing. Remove
the downloaded archives when finished. If GitHub regenerates its source
archive with different bytes, verify the revision before revising its hash.
