# Published gql.tada schema and persisted CLI corpus

This observation comes from the unmodified `gql.tada@1.11.4` package binary.
The replay verifies every archive hash before unpacking the exact resolved
dependency set. It calls the bin with both streams captured and uses no
lifecycle scripts or network access. The CLI loads its declared compatible
GraphQLSP dependency at version 1.18.0. The schema cases exercise schema loading,
printing and output routing. Editor behavior remains tied to the separate
GraphQLSP source pin. [Upstream runner](https://github.com/0no-co/gql.tada/blob/cfe64f433bd29ff6f79e462596389b81c6e01aec/packages/cli-utils/src/commands/generate-schema/runner.ts).

With both streams captured, the published command rewrites the configured SDL
when no output is specified. Its terminal adapter treats stdout as a pipe
destination when stderr is a terminal and GitHub Actions mode is inactive.
GitHub Actions mode sends status to stderr while keeping the configured
destination. GraphQL Desk sends SDL to redirected stdout and preserves the
configured file in both cases. [Upstream terminal adapter](https://github.com/0no-co/gql.tada/blob/cfe64f433bd29ff6f79e462596389b81c6e01aec/packages/cli-utils/src/term/tty.ts).

Both commands write equivalent SDL to an explicit output file, support the
two-word command alias and accept raw introspection JSON. GraphQL Desk also
accepts the GraphQL response wrapper `{"data":{"__schema":…}}`. Both reject
malformed SDL before generating a file. The Python test invokes
`python -m graphql_desk` and compares parsed output schemas so differences in
whitespace do not imply schema changes. It uses the recorded observation and
requires only Python.

The persisted cases exercise TypeScript discovery with both a document
argument and a type-only reference. The Python CLI uses bindings for both.
The comparison covers a shared fragment imported through two other fragments,
duplicate IDs, normalization, Unicode and removal of `@_unmask`. Three outcomes
differ for pre-existing manifests.

| Case | gql.tada 1.11.4 | GraphQL Desk |
| --- | --- | --- |
| Same ID for different operations | Last operation wins | Rejects and preserves the previous file |
| No persisted operations | Leaves the previous file untouched | Writes an empty manifest |
| Dynamic ID alongside a valid ID | Warns and writes only the valid entry | Rejects and preserves the previous file |

With `--fail-on-warn` both commands reject the dynamic ID and leave the
manifest untouched. Python already treats incomplete discovery as an error.

To refresh the observation, put the exact archives listed in `reference.json`
in the project-local archive directory. Use the commands below from the
repository root after creating the destination directory. Remove
`--offline` only if the exact archives are absent from the local cache.

```text
npm --cache .graphql-desk-local/cache/npm --logs-max=0 pack --offline --ignore-scripts --pack-destination .tmp/upstream-schema-cli-archives gql.tada@1.11.4 @gql.tada/cli-utils@1.9.4 @gql.tada/internal@1.2.2 @0no-co/graphql.web@1.3.4 @0no-co/graphqlsp@1.18.0 graphql@16.12.0 typescript@5.9.3
npm --prefix editor run build
node scripts/replay_upstream_schema_cli.cjs .tmp/upstream-schema-cli-archives
node scripts/replay_upstream_schema_cli.cjs .tmp/upstream-schema-cli-archives --persisted
python -m unittest tests.test_upstream_schema_cli tests.test_upstream_persisted_cli
```

Pass `--print` to emit a candidate reference to standard output. This corpus
covers subprocess capture and explicit file destinations. It leaves native
terminal interaction, remote schemas and other commands to separate tests.
