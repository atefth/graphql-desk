import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import artifacts = require("../src/ownedAnalysisArtifacts");

type Writer = typeof artifacts.createOwnedAnalysisArtifacts;
type ArtifactFiles = Parameters<Writer>[4];
type ArtifactUri = { scheme: string; fsPath: string; toString(): string };
type ArtifactDocument = { uri: ArtifactUri; isDirty: boolean };
type OpenArtifact = ArtifactDocument & { text: string; version: number; getText(): string;
  positionAt(offset: number): { offset: number }; save(): Promise<boolean> };

class Position {
  readonly offset: number;
  constructor(line: number, character: number) { this.offset = line + character; }
}
class Range {
  constructor(readonly start: Position, readonly end: Position) {}
}
class WorkspaceEdit {
  text!: string;
  replace(_uri: ArtifactUri, _range: Range, text: string) { this.text = text; }
}
type FixtureHost = {
  Uri: { file(file: string): ArtifactUri };
  workspace: {
    isTrusted: boolean;
    textDocuments: ArtifactDocument[];
    getWorkspaceFolder(): { uri: { fsPath: string } } | undefined;
    openTextDocument?(uri: ArtifactUri): Promise<OpenArtifact>;
    applyEdit?(edit: WorkspaceEdit): Promise<boolean>;
  };
  Position?: typeof Position;
  Range?: typeof Range;
  WorkspaceEdit?: typeof WorkspaceEdit;
};

// These fixtures implement only the editor APIs used by each writer path.
function createOwnedAnalysisArtifacts(host: FixtureHost, ...args: [
  workspace: string, root: string, packageName: string, files: ArtifactFiles,
  stagingToken?: string | null, options?: Parameters<Writer>[6],
]) {
  return artifacts.createOwnedAnalysisArtifacts(host as unknown as Parameters<Writer>[0], ...args);
}

function fixture(t: test.TestContext) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "graphql-desk-artifacts-"));
  const root = path.join(workspace, "stubs");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "preexisting.txt"), "keep");
  const vscode: FixtureHost = { Uri: { file: file => ({ scheme: "file", fsPath: file, toString: () => file }) }, workspace: {
    isTrusted: true, textDocuments: [], getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }),
  } };
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const make = (files: ArtifactFiles) => createOwnedAnalysisArtifacts(vscode, workspace, root, "graphql_desk_generated", files);
  return { workspace, root, vscode, make };
}

const original = [
  { relative_path: "graphql_desk_generated/default.pyi", text: "selected: str\n" },
  { relative_path: "graphql_desk_generated/default_ast.pyi", text: "class Exact: ...\n" },
];

test("package verification, update and cleanup preserve an adjacent 64-bit file ID", async t => {
  const f = fixture(t);
  const file = path.join(f.root, original[0].relative_path);
  const first = 2n ** 55n;
  let id = first;
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target: string, options?: fs.StatOptions) => {
    const stat = lstat(target, options);
    if (target === file) stat!.ino = options?.bigint ? id : Number(id);
    return stat;
  });
  const fstat = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (fd: number, options?: fs.StatOptions) => {
    const stat = fstat(fd, options);
    if (fs.existsSync(file) && stat!.ino === lstat(file, options)!.ino) {
      stat!.ino = options?.bigint ? id : Number(id);
    }
    return stat;
  });
  const handle = f.make(original);
  assert.ok(handle.verifyExact(original));
  const bytes = fs.readFileSync(file);
  fs.renameSync(file, path.join(f.workspace, "before.pyi"));
  fs.writeFileSync(file, bytes);
  id += 1n;
  assert.equal(Number(first), Number(id));
  assert.throws(() => handle.verifyExact(original), /changed externally/);
  await assert.rejects(handle.publish([], () => true), /changed externally/);
  await assert.rejects(handle.cleanup(), /changed externally/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("read-only publication proof requires exact owned files and preserves foreign content", t => {
  const f = fixture(t);
  const handle = f.make(original);
  const file = path.join(f.root, original[0].relative_path);
  const bytes = fs.readFileSync(file);
  assert.equal(handle.verifyExact(original), true);
  assert.equal(handle.verifyExact(original.slice(1)), false);
  assert.equal(handle.verifyExact(original.map(item => ({ ...item, text: "neutral\n" }))), false);
  f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: true });
  assert.throws(() => handle.verifyExact(original), /user edits/);
  f.vscode.workspace.textDocuments.length = 0;
  const foreign = path.join(path.dirname(file), "foreign.pyi");
  fs.writeFileSync(foreign, "user data");
  assert.throws(() => handle.verifyExact(original), /Foreign analysis package/);
  assert.equal(fs.readFileSync(foreign, "utf8"), "user data");
  fs.unlinkSync(foreign);
  const open = fs.openSync;
  fs.openSync = (filename, flags, ...args) => {
    if (filename === file && flags === "r") {
      fs.openSync = open;
      fs.renameSync(file, file + ".old");
      fs.writeFileSync(file, bytes);
    }
    return open(filename, flags, ...args);
  };
  try { assert.throws(() => handle.verifyExact(original), /changed externally/); }
  finally { fs.openSync = open; }
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("read-only publication proof refuses a redirected dotted package ancestor", t => {
  const f = fixture(t);
  const parent = path.join(f.root, "nested");
  const parked = path.join(f.root, "parked");
  fs.mkdirSync(parent);
  const files = [{ relative_path: "nested/generated/default.pyi", text: "selected: str\n" }];
  const handle = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "nested.generated", files);
  assert.equal(handle.verifyExact(files), true);
  fs.renameSync(parent, parked);
  fs.symlinkSync(parked, parent, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => handle.verifyExact(files), /symbolic link/i);
});

