import fs = require("node:fs");
import path = require("node:path");
import type { WorkspaceFolder, ConfigurationTarget } from "vscode";
import type { Node as JsonNode, ParseError, JSONPath } from "jsonc-parser";
const { randomUUID, createHash }: typeof import("node:crypto") = require("node:crypto");
const { TextDecoder }: typeof import("node:util") = require("node:util");
const { parse, parseTree, modify, applyEdits }: typeof import("jsonc-parser") = require("jsonc-parser");
const { generationFiles, MAX_GENERATION_MANIFEST_BYTES }: typeof import("./analysisGenerations") = require("./analysisGenerations");
const { createManagedStubPath, managedStateKeys, isManagedGeneration, updateManagedState }: typeof import("./managedStubPath") = require("./managedStubPath");

type ConfigHost = Pick<typeof import("vscode"), "workspace" | "Uri" | "window" | "ConfigurationTarget" | "WorkspaceEdit" | "Range" | "Position">;
type Identity = fs.Stats | fs.BigIntStats;
type Ancestor = [string, fs.BigIntStats];
type FileSnapshot = { text: string; identity: fs.BigIntStats; workspaceIdentity: fs.BigIntStats; hash: string; filename: string };
type ExtraOwnership = { topLevel: boolean; executionEnvironmentRoots: string[] };
type EditOwnership = Partial<ExtraOwnership> & {
  expectedStubPathPresent?: boolean; expectedStubPath?: string | null;
  restoreStubPathPresent?: boolean; restoreStubPath?: string | null;
  customStubPath?: string; customStubPathAdded?: boolean; removeExtraPathsKey?: boolean;
  originalStubPathPresent?: boolean; originalStubPath?: string | null; removeManagedPaths?: boolean;
  legacyTopLevel?: boolean; legacyExecutionEnvironmentRoots?: string[];
};
type ConfigInspection = { found: boolean; stubPath: string | null; hasStubPath: boolean;
  extraPaths: string[]; hasExtraPaths?: boolean; executionEnvironments: { root: string; extraPaths: string[]; hasExtraPaths: boolean }[];
  hasExecutionEnvironments: boolean; ownership?: ExtraOwnership; text?: string };
type InspectedConfig = ConfigInspection & { text: string; file: string; format: "jsonc" | "toml"; workspace: string;
  snapshot: FileSnapshot; identity: fs.BigIntStats; hash: string };
type ConfigPaths = Pick<ConfigInspection, "stubPath" | "hasStubPath" | "extraPaths" | "executionEnvironments">;
// Routing release may retain only the old filename after its config is removed.
type RoutedConfig = ConfigPaths & Partial<ConfigInspection> & { file: string; format: "jsonc" | "toml";
  workspace: string; snapshot?: FileSnapshot; identity?: fs.BigIntStats; hash?: string };
type MissingConfig = { found?: false; workspace: string; file: null; snapshot?: never; identity?: never; hash?: never };
type PythonSnapshot = { folderPresent: boolean; folderValue: unknown; workspacePresent: boolean; workspaceValue: unknown;
  globalPresent: boolean; globalValue: unknown; singleFolderDirectory: boolean };
type PythonOwner = { snapshot: PythonSnapshot; current: string; pending?: string };
type OwnerData = { version: number; file: string; path: string; format: "jsonc" | "toml";
  originalStubPathPresent: boolean; originalStubPath: string | null; customStubPath: string;
  customStubPathAdded: boolean; removeExtraPathsKey: boolean; customStubPathEnvironmentRoots?: string[];
  currentStubPath: string; phase: "prepare" | "active" | "release" | "rotate"; routing?: true;
  pythonStubPath?: PythonOwner; legacyOwnership: ExtraOwnership | null; ownership?: ExtraOwnership };
