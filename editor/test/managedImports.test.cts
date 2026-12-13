import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { createManagedImports } from "../src/managedImports";

type Host = Parameters<typeof createManagedImports>[0];
const files = [
  { relative_path: "pkg/shared/__init__.py", text: "raise Exception()" },
  { relative_path: "pkg/shared/__init__.pyi", text: "private_source: str" },
  { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" },
];
function fixture(t: test.TestContext) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-imports-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const base = path.join(workspace, ".graphql-desk");
  const docs: { uri: { scheme: string; fsPath: string }; isClosed: boolean; isDirty: boolean }[] = [];
  const state = { isTrusted: true, textDocuments: docs, getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) };
  const host = { workspace: state, Uri: { file: (fsPath: string) => ({ fsPath }) } } as unknown as Host;
  return { workspace, base, state, create: (entries = files) => createManagedImports(host, workspace, entries) };
}

test("private import paths never expose source and cleanup preserves other roots", t => {
  const { base, create } = fixture(t);
  const legacy = path.join(base, "typings");
  fs.mkdirSync(legacy, { recursive: true });
  const a = create(), b = create();
  assert.notEqual(a.root, b.root);
  for (const { relative_path } of files) assert.equal(fs.readFileSync(path.join(a.root, relative_path), "utf8"),
    relative_path.endsWith("py.typed") ? "partial\n" : "");
  a.verify();
  a.cleanup();
  a.cleanup();
  assert.throws(a.verify);
  assert.equal(fs.existsSync(a.root), false);
  b.verify();
  b.cleanup();
  assert.deepEqual(fs.readdirSync(base), ["typings"]);
});

test("invalid paths, pairings, limits and trust fail before creation", t => {
  const { create, base, state } = fixture(t);
  for (const relative_path of ["../escape.pyi", "pkg/../escape.pyi", "pkg/invalid.py", "pkg/a\\b.pyi",
    "pkg/nul.pyi", "pkg.data/a.pyi", "graphql_desk-stubs/foreign.pyi"]) {
    assert.throws(() => create([{ relative_path, text: "" }]));
  }
  assert.throws(() => create([...files, files[0]]));
  assert.throws(() => create([{ ...files[1], text: "x".repeat(1024 * 1024 + 1) }]));
  assert.throws(() => create(Array(4097).fill(files[1])));
  state.isTrusted = false;
  assert.throws(() => create());
  assert.equal(fs.existsSync(base), false);
});

test("failed marker writes roll back the entire unpublished inventory", t => {
  const { base, create } = fixture(t);
  const original = fs.writeFileSync;
  const fail = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof original>) => {
    if (args[1] === "partial\n") {
      original(args[0], "part");
      throw new Error("storage full");
    }
    original(...args);
  });
  assert.throws(() => create(), /storage full/);
  fail.mock.restore();
  assert.equal(fs.existsSync(base), false);
  create().cleanup();
});

test("an inaccessible document defers import creation before any writes", t => {
  const { state, base, create, workspace } = fixture(t);
  const file = path.join(workspace, "offline.py");
  state.textDocuments.push({ uri: { scheme: "file", fsPath: file }, isClosed: false, isDirty: false });
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
    if (args[0] === file) throw Object.assign(new Error("offline"), { code: "EACCES" });
    return stat(...args);
  });
  assert.throws(() => create(), /open/);
  assert.equal(fs.existsSync(base), false);
});

test("parent junctions and swapped package directories cannot redirect ownership", t => {
  const { workspace, base, create } = fixture(t);
  const other = path.join(workspace, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, base, "junction");
  assert.throws(() => create());
  assert.deepEqual(fs.readdirSync(other), []);
  fs.unlinkSync(base);
  const imports = create();
  const original = path.join(imports.root, "pkg");
  const moved = path.join(other, "saved");
  fs.renameSync(original, moved);
  fs.symlinkSync(moved, original, "junction");
  assert.throws(imports.verify);
  assert.throws(imports.cleanup);
  assert.ok(fs.existsSync(path.join(moved, "shared/__init__.pyi")));
  fs.unlinkSync(original);
  fs.renameSync(moved, original);
  imports.cleanup();
});

test("open files, including clean aliases through junctions, pin the whole session", t => {
  const { state, workspace, create } = fixture(t);
  const imports = create();
  const alias = path.join(workspace, "alias");
  fs.symlinkSync(imports.root, alias, "junction");
  const doc = { uri: { scheme: "file", fsPath: path.join(alias, files[2].relative_path) }, isClosed: false, isDirty: false };
  state.textDocuments.push(doc);
  assert.throws(imports.cleanup, /open/);
  assert.ok(fs.existsSync(path.join(imports.root, files[0].relative_path)));
  doc.isClosed = true;
  fs.unlinkSync(alias);
  imports.cleanup();
});

for (const change of ["edited", "replaced", "foreign", "untrusted", "dirty"]) {
  test("retirement preserves the whole inventory when " + change, t => {
    const { state, workspace, create } = fixture(t);
    const imports = create();
    const target = path.join(imports.root, files[1].relative_path);
    if (change === "edited") fs.writeFileSync(target, "user");
    if (change === "replaced") {
      fs.renameSync(target, path.join(workspace, "old"));
      fs.writeFileSync(target, "");
    }
    if (change === "foreign") fs.writeFileSync(path.join(imports.root, "notes.txt"), "mine");
    if (change === "untrusted") state.isTrusted = false;
    if (change === "dirty") state.textDocuments.push({ uri: { scheme: "file", fsPath: target }, isClosed: false, isDirty: true });
    assert.throws(imports.verify);
    assert.throws(imports.cleanup);
    for (const { relative_path } of files) assert.ok(fs.existsSync(path.join(imports.root, relative_path)));
    assert.equal(fs.readFileSync(target, "utf8"), change === "edited" ? "user" : "");
  });
}

test("cleanup resumes after a mid-inventory lock without adopting a replacement", t => {
  const { create, base } = fixture(t);
  const imports = create();
  const unlink = fs.unlinkSync;
  const busy = path.join(imports.root, files[1].relative_path);
  const lock = t.mock.method(fs, "unlinkSync", (file: string) => {
    if (file === busy) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    unlink(file);
  });
  assert.throws(imports.cleanup, /busy/);
  lock.mock.restore();
  assert.throws(imports.verify, /retired/);
  const removed = path.join(imports.root, files[0].relative_path);
  fs.writeFileSync(removed, "mine", { flag: "wx" });
  assert.throws(imports.cleanup, /Foreign/);
  assert.equal(fs.readFileSync(removed, "utf8"), "mine");
  fs.unlinkSync(removed);
  imports.cleanup();
  assert.equal(fs.existsSync(base), false);
});
