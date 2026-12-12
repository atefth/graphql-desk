# Retained-source factory artifacts

`generate_factory_artifacts(context, index, *, modules, project_id,
generated_package, scalars=(), enums=(), client_directives=(),
disable_masking=False)` returns immutable `FactoryArtifacts(files, diagnostics)`.
Each `GeneratedFile` has a relative path and text. This pure backend accepts one
schema's complete trusted index and snapshots. It does not write files, import
authoring modules, launch workers or refresh an editor.

`generate_project_factory_artifacts(config, contexts, index, *, modules,
project_id)` assembles all configured schemas into one immutable artifact set.
It reuses captured `ProjectConfig` settings and requires exactly one context per
configured schema. Each schema retains its scalar/enum mappings and masking
policy; client directives follow the shared project setting. No configuration or
schema is reloaded.

Saved artifacts use private modules under `<package>._documents.<schema>.dN` for both
entry points. Multiple documents in one schema can share their input and enum
declarations through that package's initializer. The generator keeps declarations
local when a schema type could shadow a document module, when sharing would
introduce an oversized stub, or when opaque owners need to load independently
of configured type imports. Typed export facts combine aliases from different schemas into the
same `<package>.sources.<source_module>` companion. Same-basename source modules
retain their full package paths; conflicting normalized public aliases reject
rather than silently choosing a schema. Configured output, context, source/index
identity and package-parent failures reject atomically. Resolver/index/parser
errors still return no files; semantic validation has the bounded recovery below.

When the projected document and source files exceed the editor file budget,
the editor can pack declarations into an existing source companion. Eligible
Python modules have at most two bound documents from one schema, including at
most one primary fragment. Packing uses short private imports and module-local
names for nested types when those names cannot collide with schema or export
names. Consumers should use the public binding aliases. Private type names
can change between generations. If the combined declarations exceed the byte
budget, the generator falls back to separate modules. Both the runtime and
stub files count toward the publication limit.

To check the publication budget, build the editor with `npm run build` in
`editor/` and use the repository's editable Python environment. From the same
directory, set `GRAPHQL_DESK_PUBLICATION_PROFILE` to `small` or `large` for one run of
`node --test --test-name-pattern="publish the deterministic" test/analysisGenerations.test.cjs`.
The check generates the seed-1 fixture, sends it through the Python worker
and verifies the selected generation on disk. It reports the file count and
stored artifact bytes including ownership headers. The manifest has a separate
budget. The test uses a mock settings owner and a ten-minute worker timeout.
It does not measure live Pylance behavior or enforce the latency budgets.

Original-AST GraphQL validation runs before rendering. Dependency collection
and type rendering reuse the runtime operation nodes when the original owner,
kind and name match. Fragments use their indexed definitions because runtime
composition can remove `@_unmask`. A single selection alternative with unique
response names needs only those names for ordering. Repeated names and
multiple alternatives still compare the full field keys.

A semantically invalid
indexed document and its fragment dependents receive nominal, abstract
`Unavailable` views instead of trusted result/variable types. Existing companion
Result/Variables/FragmentRef aliases remain importable as that error view, alongside
a binding-specific Unavailable alias. The view permits read-only AST metadata
inspection but cannot enter a typed executor, expose result keys or be constructed
as a result fixture. Runtime factories still return the ordinary carriers.

Independent valid documents, including calls in the same source module and other
schemas, retain their declarations. Identical constructor signatures involving an
unavailable owner coalesce conservatively, including fragment-dependent signatures,
with explicit diagnostics. Stale facts, unsafe output identities, invalid schema
or mapping preludes and collisions remain atomic failures. Syntax/resolver/index
recovery, ownership-aware publication and the full invalid-buffer lifecycle remain
open.

The generated `<package>.<schema>.graphql` runtime callable delegates to the
ordinary schema-bound constructor. Its stub correlates exact decoded source,
literal operation selection and fixed ordered tuples of nominal fragment document
views with result/variable declarations. Importing `graphql as gql` uses that same
binding. The schema module also exports schema aliases. Public source companions
follow `<package>.sources.<source_module>` and export normalized binding aliases
such as `BookQueryResult`, `BookQueryVariables` and `BookFieldsFragmentRef`.
Private per-document modules keep schema preludes separate without text slicing.

