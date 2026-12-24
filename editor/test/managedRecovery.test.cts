import { createManagedImports } from "../src/managedImports";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import * as pyright from "../src/managedPyright";
import { createManagedTyping } from "../src/managedTyping";

type Host = Parameters<typeof createManagedTyping>[0];
type Start = Parameters<typeof pyright.startManagedPyright>[0];
type Receipt = { host: number; child: number; machine: string };

async function crashed(t: test.TestContext) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-restart-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const slot = path.join(workspace, ".graphql-desk", "reader-managed");
  const folder = { isTrusted: true, textDocuments: [] as { uri: { scheme: string; fsPath: string } }[],
    getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) };
  const host = { workspace: folder, Uri: { file: (fsPath: string) => ({ fsPath }) } } as unknown as Host;
  const records = new Map<string, Receipt>();
  const state = {
    get(key: string, fallback?: unknown) { return records.get(key) ?? fallback; },
    async update(key: string, value: Receipt | undefined) {
      // Saving the receipt must finish before the reader learns the import path.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (value === undefined) records.delete(key);
      else records.set(key, structuredClone(value));
    },
  } as Pick<import("vscode").Memento, "get" | "update">;
  const machine = "a".repeat(64);
  const oldHost = process.pid, child = process.pid + 2;
  const gone = new Set([oldHost, child]);
  const denied = new Set<number>();
  const probes = t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(signal, 0);
    if (denied.has(pid)) throw Object.assign(new Error("denied"), { code: "EPERM" });
    if (gone.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  const roots: string[] = [];
  t.mock.method(pyright, "startManagedPyright", async ({ acquireRoot, onSpawn }: Start) => {
    const stubRoot = acquireRoot();
    const pid = child + roots.length;
    roots.push(stubRoot);
    let release!: () => void;
    const closed = new Promise<void>(resolve => { release = resolve; });
    await onSpawn!(closed, pid);
    const [receipt] = records.values();
    assert.equal(receipt?.host, process.pid);
    assert.equal(receipt.child, pid);
    return { async publish() { return 1; }, async close() { release(); } };
  });
  const input = {
    python: path.join(workspace, "python"),
    files: [{ relative_path: "pkg/query.pyi", text: "value: str" }],
    sources: new Map([[path.join(workspace, "reader.py"), "import pkg"]]),
    isCurrent: () => true,
  };
  const start = (id = machine) => createManagedTyping(host, workspace, undefined, { state, machine: id });
  // Leave the first session unclosed, as if its extension host disappeared.
  assert.ok(await start().publish(input));
  const [root] = roots;
  assert.equal(path.dirname(root), slot);
  const file = path.join(root, "pkg", "query.pyi");
  function unchanged() {
    assert.deepEqual(roots, [root]);
    assert.deepEqual(fs.readdirSync(path.dirname(slot)), ["reader-managed"]);
    assert.deepEqual(fs.readdirSync(slot), [path.basename(root)]);
    assert.equal(fs.readFileSync(file, "utf8"), "");
  }
  unchanged();
  return { start, folder, workspace, input, unchanged, file, roots, records, oldHost, child, gone, denied, probes };
}

test("restart waits for both processes to be provably gone before reclaiming the one slot", async t => {
  const f = await crashed(t);
  const reader = f.start();
  for (const pid of [f.oldHost, f.child]) {
    f.gone.delete(pid);
    await assert.rejects(reader.publish(f.input));
    f.unchanged();
    f.gone.add(pid);
  }
  f.denied.add(f.child);
  await assert.rejects(reader.publish(f.input));
  f.unchanged();
  f.denied.clear();
  assert.ok(await reader.publish(f.input));
  assert.equal(f.roots.length, 2);
  assert.notEqual(f.roots[1], f.roots[0]);
  assert.equal(fs.existsSync(f.roots[0]), false);
  assert.ok(f.probes.mock.calls.every(call => call.arguments[1] === 0));
  await reader.close();
  assert.equal(fs.existsSync(f.roots[1]), false);
});

