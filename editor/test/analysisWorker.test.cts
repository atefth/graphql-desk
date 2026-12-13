import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import os = require("node:os");
import path = require("node:path");
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import workerModule = require("../src/analysisWorker");
const { createAnalysisWorker, MAX_FRAME_BYTES } = workerModule;
import { packOperationRows } from "../src/operationProvenance";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import type { TestContext } from "node:test";
import { bundle } from "./featureFixtures.cjs";

type WorkerOptions = Parameters<typeof createAnalysisWorker>[0];
type ModuleIdentity = { project: string; module: string; uri: string; version: number };
type SourceMapAtom = { host: { module: ModuleIdentity | number; range: { start: number; end: number } } };
type SourceMap = { codepoint: SourceMapAtom[]; utf16: SourceMapAtom[] };
type AnalysisFixtureResponse = { modules: ModuleIdentity[]; calls: { map: SourceMap }[] };
type AnalysisReply = { request: { schemas: { text: string; version: number }[] };
  response: { schemas: unknown[]; calls: unknown[] } };
type RefreshReply = { id: string; status: string };
type SpawnCall = [command: string, args: readonly string[], options: SpawnOptionsWithoutStdio];
interface FakeProcess extends EventEmitter {
  stdout: PassThrough; stderr: PassThrough; stdin: Writable; killed: boolean; pid?: number; kill(): void;
}

// Same caller-selected interpreter convention as the existing Python fixture helper.
const root = path.resolve(__dirname, "../..");
const python = process.env.GRAPHQL_DESK_PYTHON ?? path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const message = (workspace: string) => ({ op: "prepare" as const, workspace, candidates: [], buffers: [], documents: [], editor_fallback: null });
const reply = { ok: true, id: "job", local_schemas: [], remote_schemas: [], required_buffers: [], configuration_diagnostics: [] };
const generic = { message: "GraphQL Desk worker request failed" };
type PrepareReply = Omit<typeof reply, "remote_schemas"> & { remote_schemas: { project: string; schema_name: string }[] };

function latencyMs(samples: number[]) {
  const values = [...samples].sort((a, b) => a - b);
  const at = (fraction: number) => values[Math.ceil(values.length * fraction) - 1];
  return { count: values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

test("worker timing uses nearest ranks and keeps cold and warm samples separate", () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(latencyMs(values), { count: 100, p50: 50, p95: 95, max: 100 });
  assert.deepEqual(latencyMs(values.slice(0, 5)), { count: 5, p50: 98, p95: 100, max: 100 });
});

// Opt in after compiling. Measure actual wire requests with production deadlines.
// A failed or stale sample aborts the run before any percentile summary is emitted.
const profile = process.env.GRAPHQL_DESK_WORKER_PROFILE;
if (profile) test("PERF-01 worker latency", async t => {
  assert.ok(profile === "small" || profile === "large");
  const smoke = process.env.GRAPHQL_DESK_WORKER_SMOKE === "1";
  const parent = path.join(root, "editor", ".tmp");
  await fs.mkdir(parent, { recursive: true });
  assert.equal(await fs.realpath(parent), path.join(await fs.realpath(root), "editor", ".tmp"));
  const temporary = await fs.mkdtemp(path.join(parent, "worker-profile-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = path.join(temporary, "fixture");
  execFileSync(python, ["-B", path.join(root, "scripts", "make_performance_fixture.py"), profile, workspace]);
  const manifest = await fs.readFile(path.join(workspace, "manifest.json"));
  const fixture = createHash("sha256").update(manifest).digest("hex");
  const candidates = (await fs.readdir(workspace)).filter(name => name.endsWith(".py")).sort().map(name => path.join(workspace, name));
  const moduleName = "call_alpha_0009";
  const source = path.join(workspace, moduleName + ".py");
  const original = await fs.readFile(source, "utf8");
  t.diagnostic(JSON.stringify({ profile, smoke, fixture, os: [process.platform, os.release(), process.arch],
    cpu: os.cpus()[0]?.model, cores: os.cpus().length, memory: os.totalmem(), node: process.version,
    python: execFileSync(python, ["-I", "-B", "--version"], { encoding: "utf8" }).trim() }));

  type Measurement = { prepare: number; analyze: number; artifacts: number; total: number };
  const measure = async (worker: ReturnType<typeof createAnalysisWorker>, version: number): Promise<Measurement> => {
    const alias = "profileEdit" + version;
    const text = original.replace("on User { id }", "on User { " + alias + ": id }");
    assert.notEqual(text, original);
    const open = { path: source, version, is_dirty: true };
    const capture = { ...message(workspace), candidates, buffers: [{ ...open, text }], documents: [{ ...open, id: "editing" }] };
    let phase = "prepare";
    const start = performance.now();
    let phaseStart = start;
    try {
      const { id } = await worker.request(capture) as PrepareReply;
      const prepared = phaseStart = performance.now();
      phase = "analyze";
      const job = { ...capture, id, schema_buffers: [] };
      const analysis = await worker.request({ ...job, op: "analyze" }) as {
        request: { modules: (ModuleIdentity & { source: string })[]; schemas: { token: string; version: number }[] };
        response: { diagnostics: unknown[] };
      };
      const analyzed = phaseStart = performance.now();
      phase = "artifacts";
      const result = await worker.request({ ...job, op: "artifacts" }) as {
        input_fingerprint: string; projects: { diagnostics: unknown[]; files: { relative_path: string; text: string }[];
          provenance: { owner: { module: ModuleIdentity }; operation_name: string; status: string; declaration_path: string | null }[] }[];
      };
      const finished = phaseStart = performance.now();
      phase = "verification";
      const edited = analysis.request.modules.find(item => item.module === moduleName);
      assert.equal(edited?.version, version);
      assert.equal(edited.source, text);
      assert.deepEqual(analysis.response.diagnostics, []);
      assert.deepEqual(result.projects.flatMap(project => project.diagnostics), []);
      const rows = result.projects.flatMap(project => project.provenance);
      assert.equal(rows.length, profile === "large" ? 3000 : 150);
      assert.ok(rows.every(row => row.status === "precise"));
      const owner = result.projects.find(project => project.provenance.some(row => row.owner.module.project === edited.project));
      assert.ok(owner);
      const fragment = owner.provenance.find(row => row.operation_name === "FAlpha0009");
      assert.deepEqual(fragment?.owner.module, { project: edited.project, module: moduleName, uri: edited.uri, version });
      // Both consumers import the fragment, even when local declarations share a file.
      for (const name of [profile === "large" ? "QAlpha0509" : "QAlpha0059", "QAlpha0000"]) {
        const operation = owner.provenance.find(row => row.operation_name === name);
        const declaration = owner.files.find(file => file.relative_path === operation?.declaration_path);
        assert.ok(declaration?.text.includes("'" + alias + "':"), name);
      }
      assert.deepEqual(await worker.request({ ...job, op: "current" }), { ok: true, current: true });
      const ms = { prepare: prepared - start, analyze: analyzed - prepared, artifacts: finished - analyzed, total: finished - start };
      t.diagnostic(JSON.stringify({ version, fixture, schemas: analysis.request.schemas.map(({ token, version }) => ({ token, version })),
        input: result.input_fingerprint, ms }));
      return ms;
    } catch (error) {
      t.diagnostic(JSON.stringify({ failed: phase, version, fixture, phaseMs: performance.now() - phaseStart, elapsedMs: performance.now() - start }));
      throw error;
    }
  };

  const cold: Measurement[] = [], warm: Measurement[] = [];
  const processes = smoke ? 1 : 5;
  for (let i = 1; i <= processes; i++) {
    const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true });
    try {
      cold.push(await measure(worker, 1));
      if (i === processes) {
        await measure(worker, 2);
        for (let edit = 0; edit < (smoke ? 2 : 100); edit++) warm.push(await measure(worker, edit + 3));
      }
    } finally { worker.dispose(); }
  }
  for (const [phase, samples] of Object.entries({ cold, warm })) {
    const totals = (["prepare", "analyze", "artifacts", "total"] as const).map(key => [key, latencyMs(samples.map(row => row[key]))]);
    t.diagnostic(JSON.stringify({ profile, smoke, phase, ms: Object.fromEntries(totals) }));
  }
});

test("hung process times out and a fresh worker succeeds", async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "graphql-desk-hung-worker-"));
  const workspace = path.join(temporary, "workspace");
  await fs.mkdir(workspace);
  let hung: ChildProcessWithoutNullStreams | undefined;
  let hungExit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  const spawn = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => {
    if (command === python && !hung) {
      hung = spawnProcess(process.execPath, ["-e", "process.stdin.resume()"], options);
      const child = hung;
      hungExit = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
      return hung;
    }
    return spawnProcess(command, args, options);
  };
  const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true, timeoutMs: 3000, spawn: spawn as typeof spawnProcess });
  t.after(async () => {
    worker.dispose();
    await fs.rm(temporary, { recursive: true, force: true });
  });

  await assert.rejects(worker.request(message(workspace)), generic);
  assert.ok(hungExit);
  const exit = await hungExit;
  assert.ok(exit.code !== null || exit.signal !== null);
  const result = await worker.request(message(workspace)) as PrepareReply;
  assert.equal(result.ok, true);
  assert.equal(typeof result.id, "string");
  assert.deepEqual(result.local_schemas, []);
  assert.deepEqual(result.remote_schemas, []);
  assert.deepEqual(result.required_buffers, []);
  assert.deepEqual(result.configuration_diagnostics, []);
});