Runtime values stay ordinary `TypedDocument` carriers. Checker-only return views
attach the actual composed AST shape, selected operation, schema metadata and
fragment-owner identity. Exact AST declarations consume the real runtime AST,
including primary `@_unmask` removal; they do not reparse printed GraphQL or
construct runtime subclasses. Source companions never import the authoring modules.

Inline, adjacent, raw and escaped literals can select precise overloads. Tested
top-level `Final` and `Literal` sources also work in both pinned checkers,
including qualified `typing` and `typing_extensions` annotations. Precision
warnings recognize only proven external annotation identities and stable module
bindings; captured, rebound or mutated markers remain conservative. Ordinary
aliases, concatenations, nonliteral selectors and fragment lists receive explicit
precision diagnostics because their checker types can widen. Warnings point to
the source, fragment-collection or operation operand using physical Python line
and UTF-8 column offsets, including Unicode and CRLF source. Fixed tuples carry
exact fragment order and arity for precise overload selection.

The general `str` fallback exposes a private read-only protocol containing only
`ast`, `operation_name` and `schema_name`. It carries no trusted result/variable
generics and cannot satisfy a precise `TypedDocument` client or assignment. Both
checkers also accept incorrect known constructor arguments through this opaque
fallback; the constructor call itself is not statically rejected. Source
diagnostics remain required. Dynamic AST execution and untyped fragment
composition still use the original runtime carriers without wrappers or copies.
Owner-bound `source-not-static` and indexed
`invalid-fragments`/`unavailable-fragment` failures can retain independently valid
factory artifacts when at least one valid indexed owner remains. Recovery also
admits a literal unknown operation selector at its exact keyword value and an
operation supplied as a fragment at its exact reference span. Both require the
failed call's verified source map and a distinct valid target/owner; the regular
opaque factory fallback remains available without precise aliases. Recovery
requires current, disjoint owner records, explicit failure provenance and bounded
diagnostic spans; all original diagnostics remain.
Rejected owners receive no invented precise overloads or companion aliases;
imports of absent aliases still fail honestly. The ordinary opaque fallback
remains available, while an existing precise overload may still match a
checker-known Literal even when the resolver could not resolve the source.
Known indistinguishable constructor signatures and normalized companion-binding
collisions remain fatal. Resource, unknown-binding, unclassified dependency,
unattributed, structural, stale-snapshot and schema/context failures remain fatal.
This bounded recovery does not complete live inference or invalid-buffer
acceptance. Together with the precision and recovery fixtures, the factory
artifact criteria in #36 are complete; broad live typing and invalid-buffer
acceptance remain under #38 and broader TYPE-01. Hosted Stage 1 gate #42 passed.

Source maps verify decoded contributions against supplied snapshots before
emission. Schema/context/dependency mismatches, unsafe names, normalized alias or
file collisions, and ambiguous fragment signatures reject atomically. Identical
operation signatures can deduplicate, but identical fragment call signatures with
distinct owner identities cannot be distinguished by a literal overload and
produce a diagnostic. Invalid top-level generation arguments raise `ValueError`.
Precision and validated owner-bound recovery diagnostics can accompany usable
files; fatal indexed generation errors return no files. A future publisher must
enforce ownership, freshness and batch recovery before writing any returned artifact.

The generated callable protocol also includes the [scalar member](scalar-helpers.md)
using the same schema declarations and configured input aliases once. The runtime
factory remains the ordinary schema-name binding.

The editor publishes artifact diagnostics in a GraphQL Desk collection, merged by
source URI across workspace roots. Current analysis replaces each root's warnings;
source/config invalidation, root removal and disposal clear the relevant entries.
View-only editor changes retain published warnings. The focused factory-precision
host verifies warning code, severity, message and operand range, repair clearing,
and the resulting Pylance hovers and type errors on VS Code 1.141.0 and 1.142.0
with Python 2026.10.0 and Pylance 2026.4.1. The 1.142.0 host also runs two-root
checks for exact warning ranges, precise controls, repair and warning
restoration, dirty-buffer preservation, and removal of one root while preserving
the other. The host records the loaded Python, Pylance, debugpy, and python-envs
versions and verifies their extension paths stay inside that run's isolated
extensions directory.