type Selection = { base?: string; current?: string; currentPresent?: boolean; previous?: string; previousPresent?: boolean; pending?: boolean; release?: boolean };
type WorkspaceState = { get<T = unknown>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
type PendingConfig = { version: number; file: string; temporaryPath: string; hash: string; previousHash: string;
  receipt: string | null; token: string | null; discarding?: boolean };
type ConfigPermissionReply = { ok?: unknown; token?: string; receipt?: string; original_hash?: string; staged_hash?: string };
type ConfigFile = (folder: WorkspaceFolder, action: string, payload: Record<string, unknown>) => PromiseLike<ConfigPermissionReply>;
type OwnedWriteOperation = { phase: string; previousHash?: string; temporaryPath?: string; token?: string; receipt?: string; clearPending?: boolean };
type OwnedWrite = (file: string, hash: string | null, operation?: OwnedWriteOperation) =>
  unknown | PromiseLike<unknown>;
type OwnerStage = { file: string; temporary: string; bytes: Buffer; ancestors: Ancestor[];
  identity: fs.BigIntStats; active: boolean; published: boolean; check: () => void };
type OwnerWriteState = { pending: OwnerStage | null };
type OwnerGuards = { originalStage?: OwnerStage; check(): void; complete(): void; cleanup(file: string, identity?: Identity): void };
type Worker = (folder: WorkspaceFolder, text: string, action: string, managedPath: string, ownership: EditOwnership) =>
  PromiseLike<{ ok: boolean; found: boolean; text: string; stub_path: string | null; has_stub_path: boolean;
    extra_paths: string[]; execution_environments: { root: string; extra_paths: string[]; has_extra_paths: boolean }[];
    has_execution_environments: boolean; ownership?: { top_level: boolean; execution_environment_roots: string[] } }>;
type ProjectOptions = { onOwnedWrite?: OwnedWrite;
  onOwnership?: (file: string | null, current: string | null, previous?: string | null, previousPresent?: boolean) => void;
  configFile?: ConfigFile; ownerCurrent?: () => boolean };

const MANAGED_PATH = ".graphql-desk/live-typings";
const OWNER_FILE = "project-config-owner.json";
const MAX_OWNER_DIRECTORY_ENTRIES = 4096;
const MAX_CONFIG_BYTES = 1024 * 1024;
const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const same = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino;
const stateKey = (workspace: string) => `managed-pyright-extra-path:${createHash("sha256").update(normalized(workspace)).digest("hex")}`;
const pendingConfigWriteKey = (workspace: string) => `${stateKey(workspace)}:pending-config-write`;
const activeConfigWrites = new Set<string>();
const validToken = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const validReceipt = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 32768;
const sameConfigIdentity = (left: fs.BigIntStats, right: fs.BigIntStats, published = false) => same(left, right) &&
  ["size", "mtimeNs", "mode", "uid", "gid", ...(published ? [] : ["ctimeNs"])].every(key => left[key as keyof typeof left] === right[key as keyof typeof right]);
const sameDirectory = (left: Identity, right: Identity) => same(left, right) && ["mode", "uid", "gid"].every(key => left[key as keyof typeof left] === right[key as keyof typeof right]);
const dirtyFile = (vscode: ConfigHost, file: string) => vscode.workspace.textDocuments?.some(document => document.isDirty &&
  document.uri.scheme === "file" && normalized(document.uri.fsPath) === normalized(file)) === true;

function checkConfigWorkspaceOwner(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string, file: string) {
  const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
  if (!vscode.workspace.isTrusted || !owner || folder.uri.scheme !== "file" ||
      normalized(owner.uri.fsPath) !== normalized(workspace) || normalized(folder.uri.fsPath) !== normalized(workspace)) {
    throw new Error("Trusted Pyright config workspace changed; preserved");
  }
}

function checkConfigWorkspace(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string, file: string) {
  checkConfigWorkspaceOwner(vscode, folder, workspace, file);
  if (dirtyFile(vscode, file)) throw new Error("Dirty Pyright config buffer; preserved");
}

async function configPhase(configFile: ConfigFile, folder: WorkspaceFolder, action: string, payload: Record<string, unknown>, token?: string | null) {
  const reply = await configFile(folder, action, payload);
  if (!reply || reply.ok !== true || !validToken(reply.token) || token && reply.token !== token) {
    throw new Error("Pyright config permission proof could not be verified; preserved");
  }
  return reply as ConfigPermissionReply & { token: string };
}

async function discardOwnedConfigStage(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string, temporary: string, hash: string, persistDiscarding: () => Promise<unknown>, phase: (action: string) => Promise<unknown>, checkRecord = () => {}) {
  let journalCurrent = () => true;
  const check = () => {
    checkRecord();
    if (journalCurrent() !== true) throw new Error("Pyright config write journal changed; preserved");
    checkConfigWorkspace(vscode, folder, workspace, temporary);
  };
  check();
  const directory = safeIdentity(workspace, true, true);
  let staged;
  try { staged = readFileSafe(vscode, workspace, temporary); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (staged && staged.hash !== hash) throw new Error("Pyright config stage changed before cleanup; preserved");
  const saved = await persistDiscarding();
  if (typeof saved === "function") journalCurrent = saved as () => boolean;
  else if (saved !== true) throw new Error("Pyright config cleanup receipt could not be saved; preserved");
  check();
  await phase("verify_discard");
  // The native check cannot see dirty editor buffers. No await before unlink.
  check();
  if (!sameDirectory(directory, safeIdentity(workspace, true, true))) throw new Error("Pyright config workspace changed during cleanup; preserved");
  if (staged) {
    const current = readFileSafe(vscode, workspace, temporary);
    if (!sameConfigIdentity(staged.identity, current.identity) || current.hash !== staged.hash) throw new Error("Pyright config stage changed during cleanup; preserved");
    fs.unlinkSync(temporary);
  } else {
    try { fs.lstatSync(temporary, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; await phase("discard"); check(); return; }
    throw new Error("Pyright config stage appeared during cleanup; preserved");
  }
  await phase("discard");
  check();
}

async function recoverPendingConfigWrite(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string, workspaceState: WorkspaceState, configFile?: ConfigFile) {
  const key = pendingConfigWriteKey(workspace);
  const pending = workspaceState?.get?.<PendingConfig>(key);
  if (pending === undefined) return;
  const lock = normalized(workspace);
  if (activeConfigWrites.has(lock)) throw new Error("Another Pyright config write is pending; preserved");
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
    throw new Error("Pending Pyright config write needs manual recovery; preserved");
  }
  const temporary = typeof pending.temporaryPath === "string" ? path.resolve(pending.temporaryPath) : "";
  const target = path.join(workspace, typeof pending.file === "string" ? pending.file : "");
  if (pending.version !== 2 || !["pyproject.toml", "pyrightconfig.json"].includes(pending.file) ||
      path.dirname(temporary) !== path.dirname(target) || !/^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(path.basename(temporary)) ||
      !validHash(pending.hash) || !validHash(pending.previousHash) || !validReceipt(pending.receipt) || !validToken(pending.token) ||
      Object.hasOwn(pending, "discarding") && typeof pending.discarding !== "boolean" ||
      typeof configFile !== "function") {
    throw new Error("Pending Pyright config write needs manual recovery; permission proof unavailable; preserved");
  }
  const check = () => {
    checkConfigWorkspace(vscode, folder, workspace, target);
    checkConfigWorkspace(vscode, folder, workspace, temporary);
    if (JSON.stringify(workspaceState.get(key)) !== saved) throw new Error("Pyright recovery record changed; preserved");
  };
  let saved = JSON.stringify(pending);
  activeConfigWrites.add(lock);
  try {
    check();
    let present = true;
    try { fs.lstatSync(temporary, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; present = false; }
    const phase = async (action: string) => {
      try { await configPhase(configFile, folder, action, { token: pending.token }, pending.token); }
      catch {
        check();
        await configPhase(configFile, folder, "resume", { receipt: pending.receipt }, pending.token);
        check();
        await configPhase(configFile, folder, action, { token: pending.token }, pending.token);
      }
    };
    if (pending.discarding === true || present) {
      await discardOwnedConfigStage(vscode, folder, workspace, temporary, pending.hash, async () => {
        check();
        const next = { ...pending, discarding: true };
        await workspaceState.update(key, next);
        saved = JSON.stringify(next);
        check();
        return true;
      }, phase, check);
    } else await phase("finish");
    check();
    if (JSON.stringify(workspaceState.get(key)) !== saved) throw new Error("Pyright recovery record changed; preserved");
    await workspaceState.update(key, undefined);
  } finally { activeConfigWrites.delete(lock); }
}

async function acknowledgePendingConfigWrite(vscode: ConfigHost, folder: WorkspaceFolder, workspaceState: WorkspaceState, invalidate: () => void) {
  if (!folder || folder.uri.scheme !== "file" || !path.isAbsolute(folder.uri.fsPath) || typeof invalidate !== "function") {
    throw new Error("Trusted file workspace required");
  }
  const workspace = path.resolve(folder.uri.fsPath);
  const key = pendingConfigWriteKey(workspace);
  const pending = workspaceState?.get?.<PendingConfig>(key);
  if (pending === undefined) return false;
  const expectedKeys = pending?.version === 1 ? ["version", "file", "temporaryPath", "hash"] :
    ["version", "file", "temporaryPath", "hash", "previousHash", "receipt", "token", ...(pending && Object.hasOwn(pending, "discarding") ? ["discarding"] : [])];
  if (!pending || typeof pending !== "object" || Array.isArray(pending) || ![1, 2].includes(pending.version) ||
      Object.keys(pending).sort().join(",") !== expectedKeys.sort().join(",") || !validHash(pending.hash) ||
      pending.version === 2 && (!validHash(pending.previousHash) || !(pending.receipt === null || validReceipt(pending.receipt)) ||
        !(pending.token === null || validToken(pending.token)) || Object.hasOwn(pending, "discarding") && typeof pending.discarding !== "boolean") ||
      !["pyproject.toml", "pyrightconfig.json"].includes(pending.file) ||
      typeof pending.temporaryPath !== "string" || !path.isAbsolute(pending.temporaryPath) ||
      path.dirname(path.resolve(pending.temporaryPath)) !== workspace ||
      !/^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(path.basename(pending.temporaryPath)) ||
      typeof workspaceState.update !== "function") throw new Error("Unrecognized Pyright recovery record; preserved");
  const file = path.join(workspace, pending.file);
  const saved = JSON.stringify(pending);
  const directory = safeIdentity(workspace, true, true);
  const lock = normalized(workspace);
  if (activeConfigWrites.has(lock)) throw new Error("Another Pyright config write is pending; preserved");
  activeConfigWrites.add(lock);
  try {
    checkConfigWorkspace(vscode, folder, workspace, file);
    const choice = await vscode.window.showWarningMessage("Review the interrupted GraphQL Desk config write", {
      modal: true,
      detail: `Review these files first:\n${file}\n${pending.temporaryPath}\n\nForget only this pending write record and keep both files. New updates will run the normal permission and ownership checks again.`,
    }, "I reviewed the files; forget this record");
    if (choice !== "I reviewed the files; forget this record") return false;
    checkConfigWorkspace(vscode, folder, workspace, file);
    if (!sameDirectory(directory, safeIdentity(workspace, true, true)) || JSON.stringify(workspaceState.get(key)) !== saved) {
      throw new Error("Pyright recovery record or workspace changed; preserved");
    }
    invalidate();
    await workspaceState.update(key, undefined);
    return true;
  } finally { activeConfigWrites.delete(lock); }
}

function advancePythonStubSnapshot(snapshot: PythonSnapshot, value: unknown, layer: "folder" | "workspace" | "global") {
  return { ...snapshot, [`${layer}Present`]: value !== undefined && value !== null, [`${layer}Value`]: value ?? null };
}

function pythonStubSettings(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string) {
  const configuration = vscode.workspace.getConfiguration("python", folder.uri);
  const setting = "analysis.stubPath";
  const workspaceFile = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : null;
  const snapshot = (): PythonSnapshot => {
    const value: { workspaceFolderValue?: string; workspaceValue?: string; globalValue?: string } = configuration.inspect?.<string>(setting) ?? {};
    return {
      folderPresent: value.workspaceFolderValue !== undefined,
      folderValue: value.workspaceFolderValue ?? null,
      workspacePresent: value.workspaceValue !== undefined,
      workspaceValue: value.workspaceValue ?? null,
      globalPresent: value.globalValue !== undefined,
      globalValue: value.globalValue ?? null,
      singleFolderDirectory: vscode.workspace.workspaceFolders?.length === 1 && !vscode.workspace.workspaceFile,
    };
  };
  const effective = () => {
    const value: { workspaceFolderValue?: string; workspaceValue?: string; globalValue?: string } = configuration.inspect?.<string>(setting) ?? {};
    if (value.workspaceFolderValue !== undefined) return value.workspaceFolderValue;
    if (value.workspaceValue !== undefined) return value.workspaceValue;
    if (value.globalValue !== undefined) return value.globalValue;
    return "";
  };
  const dirty = () => vscode.workspace.textDocuments?.some(document => document.isDirty && document.uri.scheme === "file" &&
    (normalized(document.uri.fsPath) === normalized(path.join(workspace, ".vscode", "settings.json")) ||
      workspaceFile && normalized(document.uri.fsPath) === normalized(workspaceFile))) === true;
  const update = async (value: unknown) => configuration.update(setting, value === undefined || value === null ? undefined : value, vscode.ConfigurationTarget.WorkspaceFolder);
  const restore = async (previous: PythonSnapshot) => {
    if (previous.folderPresent) await update(previous.folderValue);
    else if (previous.singleFolderDirectory && previous.workspacePresent) await update(previous.workspaceValue);
    else await update(undefined);
  };
  return { snapshot, effective, dirty, update, restore };
}

function validatePythonStubPath(settings: ReturnType<typeof pythonStubSettings>, expected: unknown) {
  const current = settings.effective();
  if (current !== expected) throw new Error("Pylance python.analysis.stubPath changed outside GraphQL Desk; preserved");
}

function safeIdentity(file: string, directory: boolean, bigint: true): fs.BigIntStats;
function safeIdentity(file: string, directory?: boolean, bigint?: false): fs.Stats;
function safeIdentity(file: string, directory = false, bigint = false) {
  const stat = fs.lstatSync(file, { bigint });
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error("Pyright config path is not a safe file");
  return stat;
}

function ensureWorkspaceRoot(workspace: string, owned: boolean) {
  const created: [string, fs.Stats][] = [];
  safeIdentity(workspace, true);
  let current = workspace;
  for (const part of MANAGED_PATH.split("/")) {
    current = path.join(current, part);
    try {
      const stat = safeIdentity(current, true);
      if (current === path.join(workspace, MANAGED_PATH) && !owned && fs.readdirSync(current).length) {
        throw new Error("GraphQL Desk live typing directory already contains unowned files; preserved");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(current);
      created.push([current, fs.lstatSync(current)]);
    }
  }
  return { root: current, created };
}

function cleanupCreated(created: [string, fs.Stats][]) {
  for (const [directory, stat] of [...created].reverse()) {
    try {
      const current = fs.lstatSync(directory);
      if (current.isSymbolicLink() || !same(stat, current) || !current.isDirectory() || fs.readdirSync(directory).length) continue;
      fs.rmdirSync(directory);
    } catch { /* Preserve any directory that is no longer verified as ours. */ }
  }
}

function ownerFile(workspace: string) {
  return path.join(workspace, ...MANAGED_PATH.split("/"), OWNER_FILE);
}

function readPersistentOwner(workspace: string) {
  const file = ownerFile(workspace);
  let current = workspace;
  try {
    for (const part of path.relative(workspace, file).split(path.sep)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error("GraphQL Desk Pyright ownership record is not a safe file; preserved");
      }
      if (current === file) {
        if (stat.size > 64 * 1024) throw new Error("GraphQL Desk Pyright ownership record is too large; preserved");
        const text = fs.readFileSync(file, "utf8");
        const value = JSON.parse(text) as OwnerData;
        if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Malformed GraphQL Desk Pyright ownership record; preserved");
        return { value, hash: createHash("sha256").update(text).digest("hex") };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return null;
}

function verifyOwnerStage(stage: OwnerStage, published = false) {
  if (stage.ancestors.some(([directory, identity]) => !sameDirectory(identity, safeIdentity(directory, true, true)))) {
    throw new Error("GraphQL Desk owner directory changed; preserved");
  }
  const file = stage.published ? stage.file : stage.temporary;
  const observed = safeIdentity(file, false, true);
  if (!sameConfigIdentity(stage.identity, observed, published) || observed.size !== BigInt(stage.bytes.length) ||
      !stage.bytes.equals(fs.readFileSync(file)) || !sameConfigIdentity(observed, safeIdentity(file, false, true))) {
    throw new Error("GraphQL Desk owner staging file changed; preserved");
  }
  return observed;
}

function discardOwnerStage(state: OwnerWriteState, stage: OwnerStage, guards: OwnerGuards) {
  guards.cleanup(stage.temporary, stage.identity);
  if (stage.ancestors.some(([directory, identity]) => !sameDirectory(identity, safeIdentity(directory, true, true)))) {
    throw new Error("GraphQL Desk owner directory changed; preserved");
  }
  try { fs.lstatSync(stage.temporary, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !stage.published) { state.pending = null; return; } throw error; }
  if (stage.published) throw new Error("GraphQL Desk owner publication needs recovery; preserved");
  verifyOwnerStage(stage);
  fs.unlinkSync(stage.temporary);
  state.pending = null;
}

async function writePersistentOwner(workspace: string, value: OwnerData, expectedHash: string | null, createdDirectories: [string, fs.Stats][], state: OwnerWriteState, guards: OwnerGuards) {
  if (typeof guards?.check !== "function" || typeof guards.complete !== "function" || typeof guards.cleanup !== "function") {
    throw new Error("GraphQL Desk owner phase guards required");
  }
  guards.check();
  if (guards.originalStage) verifyOwnerStage(guards.originalStage);
  if (state.pending) {
    if (state.pending.active || state.pending.published) throw new Error("Pending GraphQL Desk owner write needs recovery; preserved");
    discardOwnerStage(state, state.pending, guards);
  }
  const { root, created: directoriesCreated } = ensureWorkspaceRoot(workspace, true);
  createdDirectories.push(...directoriesCreated);
  const directory = fs.opendirSync(root);
  try {
    for (let count = 0; ; count += 1) {
      const entry = directory.readSync();
      if (entry === null) break;
      if (count === MAX_OWNER_DIRECTORY_ENTRIES) throw new Error(`GraphQL Desk owner directory exceeds ${MAX_OWNER_DIRECTORY_ENTRIES} entries; preserved: ${root}`);
      if (entry.name.startsWith(".graphql-desk-owner-") && entry.name.endsWith(".tmp")) {
        throw new Error(`Unverified GraphQL Desk owner temporary needs recovery; preserved: ${path.join(root, entry.name)}`);
      }
    }
  } finally { directory.closeSync(); }
  const ancestors = [workspace, path.join(workspace, ".graphql-desk"), root]
    .map((directory): Ancestor => [directory, safeIdentity(directory, true, true)]);
  const file = path.join(root, OWNER_FILE);
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const bytes = Buffer.from(serialized, "utf8");
  if (bytes.length > 64 * 1024) throw new Error("GraphQL Desk owner record is too large; preserved");
  let original = null;
  try {
    const stat = safeIdentity(file, false, true);
    if (stat.size > 64 * 1024) throw new Error("GraphQL Desk Pyright ownership record is too large; preserved");
    const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (!sameConfigIdentity(stat, safeIdentity(file, false, true))) throw new Error("GraphQL Desk owner record changed; preserved");
    original = { identity: stat, hash };
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if ((original?.hash ?? null) !== expectedHash) throw new Error("GraphQL Desk Pyright ownership record changed concurrently; preserved");
  const checkOriginal = () => {
    guards.check();
    if (guards.originalStage) verifyOwnerStage(guards.originalStage);
    guards.cleanup(file, original?.identity);
    if (ancestors.some(([directory, identity]) => !sameDirectory(identity, safeIdentity(directory, true, true)))) {
      throw new Error("GraphQL Desk owner directory changed; preserved");
    }
    if (original) {
      const current = safeIdentity(file, false, true);
      if (!sameConfigIdentity(original.identity, current) ||
          createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expectedHash ||
          !sameConfigIdentity(current, safeIdentity(file, false, true))) throw new Error("GraphQL Desk owner record changed; preserved");
    } else {
      try { fs.lstatSync(file, { bigint: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      throw new Error("GraphQL Desk owner record appeared; preserved");
    }
  };
  const temporary = path.join(root, `.graphql-desk-owner-${randomUUID()}.tmp`);
  let stage: OwnerStage | undefined;
  try {
    checkOriginal();
    const descriptor = fs.openSync(temporary, "wx");
    try {
      stage = { file, temporary, bytes, ancestors, identity: fs.fstatSync(descriptor, { bigint: true }), active: true, published: false, check: guards.check };
      state.pending = stage;
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      stage.identity = fs.fstatSync(descriptor, { bigint: true });
    }
    finally { fs.closeSync(descriptor); }
    for (let attempt = 0; ; attempt += 1) {
      checkOriginal();
      guards.cleanup(temporary, stage.identity);
      verifyOwnerStage(stage);
      try { fs.renameSync(temporary, file); stage.published = true; break; }
      catch (error) {
        if (attempt === 3 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code!)) throw error;
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    guards.complete();
    const identity = verifyOwnerStage(stage, true);
    stage.identity = identity;
    return { hash: createHash("sha256").update(bytes).digest("hex"),
      notification: { file, temporary, identity, bytes, ancestors } };
  } catch (error) {
    if (stage) {
      stage.active = false;
      try { discardOwnerStage(state, stage, guards); }
      catch { (error as Error).message += `; owner staging preserved: ${temporary}`; }
    }
    throw error;
  }
}

function removePersistentOwner(workspace: string, expectedHash: string | null) {
  const file = ownerFile(workspace);
  const observed = readPersistentOwner(workspace);
  if (!observed) return;
  if (observed.hash !== expectedHash) throw new Error("GraphQL Desk Pyright ownership record changed during cleanup; preserved");
  const stat = safeIdentity(file);
  if (createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expectedHash || !same(stat, fs.lstatSync(file))) {
    throw new Error("GraphQL Desk Pyright ownership record changed during cleanup; preserved");
  }
  fs.unlinkSync(file);
}

function parseJsonConfig(text: string): ConfigInspection {
  const errors: ParseError[] = [];
  const value: Record<string, unknown> = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !value || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Malformed pyrightconfig.json; preserved");
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !tree) throw new Error("Malformed pyrightconfig.json; preserved");
  const checkDuplicates = (node: JsonNode) => {
    if (node.type === "object") {
      const keys = new Set();
      for (const property of node.children ?? []) {
        const key = property.children?.[0]?.value;
        if (typeof key !== "string" || keys.has(key)) throw new Error("Duplicate JSONC config key; preserved");
        keys.add(key);
        if (property.children?.[1]) checkDuplicates(property.children[1]);
      }
    } else for (const child of node.children ?? []) checkDuplicates(child);
  };
  checkDuplicates(tree);
  const extraPaths = value.extraPaths ?? [];
  if (!Array.isArray(extraPaths) || extraPaths.some(item => typeof item !== "string")) throw new Error("Invalid Pyright extraPaths; preserved");
  if (value.stubPath !== undefined && typeof value.stubPath !== "string") throw new Error("Invalid Pyright stubPath; preserved");
  if (value.executionEnvironments !== undefined && !Array.isArray(value.executionEnvironments)) throw new Error("Invalid Pyright executionEnvironments; preserved");
  const roots = new Set();
  const executionEnvironments = (value.executionEnvironments ?? []).map((environment: { root: string; extraPaths?: unknown }) => {
    if (!environment || Object.getPrototypeOf(environment) !== Object.prototype || typeof environment.root !== "string" || !environment.root) {
      throw new Error("Invalid Pyright execution environment root; preserved");
    }
    if (roots.has(environment.root)) throw new Error("Duplicate Pyright execution environment root; preserved");
    roots.add(environment.root);
    const environmentPaths = environment.extraPaths ?? [];
    if (!Array.isArray(environmentPaths) || environmentPaths.some(item => typeof item !== "string")) {
      throw new Error("Invalid execution environment extraPaths; preserved");
    }
    return { root: environment.root, extraPaths: [...environmentPaths], hasExtraPaths: Object.hasOwn(environment, "extraPaths") };
  });
  return { found: true, stubPath: value.stubPath ?? null, hasStubPath: Object.hasOwn(value, "stubPath"), extraPaths: [...extraPaths], hasExtraPaths: Object.hasOwn(value, "extraPaths"),
    executionEnvironments, hasExecutionEnvironments: executionEnvironments.length > 0 };
}

function removeJsonArrayItem(text: string, arrayPath: JSONPath, index: number) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !tree) throw new Error("Malformed pyrightconfig.json; preserved");
  let array: JsonNode | undefined = tree;
  for (const part of arrayPath) {
    if (typeof part === "number" && array.type === "array") array = array.children?.[part];
    else if (typeof part === "string" && array.type === "object") {
      const property = array.children?.find(item => item.type === "property" && item.children?.[0]?.value === part);
      array = property?.children?.[1];
    } else array = undefined;
    if (!array) throw new Error("Pyright config array changed during edit; preserved");
  }
  if (array.type !== "array" || !Array.isArray(array.children) || index < 0 || index >= array.children.length) {
    throw new Error("Pyright config array changed during edit; preserved");
  }
  const item = array.children[index];
  const previous = array.children[index - 1];
  const next = array.children[index + 1];
  const start = next ? item.offset : previous ? previous.offset + previous.length : item.offset;
  const end = next ? next.offset : item.offset + item.length;
  if (/\/\/|\/\*/.test(text.slice(start, end))) throw new Error("Commented Pyright array entry cannot be safely removed; preserved");
  return applyEdits(text, [{ offset: start, length: end - start, content: "" }]);
}

function modifyJsonConfig(text: string, action: string, managedPath = MANAGED_PATH, ownership: EditOwnership = {}): ConfigInspection & { text: string } {
  const inspected = parseJsonConfig(text);
  const indexes = inspected.extraPaths.flatMap((value, index) => value === managedPath ? [index] : []);
  if (indexes.length > 1) throw new Error("Duplicate GraphQL Desk Pyright extraPath; preserved");
  if (inspected.executionEnvironments.some(item => item.extraPaths.filter(value => value === managedPath).length > 1)) {
    throw new Error("Duplicate GraphQL Desk execution environment path; preserved");
  }
  if (action === "inspect") return { ...inspected, text };
  const assertExpectedStubPath = () => {
    if (ownership.expectedStubPathPresent !== inspected.hasStubPath ||
        ownership.expectedStubPathPresent && ownership.expectedStubPath !== inspected.stubPath) {
      throw new Error("Pyright stubPath changed before GraphQL Desk could update it; preserved");
    }
  };
  const customEnvironmentRoots = ownership.executionEnvironmentRoots ?? [];
  if (["prepare_stub_path", "release_stub_path"].includes(action) &&
      (!Array.isArray(customEnvironmentRoots) || new Set(customEnvironmentRoots).size !== customEnvironmentRoots.length ||
        !customEnvironmentRoots.every(root => typeof root === "string" && root))) {
    throw new Error("Invalid custom stub execution environment ownership; preserved");
  }
  if (action === "prepare_stub_path") {
    assertExpectedStubPath();
    let updated = text;
    if (ownership.removeManagedPaths === true) updated = modifyJsonConfig(updated, "remove", managedPath, {
      topLevel: ownership.legacyTopLevel === true,
      executionEnvironmentRoots: Array.isArray(ownership.legacyExecutionEnvironmentRoots) ? ownership.legacyExecutionEnvironmentRoots : [],
    }).text;
    let current = parseJsonConfig(updated);
    if (ownership.customStubPathAdded === true) {
      if (current.extraPaths.includes(ownership.customStubPath!)) throw new Error("GraphQL Desk custom stub root appeared during setup; preserved");
      updated = applyEdits(updated, modify(updated, current.hasExtraPaths ? ["extraPaths", current.extraPaths.length] : ["extraPaths"],
        current.hasExtraPaths ? ownership.customStubPath : [ownership.customStubPath],
        { formattingOptions: { insertSpaces: true, tabSize: 2, eol: updated.includes("\r\n") ? "\r\n" : "\n" } }));
      current = parseJsonConfig(updated);
    }
    for (const root of customEnvironmentRoots) {
      current = parseJsonConfig(updated);
      const index = current.executionEnvironments.findIndex(item => item.root === root);
      const environment = current.executionEnvironments[index];
      if (!environment?.hasExtraPaths || environment.extraPaths.includes(ownership.customStubPath!)) {
        throw new Error("Custom stub execution environment ownership changed; preserved");
      }
      updated = applyEdits(updated, modify(updated, ["executionEnvironments", index, "extraPaths", environment.extraPaths.length],
        ownership.customStubPath, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: updated.includes("\r\n") ? "\r\n" : "\n" } }));
    }
    updated = applyEdits(updated, modify(updated, ["stubPath"], managedPath,
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: updated.includes("\r\n") ? "\r\n" : "\n" } }));
    return { ...parseJsonConfig(updated), text: updated };
  }
  if (action === "release_stub_path") {
    assertExpectedStubPath();
    let updated = text;
    if (ownership.customStubPathAdded === true) {
      const current = parseJsonConfig(updated);
      const indexes = current.extraPaths.flatMap((value, index) => value === ownership.customStubPath ? [index] : []);
      if (indexes.length !== 1) throw new Error("GraphQL Desk custom stub root ownership changed; preserved");
      if (ownership.removeExtraPathsKey === true && current.extraPaths.length === 1) updated = applyEdits(updated, modify(updated, ["extraPaths"], undefined,
        { formattingOptions: { insertSpaces: true, tabSize: 2, eol: updated.includes("\r\n") ? "\r\n" : "\n" } }));
      else updated = removeJsonArrayItem(updated, ["extraPaths"], indexes[0]);
    }
    for (const root of customEnvironmentRoots) {
      const current = parseJsonConfig(updated);
      const index = current.executionEnvironments.findIndex(item => item.root === root);
      const environment = current.executionEnvironments[index];
      const indexes = environment?.extraPaths.flatMap((value, index) => value === ownership.customStubPath ? [index] : []) ?? [];
      if (!environment?.hasExtraPaths || indexes.length !== 1) throw new Error("Custom stub execution environment ownership changed; preserved");
      updated = removeJsonArrayItem(updated, ["executionEnvironments", index, "extraPaths"], indexes[0]);
    }
    const restore = ownership.originalStubPathPresent === true ? ownership.originalStubPath : undefined;
    updated = applyEdits(updated, modify(updated, ["stubPath"], restore,
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: updated.includes("\r\n") ? "\r\n" : "\n" } }));
    return { ...parseJsonConfig(updated), text: updated };
  }
  if (action === "set_stub_path" || action === "restore_stub_path") {
    assertExpectedStubPath();
    if (action === "set_stub_path" && (typeof managedPath !== "string" || !managedPath || path.isAbsolute(managedPath))) {
      throw new Error("Invalid managed Pyright stubPath");
    }
    if (action === "restore_stub_path" && (typeof ownership.restoreStubPathPresent !== "boolean" ||
        ownership.restoreStubPathPresent && typeof ownership.restoreStubPath !== "string")) {
      throw new Error("Invalid original Pyright stubPath; preserved");
    }
    const value = action === "set_stub_path" ? managedPath :
      ownership.restoreStubPathPresent ? ownership.restoreStubPath : undefined;
    const updated = applyEdits(text, modify(text, ["stubPath"], value,
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" } }));
    return { ...parseJsonConfig(updated), text: updated };
  }
  if (action === "add") {
    let updated = text;
    const created = { topLevel: !inspected.hasExtraPaths, executionEnvironmentRoots: inspected.executionEnvironments.filter(item => !item.hasExtraPaths).map(item => item.root) };
    const apply = (source: string, key: JSONPath, value: unknown) => applyEdits(source, modify(source, key, value,
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes("\r\n") ? "\r\n" : "\n" } }));
    if (!indexes.length) updated = apply(updated, inspected.hasExtraPaths ? ["extraPaths", inspected.extraPaths.length] : ["extraPaths"],
      inspected.hasExtraPaths ? managedPath : [managedPath]);
    for (let index = 0; index < inspected.executionEnvironments.length; index += 1) {
      const environment = parseJsonConfig(updated).executionEnvironments[index];
      if (!environment.extraPaths.includes(managedPath)) updated = apply(updated,
        environment.hasExtraPaths ? ["executionEnvironments", index, "extraPaths", environment.extraPaths.length] : ["executionEnvironments", index, "extraPaths"],
        environment.hasExtraPaths ? managedPath : [managedPath]);
    }
    return { ...parseJsonConfig(updated), text: updated, ownership: created };
  }
  if (action === "remove") {
    let updated = text;
    const apply = (source: string, key: JSONPath, value: unknown) => applyEdits(source, modify(source, key, value,
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: source.includes("\r\n") ? "\r\n" : "\n" } }));
    if (indexes.length) {
      const paths = [...inspected.extraPaths]; paths.splice(indexes[0], 1);
      updated = ownership.topLevel === true && paths.length === 0
        ? apply(updated, ["extraPaths"], undefined)
        : removeJsonArrayItem(updated, ["extraPaths"], indexes[0]);
    }
    for (let index = 0; index < inspected.executionEnvironments.length; index += 1) {
      const environment = parseJsonConfig(updated).executionEnvironments[index];
      const environmentIndexes = environment.extraPaths.flatMap((value, pathIndex) => value === managedPath ? [pathIndex] : []);
      if (environmentIndexes.length > 1) throw new Error("Duplicate GraphQL Desk execution environment path; preserved");
      if (!environmentIndexes.length) continue;
      const paths = [...environment.extraPaths]; paths.splice(environmentIndexes[0], 1);
      const created = ownership.executionEnvironmentRoots?.includes(environment.root) === true && paths.length === 0;
      updated = created
        ? apply(updated, ["executionEnvironments", index, "extraPaths"], undefined)
        : removeJsonArrayItem(updated, ["executionEnvironments", index, "extraPaths"], environmentIndexes[0]);
    }
    return { ...parseJsonConfig(updated), text: updated };
  }
  throw new Error("Invalid project Pyright config action");
}