test("read-only publication proof rejects foreign directories adopted by a prior writer", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "graphql_desk_generated", "foreign"), { recursive: true });
  const handle = f.make(original);
  assert.throws(() => handle.verifyExact(original), /Foreign analysis package/);
});

test("read-only publication proof rejects a same-size rewrite during its read", t => {
  const f = fixture(t);
  const handle = f.make(original);
  const file = path.join(f.root, original[0].relative_path);
  const inode = fs.statSync(file).ino;
  const changed = fs.readFileSync(file, "utf8").replace("selected: str", "selected: int");
  const read = fs.readSync;
  fs.readSync = (fd: number, ...args: unknown[]) => {
    const count = Reflect.apply(read, fs, [fd, ...args]) as number;
    if (fs.fstatSync(fd).ino === inode) {
      fs.readSync = read;
      fs.writeFileSync(file, changed);
      fs.utimesSync(file, 1, 1);
    }
    return count;
  };
  try { assert.throws(() => handle.verifyExact(original), /changed externally/); }
  finally { fs.readSync = read; }
  assert.equal(fs.readFileSync(file, "utf8"), changed);
});

test("a removed workspace rejects publication but cleans up its verified session files", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  f.vscode.workspace.getWorkspaceFolder = () => undefined;
  await assert.rejects(handle.publish(original, () => true), /ownership changed/);
  await handle.cleanup();
  assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
  assert.equal(fs.readFileSync(path.join(f.root, "preexisting.txt"), "utf8"), "keep");
  assert.throws(() => f.make(original), /ownership changed/);
});

test("requesting cleanup during publication cannot authorize ownerless writes", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  let cleanup: Promise<void> | undefined;
  const open = fs.openSync;
  let writes = 0;
  fs.openSync = (file, flags, ...args) => {
    if (flags === "wx") writes += 1;
    return open(file, flags, ...args);
  };
  try {
    const publication = handle.publish(original.map(file => ({ ...file, text: "changed\n" })), () => {
      f.vscode.workspace.getWorkspaceFolder = () => undefined;
      cleanup ??= handle.cleanup();
      return true;
    });
    await assert.rejects(publication, /ownership changed/);
    await cleanup;
  } finally { fs.openSync = open; }
  assert.equal(writes, 0, "retirement permission must not allow even staging writes during publication");
  assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
  assert.equal(fs.readFileSync(path.join(f.root, "preexisting.txt"), "utf8"), "keep");
  assert.equal(await handle.publish(original, () => true), false);
});