test("prepare accepts only bounded file configuration diagnostics with UTF-16 positions", async t => {
  const diagnostic = { uri: "file:///workspace/pyproject.toml", version: 3, code: "graphql-desk.configuration",
    message: "Invalid GraphQL Desk project configuration", range: { start: { line: 1, character: 0 }, end: { line: 2, character: 5 } } };
  const fake = fakeSpawn(child => child.stdout.write(JSON.stringify({ ...reply, configuration_diagnostics: [diagnostic] }) + "\n"));
  const { worker, workspace } = setup(t, fake);
  const prepared = await worker.request(message(workspace)) as PrepareReply;
  assert.deepEqual(prepared.configuration_diagnostics, [diagnostic]);

  const invalid = { ...diagnostic, code: "graphql-desk.configuration", range: { ...diagnostic.range, end: { line: 0, character: 0 } } };
  const malformed = fakeSpawn(child => child.stdout.write(JSON.stringify({ ...reply, configuration_diagnostics: [invalid] }) + "\n"));
  const fixture = setup(t, malformed);
  await assert.rejects(fixture.worker.request(message(fixture.workspace)), generic);
});

test("Pyright TOML worker permits only a GraphQL Desk immutable generation rotation", async t => {
  const workspace = path.join(os.tmpdir(), "graphql-desk-transport-fixture");
  const generation = ".graphql-desk/live-typings/generations/g-7-01234567-89ab-cdef-0123-456789abcdef";
  const source = '[tool.pyright]\nstubPath = ".graphql-desk/live-typings"\n';
  const fake = fakeSpawn((child, chunk) => {
    const request = JSON.parse(chunk.toString("utf8"));
    assert.equal(request.managed_path, generation);
    assert.equal(request.ownership.expected_stub_path, ".graphql-desk/live-typings");
    child.stdout.write(JSON.stringify({ ok: true, found: true,
      text: source.replace('".graphql-desk/live-typings"', JSON.stringify(generation)),
      stub_path: generation, has_stub_path: true, extra_paths: [], has_execution_environments: false,
      execution_environments: [], ownership: { top_level: false, execution_environment_roots: [] } }) + "\n");
  });
  const { worker } = setup(t, fake);
  const accepted = await worker.request({ op: "pyright_config" as const, workspace, text: source, action: "set_stub_path",
    managed_path: generation, ownership: { topLevel: false, executionEnvironmentRoots: [],
      expected_stub_path_present: true, expected_stub_path: ".graphql-desk/live-typings" } }) as { stub_path: string };
  assert.equal(accepted.stub_path, generation);

  for (const managedPath of ["../vendor/stubs", ".graphql-desk/live-typings/generations/../../vendor/stubs",
    ".graphql-desk/other/generations/g-7-01234567-89ab-cdef-0123-456789abcdef"]) {
    const invalid = fakeSpawn();
    const fixture = setup(t, invalid);
    await assert.rejects(fixture.worker.request({ op: "pyright_config" as const, workspace, text: source, action: "set_stub_path",
      managed_path: managedPath, ownership: { topLevel: false, executionEnvironmentRoots: [],
        expected_stub_path_present: true, expected_stub_path: ".graphql-desk/live-typings" } }), generic);
    assert.equal(invalid.calls.length, 0, "invalid generation paths must be rejected before launching the worker");
  }
});

function fakeSpawn(onWrite: (child: FakeProcess, chunk: Buffer) => void = () => {}) {
  const children: FakeProcess[] = [];
  const calls: SpawnCall[] = [];
  const spawn = (...args: SpawnCall) => {
    calls.push(args);
    const child: FakeProcess = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new Writable({ write(chunk: Buffer, _encoding, done) { onWrite(child, chunk); done(); } }),
      killed: false,
      kill() { child.killed = true; },
    });
    children.push(child);
    return child;
  };
  return { spawn: spawn as unknown as typeof spawnProcess, children, calls };
}

function setup(t: TestContext, fake: ReturnType<typeof fakeSpawn>, options: Partial<WorkerOptions> = {}) {
  const workspace = path.join(os.tmpdir(), "graphql-desk-transport-fixture");
  const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true, spawn: fake.spawn, ...options });
  t.after(() => worker.dispose());
  return { worker, workspace };
}

const analysisPageBytes = 4 * 1024 * 1024;
const analysisPage = (index: number, count: number, bytes: string | Buffer, tag = "gzip-analysis-page") =>
  JSON.stringify([tag, index, count, gzipSync(bytes).toString("base64")]) + "\n";
const analyze = { op: "analyze" as const, id: "job", schema_buffers: [] };
const jsonLine = (value: unknown) => JSON.stringify(value) + "\n";

test("prepare authenticates standalone document paths inside the selected workspace", async t => {
  for (const outside of [false, true]) {
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake);
    const filename = path.join(workspace, "viewer.graphql");
    const prepared = {
      ...reply,
      local_documents: [{
        project: "p", schema_name: "default", path: filename,
        canonical_path: outside ? path.join(path.dirname(workspace), "outside.graphql") : filename,
      }],
    };
    const result = worker.request(message(workspace));
    fake.children[0].stdout.write(jsonLine(prepared));
    if (outside) await assert.rejects(result, generic);
    else assert.deepEqual(await result, prepared);
  }
});

