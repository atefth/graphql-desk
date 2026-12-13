# Read-only editor worker

Launch the installed package with an explicitly selected absolute interpreter:
`python -I -X utf8 -m graphql_desk.editor_worker`. The trusted editor caller owns
workspace authorization, interpreter selection, process lifetime and cancellation.
The worker performs finite acquisition and pure analysis. Only an explicit refresh
fetches a prepared remote schema; it does not execute project Python or write files.

The extension sets `GRAPHQL_DESK_COMPACT_OPERATIONS=1` only in the worker's
environment. Older workers ignore it. The reply format stays fixed for the
lifetime of the process.
When a Python call defines exactly one operation and no other local definitions,
its source already contains the entire operation. The compact reply omits
`printed` from both `index.selected_operation` and the matching entry in
`index.definitions`. Imported fragments retain their canonical text. The
default worker, standalone documents and multi-definition calls keep the full
format. Request fields and message framing stay the same.

Standard input/output carry UTF-8 NDJSON. Each request and reply frame,
including its newline, is limited to 8 MiB. Large successful analysis and
artifact replies can span up to 16 individually compressed 4 MiB pages.
The editor checks duplicate keys and numeric overflow in a single scan after
decoding JSON. It rejects replies nested beyond 4,096 containers, including
in reassembled pages. Frame limits do not bound peak process memory.

If schema dependency fingerprints alone prove that the original provenance
format exceeds its 16 MiB limit, the worker goes straight to the existing
compact format. Otherwise it attempts the original format first. Both paths
still check the actual encoded size before returning a reply.

Malformed, duplicate-key, nonfinite, invalid UTF-8 and oversized requests
return only `{"ok": false, "error": "editor-request-failed"}` and invalidate
active state. Oversized replies do the same. Standard output contains
protocol replies only. These errors do not echo source text, schema contents
or configuration credentials.

Every request has `op`, `workspace`, `candidates`, `buffers`, `documents` and
`editor_fallback`. Paths are absolute local paths. Candidates are finite Python
source paths; buffers contain `path`, `version`, `text` and `is_dirty` for captured
candidate sources and ancestor configurations. Document metadata contains `id`,
`path`, `version` and `is_dirty` for the caller's complete open local-document
inventory. Unrelated document text is rejected. Versions are nonnegative integers,
not booleans; conflicting canonical aliases reject.

The protocol has four operations:

- `prepare` uses the shared configuration preflight, returning `ok`, an opaque
  job `id`, `local_schemas` path facts, redacted `remote_schemas` project/name targets
  and `required_buffers` document IDs. Missing
  files and unsupported schema suffixes remain visible. Remote schemas are not
  fetched. No source/schema contents are read during preparation.
- `analyze` repeats the same capture and adds `id` and `schema_buffers`. Schema
  buffers must exactly cover open documents matching configured local schemas,
  including external paths, with current text/version/dirty facts. Changed capture
  or preparation rejects. Success returns `ok`, `id`, the actual analyzer `request`
  and `response`, `unavailable_schemas` and remote schema status records; unavailable remote contexts remain
  explicit. A job can be analyzed only once.
- `current` repeats those inputs and checks the active snapshot through full
  reacquisition. It returns `ok: true` and a boolean `current` for the active job.
  Unknown/superseded IDs reject. False freshness clears the active job and analysis
  state; fetched remote records remain unadmitted until a later preparation
  rechecks their configuration and credential revision.
- `refresh` repeats the capture, `id` and local `schema_buffers`, selecting one
  prepared `project`/`schema_name` with explicit `credential_revision` and
  `environment` values. It fetches that private configured origin, rechecks the
  closed configuration and rotates the job ID. Replies contain only target names,
  `ready`/`stale`/`unavailable`, `last_good` and a fixed failure code. Matching
  last-good state is retained after failure but excluded from trusted analysis.
  Changed configuration or credentials cannot inherit that state. Subsequent
  `analyze`/`current` calls must repeat the exact active `remote_revisions` list of
  project/name/revision records; the caller owns credential-change invalidation.

An optional `remote_revisions` list on `prepare` enables the extended reply:
redacted header environment variable names, deduplicated per-project client
directive names, and retained opaque revisions. Only matching owning configuration
observations and caller revisions retain a remote record. Unrelated source inventory
changes may retain it without another HTTP request; changed credentials or owning
configuration discard it. Legacy preparation omits these fields and retention.
Environment values and private configuration tokens never appear in replies.

