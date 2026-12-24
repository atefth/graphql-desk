# Guide coverage and remaining acceptance

Use the [coverage table](#requirement-to-exampleevidence-map) for guide topics
and the [conformance index](#migration-checks-and-remaining-limits) for all twelve
parity requirements. The [worked verifier](../../examples/typed_client/verify.py)
checks saved generation and client behavior. The [installed package checks](../release/installable-artifacts.md#windows-11-offline-verification)
exercise fresh wheel and VSIX installations and editor startup.

## Executable worked evidence

```console
uv run python examples/typed_client/verify.py
```

Locally verified on 2026-11-06 with CPython 3.13.7, Windows 11, mypy 2.4.0,
Pyright 1.1.414 and the repository's provisioned dependencies. This command
generated output from the original source, checked positive and deliberate
negative typing cases, executed local graphql-core/gql clients, checked fragment
identity and partial errors, and built/checked/imported a source-free wheel.
No new environment, dependency install, external server or VS Code host was used.

The verifier's success message is a scoped result. It is not a new measurement
for all Python minors or host operating systems. The wheel is built and imported
as an archive, not installed into a clean consumer environment by this example.

The [clean wheel verifier](getting-started.md#verify-a-clean-wheel-install)
exercises the installed console command from both a direct wheel and a wheel
rebuilt from the source archive. Each fresh runtime-only environment verifies
that interactive setup preserves existing project metadata and source, that an
unknown field is reported, and that the repaired source produces a result
stub and runs against a local schema. This also ran locally on Windows 11
with CPython 3.13.7 and uv 0.13.2.

## Live typing with managed Pyright

The [installed Windows runs](https://github.com/atefth/graphql-desk/issues/355#issuecomment-8034607056)
used VS Code 1.141.0 and 1.142.0 with Pylance active. The
[editor fixture](../../editor/test/managedFeedback.host.cts) changes an unsaved
selection from `label: name` to `label: nickname`. In a second, unchanged Python
file, the hover becomes nullable and **GraphQL Desk Pyright** reports a return
type error. Selecting a missing field clears the previous result. Repairing the
query restores feedback. Editor Doctor verifies the current checker and imports.

The [shutdown check](../../editor/test/run-host.cts) verifies that the reader
directory disappears and a user file survives. Separate tests cover
[missing dependencies and delayed exit](../../editor/test/managedTyping.test.cts)
and [restart while a reader still uses its files](../../editor/test/managedRecovery.test.cts).
See [setup and recovery](configuration-and-cli.md#managed-pyright-preview)
before testing this in an existing project.

## Config routing and owner-record replacement

The [Pylance writer was retired](https://github.com/atefth/graphql-desk/pull/462).
The following history records that workflow, including failures and outstanding
checks at the time of each run. For current behavior see [managed Pyright](#live-typing-with-managed-pyright).
The [custom stub path replay](../implementation/doctor.md#reproduce-the-custom-stub-path-check)
and [Doctor results](https://github.com/atefth/graphql-desk/issues/65#issuecomment-7017916279)
also cover that earlier route.

For [#329](https://github.com/atefth/graphql-desk/issues/329), the initial independent
editor suite passed **472 tests** on 2026-11-06. After the standalone-folder
correction below and deterministic polling-fixture correction, the combined
independent suite passed **479 tests**, with no failures, skips or cancellations.
The connected [project-config](../../editor/test/projectPyrightConfig.test.cts),
[managed-setting](../../editor/test/managedStubPath.test.cts) and
[lifecycle](../../editor/test/extensionLifecycle.test.cts) fixtures cover routing
and interrupted owner writes.

One local Windows development-host run passed all seven phases in VS Code
1.142.0: config-empty startup, late JSON creation, permanent folder choice,
hidden Workspace choice, JSON precedence over TOML, JSON removal selecting TOML,
and JSON recreation restoring precedence. It checked precise nullable and
non-null typing, deliberate type errors and the exact native config path.
Python's public API selected the same CPython **3.10.18** before and after the
run. The isolated profile used copied Python **2026.10.0**, Pylance **2026.4.1**,
debugpy **2026.6.0** and Python Environments **1.40.0**, with application extension
updates disabled and Pylance Trace enabled; final versions and paths matched.
Real deactivation restored user settings/configs while preserving unsaved text,
source bytes and user files.

That seven-phase run used a workspace file. A standalone folder exposes one
physical setting through both Workspace and WorkspaceFolder views. The owned
write advances both only when their observed values equal its exact target and
there is currently one folder with no workspace file, including no untitled
workspace. Global and independent workspace choices remain separate. Actual
manager/dispatcher regressions cover this distinction; final hosted folder-mode
checks are required rather than inferred from the workspace-file run.

Owner replacement uses one exclusively created stage and at most four async
attempts, waiting 50/100/150 ms between retries. Each attempt rechecks phase,
trust, dirty buffers, settings/config/state, native identity, bytes and ancestry.
Cold scanning stops at a 4,096-entry budget; unknown or unverifiable stages are
preserved and block further allocation. The earlier Windows failure's
lock-versus-permission cause remains unproved.

The physically verified config-empty fixture stayed within the explicitly
approved `E:/code/gql.py` boundary and was removed, along with its isolated host
profile. This local-only harness is not a published general runner. This proves
a source extension in an installed editor's **development host**, not an
installed VSIX or all-platform acceptance. That run did not resolve
[reader retention](https://github.com/atefth/graphql-desk/issues/355)
or establish release compatibility.

The next exact-head hosted run at `c048ce8` completed with **22 successes and
7 failures**, including the aggregate check. Four editor failures exercised
unsaved GraphQL-only TOML changes; two factory hosts failed after a lower-priority
Python setting was changed and quickly restored. These failures are retained in
[run 42199145008](https://github.com/atefth/graphql-desk/actions/runs/42199145008);
they are not waived or counted as parity passes.

Actual manager regressions reproduced dirty unrelated TOML blocking both a JSON
route and a fallback route. Read-only route detection now follows physical config
precedence, with Native snapshot and trust checks after awaited inspection.
Absence of a Pyright table permits fallback acquisition even if the GraphQL-only
buffer is dirty; effective Pyright writers and all other write/cleanup paths
still require clean buffers. Fourteen focused cases passed independently and all
**492 editor tests** passed locally, without skips or cancellations. Fresh hosted
acceptance is still required.

Actual manager and generation-publisher replays also reproduced the interrupted
routing-release case: a Python setting restored during native verification or
finish left an outdated saved choice and prevented a fresh manager from
recovering. Routing-release recovery now captures and guards the latest user
choice after validating the owned/original project config. It preserves every
Python layer through release; only fresh authorized setup can mirror its own
setting again. A string naming a former generation is treated as the user's
choice, not proof of ownership. The old manager loses its publication capability
as soon as release intent is durable; retained generation and staging proof is
not discarded. Fifteen focused recovery and safety cases passed independently;
the combined configured editor suite passed **507 tests**, with zero failures,
skips or cancellations. This does not relax active/setup/rotation checks or prove
reader lifetime safety. Hosted acceptance of those corrections remains required.

At `75e08fa`, the next hosted run passed **27 jobs**; the TOML restart host and
aggregate failed. After restart the config selected g-4 while its Python mirror
selected g-5, and cleanup rejected the mismatch. There was no missing-file or
watcher-crash evidence. Actual manager/generation replays reproduced a consistent
defect: normal cleanup could save the old selection while rollback had already
changed the config but was still updating Python. The precise hosted interleaving
was not recorded and remains unproved.

Normal cleanup now waits on the existing selection queue, journals the verified
current config/Python pair, and revokes the old capability after release intent
is durable. It clears only its matching generic selection record, checked inside
the existing state-update queue. Cold cleanup also guards the owner/phase record
through native verification and preserves generation/staging provenance instead
of orphaning retained reader files. All **523 configured editor tests** passed,
with zero failures/skips/cancellations; 16 new regressions passed independently.
Fresh exact-head hosted checks remain required before merge. Stable default
activation, cold stable selection and reader retirement remain separate gates.

At `eb9da9f`, hosted checks again passed **27 jobs**; the VS Code 1.142 factory
host and aggregate failed. Its trace reported an owner-phase/Python-settings guard rejection followed by
a pending owner-write block. Real manager replays reproduced source freshness
expiring after an owned record was renamed or while its Memento write awaited.
That stranded the published record and prevented later edits or cold acquisition.
This is a demonstrated defect consistent with the trace, not proof of the exact
hosted interleaving.

Semantic freshness still gates initial intent admission and the existing guarded
selector path; journal completion alone authorizes no config, Python or type
selection. Once the exact owned rename has committed, only that record's Native and
Memento pairing may complete under unchanged phase, lifecycle, config, Python,
trust, dirty-buffer and Native proofs. Target proof exceptions remain fatal.
A proven unselected stale intent is restored to its known prior active owner;
the exact paired Memento and descriptor-derived owner identity protect that
handoff and every replacement retry. Failed reconciliation revokes management
and preserves uncertain records. This reuses the existing writer and selection queue, with no new
journal, prefix-based adoption or general compare-and-swap claim.

All **541 configured editor tests** passed, with zero failures/skips/cancellations.
The 18 new regressions cover five cancellation boundaries and thirteen foreign,
dirty, lifecycle, Native and state changes. Four published-stage cases and two
handoff negatives failed before their corrections. Original-instance recovery,
immediate cold acquisition, a later valid edit and subsequent cold acquisition
are checked together, preserving prior reader records and rejecting stale
config/Python/type selection. Root independently passed all 18 new cases; the
peer passed those plus the existing Native-verification case. Exact-head hosted
acceptance remains required; no timeout or assertion is waived.

At `105857a`, 27 hosted jobs passed, including both factory hosts. The TOML host
stopped before its schema edit because the initial non-null polling predicate
called `includes` on a missing observation's `text`. Its generation reader can
return a no-text record while no generation is selected or an owned file is
temporarily absent; the trace does not identify which branch occurred. The
predicate now guards optional text, matching the existing nullable predicate.
Replaying the actual predicate reproduces the old exception for both pending
shapes and verifies that they now keep polling, while String succeeds and
nullable/Unknown observations do not. All type, stub, setting-mirror and timeout
checks remain unchanged. This fixture correction does not prove reader safety.

## Requirement-to-example/evidence map

| #81 area | Documentation and runnable evidence | Boundary |
| --- | --- | --- |
| Install/setup | [Getting started](getting-started.md), [clean wheel verifier](../../scripts/check_distributions.py), [project-init contract](../implementation/project-init.md), [package tests](../../tests/test_package.py), [init tests](../../tests/test_cli_init.py) | Offline direct- and rebuilt-wheel installs cover the CLI and a local project. Marketplace and release acceptance remain separate. |
| Same-source typing/client/errors | [Worked original source](../../examples/typed_client/authoring/operations.py), verifier, [client fixtures](../../tests/test_client_bindings.py) | Local core and gql execution; broader bindings cover mutations/subscriptions/cancellation. No network-transport or arbitrary-client inference promise. |
| Fragment helpers | [Typing guide](typing-and-fragments.md), verifier, [reader fixtures](../../tests/test_fragment_helpers.py), [tuple helper fixtures](../../tests/test_testing_helpers.py) | Runtime identity and precise saved-reader path demonstrated. Live SDK tuple overlays and conservative abstract/raw-input cases use their own fixtures; this example does not create an automatic mypy overlay. |
| Retained/omitted persisted builds | [Release guide](persisted-and-releases.md), [ID-only app](../../examples/typed_client/app.py), verifier, [wheel tests](../../tests/test_release_artifacts.py), [manifest tests](../../tests/test_persisted_manifest.py) | Real local wheel and isolated archive import; no universal APQ protocol, server registration or complete distribution matrix. |
| Config/CLI/doctor | [Command guide](configuration-and-cli.md), [CLI tests](../../tests/test_cli.py), [captured doctor tests](../../tests/test_doctor_worker.py), [live checker evidence](#live-typing-with-managed-pyright) | Both pinned Windows editors reported ready on the tested route. Terminal Doctor exited 1 without an attached editor. |
| Internal exports | [API guide](api-and-compatibility.md), [full internal reference](../implementation/internal-api.md), [internal fixtures](../../tests/test_internal.py) | Advanced surface without a stability promise. Explicit loads and subscriptions own their side effects. |
| Diagnostics and scan | [Command guide](configuration-and-cli.md), [scan acceptance fixture](../../tests/fixtures/scan_acceptance/README.md), [scan tests](../../tests/test_scan_acceptance.py), [upstream scan comparison](../../tests/fixtures/upstream_scan/README.md) | Experimental static analysis covers the supplied source and import graph. Runtime usage can differ. |
| Maturity/platform/migration | [Migration example](api-and-compatibility.md#migrate-from-untyped-python-or-gqltada), [support contract](../contracts/support-performance-and-evidence.md), [CI workflow](../../.github/workflows/ci.yml) | Desktop startup evidence covers the pinned editors on Windows 11, Ubuntu and macOS. Remote workspaces remain unverified. |

Useful focused replays in the locked environment:

```console
uv run python -m unittest tests.test_client_bindings tests.test_fragment_helpers tests.test_testing_helpers
uv run python -m unittest tests.test_release_artifacts tests.test_persisted_manifest
uv run python -m unittest tests.test_cli tests.test_doctor_worker tests.test_internal
```

These are links/commands to maintained acceptance fixtures, not a claim that all
were rerun on every platform for this documentation change. The worked verifier
was run locally; its helper binding is copied from the existing maintained file.

## Migration checks and remaining limits

The [requirements ledger](../parity-plan.md#requirements-ledger) defines each
row's acceptance criteria. The links below locate the evidence for review.
The upstream comparisons use [gql.tada 1.11.4](../audits/gql-tada-source-audit.md)
and [GraphQLSP source at `5f277f3`](../audits/graphqlsp-source-audit.md).
The [published package comparison](../contracts/support-performance-and-evidence.md#additional-published-source-audit-actually-completed)
explains why npm GraphQLSP 1.17.5 lacks the pinned source's richer hover,
quick fixes, extraction, references and rename. The CLI's GraphQLSP 1.18.0
dependency applies only to the CLI replay.

When migrating a document with multiple operations, [select the operation
explicitly](../../tests/fixtures/upstream_runtime/README.md). Python's
ID-only `PersistedDocument` has no AST. Use a tuple of fragments for
[precise static typing](../../tests/fixtures/upstream_types/README.md).

| Requirement | Comparison or acceptance check |
| --- | --- |
| API-01 | [Runtime exports, AST and operation selection](../../tests/fixtures/upstream_runtime/README.md), [client bindings](../../tests/test_client_bindings.py), [internal API](../../tests/test_internal.py) |
| SRC-01 | [Static discovery](../../tests/test_source.py), [Python source ranges](../../tests/test_source_maps.py), [standalone files](../../editor/test/standaloneDocuments.host.cts) |
| TYPE-01 | [34 accepted and rejected TypeScript, Pyright and mypy cases](../../tests/fixtures/upstream_types/README.md), [live edit and recovery](#live-typing-with-managed-pyright) |
| EDIT-01 | [GraphQLSP completions, fixes, references and rename](../../tests/fixtures/upstream_editor/README.md) compare service results. [Hovers](../../editor/test/features.host.cts) and [fragment extraction and rename](../../editor/test/renameProtocol.host.cts) exercise the editor separately. |
| FRAG-01 | [Fragment graph](../../tests/test_fragments.py), [reads and masking](../../tests/test_fragment_helpers.py), [testing helpers](../../tests/test_testing_helpers.py). Global `disable_masking` remains a preview. |
| SCALAR-01 | [Scalar and enum mappings](../../tests/test_scalar_types.py), [runtime identity](../../tests/test_upstream_runtime_conformance.py) |
| PERSIST-01 | [Manifest differences](../../tests/test_upstream_persisted_cli.py), [retained and omitted documents](persisted-and-releases.md), [archive checks](../../tests/test_release_artifacts.py) |
| SCHEMA-01 | [Local inputs](../../tests/test_schema_loading.py), [remote schemas](../../tests/test_schema_url.py), [editor snapshots](../../tests/test_editor_snapshot.py) |
| CLI-01 | [Schema and persisted CLI replays](../../tests/fixtures/upstream_schema_cli/README.md), [diagnostics](../../tests/test_cli_check.py). [Init](../../tests/test_cli_init.py) and [Doctor](../../tests/test_doctor.py) remain works in progress. |
| SCAN-01 | [Experimental analyzer comparison](../../tests/fixtures/upstream_scan/README.md), [Python discovery and reports](../../tests/fixtures/scan_acceptance/README.md), [field-use heuristic](../../tests/test_field_usage.py) |
| PERF-01 | [Workload fixtures](../../tests/test_performance_fixture.py) check benchmark inputs. Actual latency and invalidation must meet the [budget](../contracts/support-performance-and-evidence.md#measurable-responsiveness-contract) in [#77](https://github.com/atefth/graphql-desk/issues/77). |
| PACK-01 | [Installation matrix](../release/installable-artifacts.md), [dependency and license checks](../release/third-party-notices.md), [worked example](#executable-worked-evidence), [hosted checks](../../.github/workflows/ci.yml) |

Replay the paired checks from the repository root with the locked Python and
editor dependencies installed. Each upstream fixture README above also lists
the archives and commands for independently reproducing the reference values.

```console
uv run python -m unittest tests.test_upstream_runtime_conformance tests.test_upstream_types tests.test_upstream_schema_cli tests.test_upstream_persisted_cli tests.test_upstream_scan_conformance
npm --prefix editor run build
node --test editor/test/upstreamEditor.test.cjs
```

These comparisons cover [#80](https://github.com/atefth/graphql-desk/issues/80)
and support [guide acceptance](https://github.com/atefth/graphql-desk/issues/81).
Passing them alone cannot establish the performance budget or close the
[full parity epic](https://github.com/atefth/graphql-desk/issues/1).