function removeStaleGenerationSearchPaths(text: string, workspace: string) {
  let updated = text;
  let inspected = parseJsonConfig(updated);
  const indexes = (values: string[]) => values.flatMap((value, index) => {
    const relative = path.relative(workspace, path.resolve(workspace, value)).split(path.sep).join("/");
    return relative.startsWith(`${MANAGED_PATH}/generations/`) && isManagedGeneration(workspace, relative, MANAGED_PATH) ? [index] : [];
  });
  for (const index of indexes(inspected.extraPaths).reverse()) updated = removeJsonArrayItem(updated, ["extraPaths"], index);
  inspected = parseJsonConfig(updated);
  for (let environment = inspected.executionEnvironments.length - 1; environment >= 0; environment -= 1) {
    const values = inspected.executionEnvironments[environment].extraPaths;
    for (const index of indexes(values).reverse()) updated = removeJsonArrayItem(updated, ["executionEnvironments", environment, "extraPaths"], index);
  }
  return updated;
}

function readFileSafe(vscode: ConfigHost, workspace: string, file: string) {
  if (dirtyFile(vscode, file)) throw new Error("Dirty Pyright config buffer; preserved");
  return readFileSnapshot(workspace, file);
}

function readFileSnapshot(workspace: string, file: string, maxBytes?: number): FileSnapshot;
function readFileSnapshot(workspace: string, file: string, maxBytes = MAX_CONFIG_BYTES) {
  let current = workspace;
  const parts = path.relative(workspace, file).split(path.sep).filter(Boolean);
  if (!parts.length || path.isAbsolute(path.relative(workspace, file)) || path.relative(workspace, file).startsWith(`..${path.sep}`)) {
    throw new Error("Pyright config must be inside the workspace; preserved");
  }
  const workspaceIdentity = safeIdentity(current, true, true);
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = safeIdentity(current, index < parts.length - 1, true);
    if (index === parts.length - 1) {
      if (stat.size > maxBytes) throw new Error("Pyright config is too large; preserved");
      const descriptor = fs.openSync(current, "r");
      try {
        const opened = fs.fstatSync(descriptor, { bigint: true });
        if (!sameConfigIdentity(stat, opened) || !opened.isFile() || opened.size > maxBytes) throw new Error("Pyright config changed while opening; preserved");
        const bytes = Buffer.alloc(Number(opened.size));
        const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
        if (count !== bytes.length || !sameConfigIdentity(opened, fs.fstatSync(descriptor, { bigint: true })) ||
            !sameConfigIdentity(opened, safeIdentity(current, false, true)) ||
            !sameDirectory(workspaceIdentity, safeIdentity(workspace, true, true))) throw new Error("Pyright config changed while reading; preserved");
        let text;
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { throw new Error("Invalid UTF-8 Pyright config; preserved"); }
        return { text, identity: opened, workspaceIdentity,
          hash: createHash("sha256").update(bytes).digest("hex"), filename: current };
      } finally { fs.closeSync(descriptor); }
    }
  }
}