One worker owns one workspace and one active job. New preparation supersedes old
IDs. Failure clears preparation, snapshots and source caches. Process restart
invalidates all IDs. The editor can send `retire_job: true` with a source
quarantine to revoke the idle job while retaining inputs for the next capture.
Selective quarantine after analysis omits this flag to keep its current job.
The editor sends affected declarations and their source companion stubs.
The worker widens result, variable and fixture aliases to `object`, disables
their reader helpers and removes the precise fragment reader property.
Fragment identities and unrelated bindings in the same file remain intact.
Missing or conflicting companion exports fail quarantine.

The worker reuses unchanged schema contexts and resolved fragment closures.
It retains successful executable checks only for the current graph, with the
same schema context, client directives and complete imported definitions.
An edit to a fragment invalidates its dependent operations. Diagnostics are
recomputed on errors. Source maps, job freshness and publication checks still
run. For the exact document objects in its current index, the worker reuses
the indexed definition text when reparsing original sources for locations.
For compact operations the complete call source also supplies fallback parsing.
Preflight and validation can share the most recent source map for the identical
immutable call within one editor factory build.
Imported definitions use their own source and index entry. Replaced owners
and independent callers still print and compare their definitions. This
in-memory reuse requires no persistent cache.

For editor artifacts, the worker can reuse a schema's last successful render
when the schema context, ordered indexed documents, type mappings and their
dependencies, package, directives, masking and file layout inputs still match.
It checks each source and its diagnostics first and rebuilds project exports
and helpers each time. Within a changed schema, an indexed document at the
same position can reuse its declarations and dependency facts if its complete
import closure and layout are unchanged. Shared result types must still select
the same references. AST reuse checks earlier symbols and repacks modules
under the current byte limits. A changed shared symbol can force more work.

Shared leaf types use a private name derived from the schema initializer,
the closed flag and the ordered field names and annotations. This keeps
an earlier owner's reference from switching types when other queries
reorder the shared declarations. A name already used by another shape or
schema export in the same build leaves that declaration local.

Editor imports follow the schema, source module, binding and selected
definition. Reordering two assignments keeps each import tied to its own
document. Inline calls also use the source, fragment registry and occurrence
among otherwise identical calls. Each packed document has its own import
name in the shared source module. Saved generation keeps its existing names.

Private editor AST names include a digest of the exact annotation and its
child names. This applies to packed and oversized documents. Moving a node
to another module can break an old import, but reusing its position no
longer gives that import a different literal type. The editor groups imports
by module and counts the encoded bytes before placing a declaration.

The worker rejects document or AST name collisions in a build. The 72-bit
digests do not guarantee uniqueness across generations. These checks do
not make a multi-file update atomic or tell the worker when Pylance has
finished reading a previous generation.

The worker retains up to 32 MiB of UTF-8 artifact text and up to 24 MiB for
replaying individual documents (declarations, headers, shared leaf bodies,
AST roots and projection bodies). These limits exclude metadata and working
memory. Over-budget entries skip reuse without truncating output. Invalidation
and explicit schema refresh discard both levels of reuse.

The worker cannot prove that supplied document metadata is complete or current.
The editor must recapture it, invalidate on new/closed/changed buffers, and check
the latest job, cancellation, workspace epoch and trust after the final await
before publishing. Trust revocation/disposal must clear published results and
stop the process. Synchronous work cannot consume a cancellation message while
busy; the caller must terminate/restart it. This module supplies neither that
editor adapter nor production activation, automatic discovery or live typing.

Nineteen tests include a persistent isolated subprocess outside the repository,
Unicode pipes, dirty external SDL and missing buffered introspection, named schema
preflight, exact buffer metadata/canonical sets, source/config/disk changes,
supersession/restart, retained source versions, remote unavailability, redaction
and bounded malformed/oversized request/reply recovery, explicit HTTP refresh,
credential/configuration changes and stale-context exclusion. No broad acceptance gate
is passed by this transport foundation.

## Editor-side connection

`editor/src/analysisWorker.js` exports
`createAnalysisWorker({python, workspace, isTrusted, timeoutMs=10000})`. The caller
selects an absolute interpreter/workspace and supplies the current trust callback.
The transport launches the isolated UTF-8 worker without a shell or visible
Windows console, using the system temporary directory or filesystem root outside
the supplied workspace path. If neither is outside, construction rejects.