function indexedAnalysisFixture() {
  const complete = { ok: true, id: "job", unavailable_schemas: [], remote_schemas: [],
    ...bundle("from graphql_desk import gql\nfrom query_text import QUERY\nquery = gql(QUERY)\n", {
      modules: [{ project: "p", module: "query_text", uri: "file:///workspace/query_text.py", version: 7,
        source: "from typing import Final\r\nQUERY: Final = '# 😀\\nquery Viewer { user { id } }'\r\n", is_package: false }],
    }) } as { ok: boolean; id: string; unavailable_schemas: unknown[]; remote_schemas: unknown[];
      request: ReturnType<typeof bundle>["request"]; response: AnalysisFixtureResponse };
  const indexed = structuredClone(complete);
  const [call] = indexed.response.calls;
  assert.notDeepEqual(call.map.codepoint, call.map.utf16);
  for (const atoms of Object.values(call.map)) for (const atom of atoms) {
    assert.deepEqual(atom.host.module, indexed.response.modules[1]);
    atom.host.module = 1;
  }
  return { complete, indexed };
}

test("analysis pages restore both imported provenance maps and reject interrupted jobs", async t => {
  const { complete, indexed } = indexedAnalysisFixture();
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake);
  const request = { ...message(workspace), ...analyze };
  const single = worker.request(request);
  fake.children[0].stdout.write(analysisPage(0, 1, jsonLine(indexed)));
  assert.deepEqual(await single, complete);

  const padding = " ".repeat(MAX_FRAME_BYTES);
  complete.request.modules[0].source += padding;
  indexed.request.modules[0].source += padding;
  const body = Buffer.from(jsonLine(indexed));
  const frames = Array.from({ length: 3 }, (_, index) =>
    analysisPage(index, 3, body.subarray(index * analysisPageBytes, (index + 1) * analysisPageBytes)));
  const controller = new AbortController();
  const interrupted = worker.request(request, { signal: controller.signal });
  fake.children[0].stdout.write(frames[0]);
  controller.abort();
  await assert.rejects(interrupted, generic);

  let completed = false;
  const retry = worker.request(request).then(value => { completed = true; return value; });
  fake.children[0].stdout.write(frames[1]);
  fake.children[1].stdout.write(frames[0] + frames[1].slice(0, 31));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  fake.children[1].stdout.write(frames[1].slice(31) + frames[2]);
  assert.deepEqual(await retry, complete);
});

test("analysis pages accept a large escaped string without treating string content as JSON structure", async t => {
  const { complete, indexed } = indexedAnalysisFixture();
  const marker = "GRAPHQL_DESK_LARGE_ESCAPE_MARKER";
  const prefix = complete.request.modules[0].source + '# quote: " backslashes: \\\\ and fake {"ok":false}\n# ';
  complete.request.modules[0].source = prefix + "é".repeat(5_000_000);
  indexed.request.modules[0].source = prefix + marker;
  complete.request.modules[1].source += "# ends in \\";
  indexed.request.modules[1].source = complete.request.modules[1].source;
  const body = Buffer.from(jsonLine(indexed).replace(marker, "\\u00e9".repeat(5_000_000)));
  const count = Math.ceil(body.length / analysisPageBytes);
  const frames = Array.from({ length: count }, (_, index) =>
    analysisPage(index, count, body.subarray(index * analysisPageBytes, (index + 1) * analysisPageBytes)));
  const fake = fakeSpawn(child => child.stdout.write(frames.join("")));
  const { worker, workspace } = setup(t, fake);
  assert.deepEqual(await worker.request({ ...message(workspace), ...analyze }), complete);
});

test("worker JSON checks nested numbers and escaped keys without scanning strings as numbers", async t => {
  const { complete, indexed } = indexedAnalysisFixture();
  for (const paged of [false, true]) {
    const line = jsonLine(paged ? indexed : complete);
    const send = (json: string) => {
      const body = line.replace('"diagnostics":[]', () => '"diagnostics":[' + json + ']');
      assert.notEqual(body, line);
      const fake = fakeSpawn(child => child.stdout.write(paged ? analysisPage(0, 1, body) : body));
      const { worker, workspace } = setup(t, fake);
      return worker.request({ ...message(workspace), ...analyze });
    };
    for (const bad of ["-1.25E+309", "9".repeat(309), "1e999", '{"a":1,"\\u0061":2}',
      "[".repeat(4097) + "]".repeat(4097)]) {
      await assert.rejects(send(bad), generic);
    }
    const good = '{"overflow":"1e999","\\u0061":[1.7976931348623157E308,-1.2e-42,0]}';
    assert.deepEqual(await send(good), { ...complete, response: { ...complete.response, diagnostics: [JSON.parse(good)] } });
  }
});

test("single-frame analysis rejects an expired reply even before the timeout callback runs", async t => {
  const { complete } = indexedAnalysisFixture();
  const frame = jsonLine(complete);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake, { timeoutMs: 10 });
  const send = () => worker.request({ ...message(workspace), ...analyze });
  const timely = send();
  now += 9;
  fake.children[0].stdout.write(frame);
  assert.deepEqual(await timely, complete);
  const request = send();
  now += 10;
  fake.children[0].stdout.write(frame);
  await assert.rejects(request, generic);
  assert.equal(fake.children[0].killed, true);
});

test("analysis pages check the deadline before decompressing, parsing and publishing", async t => {
  const { indexed } = indexedAnalysisFixture();
  const frame = analysisPage(0, 1, jsonLine(indexed));
  for (const cutoff of [2, 3, 4]) {
    let reads = 0;
    const clock = t.mock.method(performance, "now", () => ++reads >= cutoff ? 11 : 0);
    try {
      const fake = fakeSpawn(child => child.stdout.write(frame));
      const { worker, workspace } = setup(t, fake, { timeoutMs: 10 });
      await assert.rejects(worker.request({ ...message(workspace), ...analyze }), generic);
      assert.equal(reads, cutoff);
      assert.equal(fake.children[0].killed, true);
    } finally { clock.mock.restore(); }
  }
});

test("analysis pages reject invalid envelopes and provenance before publication", async t => {
  const { complete, indexed } = indexedAnalysisFixture();
  const line = jsonLine(indexed);
  const single = analysisPage(0, 1, line);
  const space = Buffer.alloc(analysisPageBytes, 32);
  const first = analysisPage(0, 2, space);
  const change = (mutate: (value: typeof indexed, map: SourceMap) => void) => {
    const copy = structuredClone(indexed);
    mutate(copy, copy.response.calls[0].map);
    return analysisPage(0, 1, jsonLine(copy));
  };
  const malformed: [string, Pick<ReturnType<typeof message>, "op">?][] = [
    [single, { op: "prepare" as const }],
    [single + single],
    [analysisPage(0, 17, line)],
    [analysisPage(1, 2, line)],
    [first + first],
    [first + analysisPage(1, 3, line)],
    [first + jsonLine(complete)],
    [analysisPage(0, 2, line)],
    [analysisPage(0, 1, Buffer.alloc(analysisPageBytes + 1, 32))],
    [jsonLine(["gzip-analysis-page", 0, 1, JSON.parse(single)[3] + " "])],
    ...[line.slice(0, -1), line + "\n", Buffer.from([0xff, 10]), '{"ok":true,' + line.slice(1),
      '{"\\u006fk":true,' + line.slice(1), 'null\n', line.replace('"ok":true', '"ok":1e999')].map((bytes): [string] =>
      [analysisPage(0, 1, bytes)]),
    [change(value => { value.id = "stale"; })],
    [change(value => { value.response.modules[1] = value.response.modules[0]; })],
    [change(value => { value.response.modules[1].version += 1; })],
    ...(["module", "uri"] as const).map((key): [string] => [change(value => {
      const alias = value.response.modules[0][key];
      value.response.modules[1][key] = alias;
      value.request.modules[1][key] = alias;
    })]),
    [change((_value, map) => { map.codepoint[0].host.module = -1; })],
    [change((_value, map) => { map.utf16[0].host.module = 2; })],
    [change((_value, map) => { map.utf16[0].host.module = 0; })],
    [change((_value, map) => { map.utf16[0].host.range.end = -1; })],
    [change((_value, map) => { map.utf16.pop(); })],
  ];
  for (const [frames, override] of malformed) {
    const fake = fakeSpawn(child => child.stdout.write(frames));
    const { worker, workspace } = setup(t, fake);
    await assert.rejects(worker.request({ ...message(workspace), ...(override ?? analyze) }), generic);
    assert.equal(fake.children[0].killed, true);
  }
});