test("detached cleanup preserves dirty files, changed owners and untrusted workspaces", async t => {
  for (const conflict of ["dirty", "owner", "trust", "foreign"]) {
    const f = fixture(t);
    const handle = f.make(original);
    const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
    f.vscode.workspace.getWorkspaceFolder = () => undefined;
    if (conflict === "dirty") f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: true });
    if (conflict === "owner") f.vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: path.dirname(f.workspace) } });
    if (conflict === "trust") f.vscode.workspace.isTrusted = false;
    if (conflict === "foreign") fs.writeFileSync(file, "user contents\n");
    const before = fs.readFileSync(file);
    await assert.rejects(handle.cleanup(), /user edits|ownership changed|not trusted|changed externally/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(await handle.publish(original, () => true), false);
  }
});

test("publishes a multi-file stub generation, removes only obsolete owned files, and cleans up", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const base = path.join(f.root, "graphql_desk_generated");
  const old = fs.readFileSync(path.join(base, "default.pyi"));
  const oldFingerprints = original.map(file => fs.readFileSync(path.join(f.root, file.relative_path), "utf8").match(/analysis artifact ([a-f0-9]{64})/)![1]);
  assert.match(old.toString(), /^# Generated by GraphQL Desk;/);
  assert.equal(await handle.publish(original.map(file => ({ ...file, text: file.text.replace("str", "str | None") })), () => true), true);
  const updated = original.map(file => fs.readFileSync(path.join(f.root, file.relative_path), "utf8"));
  assert.match(updated[0], /str \| None/);
  const fingerprints = updated.map(text => text.match(/analysis artifact ([a-f0-9]{64})/)![1]);
  assert.notEqual(fingerprints[0], oldFingerprints[0]);
  assert.equal(fingerprints[1], oldFingerprints[1], "unchanged artifacts retain their stable fingerprint");
  const next = [
    { relative_path: "graphql_desk_generated/default.pyi", text: "selected: int\n" },
    { relative_path: "graphql_desk_generated/new_ast.pyi", text: "class Exact: ...\n" },
  ];
  assert.equal(await handle.publish(next, () => true), true);
  assert.equal(fs.existsSync(path.join(base, "default_ast.pyi")), false);
  assert.match(fs.readFileSync(path.join(base, "new_ast.pyi"), "utf8"), /class Exact/);
  await handle.cleanup();
  assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
  assert.equal(fs.readFileSync(path.join(f.root, "preexisting.txt"), "utf8"), "keep");
});

test("recovers marked artifacts after an interrupted session and updates a clean managed document", async t => {
  const f = fixture(t);
  const first = f.make(original);
  const documents = new Map<string, OpenArtifact>();
  const openDocument = (file: string): OpenArtifact => {
    const document = { uri: f.vscode.Uri.file(file), text: fs.readFileSync(file, "utf8"), version: 1, isDirty: false,
      getText() { return this.text; }, positionAt(offset: number) { return { offset }; }, async save() {
        fs.writeFileSync(file, this.text); this.isDirty = false; return true;
      } };
    documents.set(file, document); f.vscode.workspace.textDocuments.push(document); return document;
  };
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  const document = openDocument(file);
  f.vscode.WorkspaceEdit = WorkspaceEdit;
  f.vscode.Position = Position;
  f.vscode.Range = Range;
  f.vscode.workspace.openTextDocument = async uri => documents.get(uri.fsPath) ?? openDocument(uri.fsPath);
  f.vscode.workspace.applyEdit = async edit => {
    document.text = edit.text; document.version += 1; document.isDirty = true; return true;
  };
  // Leave the first manager active to model an interrupted extension process.
  const recovered = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk_generated", original,
    null, { inMemoryManagedUpdates: true });
  const next = original.map(item => ({ ...item, text: item.text.replace("str", "str | None") }));
  assert.equal(await recovered.publish(next, () => true), true);
  assert.equal(document.isDirty, false);
  assert.match(document.getText(), /str \| None/);
  assert.match(fs.readFileSync(file, "utf8"), /str \| None/);
  await recovered.cleanup();
  void first;
});

