# Static type conformance

The archive replay compiles the published `gql.tada@1.11.4` declarations
with TypeScript 5.9.3 in strict mode. The [source pin](https://github.com/0no-co/gql.tada/tree/cfe64f433bd29ff6f79e462596389b81c6e01aec)
identifies the comparison target. The observation measures the published
artifact, without assuming its declarations match a local source build.

Each pair in `input.json` contains one TypeScript expression or statement
and its Python counterpart. Both use the same schema, query and fragment.
In `reference.json`, `null` means accepted and a number is a compiler
diagnostic code. The Python test generates a real schema-bound factory and
checks the original Python authoring module with strict Pyright and mypy.
Both must reject exactly the lines rejected upstream. The test compares
acceptance, since the three checkers have different error codes.

The 34 pairs cover variables and defaults, nested inputs, enum and list
constraints, alias selection, nullable and conditional fields, union
narrowing, fragment references and masking, scalar helpers and a retained
persisted document. Python uses a tuple for precise fragment composition
and `.get()` for an optional key where TypeScript uses `undefined`.
These fixtures check static consumers. They do not measure editor refresh,
runtime validation, all type-level exports or every possible schema.

## Replay

From the repository root with the locked development environment active,
run the Python test without downloading any reference packages.

```text
python -m unittest tests.test_upstream_types
```

For the TypeScript replay, use Node 22, `tar` and the four exact archives
listed below. The [schema CLI corpus](../upstream_schema_cli/README.md)
already provisions these files. If needed, create the destination inside
the repository and provision only these four packages.

```text
npm --cache .graphql-desk-local/cache/npm --logs-max=0 pack --offline --ignore-scripts --pack-destination .tmp/upstream-schema-cli-archives gql.tada@1.11.4 @0no-co/graphql.web@1.3.4 graphql@16.12.0 typescript@5.9.3
python -m scripts.replay_upstream_types .tmp/upstream-schema-cli-archives
```

Remove `--offline` only if the npm cache lacks an archive. The replay
checks SHA-256 before extraction and deletes the temporary compiler project
on exit. Use `--print` to inspect a candidate observation before updating
the reference. Review every rejection site and the input digest together.