test("doctor accepts only bounded health for its current analyzed job", async t => {
  const report = { checks: [{ name: "configuration", status: "ready", message: "Captured configuration is ready.", project: null }],
    runtime: { executable: python, python_version: "3.13.7", graphql_desk_version: "0.1.0", mypy_version: null, pyright_version: null }, exit_code: 0 };
  const valid = { ok: true, id: "job", current: true, report };
  const stale = { ok: true, id: "job", current: false };
  for (const reply of [valid, stale, { ...valid, id: "another-job" }, { ...valid, extra: true },
    { ...stale, report }, { ...valid, current: "true" }, { ...valid, report: { ...report, extra: true } },
    { ...valid, report: { ...report, runtime: { ...report.runtime, python_version: "secret\nversion" } } },
    { ...valid, report: { ...report, checks: [{ ...report.checks[0], message: "x".repeat(4097) }] } }]) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify(reply) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const request = { ...message(workspace), op: "doctor" as const, id: "job", schema_buffers: [] };
    if (reply === valid || reply === stale) assert.deepEqual(await worker.request(request), reply);
    else await assert.rejects(worker.request(request), generic);
  }
});

test("config staging is opt-in and requires bounded exact requests and matching receipts", async t => {
  const token = "a".repeat(32);
  const receipt = Buffer.from("opaque-native-proof").toString("base64");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const seen: { action: string }[] = [];
  const fake = fakeSpawn((child, chunk) => {
    const request: { action: string; expected_hash: string; text: string } = JSON.parse(chunk.toString("utf8"));
    seen.push(request);
    child.stdout.write(JSON.stringify(request.action === "stage"
      ? { ok: true, token, receipt, original_hash: request.expected_hash, staged_hash: hash(request.text) }
      : { ok: true, token }) + "\n");
  });
  const fixture = setup(t, fake, { configFiles: true });
  const stage = { op: "config_file" as const, workspace: fixture.workspace, action: "stage", file: "pyrightconfig.json",
    temporary: path.join(fixture.workspace, ".graphql-desk-01234567-89ab-cdef-0123-456789abcdef.tmp"),
    expected_hash: hash("original"), text: '{"stubPath":"managed"}' };
  assert.equal((await fixture.worker.request(stage) as { receipt: string }).receipt, receipt);
  for (const action of ["verify", "verify_discard", "discard", "finish"]) {
    assert.equal((await fixture.worker.request({ op: "config_file" as const, workspace: fixture.workspace, action, token }) as { token: string }).token, token);
  }
  assert.equal((await fixture.worker.request({ op: "config_file" as const, workspace: fixture.workspace, action: "resume", receipt }) as { token: string }).token, token);
  assert.deepEqual(seen.map(request => request.action), ["stage", "verify", "verify_discard", "discard", "finish", "resume"]);
  assert.deepEqual(fake.calls[0][1], ["-I", "-B", "-X", "utf8", "-m", "graphql_desk.editor_worker", "--config-workspace", fixture.workspace]);
  assert.notEqual(fake.calls[0][2].cwd, fixture.workspace);

  const readonly = fakeSpawn();
  const defaultWorker = setup(t, readonly);
  await assert.rejects(defaultWorker.worker.request({ ...stage, workspace: defaultWorker.workspace }), generic);
  assert.equal(readonly.calls.length, 0);
  for (const invalid of [
    { ...stage, file: "other.json" },
    { ...stage, temporary: path.join(fixture.workspace, "nested", path.basename(stage.temporary)) },
    { ...stage, temporary: path.join(path.dirname(fixture.workspace), path.basename(stage.temporary)) },
    { ...stage, text: "x".repeat(1024 * 1024 + 1) },
    { ...stage, expected_hash: "not-a-hash" },
    { ...stage, extra: true },
    { op: "config_file" as const, workspace: fixture.workspace, action: "verify", token: "bad-token" },
    { op: "config_file" as const, workspace: fixture.workspace, action: "resume", receipt: "../invalid" },
    { op: "config_file" as const, workspace: fixture.workspace, action: "resume", receipt: "a".repeat(32769) },
  ]) {
    const invalidSpawn = fakeSpawn();
    const candidate = setup(t, invalidSpawn, { configFiles: true });
    await assert.rejects(candidate.worker.request(invalid), generic);
    assert.equal(invalidSpawn.calls.length, 0);
  }
  for (const badReply of [
    { ok: true, token, receipt, original_hash: stage.expected_hash, staged_hash: hash("wrong") },
    { ok: true, token, receipt, original_hash: hash("wrong"), staged_hash: hash(stage.text) },
    { ok: true, token: "bad", receipt, original_hash: stage.expected_hash, staged_hash: hash(stage.text) },
    { ok: true, token, receipt, original_hash: stage.expected_hash, staged_hash: hash(stage.text), secret: "extra" },
  ]) {
    const malformed = fakeSpawn(child => child.stdout.write(JSON.stringify(badReply) + "\n"));
    const candidate = setup(t, malformed, { configFiles: true });
    await assert.rejects(candidate.worker.request(stage), generic);
  }
  const malformed = fakeSpawn(child => child.stdout.write(JSON.stringify({ ok: true, token: "b".repeat(32) }) + "\n"));
  const candidate = setup(t, malformed, { configFiles: true });
  await assert.rejects(candidate.worker.request({ op: "config_file" as const, workspace: fixture.workspace, action: "verify", token }), generic);
});

test("config stage failures expose only fixed phases and bounded native codes and stop the worker", async t => {
  for (const [response, expected] of [
    [{ ok: false, error: "editor-request-failed", config_phase: "copy-dacl", native_code: 5 },
      { message: "GraphQL Desk config stage copy-dacl failed (native code 5); preserved" }],
    [{ ok: false, error: "editor-request-failed", config_phase: "PRIVATE_SECRET", native_code: 5 }, generic],
    [{ ok: false, error: "editor-request-failed", config_phase: "copy-dacl", native_code: 65536 }, generic],
    [{ ok: false, error: "editor-request-failed", config_phase: "copy-dacl", native_code: -1 }, generic],
    [{ ok: false, error: "editor-request-failed", config_phase: "copy-dacl", native_code: 5, secret: "PRIVATE_SECRET" }, generic],
  ]) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify(response) + "\n"));
    const fixture = setup(t, fake, { configFiles: true });
    await assert.rejects(fixture.worker.request({ op: "config_file" as const, workspace: fixture.workspace, action: "stage",
      file: "pyrightconfig.json", temporary: path.join(fixture.workspace, ".graphql-desk-01234567-89ab-cdef-0123-456789abcdef.tmp"),
      expected_hash: "a".repeat(64), text: "PRIVATE_CONFIG" }), expected);
    assert.equal(fake.children[0].killed, true);
  }
});

