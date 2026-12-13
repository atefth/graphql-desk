import fs = require("node:fs");
import path = require("node:path");
import { randomUUID } from "node:crypto";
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

// Pyright needs importable paths even when all declarations arrive over LSP.
// Never adopt another session's files. The caller must await reader exit before cleanup.
export function createManagedImports(
  vscode: Host, workspace: string, files: readonly File[],
  retain?: (imports: { root: string; cleanup(): void; verify(): void; owns(file: string): boolean }) => void,
  removed?: (file: string) => void,
) {
  if (!path.isAbsolute(workspace)) throw new Error("Invalid managed import workspace");
  validateManagedImports(files);
  workspace = path.resolve(workspace);
  const base = path.join(workspace, ".graphql-desk");
  const root = path.join(base, "reader-" + randomUUID());
  const marker = path.join(root, partial);
  const directories = new Map<string, string>();
  const entries = new Map<string, fs.BigIntStats>();
  let createdBase = false, initialized = false, closing = false, closed = false;

  function directoryKey(folder: string) {
    const info = stat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe import directory");
    return nativeKey(info);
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
      if (folder !== root && !folder.startsWith(root + path.sep)) continue;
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
  if (!fs.existsSync(base)) { fs.mkdirSync(base); createdBase = true; }
  directories.set(base, directoryKey(base));
  // Match exact placeholders, never a directory prefix. A changed or unknown
  // file must still invalidate the current snapshot.
  const paths = new Map<string, string>();
  const imports = {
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
    fs.mkdirSync(root);
    directories.set(root, directoryKey(root));
    for (const { relative_path } of files) {
      const parts = relative_path.split("/");
      let folder = root;
      for (const part of parts.slice(0, -1)) {
        const next = path.join(folder, part);
        if (!directories.has(next)) {
          checkParents(folder);
          fs.mkdirSync(next);
          directories.set(next, directoryKey(next));
        }
        folder = next;
      }
      checkParents(folder);
      const file = path.join(folder, parts.at(-1)!);
      const fd = fs.openSync(file, "wx");
      try {
        if (relative_path === partial) fs.writeFileSync(fd, "partial\n");
      } finally {
        try { entries.set(file, fs.fstatSync(fd, { bigint: true })); }
        finally { fs.closeSync(fd); }
      }
    }
    checkInventory();
    initialized = true;
    for (const file of entries.keys()) paths.set(normalized(file), file);
    for (const folder of directories.keys()) {
      if (folder === root || folder.startsWith(root + path.sep) || folder === base && createdBase) paths.set(normalized(folder), folder);
    }
  } catch (error) {
    // Let the session retry a blocked rollback before allocating another root.
    if (retain) retain(imports);
    else cleanup();
    throw error;
  }
  return imports;
}