test("refuses unowned crash leftovers and preserves an edit racing a managed update", async t => {
  const f = fixture(t);
  const first = f.make(original);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  fs.writeFileSync(path.join(f.root, "graphql_desk_generated", "manual.pyi"), "user file\n");
  assert.throws(() => createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk_generated", original), /Unowned analysis/);
  fs.unlinkSync(path.join(f.root, "graphql_desk_generated", "manual.pyi"));
  const document = { uri: f.vscode.Uri.file(file), text: fs.readFileSync(file, "utf8"), version: 1, isDirty: false,
    getText() { return this.text; }, positionAt(offset: number) { return { offset }; }, async save() {
      fs.writeFileSync(file, this.text); this.isDirty = false; return true;
    } };
  f.vscode.workspace.textDocuments.push(document);
  f.vscode.WorkspaceEdit = WorkspaceEdit;
  f.vscode.Position = Position;
  f.vscode.Range = Range;
  f.vscode.workspace.openTextDocument = async uri => {
    if (uri.fsPath === file) return document;
    const extra = { uri, text: fs.readFileSync(uri.fsPath, "utf8"), version: 1, isDirty: false,
      getText() { return this.text; }, positionAt(offset: number) { return { offset }; }, async save() {
        fs.writeFileSync(uri.fsPath, this.text); this.isDirty = false; return true;
      } };
    f.vscode.workspace.textDocuments.push(extra); return extra;
  };
  f.vscode.workspace.applyEdit = async edit => {
    document.text = `${edit.text}# user edit\n`; document.version += 2; document.isDirty = true; return true;
  };
  const handle = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk_generated", original,
    null, { inMemoryManagedUpdates: true });
  await assert.rejects(handle.publish(original.map(item => ({ ...item, text: "changed\n" })), () => true), /buffer changed|user edits/);
  assert.match(document.getText(), /# user edit/);
  assert.equal(document.isDirty, true);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /# user edit/);
  void first;
});

test("analysis artifact fingerprints are deterministic and content-sensitive", async t => {
  const first = fixture(t);
  first.make(original);
  const readFingerprint = (f: ReturnType<typeof fixture>) => fs.readFileSync(path.join(f.root, "graphql_desk_generated", "default.pyi"), "utf8").split("\n", 1)[0];
  const fingerprint = readFingerprint(first);
  assert.match(fingerprint, /^# Generated by GraphQL Desk; analysis artifact [a-f0-9]{64}$/);

  const reordered = fixture(t);
  reordered.make([...original].reverse());
  assert.equal(readFingerprint(reordered), fingerprint);

  const changed = fixture(t);
  changed.make(original.map(file => ({ ...file, text: file.text + "# changed\n" })));
  assert.notEqual(readFingerprint(changed), fingerprint);
});

test("rejects stale work, dirty aliases and foreign artifacts without overwriting them", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  const before = fs.readFileSync(file);
  assert.equal(await handle.publish(original, () => false), false);
  assert.deepEqual(fs.readFileSync(file), before);
  f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: true });
  await assert.rejects(handle.publish(original, () => true), /user edits/);
  f.vscode.workspace.textDocuments.length = 0;
  fs.writeFileSync(file, "user bytes");
  await assert.rejects(handle.cleanup(), /changed externally/);
  assert.equal(fs.readFileSync(file, "utf8"), "user bytes");
});

test("refuses existing packages and rolls back an interrupted multi-file update", async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "graphql_desk_generated"));
  fs.writeFileSync(path.join(f.root, "graphql_desk_generated", "default.pyi"), "foreign");
  assert.throws(() => f.make(original), /Unowned analysis/);
  fs.rmSync(path.join(f.root, "graphql_desk_generated"), { recursive: true });
  const handle = f.make(original);
  const base = path.join(f.root, "graphql_desk_generated");
  const before = new Map(original.map(file => [file.relative_path, fs.readFileSync(path.join(f.root, ...file.relative_path.split("/")))]));
  const rename = fs.renameSync;
  let replacements = 0;
  fs.renameSync = (...args) => {
    if (++replacements === 2) throw new Error("injected rename failure");
    return rename(...args);
  };
  try { await assert.rejects(handle.publish(original.map(file => ({ ...file, text: "changed\n" })), () => true), /injected rename failure/); }
  finally { fs.renameSync = rename; }
  for (const [relativePath, bytes] of before) assert.deepEqual(fs.readFileSync(path.join(f.root, ...relativePath.split("/"))), bytes);
  assert.deepEqual(fs.readdirSync(base).sort(), ["default.pyi", "default_ast.pyi"]);
});