test("real isolated persistent worker uses Unicode dirty external schema and rejects old IDs after restart", async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "graphql-desk-transport-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const workspace = path.join(temporary, "workspace");
  await fs.mkdir(workspace);
  const schemaPath = path.join(temporary, "outside.graphql");
  const sourcePath = path.join(workspace, "main.py");
  const source = "raise RuntimeError('DO_NOT_EXECUTE')\nfrom graphql_desk import gql\nq=gql('{ value }')\n";
  await fs.writeFile(sourcePath, source, { flag: "wx" });
  await fs.writeFile(schemaPath, "type Query { disk: String }", { flag: "wx" });
  await fs.writeFile(path.join(workspace, "pyproject.toml"), '[tool.graphql-desk]\nschema="../outside.graphql"\nschema_output="graphql_desk_generated/default.pyi"\n', { flag: "wx" });
  const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true });
  t.after(() => worker.dispose());
  const capture = { ...message(workspace), candidates: [sourcePath], documents: [{ id: "external", path: schemaPath, version: 2, is_dirty: true }] };
  const prepared = await worker.request(capture) as PrepareReply;
  assert.deepEqual(prepared.required_buffers, ["external"]);
  const schema = { path: schemaPath, version: 2, is_dirty: true, text: "# 😀 café\ntype Query { value: String }" };
  const request = { ...capture, id: prepared.id, schema_buffers: [schema] };
  const analyzed = await worker.request({ ...request, op: "analyze" as const }) as AnalysisReply;
  assert.equal(analyzed.request.schemas[0].text, schema.text);
  assert.equal(analyzed.request.schemas[0].version, 2);
  const call = analyzed.response.calls[0] as { source: string; index: { selected_operation: object; definitions: object[] } };
  assert.equal(call.source, "{ value }");
  assert.equal(Object.hasOwn(call.index.selected_operation, "printed"), false);
  assert.deepEqual(call.index.definitions, [call.index.selected_operation]);
  assert.equal(analyzed.response.calls.length, 1);
  assert.deepEqual(await worker.request({ ...request, op: "current" as const }), { ok: true, current: true });
  worker.invalidate();
  await assert.rejects(worker.request({ ...request, op: "current" as const }), generic);
  const refreshed = await worker.request(capture) as PrepareReply;
  assert.notEqual(refreshed.id, prepared.id);
  assert.equal(await fs.readFile(sourcePath, "utf8"), source);
  assert.equal(await fs.readFile(schemaPath, "utf8"), "type Query { disk: String }");
  worker.dispose();
});

test("exact launch flags, one active request and no queued concurrent work", async t => {
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake);
  const first = worker.request(message(workspace));
  await assert.rejects(worker.request(message(workspace)), generic);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0][0], python);
  assert.deepEqual(fake.calls[0][1], ["-I", "-B", "-X", "utf8", "-m", "graphql_desk.editor_worker"]);
  assert.equal(fake.calls[0][2].env?.GRAPHQL_DESK_COMPACT_OPERATIONS, "1");
  assert.equal(fake.calls[0][2].shell, false);
  assert.equal(fake.calls[0][2].windowsHide, true);
  assert.notEqual(fake.calls[0][2].cwd, workspace);
  fake.children[0].stdout.write(JSON.stringify(reply).slice(0, 8));
  fake.children[0].stdout.write(JSON.stringify(reply).slice(8) + "\n");
  assert.deepEqual(await first, reply);
  const unicode = worker.request(message(workspace));
  const bytes = Buffer.from(JSON.stringify({ ...reply, id: "😀" }) + "\n");
  const split = bytes.indexOf(Buffer.from("😀")) + 1;
  fake.children[0].stdout.write(bytes.subarray(0, split));
  fake.children[0].stdout.write(bytes.subarray(split));
  assert.equal((await unicode as PrepareReply).id, "😀");
});

test("untrusted calls never spawn and disposal is final", async t => {
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake, { isTrusted: () => false });
  await assert.rejects(worker.request(message(workspace)), generic);
  assert.equal(fake.calls.length, 0);
  worker.close();
  await assert.rejects(worker.request(message(workspace)), generic);
  assert.equal(fake.calls.length, 0);
  assert.throws(() => createAnalysisWorker({ python: "relative", workspace, isTrusted: () => true }), generic);
});

test("abort and timeout kill active workers; subsequent request starts fresh", async t => {
  for (const kind of ["abort", "timeout"]) {
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake, { timeoutMs: 25 });
    const controller = new AbortController();
    const active = worker.request(message(workspace), { signal: controller.signal });
    const rejected = assert.rejects(active, generic);
    if (kind === "abort") controller.abort();
    await rejected;
    assert.equal(fake.children[0].killed, true);
    const next = worker.request(message(workspace));
    fake.children[1].stdout.write(JSON.stringify(reply) + "\n");
    assert.deepEqual(await next, reply);
  }
});

test("Windows teardown kills the interpreter process tree and falls back to the direct process", {
  skip: process.platform !== "win32",
}, async t => {
  for (const exitCode of [0, 1]) {
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake);
    const active = worker.request(message(workspace));
    fake.children[0].pid = 4321;
    worker.dispose();
    await assert.rejects(active, generic);
    assert.ok(process.env.SystemRoot);
    assert.deepEqual(fake.calls[1].slice(0, 2), [path.join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/PID", "4321", "/T", "/F"]]);
    fake.children[1].emit("exit", exitCode);
    assert.equal(fake.children[0].killed, exitCode !== 0, "failed tree termination falls back to killing the worker directly");
  }
});

test("final await rejects trust loss, disposal and abort after response arrival", async t => {
  for (const kind of ["trust", "dispose", "abort"]) {
    let trusted = true;
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake, { isTrusted: () => trusted });
    const controller = new AbortController();
    const active = worker.request(message(workspace), { signal: controller.signal });
    fake.children[0].stdout.write(JSON.stringify(reply) + "\n");
    if (kind === "trust") trusted = false;
    if (kind === "dispose") worker.dispose();
    if (kind === "abort") controller.abort();
    await assert.rejects(active, generic);
    assert.equal(fake.children[0].killed, true);
  }
});

test("malformed, duplicate, nonfinite, invalid UTF8 and oversized replies kill state without secrets", async t => {
  const faults = [
    "PRIVATE_MARKER\n", '{"ok":true,"ok":true,"id":"PRIVATE_MARKER","local_schemas":[],"required_buffers":[]}\n',
    '{"ok":true,"\\u006fk":true,"id":"PRIVATE_MARKER","local_schemas":[],"required_buffers":[]}\n',
    '{"ok":true,"id":"PRIVATE_MARKER","local_schemas":[],"required_buffers":[],"overflow":1e999}\n',
    Buffer.from([0xff, 10]), Buffer.alloc(MAX_FRAME_BYTES + 1, 32), JSON.stringify({ ...reply, extra: "PRIVATE_MARKER" }) + "\n",
    JSON.stringify(reply) + "\nPRIVATE_MARKER", JSON.stringify(reply) + "\n" + JSON.stringify(reply) + "\n",
  ];
  for (const fault of faults) {
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake);
    const active = worker.request(message(workspace));
    fake.children[0].stdout.write(fault);
    await assert.rejects(active, generic);
    assert.equal(fake.children[0].killed, true);
  }
});