A prior local VS Code 1.141.0 multi-root pass used a temporary replay harness
guard change at source revision `475e808`, before this two-root check was
included in the committed runner. Its log is `.tmp/issue351-host-141-full.log`,
with sanitized versions and assertions in `.tmp/issue351-local-observation.json`.
The run used copied pinned extensions Python 2026.10.0, Pylance 2026.4.1,
debugpy 2026.6.0, and python-envs 1.40.0; it was local replay evidence, not
hosted CI.

Fresh isolated replays with the pinned dependency cache remain mixed: that
1.141.0 replay passed the full two-root fixture, but a subsequent 1.141.0 run
and an un-intercepted 1.142.0 run failed with Pylance's unhandled
`python/inExperiment` request before hovers became available. One controlled
1.142.0 probe used a temporary copy of the extension to intercept and suppress
the first GraphQL Desk `python.analysis.restartLanguageServer` dispatch during
startup. It recorded one dispatch at `2026-11-04T18:55:19.098Z`; the full
two-root fixture passed, including warning ranges, inference, repair,
restoration, dirty-buffer preservation and root removal. The host also passed
the post-repair assertion that no quarantine protocol failure was logged. The
probe log and dispatch record are `.tmp/issue351-restart-ab-effective/host-output.log`
and `.tmp/issue351-restart-ab-effective/restart-intercepts.jsonl`. This single
suppressed run is consistent with a startup-restart race, but does not establish
causation.

The current candidate removes that initial explicit restart for managed
project-config publishing; the project-config and Python stubPath updates still
select the completed generation, while unowned fixed-path and shutdown restart
paths remain. One isolated candidate host run on each VS Code 1.141.0 and
1.142.0 passed the full two-root checks with the same pinned extension versions.
Both runs recorded three warnings, no quarantine protocol failures, and isolated
extension paths. Their logs are `.tmp/issue351-candidate-host/host-141.log` and
`.tmp/issue351-candidate-host/host-142.log`. The 1.141.0 candidate run used a
temporary runner with the same two-root guard now in the committed harness.
These local runs support the candidate but are not hosted CI, and the earlier
protocol failures remain unexplained. CI must run the two-root host on both
versions at the exact candidate head; compatibility follow-up #351 stays open
until that matrix passes. This focused acceptance does not claim the full
TYPE-01 gate or broad API/live-typing parity.

Valid primary fragments also emit a bound `read_<binding>` function in their
source companion. The generated document view carries a separate recursive,
read-only input projection and a checker-only reader property. Result types stay
mutable. The public `read_fragment(document, data)` and bound helpers return the
original object without reading metadata, copying data or inserting markers.
Rejected fragment owners do not export readers. Schema/helper alias collisions
reject atomically. See [reader limits](fragment-refs.md).

Valid operation and fragment companions also export `<Binding>FixtureInput` and
`unsafe_read_<binding>_result`. Generated document stubs retain their ordinary
typed carrier view and add fixture-input metadata; runtime factories remain
unchanged. Root/testing `unsafe_read_result` uses typed fixture inputs, and native
bound helpers supply literal context. Rejected owners export neither fixture
inputs nor unsafe helpers. See [unsafe fixture limits](fragment-refs.md).

Configured scalar input/output and enum symbols also receive captured-local
preflight. Supported classes, aliases and reexports retain ordinary generated
imports; captured missing/non-type/unsupported exports reject atomically without
importing project code. Uncaptured dependencies remain unverified and must be
resolved by the consuming checker/runtime. This is not complete Python type
compatibility or external stub discovery.

Seventeen focused tests check unchanged original Python source with both strict
checkers and actual generated runtime imports, generic client inference and
negative variable/result cases, exact ASTs, explicit fallback limits, aliases,
source packages, diagnostics and stale/collision failures. Dynamic discovery,
persisted helpers, complete reader precision, writer integration,
incremental generation and the full editor/client matrix remain separate work.
No broad typing or API gate has passed; hosted Stage 1 live-typing story #42 has passed.