test("retries transient Windows file locks without replacing unverified artifacts", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const rename = fs.renameSync;
  let locked = false;
  fs.renameSync = (...args) => {
    if (!locked && typeof args[1] === "string" && args[1].endsWith("default.pyi")) {
      locked = true;
      const error: NodeJS.ErrnoException = new Error("file is temporarily locked");
      error.code = "EPERM";
      throw error;
    }
    return rename(...args);
  };
  try {
    assert.equal(await handle.publish(original.map(file => ({ ...file, text: "changed\n" })), () => true), true);
  } finally { fs.renameSync = rename; }
  assert.equal(locked, true);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk_generated", "default.pyi"), "utf8"), /changed/);
});

test("an empty fresh generation removes only this manager's artifacts", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  assert.equal(await handle.publish([], () => true), true);
  assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
  assert.equal(fs.readFileSync(path.join(f.root, "preexisting.txt"), "utf8"), "keep");
  await handle.cleanup();
});

test("dirty and associated untitled destinations are refused before creating any output", async t => {
  for (const scheme of ["file", "untitled"]) {
    const f = fixture(t);
    const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
    const uri = { ...f.vscode.Uri.file(file), scheme, toString: () => `${scheme}:${file}` };
    const document = { uri, isDirty: true, version: 7, getText: () => "user text" };
    f.vscode.workspace.textDocuments.push(document);
    assert.throws(() => f.make(original), /user edits/);
    assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
    assert.equal(document.version, 7);
    assert.equal(document.getText(), "user text");
    assert.equal(document.isDirty, true);
  }
});

test("new destinations and staging files are checked again immediately before replacement", async t => {
  for (const destination of ["new", "staged"]) {
    const f = fixture(t);
    const handle = f.make(original);
    const base = path.join(f.root, "graphql_desk_generated");
    const next = [...original, { relative_path: "graphql_desk_generated/nested/new.pyi", text: "new: int\n" }];
    const file = path.join(base, "nested", "new.pyi");
    let checks = 0;
    let edited: string | undefined;
    await assert.rejects(handle.publish(next, () => {
      if (++checks === 2) {
        const staged = destination === "new" ? null : fs.readdirSync(path.dirname(file)).find(name => name.endsWith(".tmp"));
        assert.notEqual(staged, undefined);
        edited = staged === null ? file : path.join(path.dirname(file), staged!);
        f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(edited), isDirty: true });
      }
      return true;
    }), /user edits/);
    assert.equal(fs.existsSync(file), false);
    if (destination === "staged") {
      assert.ok(edited);
      assert.match(fs.readFileSync(edited, "utf8"), /new: int/);
    }
    for (const artifact of original) assert.ok(fs.readFileSync(path.join(f.root, artifact.relative_path), "utf8").endsWith(artifact.text));
  }
});

test("failed publication never rolls back over a dirty buffer or a changed parent", async t => {
  for (const mutation of ["dirty", "parent", "trust"]) {
    const f = fixture(t);
    const handle = f.make(original);
    const base = path.join(f.root, "graphql_desk_generated");
    const file = path.join(base, "default.pyi");
    const before = fs.readFileSync(file);
    const rename = fs.renameSync;
    let replacements = 0;
    fs.renameSync = (...args) => {
      if (++replacements === 2) {
        if (mutation === "dirty") f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: true });
        if (mutation === "trust") f.vscode.workspace.isTrusted = false;
        if (mutation === "parent") {
          rename(base, `${base}-old`);
          fs.mkdirSync(base);
          fs.writeFileSync(file, "foreign");
        }
        throw new Error("injected replacement failure");
      }
      return rename(...args);
    };
    try { await assert.rejects(handle.publish(original.map(item => ({ ...item, text: "changed\n" })), () => true), /injected/); }
    finally { fs.renameSync = rename; }
    if (mutation === "parent") assert.equal(fs.readFileSync(file, "utf8"), "foreign");
    else {
      assert.notDeepEqual(fs.readFileSync(file), before, "rollback must preserve the bytes associated with the newly dirty/untrusted output");
      assert.match(fs.readFileSync(file, "utf8"), /changed/);
    }
  }
});