test("stderr, process errors and unexpected exits are sanitized and force restart", async t => {
  const stderr = t.mock.method(process.stderr, "write", () => true);
  for (const kind of ["stderr", "error", "exit", "stdin", "stdout"] as const) {
    const fake = fakeSpawn();
    const { worker, workspace } = setup(t, fake);
    const active = worker.request(message(workspace));
    if (kind === "stderr") fake.children[0].stderr.write("PRIVATE_MARKER");
    else if (kind === "exit") fake.children[0].emit("exit", 1);
    else (kind === "error" ? fake.children[0] : fake.children[0][kind]).emit("error", new Error("PRIVATE_MARKER"));
    await assert.rejects(active, generic);
    assert.equal(fake.children[0].killed, true);
    const next = worker.request(message(workspace));
    fake.children[1].stdout.write(JSON.stringify(reply) + "\n");
    assert.deepEqual(await next, reply);
  }
  assert.equal(stderr.mock.callCount(), 0, "worker faults must not write raw output to host stderr");
});

test("oversized request never spawns; mismatched analyze identity rejects", async t => {
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake);
  await assert.rejects(worker.request({ ...message(workspace), padding: "x".repeat(MAX_FRAME_BYTES) }), generic);
  assert.equal(fake.calls.length, 0);
  const active = worker.request({ ...message(workspace), op: "analyze" as const, id: "expected", schema_buffers: [] });
  fake.children[0].stdout.write(JSON.stringify({ ok: true, id: "wrong", request: {}, response: {}, unavailable_schemas: [] }) + "\n");
  await assert.rejects(active, generic);
});

test("analyze replies validate persisted facts against captured source identities", async t => {
  const module = { project: "p", module: "main", uri: "file:///main.py", version: 1 };
  const range = { codepoint: { start: 10, end: 20 }, utf16: { start: 10, end: 20 } };
  const persisted = { module, range, id_range: range, id: `sha256:${"0".repeat(64)}`,
    expected_id: `sha256:${"1".repeat(64)}`, id_is_literal: true };
  const insertionRange = { codepoint: { start: 15, end: 15 }, utf16: { start: 15, end: 15 } };
  const persistedIdInsertion = { module, range, insertion: insertionRange, expected_id: `sha256:${"1".repeat(64)}`, positional: false };
  const requestData = { request_id: "snapshot", modules: [{ ...module, source: `${" ".repeat(15)}document`, is_package: false }], bindings: [], schemas: [] };
  const response = { request_id: "snapshot", modules: [module], schemas: [], calls: [], persisted: [persisted],
    persisted_id_insertions: [persistedIdInsertion], unused_selections: [], diagnostics: [] };
  const valid = { ok: true, id: "job", request: requestData, response, unavailable_schemas: [], remote_schemas: [] };
  const positionalInsertion = { ...persistedIdInsertion, insertion: {
    codepoint: { start: 15, end: 15 }, utf16: { start: 15, end: 15 },
  }, positional: true };
  const positionalRequest = { ...requestData, modules: [{ ...module, source: `${" ".repeat(14)}(query`, is_package: false }] };
  const malformed = [
    { ...response, persisted: undefined },
    { ...response, persisted_id_insertions: [{ ...persistedIdInsertion, insertion: range }] },
    { ...response, persisted_id_insertions: [{ ...persistedIdInsertion,
      insertion: { codepoint: { start: 14, end: 14 }, utf16: { start: 14, end: 14 } } }] },
    { ...response, persisted_id_insertions: [{ ...persistedIdInsertion, expected_id: "not-a-hash" }] },
    { ...response, persisted_id_insertions: [{ ...persistedIdInsertion, positional: "yes" }] },
    { ...response, persisted: [{ ...persisted, id_range: { ...range, utf16: { start: 20, end: 19 } } }] },
    { ...response, persisted: [{ ...persisted, id_is_literal: "yes" }] },
    { ...response, persisted: [{ ...persisted, module: { ...module, version: 2 } }] },
  ];
  for (const [index, result] of [
    { response, request: requestData },
    { response: { ...response, persisted_id_insertions: [positionalInsertion] }, request: positionalRequest },
    ...malformed.map(item => ({ response: item, request: requestData })),
  ].entries()) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify({ ...valid, ...result }) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const pending = worker.request({ ...message(workspace), op: "analyze" as const, id: "job", schema_buffers: [] });
    if (index < 2) assert.deepEqual(await pending, { ...valid, ...result });
    else await assert.rejects(pending, generic);
  }
});

test("unused selection facts require matching diagnostic, document and decoded ranges", async t => {
  const { bundle } = require("./featureFixtures.cjs");
  const value = bundle("from graphql_desk import gql\nfrom graphql_desk.testing import read_result\n" +
    "query=gql('{ user { id name } }')\nresult=read_result(query, {})\nprint(result['user']['id'])");
  const selection = value.response.unused_selections[0];
  assert.ok(selection);
  const malformed = [
    null,
    { ...selection, range: { start: 0, end: 1000 } },
    { ...selection, range: { start: 1, end: 1 } },
    { ...selection, document: { ...selection.document, module: { ...selection.document.module, version: 2 } } },
    { ...selection, diagnostic: { ...selection.diagnostic, code: "graphql.validation" } },
    { ...selection, diagnostic: { ...selection.diagnostic, message: "unmatched diagnostic" } },
  ];
  for (const [index, item] of [selection, ...malformed].entries()) {
    const reply = { ok: true, id: "job", ...value,
      response: { ...value.response, unused_selections: [item] }, unavailable_schemas: [], remote_schemas: [] };
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify(reply) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const pending = worker.request({ ...message(workspace), op: "analyze" as const, id: "job", schema_buffers: [] });
    if (index === 0) assert.deepEqual(await pending, reply);
    else await assert.rejects(pending, generic);
  }
});

test("spawn failures are sanitized and late old-process events cannot invalidate a restart", async t => {
  const workspace = path.join(os.tmpdir(), "graphql-desk-transport-fixture");
  const broken = createAnalysisWorker({ python, workspace, isTrusted: () => true,
    spawn() { throw new Error("PRIVATE_MARKER"); } });
  t.after(() => broken.dispose());
  await assert.rejects(broken.request(message(workspace)), generic);
  const fake = fakeSpawn();
  const { worker } = setup(t, fake);
  const active = worker.request(message(workspace));
  const rejected = assert.rejects(active, generic);
  worker.invalidate();
  await rejected;
  const next = worker.request(message(workspace));
  fake.children[0].emit("exit", 1);
  fake.children[0].emit("error", new Error("PRIVATE_MARKER"));
  fake.children[1].stdout.write(JSON.stringify(reply) + "\n");
  assert.deepEqual(await next, reply);
});

test("temporary-directory workspace falls back to an outside filesystem-root cwd", async t => {
  const workspace = os.tmpdir();
  const fake = fakeSpawn();
  const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true, spawn: fake.spawn });
  t.after(() => worker.dispose());
  const active = worker.request(message(workspace));
  const cwd = fake.calls[0][2].cwd;
  assert.equal(cwd, path.parse(path.resolve(workspace)).root);
  const relative = path.relative(path.resolve(workspace), cwd);
  assert.ok(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
  assert.deepEqual(fake.calls[0][1], ["-I", "-B", "-X", "utf8", "-m", "graphql_desk.editor_worker"]);
  fake.children[0].stdout.write(JSON.stringify(reply) + "\n");
  assert.deepEqual(await active, reply);
});
import http = require("node:http");
import gql = require("graphql");