`request(message, {signal})` permits one active wire request; concurrent calls
reject immediately without a queue. Individual request and reply frames retain
the 8 MiB limit. An oversized successful analysis or artifact reply can use up
to 16 ordered gzip pages of up to 4 MiB each when decoded. The worker
compresses complete pages during encoding and holds the frames until the
whole reply passes the size checks. Both source-map encodings index their
original module identity through the captured table on the wire. The reader
checks the table against the request snapshot, restores the original identities,
and validates the complete reply before returning it. Other reply types retain
single-frame delivery. Larger indexed replies fail closed. Paging shares the
same deadline as a single reply. Both single-frame and paged analysis and
artifact replies check the monotonic deadline again after validation, since
decoding can delay the timer callback.
Reply decoding rejects invalid UTF-8, duplicate keys, nonfinite numbers, unexpected
top-level shapes and mismatched analysis IDs. Errors, stderr, process exit,
timeout or abort terminate the process and return only a generic error. The next
request may start a fresh worker, whose old job IDs are invalid. Old-process
events cannot invalidate a replacement process. `invalidate()` terminates active
work and permits restart; `close()` and `dispose()` permanently close the client.

Trust, abort, disposal and process epoch are checked after the final await.
Callers still own trust-event invalidation, complete captures, latest-job checks
and publication. This connection does not automatically enumerate files, register
providers or activate an extension. Twelve tests include a real persistent Python
round trip, Unicode/external schema buffers, process restart, framed faults,
timeout/cancellation, HTTP refresh/abort/restart and final-await races; provider/highlighting tests remain
separate. No generated analysis files are written.

The activated analysis controller keeps VS Code's recursive source watcher as
the fast path. Verified, selected Python module paths also use Node's built-in
`fs.watchFile` at its default 5007 ms interval: stable VS Code subscriptions share
native events, so adding another subscription would not recover a lost rename.
This fallback detects persistent changes to known paths even when native events
are lost, and triggers the existing recapture/freshness checks. It does not
discover unrelated new files or guarantee observing a change restored between
polls. Schema watches and ordinary unsaved editor updates are unchanged.

Only analyzed file modules are polled, not raw discovery candidates or generated
outputs. Invalid project configuration retains previous module watches only
while their paths remain current candidates. Exact listeners retire on source,
workspace or interpreter removal, disposal and observed trust loss. A redirected
path is retired before any content fingerprint is read; polling itself follows
filesystem links for metadata. Duplicate disk notifications share the existing
fingerprint cache. Polling adds roughly one metadata check per selected module
per five seconds; project-scale idle CPU and latency remain unverified under
the open performance acceptance #77.

### Slow requests and Windows input reads (#77)

The editor shows **Analysis pending** after five seconds of waiting for
analysis, freshness, generated types, Doctor or schema refresh preflight.
This includes queue time
after workspace selection. The indicator clears when all slow requests
finish, are cancelled or lose their current workspace or input. It has a
separate status bar item so it cannot hide a typing error. A pending
notice grants no permission to publish. The worker deadline stays at
ten seconds per request.

On Windows the worker overlaps up to six independent path resolutions,
selected Python reads or saved-file rechecks at a time. It processes each
group of at least 64 inputs in batches of 64. Errors surface in input order
and a failed batch stops the next one. Configuration and schema checks
stay sequential. Smaller groups and other platforms use sequential I/O.
The worker resolves paths again at each freshness boundary and still
checks saved bytes separately from unsaved buffers.

### Measuring worker latency (#77)

From the repository root, use the installed development environment and
compile the editor with `npm --prefix editor run build`. Set
`GRAPHQL_DESK_WORKER_PROFILE` to `small` or `large` for this invocation:

```sh
node --test --test-name-pattern=PERF-01 editor/test/analysisWorker.test.cjs
```

The test starts five fresh Python workers sequentially. After one additional
warmup it measures 100 unsaved edits to the deepest fragment in the first
chain on the last worker. Set `GRAPHQL_DESK_WORKER_SMOKE=1` for a single cold
start and two warm edits. Capture the TAP diagnostics to retain the fixture
manifest hash, environment, request timings, versions and fingerprints.
The test deletes its own temporary fixture. Each sample covers preparation
through receipt of the generated types. The separate currentness check and
assertions run outside that interval. An error reports the phase and elapsed
time and prevents a partial percentile summary.

This uses the production worker timeout of 10 seconds per request. PERF-01
separately requires visible timeout handling at five seconds for large requests.
It excludes writing files, debounce, language service and Pylance latency.
The [reference budgets](../contracts/support-performance-and-evidence.md)
also require a dedicated machine, editor measurements and memory evidence.