for (const cause of ["missing receipt", "wrong machine", "changed child", "changed host", "untrusted", "replacement", "hard link", "foreign file", "open document"]) {
  test("restart preserves a blocked slot across retries: " + cause, async t => {
    const f = await crashed(t);
    const extra = path.join(path.dirname(f.file), "user.txt");
    if (cause === "missing receipt") f.records.clear();
    if (cause === "changed child" || cause === "changed host") {
      const field = cause === "changed child" ? "child" : "host";
      const [receipt] = f.records.values();
      f.gone.delete(receipt[field]);
      receipt[field] = process.pid + 100;
      f.gone.add(receipt[field]);
    }
    if (cause === "untrusted") f.folder.isTrusted = false;
    if (cause === "replacement") {
      fs.renameSync(f.file, path.join(f.workspace, "original"));
      fs.writeFileSync(f.file, "");
    }
    if (cause === "hard link") fs.linkSync(f.file, path.join(f.workspace, "alias"));
    if (cause === "foreign file") fs.writeFileSync(extra, "keep");
    if (cause === "open document") f.folder.textDocuments.push({ uri: { scheme: "file", fsPath: f.file } });
    const reader = f.start(cause === "wrong machine" ? "b".repeat(64) : undefined);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cause === "untrusted") assert.equal(await reader.publish(f.input), null);
      else await assert.rejects(reader.publish(f.input));
      f.unchanged();
      if (cause === "foreign file") assert.equal(fs.readFileSync(extra, "utf8"), "keep");
    }
  });
}

test("a real reader keeps access across failed restart attempts until it exits", async t => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-owner-")));
  const host = { workspace: { isTrusted: true, textDocuments: [], getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) },
    Uri: { file: (fsPath: string) => ({ fsPath }) } } as unknown as Host;
  const files = [{ relative_path: "pkg/query.pyi", text: "value: str" }];
  // Keep the reader a child of the test runner so the OS reaps it on all platforms.
  const reader = spawn(process.execPath, ["-e", 'process.on("message", file => { if (!file) process.exit(0); process.send(require("node:fs").readFileSync(file, "utf8")); });'],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const done = once(reader, "close");
  t.after(async () => {
    if (reader.connected) reader.disconnect();
    await done;
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const machine = "fixture";
  const launch = [
    'const { createManagedImports } = require(process.argv[1]);',
    'const { workspace, files, child, machine } = JSON.parse(process.argv[2]);',
    'const vscode = { workspace: { isTrusted: true, textDocuments: [], getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) }, Uri: { file: fsPath => ({ fsPath }) } };',
    'const state = { update(key, value) { process.stdout.write(JSON.stringify({key, value, root: lease.root})); } };',
    'const lease = createManagedImports(vscode, workspace, files, undefined, undefined, { state, machine });',
    'lease.checkpoint(child);', // Host exits with the inventory still owned.
  ].join("\n");
  const { key, value, root } = JSON.parse(execFileSync(process.execPath, [
    "-e", launch, require.resolve("../src/managedImports"), JSON.stringify({ workspace, files, child: reader.pid, machine }),
  ], { encoding: "utf8", windowsHide: true, timeout: 15000 }));
  const state = { get(name: string) { assert.equal(name, key); return value; }, async update() {} };
  const recover = () => createManagedImports(host, workspace, files, undefined, undefined, { state, machine });
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.throws(recover, /still in use/);
    const response = once(reader, "message", { signal: AbortSignal.timeout(10000) });
    reader.send(path.join(root, "pkg/query.pyi"));
    assert.deepEqual((await response)[0], "");
  }
  reader.send(false);
  assert.equal((await done)[0], 0);
  const current = recover();
  assert.equal(fs.existsSync(root), false);
  assert.notEqual(current.root, root);
  current.cleanup();
});