test("explicit remote refresh reaches real HTTP and analysis; aborted refresh cannot survive restart", async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "graphql-desk-remote-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const workspace = path.join(temporary, "workspace");
  await fs.mkdir(workspace);
  const source = path.join(workspace, "main.py");
  await fs.writeFile(source, "from graphql_desk import gql\nq=gql('{value}')\n");
  const schema = gql.buildSchema("type Query { value: String }");
  let hits = 0;
  let slow = false;
  let contacted: (() => void) | undefined;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    hits += 1;
    assert.equal(req.headers["x-key"], "PRIVATE_MARKER");
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (slow) {
      contacted?.();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const result = gql.graphqlSync({ schema, source: body.query });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = path.join(workspace, "pyproject.toml");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await fs.writeFile(config, `[tool.graphql-desk]\nschema={url="http://127.0.0.1:${address.port}/PRIVATE_MARKER",headers={"X-Key"="\${env:TOKEN}"}}\nschema_output="graphql_desk_generated/default.pyi"\n`);
  const worker = createAnalysisWorker({ python, workspace, isTrusted: () => true });
  t.after(() => worker.dispose());
  const capture = { ...message(workspace), candidates: [source] };
  const prepared = await worker.request(capture) as PrepareReply;
  assert.equal(hits, 0);
  assert.equal(prepared.remote_schemas.length, 1);
  const target = prepared.remote_schemas[0];
  const refresh = { ...capture, op: "refresh" as const, id: prepared.id, schema_buffers: [], ...target,
    credential_revision: "credentials-1", environment: { TOKEN: "PRIVATE_MARKER" } };
  const loaded = await worker.request(refresh) as RefreshReply;
  assert.equal(loaded.status, "ready");
  assert.notEqual(loaded.id, prepared.id);
  assert.equal(hits, 2);
  assert.equal(JSON.stringify(loaded).includes("PRIVATE_MARKER"), false);
  const analyzedRequest = { ...capture, op: "analyze" as const, id: loaded.id, schema_buffers: [],
    remote_revisions: [{ ...target, revision: "credentials-1" }] };
  const analyzed = await worker.request(analyzedRequest) as AnalysisReply;
  assert.equal(analyzed.request.schemas.length, 1);
  assert.equal(analyzed.response.schemas.length, 1);
  assert.equal(analyzed.response.calls.length, 1);
  const artifacts = await worker.request({ ...analyzedRequest, op: "artifacts" as const }) as { input_fingerprint: string };
  assert.match(artifacts.input_fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(artifacts).includes("PRIVATE_MARKER"), false);
  assert.deepEqual(await worker.request({ ...analyzedRequest, op: "current" as const }), { ok: true, current: true });
  assert.equal(hits, 2);
  slow = true;
  const contactedPromise = new Promise<void>(resolve => { contacted = resolve; });
  const abort = new AbortController();
  const active = worker.request({ ...refresh, id: loaded.id }, { signal: abort.signal });
  const rejected = assert.rejects(active, generic);
  await contactedPromise;
  abort.abort();
  await rejected;
  slow = false;
  const restarted = await worker.request(capture) as PrepareReply;
  assert.notEqual(restarted.id, loaded.id);
  await new Promise(resolve => setTimeout(resolve, 125));
  const fresh = await worker.request({ ...refresh, id: restarted.id }) as RefreshReply;
  assert.equal(fresh.status, "ready");
  await assert.rejects(worker.request({ ...analyzedRequest, op: "current" as const }), generic);
});
// A late refresh reply cannot pass the final trust check or pollute a restart.
test("refresh replies are redacted and guarded after the await", async t => {
  let trusted = true;
  const fake = fakeSpawn();
  const { worker, workspace } = setup(t, fake, { isTrusted: () => trusted });
  const request = { ...message(workspace), op: "refresh" as const, id: "previous", schema_buffers: [],
    project: "project", schema_name: "default", credential_revision: "revision", environment: { TOKEN: "PRIVATE_MARKER" } };
  const refreshed = { ok: true, id: "next", project: "project", schema_name: "default",
    status: "ready", last_good: false, error: null };
  const active = worker.request(request);
  fake.children[0].stdout.write(JSON.stringify(refreshed) + "\n");
  trusted = false;
  await assert.rejects(active, generic);
  assert.equal(fake.children[0].killed, true);
  trusted = true;
  const next = worker.request(message(workspace));
  fake.children[0].stdout.emit("data", Buffer.from(JSON.stringify(refreshed) + "\n"));
  fake.children[1].stdout.write(JSON.stringify(reply) + "\n");
  assert.deepEqual(await next, reply);
  const leaked = worker.request(request);
  fake.children[1].stdout.write(JSON.stringify({ ...refreshed, environment: { TOKEN: "PRIVATE_MARKER" } }) + "\n");
  await assert.rejects(leaked, generic);
});