async function atomicReplaceOwnedConfig(vscode: ConfigHost, folder: WorkspaceFolder, workspace: string, file: string, text: string, snapshot: FileSnapshot, onOwnedWrite: OwnedWrite | undefined, configFile: ConfigFile | undefined, isCurrent: () => boolean, onVerified?: () => void) {
  if (typeof configFile !== "function" || typeof onOwnedWrite !== "function") {
    throw new Error("Permission-preserving Pyright config writer and durable journal required; preserved");
  }
  const key = normalized(workspace);
  if (activeConfigWrites.has(key)) throw new Error("Another Pyright config write is pending; preserved");
  activeConfigWrites.add(key);
  const temporary = path.join(path.dirname(file), `.graphql-desk-${randomUUID()}.tmp`);
  const nextHash = createHash("sha256").update(text, "utf8").digest("hex");
  let proof: Awaited<ReturnType<typeof configPhase>> | undefined;
  let committed = false;
  let began = false;
  let stageAttempted = false;
  const check = () => {
    if (isCurrent() !== true) throw new Error("Pyright config generation is stale; preserved");
    checkConfigWorkspace(vscode, folder, workspace, file);
    checkConfigWorkspace(vscode, folder, workspace, temporary);
    if (!sameDirectory(snapshot.workspaceIdentity, safeIdentity(workspace, true, true))) {
      throw new Error("Pyright config workspace changed; preserved");
    }
    const current = readFileSafe(vscode, workspace, file);
    if (!sameConfigIdentity(snapshot.identity, current.identity) || current.hash !== snapshot.hash) {
      throw new Error("Pyright config changed concurrently; preserved");
    }
  };
  try {
    check();
    if (await onOwnedWrite(file, nextHash, { phase: "begin", previousHash: snapshot.hash, temporaryPath: temporary }) !== true) {
      throw new Error("GraphQL Desk could not durably record Pyright config write ownership; preserved");
    }
    began = true;
    check();
    stageAttempted = true;
    proof = await configPhase(configFile, folder, "stage", {
      file: path.basename(file), temporary, expected_hash: snapshot.hash, text,
    });
    if (!validReceipt(proof.receipt) || proof.original_hash !== snapshot.hash || proof.staged_hash !== nextHash) {
      proof = undefined;
      throw new Error("Pyright config staging permission proof is incomplete; manual recovery required; preserved");
    }
    const stagedIdentity = safeIdentity(temporary, false, true);
    if (await onOwnedWrite(file, nextHash, { phase: "staged", temporaryPath: temporary,
      token: proof!.token, receipt: proof!.receipt }) !== true) {
      throw new Error("Pyright config staging permission proof could not be saved; preserved");
    }
    for (let attempt = 0; ; attempt += 1) {
      check();
      await configPhase(configFile, folder, "verify", { token: proof!.token }, proof!.token);
      // No await between these final freshness guards and the atomic rename.
      check();
      const staged = readFileSafe(vscode, workspace, temporary);
      if (!sameConfigIdentity(stagedIdentity, staged.identity) || staged.hash !== nextHash) {
        throw new Error("Pyright config stage changed concurrently; preserved");
      }
      try { fs.renameSync(temporary, file); committed = true; break; }
      catch (error) {
        if (attempt === 3 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code!)) throw error;
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    checkConfigWorkspace(vscode, folder, workspace, file);
    const published = readFileSafe(vscode, workspace, file);
    if (!sameConfigIdentity(stagedIdentity, published.identity, true) || published.hash !== nextHash) {
      throw new Error("Pyright config update could not be verified; preserved");
    }
    onVerified?.();
    await configPhase(configFile, folder, "finish", { token: proof!.token }, proof!.token);
    await onOwnedWrite(file, nextHash, { phase: "commit", temporaryPath: temporary,
      token: proof!.token, receipt: proof!.receipt, clearPending: true });
    return published;
  } catch (error) {
    let clearPending = began && !stageAttempted;
    if (proof && !committed) {
      try {
        await discardOwnedConfigStage(vscode, folder, workspace, temporary, nextHash, async () => {
          return onOwnedWrite(file, nextHash, { phase: "discarding", temporaryPath: temporary,
            token: proof!.token, receipt: proof!.receipt });
        }, action => configPhase(configFile, folder, action, { token: proof!.token }, proof!.token));
        clearPending = true;
      } catch { /* Keep the receipt and any uncertain or user-edited stage. */ }
    }
    if (began) {
      try { await onOwnedWrite(file, null, { phase: "cancel", temporaryPath: temporary,
        token: proof?.token, receipt: proof?.receipt, clearPending }); }
      catch { /* Keep durable recovery state if its cleanup cannot be saved. */ }
    }
    throw error;
  } finally { activeConfigWrites.delete(key); }
}

async function invokeToml(folder: WorkspaceFolder, text: string, action: string, worker: Worker, ownership: EditOwnership = {}, managedPath = MANAGED_PATH) {
  const result = await worker(folder, text, action, managedPath, ownership);
  if (!result || result.ok !== true || typeof result.found !== "boolean" || typeof result.text !== "string" ||
      !(result.stub_path === null || typeof result.stub_path === "string") || !Array.isArray(result.extra_paths) ||
      typeof result.has_stub_path !== "boolean" ||
      !result.extra_paths.every(value => typeof value === "string") || typeof result.has_execution_environments !== "boolean" ||
      !Array.isArray(result.execution_environments) || !result.execution_environments.every(item => item && typeof item.root === "string" &&
        Array.isArray(item.extra_paths) && item.extra_paths.every(value => typeof value === "string") && typeof item.has_extra_paths === "boolean") ||
      action === "add" && (!result.ownership || typeof result.ownership.top_level !== "boolean" || !Array.isArray(result.ownership.execution_environment_roots))) {
    throw new Error("Malformed pyproject.toml Pyright result; preserved");
  }
  return { found: result.found, stubPath: result.stub_path, hasStubPath: result.has_stub_path, extraPaths: result.extra_paths,
    executionEnvironments: result.execution_environments.map(item => ({ root: item.root, extraPaths: item.extra_paths, hasExtraPaths: item.has_extra_paths })),
    hasExecutionEnvironments: result.has_execution_environments, ...(result.ownership ? { ownership: {
      topLevel: result.ownership.top_level, executionEnvironmentRoots: result.ownership.execution_environment_roots,
    } } : {}), text: result.text };
}

function projectConfigFile(workspace: string) {
  for (const name of ["pyrightconfig.json", "pyproject.toml"]) {
    const file = path.join(workspace, name);
    try { fs.lstatSync(file); return file; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return null;
}

async function readProjectConfig(vscode: ConfigHost, folder: WorkspaceFolder, worker: Worker, targetFile?: string): Promise<InspectedConfig | MissingConfig> {
  if (!folder || folder.uri.scheme !== "file" || !path.isAbsolute(folder.uri.fsPath) || !vscode.workspace.isTrusted) {
    throw new Error("Trusted file workspace required");
  }
  const workspace = path.resolve(folder.uri.fsPath);
  checkConfigWorkspaceOwner(vscode, folder, workspace, workspace);
  if (targetFile !== undefined && (!["pyrightconfig.json", "pyproject.toml"].includes(path.basename(targetFile)) ||
      path.resolve(targetFile) !== path.join(workspace, path.basename(targetFile)))) throw new Error("Unsafe Pyright routing target; preserved");
  const file = targetFile ?? projectConfigFile(workspace);
  if (!file) return { workspace, file: null };
  if (targetFile !== undefined) {
    try { fs.lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { workspace, file: null }; throw error; }
  }
  const snapshot = readFileSnapshot(workspace, file);
  const format = path.basename(file) === "pyrightconfig.json" ? "jsonc" : "toml";
  const inspected = format === "jsonc" ? modifyJsonConfig(snapshot.text, "inspect") : await invokeToml(folder, snapshot.text, "inspect", worker);
  checkConfigWorkspaceOwner(vscode, folder, workspace, file);
  if (targetFile === undefined && projectConfigFile(workspace) !== file) throw new Error("Pyright routing inputs changed during inspection; preserved");
  // Absence of a Pyright table is read-only; effective writers still require
  // clean buffers, including after an awaited TOML inspection.
  const current = inspected.found ? readFileSafe(vscode, workspace, file) : readFileSnapshot(workspace, file);
  if (!sameConfigIdentity(snapshot.identity, current.identity) || snapshot.hash !== current.hash ||
      !sameDirectory(snapshot.workspaceIdentity, current.workspaceIdentity)) {
    throw new Error("Pyright config changed during inspection; preserved");
  }
  return { ...inspected, file, format, workspace, snapshot, identity: snapshot.identity, hash: snapshot.hash };
}

async function inspectProjectConfigRoute(vscode: ConfigHost, folder: WorkspaceFolder, worker: Worker) {
  // Native config precedence follows disk. A dirty GraphQL-only buffer cannot
  // authorize writes, but must not invalidate an unrelated existing route.
  const inspected = await readProjectConfig(vscode, folder, worker);
  const isCurrent = (ownedFile?: string | null) => {
    checkConfigWorkspaceOwner(vscode, folder, inspected.workspace, inspected.workspace);
    if (projectConfigFile(inspected.workspace) !== inspected.file) return false;
    if (!inspected.file) return true;
    if (inspected.found) checkConfigWorkspace(vscode, folder, inspected.workspace, inspected.file);
    // Only the old owned target may change through the guarded release writer.
    if (ownedFile === inspected.file) return true;
    const current = readFileSnapshot(inspected.workspace, inspected.file);
    return sameConfigIdentity(current.identity, inspected.identity) && current.hash === inspected.hash &&
      sameDirectory(current.workspaceIdentity, inspected.snapshot.workspaceIdentity);
  };
  if (!isCurrent()) throw new Error("Pyright routing inputs changed during inspection; preserved");
  const workspaceSettingsCurrent = () => {
    try {
      if (inspected.found || !isCurrent()) return false;
      // Pylance may use a parent config even when the workspace setting is explicit.
      for (let directory = inspected.workspace; path.dirname(directory) !== directory;) {
        directory = path.dirname(directory);
        safeIdentity(directory, true);
        if (projectConfigFile(directory)) return false;
      }
      return true;
    } catch { return false; }
  };
  return { file: inspected.found ? inspected.file : null, isCurrent, workspaceSettingsCurrent };
}

async function updateProjectConfig(vscode: ConfigHost, folder: WorkspaceFolder, action: string, worker: Worker, ownership: EditOwnership = {}, managedPath = MANAGED_PATH, onOwnedWrite?: OwnedWrite, configFile?: ConfigFile, isCurrent = () => true, targetFile?: string,
  onVerified?: (file: string, format: "toml" | "jsonc", result: ConfigInspection) => void): Promise<(ConfigInspection & { text: string; file: string; format: "jsonc" | "toml"; workspace: string; identity?: fs.BigIntStats; hash?: string; snapshot?: FileSnapshot }) | null> {
  const inspected = await readProjectConfig(vscode, folder, worker, targetFile);
  if (!inspected.found) return null;
  const { workspace, file, format, snapshot } = inspected;
  if (action === "inspect") return { ...inspected, file, format, identity: snapshot.identity, workspace, hash: snapshot.hash };
  if (action === "remove_stale_generations" && format === "jsonc") {
    const updated = removeStaleGenerationSearchPaths(snapshot.text, workspace);
    const result = modifyJsonConfig(updated, "inspect");
    if (updated !== snapshot.text) {
      await atomicReplaceOwnedConfig(vscode, folder, workspace, file, updated, snapshot, onOwnedWrite, configFile, isCurrent);
    }
    return { ...result, text: updated, file, format, workspace };
  }
    const update = format === "jsonc" ? modifyJsonConfig(snapshot.text, action, managedPath, ownership) :
    await invokeToml(folder, snapshot.text, action, worker, ownership, managedPath);
  if (action === "prepare_stub_path" && update.executionEnvironments.some(environment => environment.hasExtraPaths &&
      !environment.extraPaths.some(value => normalized(path.resolve(path.dirname(file), value)) ===
        normalized(path.resolve(path.dirname(file), ownership.customStubPath!))))) {
    throw new Error("Custom stub execution environment coverage changed during setup; preserved");
  }
  const published = update.text !== snapshot.text
    ? await atomicReplaceOwnedConfig(vscode, folder, workspace, file, update.text, snapshot, onOwnedWrite, configFile, isCurrent,
      onVerified && (() => onVerified(file, format, update)))
    : snapshot;
  return { ...update, file, format, workspace, identity: published.identity, snapshot: published,
    hash: createHash("sha256").update(update.text, "utf8").digest("hex") };
}

async function createManagedProjectConfig(vscode: ConfigHost, folder: WorkspaceFolder, workspaceState: WorkspaceState, worker: Worker, { onOwnedWrite = () => {}, onOwnership = () => {}, configFile, ownerCurrent }: ProjectOptions = {}) {
  if (!folder || folder.uri.scheme !== "file" || !path.isAbsolute(folder.uri.fsPath) || !vscode.workspace.isTrusted) {
    throw new Error("Trusted file workspace required");
  }
  if (typeof ownerCurrent !== "function") throw new Error("Owner-record freshness guard required");
  const workspace = path.resolve(folder.uri.fsPath);
  await recoverPendingConfigWrite(vscode, folder, workspace, workspaceState, configFile);
  const key = stateKey(workspace);
  const persisted = readPersistentOwner(workspace);
  let saved: OwnerData | undefined = workspaceState?.get?.<OwnerData>(key) ?? persisted?.value;
  const routingRelease = saved?.version === 3 && saved.phase === "release" && saved.routing === true;
  const routingTarget = routingRelease ? path.join(workspace, saved!.file ?? "") : undefined;
  let inspected: RoutedConfig | MissingConfig = await readProjectConfig(vscode, folder, worker, routingTarget);
  if (!inspected.found) {
    if (!routingRelease) return null;
    inspected = { extraPaths: [], executionEnvironments: [], stubPath: null, hasStubPath: false,
      ...inspected, file: routingTarget!, format: path.basename(routingTarget!) === "pyrightconfig.json" ? "jsonc" : "toml" };
  }
  const originalOnOwnedWrite = onOwnedWrite;
  let activeConfigHash: string | null | undefined = inspected.hash;
  onOwnedWrite = async (filename, fingerprint, operation) => {
    if (!operation) return originalOnOwnedWrite(filename, fingerprint);
    const key = pendingConfigWriteKey(workspace);
    if (operation.phase === "begin") {
      if (workspaceState?.get?.(key) !== undefined || typeof workspaceState?.update !== "function") {
        throw new Error("Pending Pyright config write needs recovery before another write; preserved");
      }
      if (await originalOnOwnedWrite(filename, fingerprint, operation) === false) return false;
      try {
        await workspaceState.update(key, { version: 2, file: path.relative(workspace, filename).split(path.sep).join("/"),
          temporaryPath: operation.temporaryPath, hash: fingerprint, previousHash: operation.previousHash, receipt: null, token: null });
        return true;
      } catch (error) {
        originalOnOwnedWrite(filename, null, { phase: "cancel" });
        throw error;
      }
    }
    const pending = workspaceState.get<PendingConfig>(key);
    if (!pending || pending.version !== 2 || pending.temporaryPath !== operation.temporaryPath ||
        pending.file !== path.relative(workspace, filename).split(path.sep).join("/") ||
        fingerprint !== null && pending.hash !== fingerprint) {
      throw new Error("Pyright config write journal changed; preserved");
    }
    if (["staged", "discarding"].includes(operation.phase)) {
      if (pending.hash !== fingerprint || !validToken(operation.token) || !validReceipt(operation.receipt)) {
        throw new Error("Pyright config permission receipt changed; preserved");
      }
      if (pending.receipt !== null && (pending.receipt !== operation.receipt || pending.token !== operation.token)) {
        throw new Error("Pyright config recovery receipt changed; preserved");
      }
      const next = { ...pending, token: operation.token, receipt: operation.receipt,
        ...(operation.phase === "discarding" ? { discarding: true } : {}) };
      await workspaceState.update(key, next);
      if (JSON.stringify(workspaceState.get(key)) !== JSON.stringify(next)) throw new Error("Pyright config write journal changed; preserved");
      return operation.phase === "discarding" ? () => JSON.stringify(workspaceState.get(key)) === JSON.stringify(next) : true;
    }
    if (operation.clearPending === true) {
      if (pending.receipt !== null && (pending.receipt !== operation.receipt || pending.token !== operation.token)) {
        throw new Error("Pyright config recovery receipt changed; preserved");
      }
      await workspaceState.update(key, undefined);
    }
    const result = await originalOnOwnedWrite(filename, fingerprint, operation);
    if (operation.phase === "commit" && path.resolve(filename) === path.resolve(inspected.file)) activeConfigHash = fingerprint;
    return result;
  };
  let ownerHash = persisted?.hash ?? null;
  const ownerCreatedDirectories: [string, fs.Stats][] = [];
  const fileKey = path.relative(workspace, inspected.file).split(path.sep).join("/");
  const configDirectory = path.dirname(inspected.file);
  const managedRoot = normalized(path.resolve(configDirectory, MANAGED_PATH));
  const stateSuffix = `:project-${createHash("sha256").update(fileKey).digest("hex").slice(0, 16)}`;
  const generationKeys = managedStateKeys(workspace, stateSuffix);
  const pythonSettings = pythonStubSettings(vscode, folder, workspace);
  const initialPythonSnapshot = pythonSettings.snapshot();
  const configPaths = (config: ConfigPaths) => [config.stubPath ?? "typings", ...config.extraPaths,
    ...config.executionEnvironments.flatMap(item => item.extraPaths)];
  const resolvesToManagedRoot = (value: string) => normalized(path.resolve(configDirectory, value)) === managedRoot;
  const hasGlob = (value: string) => value.includes("*") || value.includes("?") || /[\[\]{}]/.test(value);
  if (configPaths(inspected).some(hasGlob)) {
    throw new Error("Pyright stubPath/extraPaths globs cannot be checked for generated-package collisions; preserved");
  }
  if (configPaths(inspected).some(resolvesToManagedRoot) && !saved) {
    throw new Error("Pyright config aliases the reserved GraphQL Desk path; preserved");
  }
  const validOwnership = (value: ExtraOwnership | null | undefined) => value && typeof value.topLevel === "boolean" &&
    Array.isArray(value.executionEnvironmentRoots) && value.executionEnvironmentRoots.every(root => typeof root === "string");
  const validProjectOwner = (value: OwnerData | null | undefined) => value && value.version === 3 && value.file === fileKey &&
    value.path === MANAGED_PATH && value.format === inspected.format && typeof value.originalStubPathPresent === "boolean" &&
    (value.originalStubPath === null || typeof value.originalStubPath === "string") && typeof value.customStubPath === "string" &&
    typeof value.customStubPathAdded === "boolean" && typeof value.removeExtraPathsKey === "boolean" &&
    (value.customStubPathEnvironmentRoots === undefined || Array.isArray(value.customStubPathEnvironmentRoots) &&
      value.customStubPathEnvironmentRoots.every(root => typeof root === "string" && root) &&
      new Set(value.customStubPathEnvironmentRoots).size === value.customStubPathEnvironmentRoots.length) &&
    typeof value.currentStubPath === "string" && ["prepare", "active", "release", "rotate"].includes(value.phase) &&
    (value.routing === undefined || value.routing === true && value.phase === "release") &&
    (value.pythonStubPath === undefined || value.pythonStubPath && typeof value.pythonStubPath.current === "string" &&
      value.pythonStubPath.snapshot && typeof value.pythonStubPath.snapshot === "object") &&
    (value.legacyOwnership === null || validOwnership(value.legacyOwnership));
  if (saved?.version === 2 && (saved.file !== fileKey || saved.path !== MANAGED_PATH || saved.format !== inspected.format || !validOwnership(saved.ownership))) {
    throw new Error("Legacy GraphQL Desk Pyright config ownership changed; preserved");
  }
  if (saved?.version === 3 && !validProjectOwner(saved)) throw new Error("GraphQL Desk Pyright config ownership changed; preserved");
  if (saved && ![2, 3].includes(saved.version)) throw new Error("GraphQL Desk Pyright config ownership changed; preserved");
  const pendingSelectionIs = (selection: Selection | undefined, from: string | undefined, to: string | undefined): selection is Selection & { current: string } => typeof from === "string" && typeof to === "string" && from !== to &&
    selection?.base === MANAGED_PATH && selection.pending === true && selection.previousPresent === true &&
    Object.keys(selection).sort().join(",") === "base,current,pending,previous,previousPresent" &&
    selection.previous === from && selection.current === to;
  if (saved?.phase === "active" && persisted?.value?.phase === "rotate") {
    const intent = persisted.value;
    const previous = { ...intent, phase: "active", pythonStubPath: { ...intent.pythonStubPath, pending: undefined } };
    const selection = workspaceState?.get?.<Selection>(generationKeys.stateKey);
    const rollback = (selection?.base === MANAGED_PATH && selection.current === intent.currentStubPath && selection.currentPresent === true &&
      Object.keys(selection).sort().join(",") === "base,current,currentPresent") ||
      (intent.pythonStubPath?.current === intent.currentStubPath &&
        pendingSelectionIs(selection, intent.pythonStubPath.pending, intent.currentStubPath));
    const forward = intent.pythonStubPath?.current === intent.currentStubPath &&
      pendingSelectionIs(selection, intent.currentStubPath, intent.pythonStubPath.pending) &&
      validHash(workspaceState?.get?.<Record<string, string>>(generationKeys.generationStateKey)?.[path.basename(selection.current!)]) &&
      isManagedGeneration(workspace, selection.current, MANAGED_PATH);
    if (!validProjectOwner(intent) || JSON.stringify(saved) !== JSON.stringify(previous) ||
        !rollback && !forward) {
      throw new Error("Interrupted Pylance rollback owner records disagree; preserved");
    }
    // The disk intent commits before VS Code saves its matching active record.
    if (rollback) saved = intent;
  }
  const ownerWriteState: OwnerWriteState = { pending: null };
  const persistOwner = async (value: OwnerData, phaseCurrent: () => boolean, admissionCurrent = () => true, originalStage?: OwnerStage) => {
    if (typeof phaseCurrent !== "function") throw new Error("Owner-record phase guard required");
    const lock = normalized(workspace);
    if (activeConfigWrites.has(lock)) throw new Error("Another Pyright config or owner write is pending; preserved");
    const beforeSaved = saved;
    const savedSnapshot = JSON.stringify(saved);
    let stateSnapshot = JSON.stringify(workspaceState?.get?.(key));
    const pythonSnapshot = JSON.stringify(pythonSettings.snapshot());
    const capture = (filename: string) => {
      try { return readFileSafe(vscode, workspace, filename); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    };
    const inputs = [inspected.file, ...(inspected.format === "toml" ? [path.join(workspace, "pyrightconfig.json")] : [])]
      .map((filename): [string, FileSnapshot | null] => [filename, capture(filename)]);
    const complete = () => {
      checkConfigWorkspace(vscode, folder, workspace, inspected.file);
      if (JSON.stringify(workspaceState?.get?.(key)) !== stateSnapshot) throw new Error("GraphQL Desk owner state changed; preserved");
      if (phaseCurrent() !== true || saved !== beforeSaved || JSON.stringify(saved) !== savedSnapshot ||
          pythonSettings.dirty() || JSON.stringify(pythonSettings.snapshot()) !== pythonSnapshot) {
        throw new Error("GraphQL Desk owner phase or Python settings changed; preserved");
      }
      for (const [filename, original] of inputs) {
        const current = capture(filename);
        if (original ? !current || !sameConfigIdentity(original.identity, current.identity) || original.hash !== current.hash : current !== null) {
          throw new Error("GraphQL Desk owner config inputs changed; preserved");
        }
      }
    };
    const guards = {
      originalStage,
      complete,
      check() {
        complete();
        if (admissionCurrent() !== true) throw new Error("GraphQL Desk owner phase or Python settings changed; preserved");
      },
      cleanup(filename: string, identity?: Identity) {
        checkConfigWorkspace(vscode, folder, workspace, filename);
        if (vscode.workspace.textDocuments?.some(document => {
          if (!document.isDirty || !["file", "untitled"].includes(document.uri.scheme) || !document.uri.fsPath) return false;
          if (normalized(document.uri.fsPath) === normalized(filename)) return true;
          try { return identity && same(identity, fs.statSync(document.uri.fsPath, { bigint: true })); } catch { return false; }
        })) throw new Error("Dirty GraphQL Desk owner file; preserved");
      },
    };
    activeConfigWrites.add(lock);
    try {
      const written = await writePersistentOwner(workspace, value, ownerHash, ownerCreatedDirectories, ownerWriteState, guards);
      const stage = ownerWriteState.pending!;
      guards.complete();
      guards.cleanup(stage.file, stage.identity);
      verifyOwnerStage(stage);
      ownerHash = written.hash;
      stateSnapshot = JSON.stringify(value);
      await workspaceState?.update?.(key, value);
      const admitted = admissionCurrent() === true;
      guards.complete();
      guards.cleanup(stage.file, stage.identity);
      verifyOwnerStage(stage);
      if (JSON.stringify(workspaceState?.get?.(key)) !== JSON.stringify(value)) throw new Error("GraphQL Desk owner state changed; preserved");
      ownerWriteState.pending = null;
      return { admitted, stage };
    } finally {
      if (ownerWriteState.pending) ownerWriteState.pending.active = false;
      activeConfigWrites.delete(lock);
    }
  };
  const clearOwner = async () => {
    removePersistentOwner(workspace, ownerHash);
    ownerHash = null;
    await workspaceState?.update?.(key, undefined);
  };

  const customStubPath = saved?.version === 3 ? saved.customStubPath : inspected.stubPath ?? "typings";
  const customStubPathAdded = saved?.version === 3 ? saved.customStubPathAdded :
    !inspected.extraPaths.some(value => normalized(path.resolve(configDirectory, value)) === normalized(path.resolve(configDirectory, customStubPath)));
  const removeExtraPathsKey = saved?.version === 3 ? saved.removeExtraPathsKey : saved?.version === 2
    ? saved.ownership!.topLevel : !inspected.hasExtraPaths;
  const originalStubPathPresent = saved?.version === 3 ? saved.originalStubPathPresent : inspected.hasStubPath;
  const originalStubPath = saved?.version === 3 ? saved.originalStubPath : inspected.stubPath;
  const hasCustomPath = (values: string[]) => values.some(value => normalized(path.resolve(configDirectory, value)) ===
    normalized(path.resolve(configDirectory, customStubPath)));
  const legacyEnvironmentRoots = saved?.version === 2 ? saved.ownership!.executionEnvironmentRoots : [];
  const customStubPathEnvironmentRoots = saved?.version === 3 ? saved.customStubPathEnvironmentRoots ?? [] :
    inspected.executionEnvironments.filter(environment => environment.hasExtraPaths && !hasCustomPath(environment.extraPaths) &&
      !(legacyEnvironmentRoots.includes(environment.root) && environment.extraPaths.length === 1 && environment.extraPaths[0] === MANAGED_PATH))
      .map(environment => environment.root);
  if (saved?.version === 3 && saved.customStubPathEnvironmentRoots === undefined && saved.phase !== "release" &&
      inspected.executionEnvironments.some(environment => environment.hasExtraPaths && !hasCustomPath(environment.extraPaths))) {
    throw new Error("Legacy GraphQL Desk execution-environment ownership is missing; restore the original config and clear GraphQL Desk ownership before enabling again");
  }
  if (saved?.version === 3 && (!saved.pythonStubPath || saved.customStubPathEnvironmentRoots === undefined)) {
    const current = pythonSettings.effective();
    saved = { ...saved!, customStubPathEnvironmentRoots,
      pythonStubPath: saved.pythonStubPath ?? { snapshot: initialPythonSnapshot, current: current || "" } };
    await persistOwner(saved!, ownerCurrent);
  }
  let pythonOwner: PythonOwner = saved?.pythonStubPath ?? { snapshot: initialPythonSnapshot, current: pythonSettings.effective() || "" };
  let expectedPythonSnapshot = JSON.stringify(initialPythonSnapshot);
  const configurationCurrent = () => {
    if (pythonSettings.dirty()) throw new Error("Dirty workspace settings; preserved");
    validatePythonStubPath(pythonSettings, pythonOwner.current || "");
    if (JSON.stringify(pythonSettings.snapshot()) !== expectedPythonSnapshot) throw new Error("Pylance Python stub settings changed; preserved");
    return true;
  };
  const setPythonStubPath = async (value: string, expected = pythonOwner.current) => {
    if (pythonSettings.dirty()) throw new Error("Dirty workspace settings; preserved");
    validatePythonStubPath(pythonSettings, expected);
    if (JSON.stringify(pythonSettings.snapshot()) !== expectedPythonSnapshot) throw new Error("Pylance Python stub settings changed; preserved");
    const previous = pythonOwner;
    pythonOwner = { ...pythonOwner, current: value };
    try {
      await pythonSettings.update(value);
      validatePythonStubPath(pythonSettings, value);
      const current = pythonSettings.snapshot();
      const layer = current.folderPresent && current.folderValue === value ? "folder" :
        current.workspacePresent && current.workspaceValue === value ? "workspace" : null;
      if (layer === null) throw new Error("Pylance Python stub setting ownership changed; preserved");
      // Advance only the owned layer; concurrent hidden user choices require routing.
      let expected = advancePythonStubSnapshot(JSON.parse(expectedPythonSnapshot), value, layer);
      if (current.singleFolderDirectory && current.workspacePresent && current.folderPresent &&
          current.workspaceValue === value && current.folderValue === value) {
        expected = advancePythonStubSnapshot(advancePythonStubSnapshot(expected, value, "workspace"), value, "folder");
      }
      expectedPythonSnapshot = JSON.stringify(expected);
    } catch (error) {
      pythonOwner = previous;
      throw error;
    }
  };
  const restorePythonStubPath = async () => {
    const original = pythonOwner.snapshot;
    const effectiveOriginal = original.folderPresent ? original.folderValue : original.workspacePresent ? original.workspaceValue : original.globalPresent ? original.globalValue : "";
    const current = pythonSettings.effective() || "";
    if (current !== (pythonOwner.current || "") && current !== (effectiveOriginal || "")) {
      throw new Error("Pylance python.analysis.stubPath changed during GraphQL Desk cleanup; preserved");
    }
    if (current !== (effectiveOriginal || "")) {
      if (pythonSettings.dirty()) throw new Error("Dirty workspace settings; preserved");
      await pythonSettings.restore(original);
    }
    validatePythonStubPath(pythonSettings, effectiveOriginal || "");
  };
  const legacyOwnership = saved?.version === 2 ? saved.ownership! : saved?.version === 3 ? saved.legacyOwnership : null;
  const restoreOwnership = { customStubPath, customStubPathAdded, removeExtraPathsKey,
    originalStubPathPresent, originalStubPath,
    ...(customStubPathEnvironmentRoots.length ? { executionEnvironmentRoots: customStubPathEnvironmentRoots } : {}) };
  const managedAliases = (config: ConfigPaths) => configPaths(config).some(value => resolvesToManagedRoot(value));
  const managedSearchAliases = (config: ConfigPaths) => [...config.extraPaths, ...config.executionEnvironments.flatMap(item => item.extraPaths)]
    .some(value => value !== MANAGED_PATH && (resolvesToManagedRoot(value) || typeof value === "string" &&
      normalized(path.resolve(configDirectory, value)).startsWith(`${managedRoot}${path.sep}`) &&
      isManagedGeneration(workspace, path.relative(workspace, path.resolve(configDirectory, value)).split(path.sep).join("/"), MANAGED_PATH)));
  const inspectLatest = async (): Promise<InspectedConfig> => {
    const latest = await readProjectConfig(vscode, folder, worker, routingTarget);
    if (routingRelease && !latest.found) return latest as InspectedConfig;
    if (!latest.found || path.resolve(latest.file) !== path.resolve(inspected.file)) {
      throw new Error("Effective Pyright config changed while GraphQL Desk owned stubPath; preserved");
    }
    return latest;
  };
  const customPathPresent = (config: ConfigPaths) => config.extraPaths.includes(customStubPath);
  const customEnvironmentPathsPresent = (config: ConfigPaths, requireCoverage = true) => (!requireCoverage || config.executionEnvironments.every(environment =>
    !environment.hasExtraPaths || hasCustomPath(environment.extraPaths))) && customStubPathEnvironmentRoots.every(root => {
    const environment = config.executionEnvironments.find(item => item.root === root);
    return environment?.hasExtraPaths && environment.extraPaths.filter(value => value === customStubPath).length === 1;
  });
  const customEnvironmentPathsRemain = (config: ConfigPaths) => customStubPathEnvironmentRoots.some(root =>
    config.executionEnvironments.find(item => item.root === root)?.extraPaths.includes(customStubPath));
  const isManagedSelection = (value: unknown) => value === MANAGED_PATH || typeof value === "string" &&
    normalized(path.resolve(configDirectory, value)).startsWith(`${managedRoot}${path.sep}`);
  const genericOwner = workspaceState?.get?.<Selection>(generationKeys.stateKey);

  if (saved?.version === 3 && saved.phase === "release") {
    if (genericOwner !== undefined && (genericOwner?.base !== MANAGED_PATH ||
        genericOwner.current !== saved.currentStubPath || genericOwner.pending === true)) {
      throw new Error("Pyright generation ownership changed during cleanup; preserved");
    }
    const pythonBefore = pythonSettings.snapshot();
    const pythonValue = pythonBefore.folderPresent ? pythonBefore.folderValue : pythonBefore.workspacePresent ? pythonBefore.workspaceValue : pythonBefore.globalPresent ? pythonBefore.globalValue : "";
    const prior = pythonOwner.snapshot;
    const priorValue = prior.folderPresent ? prior.folderValue : prior.workspacePresent ? prior.workspaceValue : prior.globalPresent ? prior.globalValue : "";
    const preservePython = routingRelease && pythonValue !== pythonOwner.current && pythonValue !== priorValue;
    const pythonSnapshot = JSON.stringify(pythonBefore);
    const pythonCurrent = () => !preservePython || ownerCurrent() === true && !pythonSettings.dirty() &&
      JSON.stringify(pythonSettings.snapshot()) === pythonSnapshot;
    if (!pythonCurrent()) throw new Error("Pyright routing recovery changed; preserved");
    const route = routingRelease ? await inspectProjectConfigRoute(vscode, folder, worker) : null;
    const routeCurrent = () => pythonCurrent() && (!route || route.isCurrent(inspected.file));
    const latest = await inspectLatest();
    if (!routeCurrent()) throw new Error("Pyright routing recovery changed; preserved");
    const absent = routingRelease && !latest.found;
    const restored = absent || latest.hasStubPath === saved.originalStubPathPresent &&
      (!saved.originalStubPathPresent || latest.stubPath === saved.originalStubPath);
    if (!absent && restored && (saved.customStubPathAdded && customPathPresent(latest) || customEnvironmentPathsRemain(latest))) {
      throw new Error("Pyright config changed during GraphQL Desk cleanup; preserved");
    }
    if (!restored && (!latest.hasStubPath || latest.stubPath !== saved.currentStubPath)) {
      throw new Error("Pyright stubPath changed during GraphQL Desk cleanup; preserved");
    }
    if (preservePython) {
      if (typeof pythonValue !== "string") throw new Error("Pyright routing recovery changed; preserved");
      // A later choice belongs to the user, even if it names a formerly owned generation.
      pythonOwner = { snapshot: pythonBefore, current: pythonValue };
      const next = { ...saved, pythonStubPath: pythonOwner };
      await persistOwner(next, routeCurrent);
      if (!routeCurrent()) throw new Error("Pyright routing recovery changed; preserved");
      saved = next;
      expectedPythonSnapshot = pythonSnapshot;
    }
    const releaseRecord = JSON.stringify(saved);
    const releaseState = JSON.stringify(workspaceState?.get?.(key));
    const cleanupCurrent = () => {
      if (ownerCurrent() !== true || pythonSettings.dirty() || JSON.stringify(saved) !== releaseRecord ||
          JSON.stringify(workspaceState?.get?.(key)) !== releaseState || !routeCurrent()) {
        throw new Error("Pyright cleanup inputs changed; preserved");
      }
      return true;
    };
    cleanupCurrent();
    if (!restored) {
      const released = await updateProjectConfig(vscode, folder, "release_stub_path", worker, {
        ...restoreOwnership, expectedStubPathPresent: latest.hasStubPath, expectedStubPath: latest.stubPath,
      }, MANAGED_PATH, onOwnedWrite, configFile, () => configurationCurrent() && cleanupCurrent(), routingTarget);
      cleanupCurrent();
      if (released!.hasStubPath !== saved.originalStubPathPresent ||
          saved.originalStubPathPresent && released!.stubPath !== saved.originalStubPath ||
          saved.customStubPathAdded && customPathPresent(released!) || customEnvironmentPathsRemain(released!)) {
        throw new Error("GraphQL Desk Pyright config cleanup could not be verified; preserved");
      }
    }
    if (routingRelease && absent) {
      checkConfigWorkspace(vscode, folder, workspace, inspected.file);
      if (latest.file) {
        const current = readFileSafe(vscode, workspace, latest.file);
        if (!sameConfigIdentity(current.identity, latest.identity) || current.hash !== latest.hash) throw new Error("Pyright routing recovery changed; preserved");
      } else {
        try { fs.lstatSync(inspected.file); throw new Error("Pyright routing target appeared; preserved"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    await restorePythonStubPath();
    cleanupCurrent();
    if (JSON.stringify(pythonSettings.snapshot()) !== JSON.stringify(pythonOwner.snapshot)) throw new Error("Pyright cleanup inputs changed; preserved");
    // Releasing a setting is not evidence that readers released its generation files.
    await updateManagedState(workspaceState, generationKeys.stateKey, undefined, () => cleanupCurrent() &&
      JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey)) === JSON.stringify(genericOwner));
    if (workspaceState?.get?.<Selection>(generationKeys.stateKey) !== undefined) throw new Error("Pyright generation ownership changed during cleanup; preserved");
    cleanupCurrent();
    await clearOwner();
    if (!routeCurrent()) throw new Error("Pyright routing recovery changed; preserved");
    return createManagedProjectConfig(vscode, folder, workspaceState, worker, { onOwnedWrite: originalOnOwnedWrite, onOwnership, configFile, ownerCurrent });
  }

  let recoveredRollbackConfig: InspectedConfig | undefined;
  let checkRecoveredRollback: (() => void) | undefined;
  if (saved?.version === 3 && saved.phase === "rotate") {
    const pending = genericOwner;
    const previous = saved.currentStubPath;
    const target = saved.pythonStubPath?.pending;
    // The generic intent can still point forward when its settlement failed and the project writer rolled back.
    const rollback = (pending?.base === MANAGED_PATH && Object.keys(pending).sort().join(",") === "base,current,currentPresent" &&
      pending.currentPresent === true && (pending.current === previous || pending.current === target)) ||
      pendingSelectionIs(pending, target, previous);
    const rollbackToBase = rollback && target === MANAGED_PATH;
    const proofSetting = rollbackToBase ? previous : target;
    if (saved.pythonStubPath?.current !== previous || (!rollback && !pendingSelectionIs(pending, previous, target)) || typeof target !== "string" ||
        !isManagedGeneration(workspace, proofSetting!, MANAGED_PATH)) {
      throw new Error("Interrupted Pylance generation rotation is incomplete; preserved");
    }
    let latest = await inspectLatest();
    const pythonCurrent = pythonSettings.effective() || "";
    const settledOwner: OwnerData = { ...saved, phase: "active", currentStubPath: target,
      pythonStubPath: { ...saved.pythonStubPath, current: target, pending: undefined } };
    let recoveryCurrent = ownerCurrent;
    let repairOwnerMemento;
    let recoveredRollbackOwnerIdentity: fs.BigIntStats | undefined;
    if (rollback) {
      // The original selection can be settled when its rollback reaches disk.
      const diskOwner = JSON.stringify(persisted?.value);
      const ownerAlreadySettled = pending.current === target && pythonCurrent === target &&
        diskOwner === JSON.stringify(settledOwner);
      const nativePending = latest.stubPath === previous;
      if (!latest.hasStubPath || ![previous, target].includes(latest.stubPath!) || previous === target ||
          ![previous, target].includes(pythonCurrent) || pending.current === target && pythonCurrent !== target ||
          nativePending && (pending.current !== previous || pythonCurrent !== previous) ||
          !persisted || !ownerAlreadySettled && diskOwner !== JSON.stringify(saved) ||
          saved.customStubPathAdded && !customPathPresent(latest) || !customEnvironmentPathsPresent(latest) ||
          managedSearchAliases(latest)) {
        throw new Error("Interrupted Pylance rollback ownership changed; preserved");
      }
      const proofSettings = [proofSetting!, ...(nativePending && !rollbackToBase ? [previous] : [])];
      if (proofSettings.some(setting => !isManagedGeneration(workspace, setting, MANAGED_PATH) ||
          !validHash(workspaceState?.get?.<Record<string, string>>(generationKeys.generationStateKey)?.[path.basename(setting)]))) {
        throw new Error("Interrupted Pylance rollback proof changed; preserved");
      }
      const proofs = proofSettings.map(setting => generationFiles(vscode, workspace, path.resolve(workspace, setting)));
      const proof = proofs[0];
      const directory = proof.directory;
      let checkBaseLayout: (() => void) | undefined;
      if (rollbackToBase) {
        const generations = path.dirname(directory);
        const base = path.dirname(generations);
        const baseKey = normalized(base);
        const ancestors = [workspace, path.dirname(base), base, generations]
          .map((folder): Ancestor => [folder, safeIdentity(folder, true, true)]);
        const layoutError = "Interrupted Pylance rollback managed base changed; preserved";
        const scan = (folder: string, limit: number, admit: (name: string) => boolean) => {
          const entries = fs.opendirSync(folder);
          try {
            for (let count = 0; ; count += 1) {
              const entry = entries.readSync();
              if (!entry) return;
              if (count === limit || !admit(entry.name)) throw new Error(layoutError);
            }
          } finally { entries.closeSync(); }
        };
        const exactEntries = (folder: string, names: string[]) => {
          const expected = new Set(names);
          scan(folder, expected.size, name => expected.delete(name));
          if (expected.size) throw new Error(layoutError);
        };
        const registered = () => workspaceState?.get?.<Record<string, string>>(generationKeys.generationStateKey);
        const siblings = new Map<string, { sibling: string; identity: fs.BigIntStats; manifest: string; snapshot: FileSnapshot; fingerprint: string }>();
        let remaining = MAX_GENERATION_MANIFEST_BYTES;
        scan(generations, MAX_OWNER_DIRECTORY_ENTRIES, name => {
          if (name === proof.manifest.id) return true;
          const fingerprint = registered()?.[name];
          if (!/^g-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name) || !validHash(fingerprint)) return false;
          const sibling = path.join(generations, name);
          const identity = safeIdentity(sibling, true, true);
          const manifest = path.join(sibling, "complete.json");
          const snapshot = readFileSnapshot(workspace, manifest, remaining);
          if (snapshot.hash !== fingerprint) return false;
          remaining -= Number(snapshot.identity.size);
          siblings.set(name, { sibling, identity, manifest, snapshot, fingerprint });
          return true;
        });
        checkBaseLayout = () => {
          if (ancestors.some(([folder, identity]) => !sameDirectory(identity, safeIdentity(folder, true, true)))) {
            throw new Error(layoutError);
          }
          safeIdentity(ownerFile(workspace), false, true);
          const entries = [OWNER_FILE, "generations"];
          const stage = ownerWriteState.pending;
          // Only the current owner writer may add its verified staging file.
          if (stage?.active === true && stage.published === false &&
              stage.file === ownerFile(workspace) && path.dirname(stage.temporary) === base) {
            entries.push(path.basename(stage.temporary));
          }
          exactEntries(base, entries);
          exactEntries(generations, [proof.manifest.id, ...siblings.keys()]);
          for (const [name, entry] of siblings) {
            if (registered()?.[name] !== entry.fingerprint ||
                !sameDirectory(entry.identity, safeIdentity(entry.sibling, true, true)) ||
                !sameConfigIdentity(entry.snapshot.identity, safeIdentity(entry.manifest, false, true))) {
              throw new Error(layoutError);
            }
          }
          if (vscode.workspace.textDocuments?.some(document => {
            if (!document.isDirty || !["file", "untitled"].includes(document.uri.scheme) ||
                !path.isAbsolute(document.uri.fsPath ?? "")) return false;
            const file = normalized(document.uri.fsPath);
            return file === baseKey || file.startsWith(baseKey + path.sep);
          })) throw new Error(layoutError);
        };
      }
      let expectedOwner = JSON.stringify(workspaceState?.get?.(key));
      const ownerIdentity = safeIdentity(ownerFile(workspace), false, true);
      recoveredRollbackOwnerIdentity = ownerIdentity;
      let selection = JSON.stringify(pending);
      recoveryCurrent = () => {
        if (ownerCurrent() !== true || JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey)) !== selection ||
            managedSearchAliases(latest) ||
            !isManagedGeneration(workspace, proofSetting!, MANAGED_PATH)) {
          throw new Error("Interrupted Pylance rollback proof changed; preserved");
        }
        for (const captured of proofs) {
          const verified = captured.verify();
          if (workspaceState?.get?.<Record<string, string>>(generationKeys.generationStateKey)?.[captured.manifest.id] !== captured.manifestFingerprint ||
              verified.manifestFingerprint !== captured.manifestFingerprint ||
              !same(verified.identity, captured.identity) || !same(verified.manifestIdentity, captured.manifestIdentity) ||
              [...captured.files].some(([file, value]) => !verified.files.has(file) || !same(verified.files.get(file)!.identity, value.identity)) ||
              [...captured.directories].some(([file, value]) => !verified.directories.has(file) || !same(verified.directories.get(file)!, value))) {
            throw new Error("Interrupted Pylance rollback proof changed; preserved");
          }
        }
        checkBaseLayout?.();
        configurationCurrent();
        // Recheck the native selection after inspecting the generation and immediately before the next recovery step.
        const current = readFileSafe(vscode, workspace, latest.file);
        if (projectConfigFile(workspace) !== latest.file || current.hash !== latest.hash ||
            !sameConfigIdentity(current.identity, latest.identity) ||
            !sameDirectory(current.workspaceIdentity, latest.snapshot.workspaceIdentity)) {
          throw new Error("Interrupted Pylance rollback proof changed; preserved");
        }
        return true;
      };
      const checkOwner = () => {
        if (dirtyFile(vscode, ownerFile(workspace)) ||
            !sameConfigIdentity(safeIdentity(ownerFile(workspace), false, true), ownerIdentity) ||
            readPersistentOwner(workspace)?.hash !== persisted.hash ||
            JSON.stringify(workspaceState?.get?.(key)) !== expectedOwner) {
          throw new Error("Interrupted Pylance rollback owner changed; preserved");
        }
        return recoveryCurrent();
      };
      if (pythonCurrent === target) pythonOwner = { ...pythonOwner, current: target };
      checkOwner();
      if (nativePending) {
        const updated = await updateProjectConfig(vscode, folder, rollbackToBase ? "restore_stub_path" : "set_stub_path", worker,
          { expectedStubPathPresent: true, expectedStubPath: previous,
            ...(rollbackToBase ? { restoreStubPathPresent: true, restoreStubPath: target } : {}) },
          target, onOwnedWrite, configFile, checkOwner);
        latest = { ...latest, ...updated };
        checkOwner();
      }
      if (pythonCurrent !== target) await setPythonStubPath(target, pythonCurrent);
      if (pending.current !== target) {
        const settled = { base: MANAGED_PATH, current: target, currentPresent: true };
        await updateManagedState(workspaceState, generationKeys.stateKey, settled, checkOwner);
        selection = JSON.stringify(settled);
      }
      checkOwner();
      if (ownerAlreadySettled) repairOwnerMemento = async () => {
        await updateManagedState(workspaceState, key, settledOwner, checkOwner);
        expectedOwner = JSON.stringify(settledOwner);
        checkOwner();
      };
      recoveredRollbackConfig = latest;
    } else {
      if (![pending.previous, target].includes(latest.stubPath!)) {
        throw new Error("Pyright stubPath changed during interrupted rotation; preserved");
      }
      if (![saved.pythonStubPath.current, saved.pythonStubPath.pending, target].includes(pythonCurrent)) {
        throw new Error("Pylance stubPath changed during interrupted rotation; preserved");
      }
      if (latest.stubPath !== target) await updateProjectConfig(vscode, folder, "set_stub_path", worker,
        { expectedStubPathPresent: latest.hasStubPath, expectedStubPath: latest.stubPath }, target, onOwnedWrite, configFile, configurationCurrent);
      if (pythonCurrent !== target) await setPythonStubPath(target, pythonCurrent);
    }
    saved = settledOwner;
    pythonOwner = saved.pythonStubPath!;
    if (repairOwnerMemento) await repairOwnerMemento();
    else {
      const publication = await persistOwner(saved!, recoveryCurrent);
      if (rollback) recoveredRollbackOwnerIdentity = publication.stage.identity;
    }
    if (rollback) {
      const owner = JSON.stringify(settledOwner);
      checkRecoveredRollback = () => {
        if (!sameConfigIdentity(recoveredRollbackOwnerIdentity!, safeIdentity(ownerFile(workspace), false, true)) ||
            readPersistentOwner(workspace)?.hash !== ownerHash ||
            JSON.stringify(workspaceState?.get?.(key)) !== owner) {
          throw new Error("Interrupted Pylance rollback owner changed; preserved");
        }
        recoveryCurrent();
      };
    }
  }

  if (saved?.version === 3 && saved.phase === "active") {
    let latest = await inspectLatest();
    checkRecoveredRollback?.();
    if (recoveredRollbackConfig && (latest.hash !== recoveredRollbackConfig.hash ||
        !sameConfigIdentity(latest.identity, recoveredRollbackConfig.identity) ||
        !sameDirectory(latest.snapshot.workspaceIdentity, recoveredRollbackConfig.snapshot.workspaceIdentity))) {
      throw new Error("Pyright config changed after interrupted rollback recovery; preserved");
    }
    if (managedSearchAliases(latest)) {
      if (recoveredRollbackConfig) throw new Error("Pyright search paths changed after interrupted rollback recovery; preserved");
      latest = (await updateProjectConfig(vscode, folder, "remove_stale_generations", worker, {}, MANAGED_PATH, onOwnedWrite, configFile, configurationCurrent)) as InspectedConfig;
    }
    if (latest.stubPath !== saved.currentStubPath || !latest.hasStubPath ||
        saved.customStubPathAdded && !customPathPresent(latest) || !customEnvironmentPathsPresent(latest) ||
        managedAliases(latest) && !isManagedSelection(latest.stubPath) || managedSearchAliases(latest)) {
      const pending = workspaceState?.get?.<Selection>(generationKeys.stateKey);
      if (pending?.pending === true && pending.current === latest.stubPath && pending.previous === saved.currentStubPath && isManagedSelection(latest.stubPath)) {
        saved = { ...saved!, currentStubPath: latest.stubPath! };
        await persistOwner(saved!, ownerCurrent);
      } else if (pending?.release === true && latest.stubPath === (saved.originalStubPath ?? "")) {
        saved = { ...saved!, phase: "release", currentStubPath: latest.stubPath! };
        await persistOwner(saved!, ownerCurrent);
        return createManagedProjectConfig(vscode, folder, workspaceState, worker, { onOwnedWrite: originalOnOwnedWrite, onOwnership, configFile, ownerCurrent });
      } else {
        throw new Error("GraphQL Desk Pyright stubPath ownership changed; preserved");
      }
    }
  }

  if (!saved || saved.version === 2 || saved.phase === "prepare") {
    if (saved?.version === 3) {
      const latest = await inspectLatest();
      if (latest.stubPath === MANAGED_PATH && (!saved.customStubPathAdded || customPathPresent(latest)) && customEnvironmentPathsPresent(latest)) {
        saved = { ...saved!, phase: "active", currentStubPath: MANAGED_PATH };
        await persistOwner(saved!, ownerCurrent);
      } else if ((latest.hasStubPath === saved.originalStubPathPresent) &&
          (!latest.hasStubPath || latest.stubPath === saved.originalStubPath)) {
        inspected.stubPath = latest.stubPath;
        inspected.hasStubPath = latest.hasStubPath;
        inspected.extraPaths = latest.extraPaths;
      } else throw new Error("Incomplete GraphQL Desk Pyright config setup; preserved");
    }
    if (!saved || saved.version === 2 || saved.phase === "prepare") {
      const current = saved?.version === 3 ? await inspectLatest() : inspected;
      if (!saved && managedAliases(current)) throw new Error("Pyright config aliases the reserved GraphQL Desk path; preserved");
      const legacy = saved?.version === 2 ? saved.ownership! : saved?.version === 3 ? saved.legacyOwnership : null;
      const owner: OwnerData = saved?.version === 3 ? saved : {
        version: 3, file: fileKey, format: inspected.format, path: MANAGED_PATH,
        originalStubPathPresent, originalStubPath: originalStubPath ?? null,
        customStubPath, customStubPathAdded, customStubPathEnvironmentRoots, removeExtraPathsKey,
        currentStubPath: current.hasStubPath ? current.stubPath! : "", phase: "prepare",
        pythonStubPath: { snapshot: initialPythonSnapshot, current: pythonSettings.effective() || "" },
        legacyOwnership: legacy,
      };
      await persistOwner({ ...owner, phase: "prepare" }, ownerCurrent);
      const prepared = current.stubPath === MANAGED_PATH && current.hasStubPath
        ? current
        : await updateProjectConfig(vscode, folder, "prepare_stub_path", worker, {
          expectedStubPathPresent: current.hasStubPath, expectedStubPath: current.stubPath,
          customStubPath, customStubPathAdded, removeExtraPathsKey,
          ...(customStubPathEnvironmentRoots.length ? { executionEnvironmentRoots: customStubPathEnvironmentRoots } : {}),
          removeManagedPaths: saved?.version === 2 || Boolean(saved?.version === 3 && legacy),
          legacyTopLevel: legacy?.topLevel === true,
          legacyExecutionEnvironmentRoots: Array.isArray(legacy?.executionEnvironmentRoots) ? legacy.executionEnvironmentRoots : [],
        }, MANAGED_PATH, onOwnedWrite, configFile, configurationCurrent);
      if (prepared!.stubPath !== MANAGED_PATH || !prepared!.hasStubPath ||
          customStubPathAdded && !prepared!.extraPaths.includes(customStubPath) || !customEnvironmentPathsPresent(prepared!)) {
        throw new Error("GraphQL Desk managed Pyright stubPath could not be verified; preserved");
      }
      const pythonCurrent = pythonSettings.effective() || "";
      if (pythonCurrent !== MANAGED_PATH) await setPythonStubPath(MANAGED_PATH, pythonCurrent);
      saved = { ...owner, currentStubPath: MANAGED_PATH, phase: "active",
        pythonStubPath: { ...pythonOwner, current: MANAGED_PATH } };
      await persistOwner(saved!, ownerCurrent);
    }
  }

  if (!saved || saved.version !== 3 || saved.phase !== "active") throw new Error("GraphQL Desk Pyright stubPath setup is incomplete; preserved");
  const activeConfig = await inspectLatest();
  checkRecoveredRollback?.();
  activeConfigHash = activeConfig.hash;
  const preflight = ensureWorkspaceRoot(workspace, Boolean((saved as OwnerData | undefined)?.version === 2 || saved?.version === 3));
  let currentSetting: string | undefined = saved.currentStubPath;
  let currentPresent = true;
  // Publish ownership before awaiting the generation root. The controller may
  // check an in-flight snapshot while the root is being initialized.
  const notifyOwnership = () => onOwnership(inspected.format === "toml" ? inspected.file : null, currentSetting!,
    saved!.originalStubPath, saved!.originalStubPathPresent);
  if (!checkRecoveredRollback) notifyOwnership();
  const assertEffectiveOwner = async (requireCustomCoverage = true) => {
    const latest = await inspectLatest();
    if (managedSearchAliases(latest)) throw new Error("Pyright search paths alias the reserved GraphQL Desk path; ownership preserved");
    if (!latest.hasStubPath || latest.stubPath !== currentSetting ||
        saved!.customStubPathAdded && !customPathPresent(latest) || !customEnvironmentPathsPresent(latest, requireCustomCoverage) ||
        managedAliases(latest) && !isManagedSelection(latest.stubPath)) {
      throw new Error("GraphQL Desk Pyright stubPath ownership changed; preserved");
    }
    return latest;
  };
  const config = {
    get: (_key: string, fallback: string) => currentPresent ? currentSetting! : fallback,
    inspect: () => currentPresent ? { workspaceValue: currentSetting } : {},
    async update(_key: string, value: unknown, _target: ConfigurationTarget, generationCurrent = () => true) {
      const latest = await assertEffectiveOwner();
      const restoring = saved!.originalStubPathPresent ? value === saved!.originalStubPath : value === undefined;
      const target = typeof value === "string" ? value : MANAGED_PATH;
      const restoringManagedBase = target === MANAGED_PATH;
      const ownership = { expectedStubPathPresent: latest.hasStubPath, expectedStubPath: latest.stubPath,
        ...(restoringManagedBase ? { restoreStubPathPresent: true, restoreStubPath: MANAGED_PATH } : {}) };
      if (restoring) throw new Error("Project Pyright stubPath restoration is handled by GraphQL Desk cleanup; preserved");
      if (pythonSettings.dirty()) throw new Error("Dirty workspace settings; preserved");
      validatePythonStubPath(pythonSettings, pythonOwner.current || "");
      const previousOwner = saved!;
      const previousOwnerSnapshot = JSON.stringify(saved);
      const previousPython = pythonOwner;
      const pythonSnapshot = JSON.stringify(pythonSettings.snapshot());
      const selectionSnapshot = JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey));
      saved = { ...saved!, phase: "rotate", pythonStubPath: { ...pythonOwner, pending: target } };
      const intent = saved;
      const intentSnapshot = JSON.stringify(intent);
      let publication;
      try {
        publication = await persistOwner(intent, () => {
          // Proof exceptions remain fatal; the boolean controls semantic admission.
          generationCurrent();
          return ownerCurrent() === true && saved === intent;
        }, generationCurrent);
      } catch (error) {
        if (!ownerWriteState.pending) saved = previousOwner;
        throw error;
      }
      const previousSetting = currentSetting;
      let updated;
      let reportedToml = false;
      const routeCurrent = () => projectConfigFile(workspace) === latest.file;
      const verifySelection = (file: string | undefined, format: string | undefined, result: ConfigInspection | null) => {
        if (!routeCurrent() || file !== latest.file || format !== latest.format ||
            !result!.hasStubPath || result!.stubPath !== target) {
          throw new Error("Effective Pyright config selection changed during rotation; preserved");
        }
      };
      try {
        if (!publication.admitted) throw new Error("Superseded analysis");
        updated = await updateProjectConfig(vscode, folder, restoringManagedBase ? "restore_stub_path" : "set_stub_path",
          worker, ownership, target, onOwnedWrite, configFile,
          () => routeCurrent() && configurationCurrent() && generationCurrent() === true, latest.file, (file, format, result) => {
            verifySelection(file, format, result);
            // Read-only freshness checks may run before the Python mirror and owner journal settle.
            if (format === "toml") {
              reportedToml = true;
              onOwnership(file, result.stubPath, previousSetting, true);
            }
          });
        verifySelection(updated?.file, updated?.format, updated);
        currentSetting = updated!.hasStubPath ? updated!.stubPath! : "";
        currentPresent = updated!.hasStubPath;
        activeConfigHash = updated!.hash;
        if ((pythonSettings.effective() || "") !== target) await setPythonStubPath(target, pythonOwner.current || "");
        validatePythonStubPath(pythonSettings, target);
        pythonOwner = { ...pythonOwner, current: target, pending: undefined };
        const next: OwnerData = { ...saved!, currentStubPath: currentSetting!, phase: "active", pythonStubPath: pythonOwner };
        // Record the already-committed target before the manager decides whether
        // a superseded generation must be rolled back.
        await persistOwner(next, () => routeCurrent() && ownerCurrent() === true && saved!.phase === "rotate" &&
          saved!.pythonStubPath?.pending === target && currentPresent && currentSetting === target &&
          pythonOwner.current === target && (pythonSettings.effective() || "") === target);
        saved = next;
        if (!reportedToml) onOwnership(updated!.format === "toml" ? updated!.file : null, currentSetting!,
          previousSetting, true);
      } catch (error) {
        if (reportedToml) onOwnership(null, null);
        if (reportedToml || updated) throw error;
        if (generationCurrent() === true) throw error;
        try {
          if (saved !== intent || JSON.stringify(saved) !== intentSnapshot ||
              JSON.stringify(workspaceState?.get?.(key)) !== intentSnapshot) {
            throw new Error("Unselected GraphQL Desk rotation changed; preserved");
          }
          const unchanged = () => {
            generationCurrent();
            const current = readFileSafe(vscode, workspace, inspected.file);
            if (ownerCurrent() !== true || previousOwner.phase !== "active" || currentSetting !== previousSetting ||
                pythonOwner !== previousPython || JSON.stringify(pythonSettings.snapshot()) !== pythonSnapshot ||
                JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey)) !== selectionSnapshot ||
                !sameConfigIdentity(latest.identity, current.identity) || latest.hash !== current.hash ||
                !sameDirectory(latest.snapshot.workspaceIdentity, current.workspaceIdentity)) {
              throw new Error("Unselected GraphQL Desk rotation changed; preserved");
            }
            return true;
          };
          unchanged();
          saved = previousOwner;
          await persistOwner(previousOwner, () => unchanged() && saved === previousOwner && JSON.stringify(saved) === previousOwnerSnapshot,
            undefined, publication.stage);
        } catch (recoveryError) {
          await managed.revokeForRouting();
          throw recoveryError;
        }
        throw error;
      }
    },
  };
  const configStillEffective = () => {
    try { return projectConfigFile(workspace) === inspected.file &&
      readFileSafe(vscode, workspace, inspected.file).hash === activeConfigHash; }
    catch { return false; }
  };
  const managed = await createManagedStubPath(vscode, folder, workspaceState, {
    config, baseSetting: MANAGED_PATH, forceOwned: true, stateSuffix,
    restoreOnRelease: false,
    isDirty: () => vscode.workspace.textDocuments?.some(document => document.isDirty && document.uri.scheme === "file" &&
      normalized(document.uri.fsPath) === normalized(inspected.file)),
  });
  if (checkRecoveredRollback) {
    checkRecoveredRollback();
    notifyOwnership();
  }
  const packageRootExists = (rootPath: string, topPackage: string) => {
    let currentPath = path.parse(rootPath).root;
    const relative = path.relative(currentPath, rootPath);
    for (const part of relative.split(path.sep).filter(Boolean)) {
      currentPath = path.join(currentPath, part);
      let stat;
      try { stat = fs.lstatSync(currentPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Configured Pyright stub path contains a symbolic link or file; preserved");
    }
    for (const candidate of [path.join(rootPath, topPackage), `${path.join(rootPath, topPackage)}.py`]) {
      try {
        const stat = fs.lstatSync(candidate);
        if (stat.isSymbolicLink()) throw new Error("Configured Pyright path contains a symbolic link; preserved");
        if (stat.isDirectory() || stat.isFile()) return true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return false;
  };
  return {
    ...managed,
    get ownsSetting() { return managed.ownsSetting; },
    get selectedSetting() { return managed.selectedSetting; },
    configurationFile: inspected.file,
    routingSettingsCurrent() { return JSON.stringify(pythonSettings.snapshot()) === expectedPythonSnapshot; },
    checkSettingOwnership(check = () => true) {
      return managed.checkSettingOwnership(() => configStillEffective() &&
        (pythonSettings.effective() || "") === (pythonOwner.current || "") && check());
    },
    stillOwnsSetting() {
      return configStillEffective() && managed.stillOwnsSetting() &&
        (pythonSettings.effective() || "") === (pythonOwner.current || "");
    },
    ownershipStatus() {
      return { configCurrent: configStillEffective(), managerCurrent: managed.stillOwnsSetting(),
        managerOwned: managed.ownsSetting, managerSelection: managed.selectedSetting, projectSelection: currentSetting!,
        pythonExpected: pythonOwner.current || "", pythonActual: pythonSettings.effective() || "",
        pythonCurrent: (pythonSettings.effective() || "") === (pythonOwner.current || ""), phase: saved!.phase,
        rotationPending: pythonOwner.pending !== undefined };
    },
    cleanup() { managed.cleanup(); cleanupCreated([...preflight.created, ...ownerCreatedDirectories]); },
    projectConfig: true,
    async validateGeneratedPackages(packages: string[]) {
      const owned = await managed.checkSettingOwnership(async () => {
        const latest = await assertEffectiveOwner();
        const roots = [saved!.customStubPathAdded ? saved!.customStubPath : null, ...latest.extraPaths,
          ...latest.executionEnvironments.flatMap(item => item.extraPaths)].filter(Boolean)
          .map(value => path.resolve(configDirectory, value!)).filter(value => !isManagedSelection(path.relative(configDirectory, value).split(path.sep).join("/")));
        const names = new Set(["graphql_desk-stubs", ...packages.map(value => value.split(".")[0])]);
        for (const rootPath of new Set(roots)) for (const name of names) {
          if (packageRootExists(rootPath, name)) throw new Error(`Configured Pyright path shadows GraphQL Desk's generated package ${name}; preserved`);
        }
        return true;
      });
      if (!owned) throw new Error("GraphQL Desk Pyright stubPath ownership changed; preserved");
      return true;
    },
    async release() {
      if (!managed.ownsSetting) return;
      const completed = await managed.checkSettingOwnership(async () => {
        await assertEffectiveOwner(false);
        configurationCurrent();
        let selection: string | undefined = JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey));
        const selected = workspaceState?.get?.<Selection>(generationKeys.stateKey);
        if (selected?.base !== MANAGED_PATH || selected.current !== currentSetting || selected.pending === true) {
          throw new Error("Pyright generation ownership changed during cleanup; preserved");
        }
        // A completed native config write can precede its Python mirror and owner commit.
        const releasing: OwnerData = { ...saved!, phase: "release", currentStubPath: currentSetting!, pythonStubPath: pythonOwner };
        saved = releasing;
        await persistOwner(releasing, () => managed.ownsSetting && saved === releasing &&
          JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey)) === selection);
        const record = JSON.stringify(releasing);
        let pythonSnapshot = JSON.stringify(pythonSettings.snapshot());
        const check = () => {
          checkConfigWorkspace(vscode, folder, workspace, inspected.file);
          if (saved !== releasing || JSON.stringify(saved) !== record ||
              JSON.stringify(workspaceState?.get?.(key)) !== record ||
              JSON.stringify(workspaceState?.get?.<Selection>(generationKeys.stateKey)) !== selection ||
              pythonSettings.dirty() || JSON.stringify(pythonSettings.snapshot()) !== pythonSnapshot) {
            throw new Error("Pyright cleanup inputs changed; preserved");
          }
          return true;
        };
        await managed.revokeForRouting();
        check();
        const latest = await inspectLatest();
        check();
        if (!latest.hasStubPath || latest.stubPath !== currentSetting) throw new Error("Pyright stubPath changed during GraphQL Desk cleanup; preserved");
        const released = await updateProjectConfig(vscode, folder, "release_stub_path", worker, {
          expectedStubPathPresent: latest.hasStubPath, expectedStubPath: latest.stubPath, ...restoreOwnership,
        }, MANAGED_PATH, onOwnedWrite, configFile, () => configurationCurrent() && check());
        check();
        if (released!.hasStubPath !== originalStubPathPresent || originalStubPathPresent && released!.stubPath !== originalStubPath ||
            customStubPathAdded && released!.extraPaths.includes(customStubPath) || customEnvironmentPathsRemain(released!)) {
          throw new Error("GraphQL Desk Pyright config cleanup could not be verified; preserved");
        }
        await restorePythonStubPath();
        pythonSnapshot = JSON.stringify(pythonOwner.snapshot);
        check();
        await updateManagedState(workspaceState, generationKeys.stateKey, undefined, check);
        selection = undefined;
        check();
        await clearOwner();
        saved = undefined;
        onOwnership(null, null);
        return true;
      });
      if (!completed) throw new Error("GraphQL Desk Pyright stubPath ownership changed; preserved");
    },
    async releaseForRouting(isCurrent = () => true) {
      if (!managed.ownsSetting) return;
      const released = await managed.checkSettingOwnership(async () => {
        const capturedPython = pythonSettings.snapshot();
        const pythonSnapshot = JSON.stringify(capturedPython);
        const routing = await inspectProjectConfigRoute(vscode, folder, worker);
        const check = () => {
          checkConfigWorkspace(vscode, folder, workspace, inspected.file);
          if (!isCurrent() || pythonSettings.dirty() || JSON.stringify(pythonSettings.snapshot()) !== pythonSnapshot ||
              !routing.isCurrent(inspected.file)) throw new Error("Pyright routing inputs changed; preserved");
          return true;
        };
        check();
        const latest = await readProjectConfig(vscode, folder, worker, inspected.file);
        check();
        if (latest.found && (!latest.hasStubPath || latest.stubPath !== currentSetting ||
            saved!.customStubPathAdded && !customPathPresent(latest) || !customEnvironmentPathsPresent(latest, false) ||
            managedSearchAliases(latest))) throw new Error("Pyright routing ownership changed; preserved");
        // A permanent user choice becomes the next manager's prior value. Never
        // briefly restore the superseded setting over that choice.
        if (pythonSnapshot !== expectedPythonSnapshot) {
          const expected = JSON.parse(expectedPythonSnapshot);
          const prior = { ...capturedPython };
          for (const layer of ["folder", "workspace", "global"] as const) {
            if (capturedPython[`${layer}Present`] === expected[`${layer}Present`] &&
                capturedPython[`${layer}Value`] === expected[`${layer}Value`]) {
              prior[`${layer}Present`] = pythonOwner.snapshot[`${layer}Present`];
              prior[`${layer}Value`] = pythonOwner.snapshot[`${layer}Value`];
            }
          }
          pythonOwner = { snapshot: prior, current: pythonSettings.effective() || "" };
        }
        saved = { ...saved!, phase: "release", routing: true, pythonStubPath: pythonOwner };
        await persistOwner(saved!, check);
        await managed.revokeForRouting();
        check();
        if (latest.found) {
          const result = await updateProjectConfig(vscode, folder, "release_stub_path", worker, {
            expectedStubPathPresent: latest.hasStubPath, expectedStubPath: latest.stubPath, ...restoreOwnership,
          }, MANAGED_PATH, onOwnedWrite, configFile, check, inspected.file);
          check();
          if (!result || result.hasStubPath !== originalStubPathPresent || originalStubPathPresent && result.stubPath !== originalStubPath ||
              saved.customStubPathAdded && result.extraPaths.includes(customStubPath) || customEnvironmentPathsRemain(result) ||
              readFileSafe(vscode, workspace, inspected.file).hash !== result.hash) {
            throw new Error("Pyright routing cleanup could not be verified; preserved");
          }
        } else if (latest.file) {
          const current = readFileSafe(vscode, workspace, latest.file);
          if (!sameConfigIdentity(current.identity, latest.identity) || current.hash !== latest.hash) throw new Error("Pyright routing target changed; preserved");
        } else {
          try { fs.lstatSync(inspected.file); throw new Error("Pyright routing target appeared; preserved"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        check();
        await restorePythonStubPath();
        // Restoration can change only the owned Python layer; the next manager
        // captures that completed state after this selection queue drains.
        if (pythonSettings.dirty() || !isCurrent() || !routing.isCurrent(inspected.file)) throw new Error("Pyright routing inputs changed; preserved");
        await updateManagedState(workspaceState, generationKeys.stateKey, undefined);
        await clearOwner();
        saved = undefined;
        onOwnership(null, null);
        return true;
      });
      if (!released) throw new Error("Pyright routing ownership changed; preserved");
    },
  };
}

export = { MANAGED_PATH, parseJsonConfig, modifyJsonConfig, updateProjectConfig, inspectProjectConfigRoute, createManagedProjectConfig, acknowledgePendingConfigWrite, safeIdentity, normalized, stateKey };