test("partial initialization removes only unchanged own bytes and preserves dirty or truncated writes", t => {
  for (const mutation of ["failure", "dirty", "truncated"]) {
    const f = fixture(t);
    const finalFile = path.join(f.root, "graphql_desk_generated", "default.pyi");
    const open = fs.openSync;
    let stagedFile: string | undefined;
    fs.openSync = (filename, ...args) => {
      const descriptor = open(filename, ...args);
      if (!stagedFile && typeof filename === "string" && filename.endsWith(".tmp")) stagedFile = filename;
      return descriptor;
    };
    const sync = fs.fsyncSync;
    let syncs = 0;
    fs.fsyncSync = descriptor => {
      if (mutation === "failure" && ++syncs < 2) return sync(descriptor);
      if (mutation !== "failure") assert.ok(stagedFile);
      if (mutation === "dirty") f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(stagedFile!), isDirty: true });
      if (mutation === "truncated") fs.truncateSync(stagedFile!, 3);
      throw new Error("injected sync failure");
    };
    try { assert.throws(() => f.make(original), /injected/); }
    finally { fs.openSync = open; fs.fsyncSync = sync; }
    assert.equal(fs.existsSync(finalFile), false, "initialization must not expose an incomplete generation");
    if (mutation === "failure") assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
    if (mutation !== "failure") assert.ok(stagedFile);
    if (mutation === "dirty") assert.match(fs.readFileSync(stagedFile!, "utf8"), /selected: str/);
    if (mutation === "truncated") assert.equal(fs.readFileSync(stagedFile!, "utf8"), "# G");
  }
});

test("a destination claimed during initial staging is not overwritten", t => {
  const f = fixture(t);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  const link = fs.linkSync;
  fs.linkSync = (source, destination) => {
    fs.writeFileSync(destination, "foreign bytes");
    return link(source, destination);
  };
  try { assert.throws(() => f.make(original), /EEXIST/); }
  finally { fs.linkSync = link; }
  assert.equal(fs.readFileSync(file, "utf8"), "foreign bytes");
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith(".tmp")), false);
});

test("initial verification preserves a staged artifact changed after installation", t => {
  const f = fixture(t);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  const link = fs.linkSync;
  fs.linkSync = (source, destination) => {
    const result = link(source, destination);
    fs.writeFileSync(destination, "changed during installation");
    return result;
  };
  try { assert.throws(() => f.make(original), /changed externally/); }
  finally { fs.linkSync = link; }
  assert.equal(fs.readFileSync(file, "utf8"), "changed during installation");
});

test("publication queues serialize and teardown rejects queued work", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const first = original.map(item => ({ ...item, text: "first\n" }));
  const second = original.map(item => ({ ...item, text: "second\n" }));
  assert.deepEqual(await Promise.all([handle.publish(first, () => true), handle.publish(second, () => true)]), [true, true]);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  assert.match(fs.readFileSync(file, "utf8"), /second/);
  const pending = handle.publish(original, () => true);
  const cleanup = handle.cleanup();
  assert.equal(await pending, false);
  await cleanup;
  await handle.cleanup();
  assert.deepEqual(fs.readdirSync(f.root), ["preexisting.txt"]);
});

test("failed obsolete-file removal cannot recreate a newly dirty destination", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
  const unlink = fs.unlinkSync;
  let removals = 0;
  fs.unlinkSync = target => {
    if (++removals === 2) {
      f.vscode.workspace.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: true });
      throw new Error("injected deletion failure");
    }
    return unlink(target);
  };
  try { await assert.rejects(handle.publish([], () => true), /injected deletion/); }
  finally { fs.unlinkSync = unlink; }
  assert.equal(fs.existsSync(file), false);
  assert.equal(f.vscode.workspace.textDocuments[0].isDirty, true);
  assert.ok(fs.readFileSync(path.join(f.root, "graphql_desk_generated", "default_ast.pyi"), "utf8").endsWith(original[1].text));
});

test("a generation superseded during replacement restores the previous complete owned files", async t => {
  const f = fixture(t);
  const handle = f.make(original);
  const base = path.join(f.root, "graphql_desk_generated");
  const before = original.map(item => fs.readFileSync(path.join(f.root, item.relative_path)));
  let checks = 0;
  await assert.rejects(handle.publish(original.map(item => ({ ...item, text: "changed\n" })), () => ++checks < 3), /Superseded/);
  original.forEach((item, index) => assert.deepEqual(fs.readFileSync(path.join(f.root, item.relative_path)), before[index]));
  assert.deepEqual(fs.readdirSync(base).sort(), ["default.pyi", "default_ast.pyi"]);
});

