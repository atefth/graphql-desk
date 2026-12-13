import fs = require("node:fs");
import path = require("node:path");
import { createHash, randomUUID } from "node:crypto";
import generations = require("./analysisGenerations");
import artifacts = require("./ownedAnalysisArtifacts");

type Host = Parameters<typeof generations.openIdentities>[0];
type File = { relative_path: string; text: string };
const { nativeKey, openIdentities } = generations;
const partial = "graphql_desk-stubs/py.typed";
const byteLimit = 32 * 1024 * 1024;
const normalized = (file: string) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
const stat = (file: string) => fs.lstatSync(file, { bigint: true });

export function validateManagedImports(files: readonly File[]) {
  if (!Array.isArray(files) || !files.length || files.length > 4096) throw new Error("Invalid managed import inventory");
  const groups = new Map<string, File[]>();
  let total = 0;
  for (const file of files) {
    const name = file.relative_path.split("/", 1)[0];
    if (!artifacts.packageParts(name) || name.includes(".") || (file.relative_path === partial && file.text !== "partial\n") ||
        (total += Buffer.byteLength(file.text)) > byteLimit ||
        /(?:^|\/)(?:CON|NUL|PRN|AUX|COM\d|LPT\d)(?:\.|\/|$)/i.test(file.relative_path)) {
      throw new Error("Invalid managed import");
    }
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(file);
  }
  for (const [name, group] of groups) artifacts.artifactEntries(group, name, byteLimit);
}

export type Recovery = { state: Pick<import("vscode").Memento, "get" | "update">; machine: string };
type Receipt = { machine: string; host: number; child: number; nonce: string; files: string[]; digest: string };
type Imports = { root: string; cleanup(): void; verify(): void; owns(file: string): boolean;
  checkpoint(child: number): Promise<void> };

function absent(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // Signal zero tests process existence. PID reuse and permission errors pin the slot.
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

// Pyright needs importable paths even when all declarations arrive over LSP.
// VS Code gets one exclusive slot. An interrupted or unrecognized inventory
// blocks allocation unless the previous host and its child are both gone.
export function createManagedImports(
  vscode: Host, workspace: string, files: readonly File[],
  retain?: (imports: Imports) => void, removed?: (file: string) => void, recovery?: Recovery,
): Imports {
  if (!path.isAbsolute(workspace)) throw new Error("Invalid managed import workspace");
  validateManagedImports(files);
  workspace = path.resolve(workspace);
  const slot = path.join(workspace, ".graphql-desk", "reader-managed");
  const key = "graphqlDesk.reader.v1." + createHash("sha256").update(normalized(workspace)).digest("hex");
  if (recovery && fs.existsSync(slot)) {
    const previous = recovery.state.get<Receipt>(key);
    if (!previous || !recovery.machine || previous.machine !== recovery.machine ||
        !absent(previous.host) || !absent(previous.child) ||
        typeof previous.nonce !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previous.nonce) ||
        !Array.isArray(previous.files) || previous.files.length > 4096) {
      throw new Error("Managed reader slot still in use or missing proof of ownership");
    }
    const names = previous.files.map(relative_path => ({ relative_path, text: relative_path === partial ? "partial\n" : "" }));
    validateManagedImports(names);
    const old = inventory(vscode, workspace, names, retain, removed, recovery, key, previous);
    try { old.cleanup(); }
    catch (error) { retain?.(old); throw error; }
  }
  return inventory(vscode, workspace, files, retain, removed, recovery, key);
}

