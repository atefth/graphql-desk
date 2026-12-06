# Published gql.tada runtime corpus

This fixture records observations from [gql.tada 1.11.4](https://registry.npmjs.org/gql.tada/-/gql.tada-1.11.4.tgz)
with its compatible [GraphQL runtime parser pin](https://registry.npmjs.org/@0no-co/graphql.web/-/graphql.web-1.3.4.tgz).
`reference.json` records the exact archive digests and the associated
[upstream source revision](https://github.com/0no-co/gql.tada/blob/cfe64f433bd29ff6f79e462596389b81c6e01aec/src/__tests__/api.test.ts).
The JavaScript replay executes the published artifacts. The ordinary Python
test reads the shared input and recorded observations locally.

The shared case covers parsing the same ASCII source and location, the root
and testing helper surfaces, transitive fragment deduplication, removal of
`@_unmask` during construction, schema-bound construction, retained and ID-only
persisted IDs, and fragment, testing and scalar identity behavior.

The Python API requires an explicit selector for a document with multiple
operations and exposes the selected operation and bound schema as metadata.
The published JavaScript constructor retains the two operations without this
selector. Its ID-only object has an empty definitions array. Python represents
the ID-only value as `PersistedDocument` with just its ID. Static type, editor,
CLI and GraphQLSP evidence remain tracked in [#80](https://github.com/atefth/graphql-desk/issues/80).

## Check or refresh the observation

Create a fresh `.tmp/upstream-runtime-archives` directory within the repository
and run the following from the repository root. Use the first command when
the exact archives need to be prepared. With an existing npm cache, add
`--offline` for a cache-only replay.

```text
npm --cache .graphql-desk-local/cache/npm --logs-max=0 pack --ignore-scripts --pack-destination .tmp/upstream-runtime-archives https://registry.npmjs.org/gql.tada/-/gql.tada-1.11.4.tgz https://registry.npmjs.org/@0no-co/graphql.web/-/graphql.web-1.3.4.tgz
npm --prefix editor run build
node scripts/replay_upstream_runtime.cjs .tmp/upstream-runtime-archives
python -m unittest discover -s tests -p test_upstream_runtime_conformance.py
```

Pass `--print` to the Node replay to produce a candidate replacement for
`reference.json` on standard output. Review it against the source and the
shared input before updating the fixture. The replay verifies both archive
digests and removes its extraction directory on completion.