test("replacement inodes and non-files are rejected without reading foreign content", async t => {
  for (const replacement of ["file", "directory"]) {
    const f = fixture(t);
    const handle = f.make(original);
    const file = path.join(f.root, "graphql_desk_generated", "default.pyi");
    fs.renameSync(file, path.join(f.root, "previous.pyi"));
    if (replacement === "file") fs.writeFileSync(file, "foreign content");
    else fs.mkdirSync(file);
    const read = fs.readFileSync;
    let foreignReads = 0;
    fs.readFileSync = ((target: fs.PathOrFileDescriptor, ...options: unknown[]) => {
      if (target === file) { foreignReads += 1; throw new Error("foreign content was read"); }
      return Reflect.apply(read, fs, [target, ...options]) as string | Buffer;
    }) as typeof fs.readFileSync;
    try {
      await assert.rejects(handle.publish(original, () => true), /changed externally/);
      await assert.rejects(handle.cleanup(), /changed externally/);
      assert.equal(foreignReads, 0);
    } finally { fs.readFileSync = read; }
    if (replacement === "file") assert.equal(fs.readFileSync(file, "utf8"), "foreign content");
    else assert.deepEqual(fs.readdirSync(file), []);
  }
});

test("owns only approved parser and helper stubs, replaces stale files, and cleans its generation", async t => {
  const f = fixture(t);
  const files = [
    { relative_path: "graphql_desk-stubs/typed_document.pyi", text: "class TypedDocument: ...\n" },
    { relative_path: "graphql_desk-stubs/fragment_refs.pyi", text: "class FixtureDocument: ...\n" },
    { relative_path: "graphql_desk-stubs/__init__.pyi", text: "from graphql import DocumentNode as _DocumentNode\n" },
    { relative_path: "graphql_desk-stubs/testing.pyi", text: "def read_result(...): ...\n" },
    { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" },
  ];
  const handle = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk-stubs", files);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "__init__.pyi"), "utf8"), /DocumentNode/);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "typed_document.pyi"), "utf8"), /TypedDocument/);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "fragment_refs.pyi"), "utf8"), /FixtureDocument/);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "testing.pyi"), "utf8"), /read_result/);
  assert.equal(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "py.typed"), "utf8"), "partial\n");
  const next = [files[0], files[1], files[2], { ...files[3], text: "def read_result(...): ...  # updated\n" }, files[4]];
  assert.equal(await handle.publish(next, () => true), true);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "testing.pyi"), "utf8"), /updated/);
  assert.equal(await handle.publish([files[0], files[1], files[2], files[4]], () => true), true);
  assert.equal(fs.existsSync(path.join(f.root, "graphql_desk-stubs", "testing.pyi")), false, "obsolete helper output is removed");
  fs.writeFileSync(path.join(f.root, "graphql_desk-stubs", "neighbor.txt"), "preserve");
  await assert.rejects(handle.cleanup(), /Foreign analysis package entries/,
    "a foreign neighbor blocks destructive cleanup or publication");
  assert.equal(fs.readFileSync(path.join(f.root, "graphql_desk-stubs", "neighbor.txt"), "utf8"), "preserve");
  fs.unlinkSync(path.join(f.root, "graphql_desk-stubs", "neighbor.txt"));
  await handle.cleanup();
  assert.equal(fs.existsSync(path.join(f.root, "graphql_desk-stubs")), false);
  for (const relativePath of ["foreign.pyi", "nested/testing.pyi", "testing.py"]) {
    assert.throws(() => createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk-stubs", [
      { relative_path: `graphql_desk-stubs/${relativePath}`, text: "" },
    ]), /Invalid analysis artifact/);
  }
});

test("keeps the generated graphql_desk namespace separate from its PEP 561 overlay", async t => {
  const f = fixture(t);
  const handle = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, "graphql_desk", [
    { relative_path: "graphql_desk/default.pyi", text: "value: str\n" },
  ]);
  assert.match(fs.readFileSync(path.join(f.root, "graphql_desk", "default.pyi"), "utf8"), /value: str/);
  assert.equal(fs.existsSync(path.join(f.root, "graphql_desk-stubs")), false);
  await handle.cleanup();
});
