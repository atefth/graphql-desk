import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import * as pyright from "../src/managedPyright";
import { createManagedTyping } from "../src/managedTyping";

type Host = Parameters<typeof createManagedTyping>[0];
type Start = Parameters<typeof pyright.startManagedPyright>[0];

function fixture(t: test.TestContext) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-session-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const state = { isTrusted: true, textDocuments: [] as { uri: { fsPath: string; scheme: string } }[],
    getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) };
  const host = { workspace: state, Uri: { file: (fsPath: string) => ({ fsPath }) } } as unknown as Host;
  const source = path.join(workspace, "reader.py");
  const input = {
    python: path.join(workspace, "python"),
    files: [{ relative_path: "pkg/query.pyi", text: "value: str" }],
    sources: new Map([[source, "import pkg"]]),
    isCurrent: () => true,
  };
  return { typing: createManagedTyping(host, workspace), state, input, source };
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("change of import inventory waits for child exit and coalesces pending edits", async t => {
  const { typing, input, source } = fixture(t);
  const started = signal(), resume = signal(), leaving = signal(), release = signal();
  const roots: string[] = [], published: string[] = [];
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot, onSpawn }: Start) => {
    const stubRoot = acquireRoot();
    const first = roots.length === 0;
    roots.push(stubRoot);
    const exit = signal();
    onSpawn!(exit.promise);
    return {
      async publish(stubs: Map<string, string>) {
        published.push([...stubs.values()][0]);
        return published.length;
      },
      async diagnostics() { return []; },
      async hover() { started.resolve(); await resume.promise; return "old"; },
      async close() {
        if (first) { leaving.resolve(); await release.promise; }
        exit.resolve();
      },
    };
  });
  const a = await typing.publish(input);
  assert.ok(a);
  const pending = a.hover(source, { line: 0, character: 2 });
  await started.promise;
  const latest = (text: string) => typing.publish({ ...input, files: [{ relative_path: "pkg/next.pyi", text }] });
  const obsolete = latest("old");
  await leaving.promise;
  assert.ok(fs.existsSync(path.join(roots[0], "pkg", "query.pyi")));
  assert.equal(roots.length, 1);
  const middle = latest("middle"), last = latest("latest");
  resume.resolve();
  assert.equal(await pending, null);
  release.resolve();
  assert.equal(await obsolete, null);
  assert.equal(await middle, null);
  const b = await last;
  assert.ok(b);
  assert.equal(fs.existsSync(roots[0]), false);
  assert.equal(roots.length, 2);
  assert.deepEqual(published, ["value: str", "latest"]);
  assert.deepEqual(await b.diagnostics(source), []);
  typing.invalidate();
  assert.equal(await b.diagnostics(source), null);
  await typing.close();
  assert.equal(fs.existsSync(roots[1]), false);
  assert.equal(await typing.publish(input), null);
});

test("a missing checker does not touch an existing reader slot or legacy files", async t => {
  const { typing, input, source } = fixture(t);
  const base = path.join(path.dirname(source), ".graphql-desk");
  for (const dir of ["reader-managed", "live-typings"]) {
    fs.mkdirSync(path.join(base, dir), { recursive: true });
    fs.writeFileSync(path.join(base, dir, "keep"), "original");
  }
  await assert.rejects(typing.publish(input), pyright.ManagedPyrightSetupError);
  await typing.close();
  for (const dir of ["reader-managed", "live-typings"]) {
    assert.deepEqual(fs.readdirSync(path.join(base, dir)), ["keep"]);
    assert.equal(fs.readFileSync(path.join(base, dir, "keep"), "utf8"), "original");
  }
});

test("a failed launch cannot release imports without proof the child closed", async t => {
  const { typing, input } = fixture(t);
  const exit = signal();
  let folder = "";
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot, onSpawn }: Start) => {
    const stubRoot = acquireRoot();
    folder = stubRoot;
    onSpawn!(exit.promise);
    throw new Error("failed handshake");
  });
  await assert.rejects(typing.publish(input), /has not exited/);
  assert.ok(fs.existsSync(path.join(folder, "pkg", "query.pyi")));
  await assert.rejects(typing.close(), /has not exited/);
  exit.resolve();
  await typing.close();
  assert.equal(fs.existsSync(folder), false);
});

test("a delayed child exit releases a root even when close cached its timeout", async t => {
  const { typing, input } = fixture(t);
  const exit = signal();
  let folder = "";
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot, onSpawn }: Start) => {
    const stubRoot = acquireRoot();
    folder = stubRoot;
    onSpawn!(exit.promise);
    let closing: Promise<void> | undefined;
    return { async publish() { return 1; }, close() { return closing ??= Promise.reject(new Error("timeout")); } };
  });
  assert.ok(await typing.publish(input));
  await assert.rejects(typing.close(), /timeout/);
  assert.ok(fs.existsSync(folder));
  exit.resolve();
  await typing.close();
  assert.equal(fs.existsSync(folder), false);
});

test("failed creation keeps one retryable inventory while rollback is locked", async t => {
  const { typing, input, source } = fixture(t);
  const base = path.join(path.dirname(source), ".graphql-desk");
  const capture = { ...input, files: [{ relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }] };
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot }: Start) => { acquireRoot(); assert.fail("unexpected launch"); });
  const write = t.mock.method(fs, "writeFileSync", () => { throw new Error("no space"); });
  const lock = t.mock.method(fs, "unlinkSync", () => { throw new Error("locked"); });
  await assert.rejects(typing.publish(capture), /locked/);
  const roots = fs.readdirSync(base);
  assert.equal(roots.length, 1);
  await assert.rejects(typing.publish(capture), /locked/);
  assert.deepEqual(fs.readdirSync(base), roots);
  lock.mock.restore();
  write.mock.restore();
  await typing.close();
  assert.equal(fs.existsSync(base), false);
});

test("supersession, failed verification and a blocked retirement never permit a second reader", async t => {
  const { typing, input, state, source } = fixture(t);
  let folder = "", launches = 0;
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot, onSpawn }: Start) => {
    const stubRoot = acquireRoot();
    ++launches;
    folder = stubRoot;
    const exit = signal();
    onSpawn!(exit.promise);
    return { async publish() { return 1; }, async diagnostics() { return []; }, async close() { exit.resolve(); } };
  });
  let current = true;
  const result = await typing.publish({ ...input, isCurrent: () => current });
  assert.ok(result);
  current = false;
  assert.equal(await result.diagnostics(source), null);
  const file = path.join(folder, "pkg", "query.pyi");
  state.textDocuments.push({ uri: { fsPath: file, scheme: "file" } });
  await assert.rejects(typing.publish(input), /open/);
  await assert.rejects(typing.publish(input), /open/);
  assert.equal(launches, 1);
  assert.ok(fs.existsSync(file));
  state.textDocuments.length = 0;
  await typing.close();
  assert.equal(fs.existsSync(folder), false);
});