test("extended preparation validates redacted preferences, environment names and opaque active revisions", async t => {
  const extended = { ...reply, project_preferences: [{ project: "p", client_directives: ["local"] }],
    remote_schemas: [{ project: "p", schema_name: "default", environment_names: ["TOKEN"], refresh_interval: 0 }],
    remote_revisions: [{ project: "p", schema_name: "default", revision: "opaque" }] };
  for (const malformed of [null, { ...extended, project_preferences: [{ project: "p", client_directives: "local" }] },
    { ...extended, remote_schemas: [{ project: "p", schema_name: "default", environment_names: ["TOKEN", "TOKEN"], refresh_interval: 0 }] },
    ...[-1, "2", null, true].map(refresh_interval => ({ ...extended,
      remote_schemas: [{ project: "p", schema_name: "default", environment_names: [], refresh_interval }] })),
    { ...extended, remote_revisions: [{ project: "p", schema_name: "default", revision: 1 }] }]) {
    const fake = fakeSpawn((child) => child.stdout.write(JSON.stringify(malformed ?? extended) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const pending = worker.request({ ...message(workspace), remote_revisions: [] });
    if (malformed === null) assert.deepEqual(await pending, extended);
    else await assert.rejects(pending, generic);
  }
});

test("analysis artifacts require captured live and saved-source fingerprints", async t => {
  const valid = { ok: true, id: "job", input_fingerprint: "a".repeat(64), saved_source_fingerprint: "b".repeat(64), projects: [],
    parser_overlay: [{ relative_path: "graphql_desk-stubs/typed_document.pyi", text: "class TypedDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/fragment_refs.pyi", text: "class FixtureDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/__init__.pyi", text: "from graphql import DocumentNode as _DocumentNode, Source as _Source\n" },
      { relative_path: "graphql_desk-stubs/testing.pyi", text: "def read_result(...): ...\n" },
      { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }], unavailable_schemas: [] };
  for (const reply of [valid, { ...valid, input_fingerprint: "private" }, { ...valid, saved_source_fingerprint: "private" }]) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify(reply) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const request = { ...message(workspace), op: "artifacts" as const, id: "job", schema_buffers: [] };
    if (reply.input_fingerprint === "private" || reply.saved_source_fingerprint === "private") await assert.rejects(worker.request(request), generic);
    else assert.deepEqual(await worker.request(request), valid);
  }
  const files = Array.from({ length: 9 }, (_, i) => ({ relative_path: `gen/module${i}.pyi`, text: "#".repeat(1024 * 1024 - 1) + "\n" }));
  const large = { ...valid, projects: [{ project: "p", generated_package: "gen", files, diagnostics: [], provenance: [] }] };
  const body = Buffer.from(jsonLine(large));
  assert.ok(body.length > MAX_FRAME_BYTES);
  const count = Math.ceil(body.length / analysisPageBytes);
  const frames = Array.from({ length: count }, (_, i) => analysisPage(i, count,
    body.subarray(i * analysisPageBytes, (i + 1) * analysisPageBytes), "gzip-artifacts-page"));
  const fake = fakeSpawn(child => frames.forEach(frame => child.stdout.write(frame)));
  const { worker, workspace } = setup(t, fake);
  const request = { ...message(workspace), op: "artifacts" as const, id: "job", schema_buffers: [] };
  assert.deepEqual(await worker.request(request), large);
  for (const [frame, override] of [
    [frames[0], analyze],
    [analysisPage(0, 1, jsonLine(valid)), {}],
    [analysisPage(0, 1, jsonLine({ ...valid, id: "stale" }), "gzip-artifacts-page"), {}],
  ] as const) {
    const invalid = fakeSpawn(child => child.stdout.write(frame));
    const fixture = setup(t, invalid);
    await assert.rejects(fixture.worker.request({ ...request, ...override }), generic);
  }
});

test("analysis artifacts validate operation provenance at the worker boundary", async t => {
  const module = { project: "p", module: "main", uri: "file:///main.py", version: 1 };
  const identity = { module, codepoint: { start: 0, end: 8 }, utf16: { start: 0, end: 8 } };
  const record = { owner: identity, selector: "query Q { x }", operation_name: "Q", operation_kind: "query",
    schema_identity: ["p", "default"], context_token: "schema-token", binding: "graphql", status: "precise",
    declaration_path: "graphql_desk_generated/_documents/default/d0.pyi", declaration_symbol: "Operation_Q", source_exports: [],
    dependencies: [module], direct_fragments: [], definition_owners: [identity], canonical_owner: identity,
    selector_known: true, source_dependencies_known: true, mapping_dependencies: [],
    schema_dependencies: [{ coordinate: "field:Query.id", fingerprint: "a".repeat(64) }],
    config_dependencies: [{ kind: "scalar-input", name: "ID", value: null }] };
  const project = { project: "p", generated_package: "graphql_desk_generated", files: [
    { relative_path: "graphql_desk_generated/_documents/default/d0.pyi", text: "" },
  ], diagnostics: [], provenance: [record] };
  const valid = { ok: true, id: "job", input_fingerprint: "a".repeat(64), saved_source_fingerprint: "b".repeat(64), projects: [project],
    parser_overlay: [{ relative_path: "graphql_desk-stubs/typed_document.pyi", text: "class TypedDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/fragment_refs.pyi", text: "class FixtureDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/__init__.pyi", text: "from graphql import DocumentNode as _DocumentNode, Source as _Source\n" },
      { relative_path: "graphql_desk-stubs/testing.pyi", text: "def read_result(...): ...\n" },
      { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }], unavailable_schemas: [] };
  const malformed = [
    { ...record, owner: { ...identity, utf16: { start: 9, end: 8 } } },
    { ...record, declaration_path: "../outside.pyi" },
    { ...record, dependencies: [{ ...module, version: -1 }] },
    { ...record, dependencies: [{ ...module, project: "q" }] },
    { ...record, direct_fragments: [{ ...identity, module: { ...module, project: "q" } }] },
    { ...record, definition_owners: [{ ...identity, codepoint: { start: 9, end: 10 }, utf16: { start: 9, end: 10 } }] },
    { ...record, declaration_path: "graphql_desk_generated/_documents/missing.pyi" },
    { ...record, source_exports: [{ relative_path: "graphql_desk_generated/sources/main.pyi", symbol: "Doc", alias: "Doc" }] },
    { ...record, schema_dependencies: [{ coordinate: "User.name", fingerprint: "unknown" }] },
    { ...record, schema_dependencies: [{ coordinate: "User.name", fingerprint: "a".repeat(64) }, { coordinate: "User.name", fingerprint: "b".repeat(64) }] },
    { ...record, schema_dependencies: [{ coordinate: "User.name", fingerprint: "b".repeat(64) }, { coordinate: "User.id", fingerprint: "a".repeat(64) }] },
    { ...record, config_dependencies: [{ kind: "scalar-input", name: "Date", value: 1 }] },
    { ...record, config_dependencies: [{ kind: "enum", name: "Color", value: "app.Color" }, { kind: "enum", name: "Color", value: "app.OtherColor" }] },
    { ...record, unexpected: true },
  ];
  const wrap = (provenance: ReturnType<typeof packOperationRows> | Record<string, unknown>[]) => ({ ...valid, projects: [{ ...project, provenance }] });
  const packed = packOperationRows([record]);
  const wrongRef = { ...packed, rows: [{ ...packed.rows[0], schema_dependencies: [99] }] };
  const packedWrongProject = packOperationRows([malformed[3]]);
  const mixed = { ...valid, projects: [project, { project: "q", generated_package: "other",
    files: [], diagnostics: [], provenance: packOperationRows([]) }] };
  for (const reply of [valid, wrap(packed), wrap(wrongRef), wrap(packedWrongProject), mixed,
    ...malformed.map(provenance => wrap([provenance]))]) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify(reply) + "\n"));
    const { worker, workspace } = setup(t, fake);
    const request = { ...message(workspace), op: "artifacts" as const, id: "job", schema_buffers: [] };
    if (reply === valid || reply.projects[0].provenance === packed) assert.deepEqual(await worker.request(request), valid);
    else await assert.rejects(worker.request(request), generic);
  }
});

test("parser overlay accepts only the fixed PEP 561 partial package paths", async t => {
  const valid = { ok: true, id: "job", input_fingerprint: "a".repeat(64), saved_source_fingerprint: "b".repeat(64), projects: [],
    parser_overlay: [{ relative_path: "graphql_desk-stubs/typed_document.pyi", text: "class TypedDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/fragment_refs.pyi", text: "class FixtureDocument: ...\n" },
      { relative_path: "graphql_desk-stubs/__init__.pyi", text: "from graphql import DocumentNode as _DocumentNode\n" },
      { relative_path: "graphql_desk-stubs/testing.pyi", text: "def read_result(...): ...\n" },
      { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }], unavailable_schemas: [] };
  for (const value of [
    [{ relative_path: "other/__init__.pyi", text: "" }, ...valid.parser_overlay.slice(1)],
    [valid.parser_overlay[0], { relative_path: "graphql_desk-stubs/extra.pyi", text: "" }, valid.parser_overlay[2]],
    [valid.parser_overlay[0], valid.parser_overlay[1], valid.parser_overlay[2], { ...valid.parser_overlay[3], relative_path: "graphql_desk-stubs/nested/testing.pyi" }, valid.parser_overlay[4]],
  ]) {
    const fake = fakeSpawn(child => child.stdout.write(JSON.stringify({ ...valid, parser_overlay: value }) + "\n"));
    const { worker, workspace } = setup(t, fake);
    await assert.rejects(worker.request({ ...message(workspace), op: "artifacts" as const, id: "job", schema_buffers: [] }), generic);
  }
});
