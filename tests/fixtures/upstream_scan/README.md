# Upstream scan corpus

The JSON observation comes from executing the unmodified scan analyzer and JSON
and graph renderers embedded in the verified `@gql.tada/cli-utils@1.9.4`
source map with GraphQL.js 16.12.0. The audited modules match the gql.tada
1.11.4 source revision recorded in the observation. TypeScript 5.9.3
transpiles those modules in memory. The replay verifies both archive hashes
and reads GraphQL.js from the pinned editor installation. It writes no files.
[Source correspondence](../../../docs/contracts/support-performance-and-evidence.md).

The shared input is the schema, authored GraphQL text and logical module import
graph. The upstream replay starts at the scan analyzer, after TypeScript
document discovery. The Python test writes equivalent embedded Python calls
and runs `scan_project()`. It checks coverage, all eight rule outputs,
definition hashes and rendered variable defaults, and shared graph edges.
The query matrix includes repeated aliases, nested input defaults, a transitive
fragment with a nested input argument, deprecations, a disconnected import
cycle, wide list defaults and UTF-16 print boundaries.

The comparison uses logical names for language-specific IDs and measures reach
lists by their counts. It keeps rule rank and ignores traversal order within
equal complexity scores. Python also reports all eligible modules, includes
imports of package initializers, reports fragment type-condition edges, and
includes schema labels and source diagnostics. These intentional Python
behaviors are exercised separately from upstream shape differences. The
corpus leaves TypeScript discovery, CLI dispatch and editor behavior to their
own acceptance tests. Scan remains experimental.

Use the editor's lockfile installation and the two exact archives to reproduce
the observation. Run these commands from the repository root after creating
the project-local `.tmp/upstream-scan-archives` directory.

```text
npm --cache .graphql-desk-local/cache/npm --logs-max=0 pack --ignore-scripts --pack-destination .tmp/upstream-scan-archives https://registry.npmjs.org/@gql.tada/cli-utils/-/cli-utils-1.9.4.tgz https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz
npm --prefix editor run build
node scripts/replay_upstream_scan.cjs .tmp/upstream-scan-archives/gql.tada-cli-utils-1.9.4.tgz .tmp/upstream-scan-archives/typescript-5.9.3.tgz
python -m unittest discover -s tests -p test_upstream_scan_conformance.py
```

Use `--offline` with cached archives. Pass `--print` to the replay to emit a
candidate observation to standard output, and review its results before
updating the fixture.