function inventory(
  vscode: Host, workspace: string, files: readonly File[], retain: ((imports: Imports) => void) | undefined,
  removed: ((file: string) => void) | undefined, recovery: Recovery | undefined, key: string, previous?: Receipt,
): Imports {
  const base = path.join(workspace, ".graphql-desk");
  const slot = path.join(base, "reader-managed");
  const nonce = previous?.nonce ?? randomUUID();
  const root = recovery ? path.join(slot, nonce) : path.join(base, "reader-" + nonce);
  const marker = path.join(root, partial);
  const directories = new Map<string, string>();
  const entries = new Map<string, fs.BigIntStats>();
  let createdBase = false, initialized = false, closing = false, closed = false;

  function directoryKey(folder: string) {
    const info = stat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe import directory");
    return nativeKey(info) + "/" + info.birthtimeNs;
  }
  function checkParents(folder: string) {
    const parents = [];
    for (let current = folder;; current = path.dirname(current)) {
      parents.push(current);
      if (current === path.dirname(current)) break;
    }
    for (const parent of parents.reverse()) {
      if (directories.get(parent) !== directoryKey(parent)) throw new Error("Managed import directory changed");
    }
  }
  function access() {
    const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    if (!vscode.workspace.isTrusted || (owner ? normalized(owner.uri.fsPath) !== normalized(workspace) : !closing)) {
      throw new Error("Managed import workspace changed");
    }
  }
  function checkFile(file: string, expected: fs.BigIntStats) {
    const now = stat(file);
    // A failed initial write may have persisted only a prefix of the marker.
    const bytes = file === marker ? "partial\n".slice(0, initialized || !closing ? 8 : Number(expected.size)) : "";
    if (!now.isFile() || now.isSymbolicLink() || now.nlink !== 1n || nativeKey(now) !== nativeKey(expected) ||
        now.birthtimeNs !== expected.birthtimeNs || now.ctimeNs !== expected.ctimeNs || now.size !== expected.size ||
        now.size !== BigInt(bytes.length) || bytes && fs.readFileSync(file, "utf8") !== bytes) {
      throw new Error("Managed import changed");
    }
  }
  function checkOpen() {
    const open = openIdentities(vscode);
    if (open.unresolved || vscode.workspace.textDocuments.some(doc => !doc.isClosed && doc.uri.fsPath &&
        ["file", "untitled"].includes(doc.uri.scheme) && normalized(doc.uri.fsPath).startsWith(normalized(root) + path.sep))) {
      throw new Error("Managed imports may be open");
    }
    return open.identities;
  }
  function checkInventory() {
    access();
    checkParents(base);
    const open = checkOpen();
    for (const [folder, original] of directories) {
      if (folder !== slot && folder !== root && !folder.startsWith(root + path.sep)) continue;
      if (directoryKey(folder) !== original) throw new Error("Managed import directory changed");
      for (const child of fs.readdirSync(folder)) {
        const name = path.join(folder, child);
        if (!entries.has(name) && !directories.has(name)) throw new Error("Foreign managed import entry");
      }
    }
    for (const [file, original] of entries) {
      if (open.has(nativeKey(original))) throw new Error("Managed import is open");
      checkFile(file, original);
    }
  }
  function cleanup() {
    if (closed) return;
    closing = true;
    checkInventory();
    for (const [file, original] of entries) {
      checkParents(path.dirname(file));
      checkFile(file, original);
      fs.unlinkSync(file);
      entries.delete(file);
      removed?.(file);
    }
    for (const folder of [...directories.keys()].reverse()) {
      if (folder === base) break;
      checkParents(folder);
      fs.rmdirSync(folder);
      directories.delete(folder);
      removed?.(folder);
    }
    checkParents(base);
    if (createdBase && !fs.readdirSync(base).length) { fs.rmdirSync(base); removed?.(base); }
    closed = true;
  }

  access();
  checkOpen();
  for (let folder = workspace;; folder = path.dirname(folder)) {
    directories.set(folder, directoryKey(folder));
    if (folder === path.dirname(folder)) break;
  }
  checkParents(workspace);
  if (!previous && !fs.existsSync(base)) { fs.mkdirSync(base); createdBase = true; }
  directories.set(base, directoryKey(base));
  // Match exact placeholders, never a directory prefix. A changed or unknown
  // file must still invalidate the current snapshot.
  const paths = new Map<string, string>();
  function digest(machine: string, host: number, child: number) {
    return createHash("sha256").update(JSON.stringify([
      machine, host, child, nonce,
      [...directories], [...entries].map(([file, info]) =>
        [file, nativeKey(info), String(info.birthtimeNs), String(info.ctimeNs), String(info.size)]),
    ])).digest("hex");
  }
  const imports = {
    async checkpoint(child: number) {
      if (!recovery) return;
      if (!Number.isSafeInteger(child) || child <= 0) throw new Error("Managed reader PID unavailable");
      checkInventory();
      await recovery.state.update(key, {
        machine: recovery.machine, host: process.pid, child, nonce,
        files: files.map(file => file.relative_path), digest: digest(recovery.machine, process.pid, child),
      } satisfies Receipt);
      checkInventory();
    },
    owns(filename: string) {
      if (closed) return false;
      const file = paths.get(normalized(filename));
      if (!file) return false;
      try {
        const original = entries.get(file);
        if (!original) return directories.get(file) === directoryKey(file);
        checkParents(path.dirname(file));
        checkFile(file, original);
        return true;
      } catch { return false; }
    },
    root,
    verify() {
      if (closing) throw new Error("Managed imports retired");
      checkInventory();
    },
    cleanup,
  };
  try {
    checkParents(base);
    if (recovery) {
      if (!previous) fs.mkdirSync(slot);
      directories.set(slot, directoryKey(slot));
      checkParents(slot);
    }
    if (!previous) fs.mkdirSync(root);
    directories.set(root, directoryKey(root));
    for (const { relative_path } of files) {
      const parts = relative_path.split("/");
      let folder = root;
      for (const part of parts.slice(0, -1)) {
        const next = path.join(folder, part);
        if (!directories.has(next)) {
          checkParents(folder);
          if (!previous) fs.mkdirSync(next);
          directories.set(next, directoryKey(next));
        }
        folder = next;
      }
      checkParents(folder);
      const file = path.join(folder, parts.at(-1)!);
      if (previous) { entries.set(file, stat(file)); continue; }
      const fd = fs.openSync(file, "wx");
      try {
        if (relative_path === partial) fs.writeFileSync(fd, "partial\n");
      } finally {
        try { entries.set(file, fs.fstatSync(fd, { bigint: true })); }
        finally { fs.closeSync(fd); }
      }
    }
    checkInventory();
    if (previous && digest(previous.machine, previous.host, previous.child) !== previous.digest) throw new Error("Managed reader inventory changed");
    initialized = true;
    for (const file of entries.keys()) paths.set(normalized(file), file);
    for (const folder of directories.keys()) {
      if (folder === slot || folder === root || folder.startsWith(root + path.sep) || folder === base && createdBase) paths.set(normalized(folder), folder);
    }
  } catch (error) {
    if (previous) throw error; // Never roll back an unverified inventory.
    // Let the session retry a blocked rollback before allocating another root.
    if (retain) retain(imports);
    else cleanup();
    throw error;
  }
  return imports;
}
