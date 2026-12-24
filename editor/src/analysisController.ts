import type { CancellationToken, Disposable, TextDocument, Uri, WorkspaceFolder, TextDocumentContentChangeEvent } from "vscode";

type Snapshot = { uri: string; version?: number; text?: string };
type Span = { start: number; end: number };
type Skip = (reason: string) => void;
type ModuleIdentity = { project: string; module: string; uri: string; version: number };
type LanguageOptions = Parameters<typeof import("./languageFeatures").registerLanguageFeatures>[1];
type HighlightingOptions = Parameters<typeof import("./highlighting").registerHighlighting>[1];
type AnalysisBundle = Parameters<LanguageOptions["isCurrent"]>[0] & Parameters<HighlightingOptions["isCurrent"]>[0] & { unavailable_schemas: unknown[] };
type RemoteRevision = { project: string; schema_name: string; revision: string };
type RemoteTarget = { project: string; schema_name: string; environment_names: string[]; refresh_interval: number };
type CapturedBuffer = { path: string; version: number; text: string; is_dirty: boolean };
type CapturedRequest = { workspace: string; candidates: string[]; buffers: CapturedBuffer[];
  documents: { id: string; path: string; version: number; is_dirty: boolean }[]; editor_fallback: unknown;
  standalone_candidate_ids: string[];
  standalone_excluded_roots: string[];
  managed_pyright_config_path?: string; managed_pyright_stub_path?: string;
  managed_pyright_previous_stub_path_present?: boolean; managed_pyright_previous_stub_path?: string | null };
type Captured = { request: CapturedRequest; texts: Map<string, () => CapturedBuffer>; diskCandidates: Set<string> };
type AnalysisRequest = CapturedRequest & { id: string; schema_buffers: CapturedBuffer[]; remote_revisions: RemoteRevision[] };
type Prepared = { id: string; remote_schemas: RemoteTarget[]; remote_revisions: RemoteRevision[];
  required_buffers: string[]; local_schemas: { path: string }[]; configuration_diagnostics: unknown[];
  local_documents?: { path: string; canonical_path: string }[];
  project_preferences: { project: string; client_directives: string[] }[] };
// Replies expose only fields consumed here; other validated worker payloads stay opaque.
type WorkerReplies = { prepare: Prepared; analyze: AnalysisBundle; current: { current: boolean };
  refresh: { id: string; status: string }; artifacts: Record<string, unknown> & { current: boolean };
  doctor: Record<string, unknown> & { current: boolean }; quarantine: unknown;
  pyright_config: Awaited<ReturnType<Parameters<typeof import("./projectPyrightConfig").createManagedProjectConfig>[3]>>; config_file: Record<string, unknown> & { ok: boolean } };
type WorkerOptions = { python: string; workspace: string; isTrusted: () => boolean; configFiles: boolean };
type WorkerMessage<O extends keyof WorkerReplies> = { op: O; workspace: string } & Record<string, unknown>;
type Worker = { request<O extends keyof WorkerReplies>(message: WorkerMessage<O>, options?: { signal: AbortSignal }): Promise<WorkerReplies[O]>;
  invalidate(): void; dispose(): void };
type Cached = { bundle: AnalysisBundle; request: AnalysisRequest; ticket: number;
  preferences: Prepared["project_preferences"]; pollingPrepared: boolean; inputPaths: string[]; signature: string; revisionSignature: string };
type Pending = { key: string | symbol; action: () => unknown; kind: string; ticket: number; configRequest: boolean;
  promise: Promise<unknown>; resolve(value: unknown): void; reject(reason?: unknown): void };
type Poll = { target: RemoteTarget; interval: number; due: number };
type StatListener = (current: fs.BigIntStats, previous: fs.BigIntStats) => void;
type State = { root: string; folder: WorkspaceFolder; python: string; setting: string; worker: Worker;
  running: boolean; pending: Map<string | symbol, Pending>; cached: Cached | null; artifactsAbort: AbortController | null;
  targets: RemoteTarget[]; credentials: Map<string, { fingerprint: string; revision: string }>;
  revisions: RemoteRevision[]; watches: Map<string, Disposable[]>; sourcePolls: Map<string, StatListener>;
  standalonePaths: Set<string>;
  sourceDiskCandidates?: Set<string>; polls: Map<string, Poll>; pollTimer: NodeJS.Timeout | null;
  pollAbort: AbortController | null; polling: boolean; pollPaused: boolean };
type SelectedEnvironment = { id: string; path: string };
type ResolvedEnvironment = { executable?: { uri?: Uri } };
type PythonEnvironments = { getActiveEnvironmentPath(uri: Uri): SelectedEnvironment | undefined;
  resolveEnvironment(value: SelectedEnvironment): PromiseLike<ResolvedEnvironment | undefined>;
  onDidChangeActiveEnvironmentPath(listener: (event: { resource?: Uri | { uri: Uri } }) => void): Disposable };
type PythonAPI = { environments?: PythonEnvironments };
type Interpreter = { key: string; folder: WorkspaceFolder; promise: Promise<ResolvedEnvironment | undefined> };
type TemporaryConfig = { owner: string; hash: string; timer: NodeJS.Timeout | null; staging?: boolean };
type ConfigOwnership = { topLevel?: boolean; executionEnvironmentRoots?: unknown[]; expectedStubPathPresent?: unknown;
  expectedStubPath?: unknown; restoreStubPathPresent?: unknown; restoreStubPath?: unknown; customStubPath?: unknown;
  customStubPathAdded?: unknown; removeExtraPathsKey?: unknown; originalStubPathPresent?: unknown;
  originalStubPath?: unknown; removeManagedPaths?: unknown; legacyTopLevel?: unknown; legacyExecutionEnvironmentRoots?: unknown };
type OwnedWrite = { phase?: string; previousHash?: string; temporaryPath?: string };
type WorkspaceChange = Partial<TextDocument> & { document?: TextDocument; scheme?: string;
  affectsConfiguration?(name: string): boolean; contentChanges?: readonly TextDocumentContentChangeEvent[] };
type Subscription = (listener: (event: WorkspaceChange) => void) => Disposable;
// Node accepts null as a no-op timer handle, used by the existing lifecycle.
declare const clearTimeout: (timer: NodeJS.Timeout | null) => void;

type ControllerHost = Pick<typeof import("vscode"), "workspace" | "window" | "Uri" | "RelativePattern" | "ProgressLocation" | "extensions">;
type ControllerOptions = { workerFactory?: (options: WorkerOptions) => Worker; environment?: () => NodeJS.ProcessEnv;
  changed?: (uri?: string | null, ranges?: Span[] | null) => void; report?: (message: string) => void;
  isReaderOutput?: (filename: string) => boolean;
  showPending?: (visible: boolean) => void;
  status?: (message: string | null) => void; configurationDiagnostics?: (uri: string, diagnostics: unknown[]) => void; trace?: (message: string) => void };

import path = require("node:path");
import fs = require("node:fs");
const { createHash, randomUUID }: typeof import("node:crypto") = require("node:crypto");
const { createAnalysisWorker }: { createAnalysisWorker(options: WorkerOptions): Worker } = require("./analysisWorker");
const { MAX_GENERATION_MANIFEST_BYTES, isGenerationManifestFormat }: typeof import("./analysisGenerations") = require("./analysisGenerations");
const activationFailed = Symbol("python-extension-activation-failed");
const MAX_PENDING_GENERATION_REMOVALS = 8192;
const isStandaloneGraphqlUri = (uri?: Uri | null) => uri?.scheme === "file" && path.extname(uri.fsPath).toLowerCase() === ".graphql";

const key = (target: { project: string; schema_name: string }) => JSON.stringify([target.project, target.schema_name]);
const canonical = (value: string): string => {
  let result;
  try { result = fs.realpathSync.native(value); } catch {
    // Unsaved paths still inherit existing parent junctions and Windows short-name expansion.
    const absolute = path.resolve(value);
    const parent = path.dirname(absolute);
    result = parent === absolute ? absolute : path.join(canonical(parent), path.basename(absolute));
  }
  return process.platform === "win32" ? result.toLowerCase() : result;
};
function isMissing(filename: string) {
  try { fs.lstatSync(filename); return false; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}
const generationRemovalKey = (value: string) => {
  const absolute = path.resolve(value);
  const location = path.join(canonical(path.dirname(absolute)), path.basename(absolute));
  return process.platform === "win32" ? location.toLowerCase() : location;
};
const inside = (root: string, value: string) => {
  const relative = path.relative(root, value);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};
function isVerifiedArtifact(filename: string, selectedStubRoot: string) {
  if (!inside(selectedStubRoot, filename)) return false;
  let descriptor;
  try {
    descriptor = fs.openSync(filename, "r");
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 1024 * 1024 + 160) return false;
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(descriptor, bytes, 0, bytes.length, 0) !== stat.size) return false;
    const content = bytes.toString("utf8");
    const match = /^# Generated by GraphQL Desk; analysis artifact ([a-f0-9]{64})\n([\s\S]*)$/.exec(content);
    if (!match) return false;
    const relative = path.relative(selectedStubRoot, filename).split(path.sep);
    for (let packageEnd = 1; packageEnd < relative.length; packageEnd += 1) {
      const generatedPackage = relative.slice(0, packageEnd).join(".");
      const relativePath = relative.slice(packageEnd).join("/");
      const fingerprint = createHash("sha256").update(JSON.stringify({ format: 1, generatedPackage, relativePath, text: match[2] })).digest("hex");
      if (fingerprint === match[1]) return true;
    }
    return false;
  } catch { return false; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}
type GenerationControl = { owner?: unknown; format?: unknown; files?: { path?: unknown; sha256?: unknown }[] };
function readGenerationControl(filename: string): GenerationControl | null {
  const before = fs.lstatSync(filename, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.size > MAX_GENERATION_MANIFEST_BYTES) return null;
  const descriptor = fs.openSync(filename, "r");
  const sameSnapshot = (stat: fs.BigIntStats) => stat.isFile() && before.dev === stat.dev && before.ino === stat.ino &&
    before.size === stat.size && before.mtimeNs === stat.mtimeNs && before.ctimeNs === stat.ctimeNs;
  try {
    if (!sameSnapshot(fs.fstatSync(descriptor, { bigint: true }))) return null;
    const bytes = Buffer.alloc(Number(before.size));
    if (fs.readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length ||
        !sameSnapshot(fs.lstatSync(filename, { bigint: true }))) return null;
    return JSON.parse(bytes.toString("utf8"));
  } finally { fs.closeSync(descriptor); }
}
function isVerifiedGenerationFile(filename: string, generationRoot: string) {
  if (!inside(generationRoot, filename)) return false;
  let descriptor;
  try {
    const manifest = readGenerationControl(path.join(generationRoot, "complete.json"));
    if (manifest?.owner !== "graphql-desk-analysis-generation" || !isGenerationManifestFormat(manifest.format) || !Array.isArray(manifest.files)) return false;
    const relative = path.relative(generationRoot, filename).split(path.sep).join("/");
    const entry = manifest.files.find(item => item?.path === relative);
    if (!entry || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
    descriptor = fs.openSync(filename, "r");
    const fileStat = fs.fstatSync(descriptor);
    if (!fileStat.isFile() || fileStat.size > 4 * 1024 * 1024) return false;
    const bytes = Buffer.alloc(fileStat.size);
    return fs.readSync(descriptor, bytes, 0, bytes.length, 0) === fileStat.size &&
      createHash("sha256").update(bytes).digest("hex") === entry.sha256;
  } catch { return false; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}
function artifactRootFor(filename: string, selectedStubRoot: string) {
  const managedRoot = path.basename(path.dirname(selectedStubRoot)) === "generations"
    ? path.resolve(selectedStubRoot, "..", "..") : selectedStubRoot;
  if (!inside(managedRoot, filename)) return null;
  const relative = path.relative(managedRoot, filename).split(path.sep);
  if (relative[0] === "generations" && /^g-\d+-[0-9a-f-]{36}$/i.test(relative[1] ?? "")) {
    return path.join(managedRoot, relative[0], relative[1]);
  }
  return inside(selectedStubRoot, filename) ? selectedStubRoot : managedRoot;
}

/** Captures are finite capabilities; watchers only request earlier invalidation. */
function createAnalysisController(vscode: ControllerHost, { workerFactory = createAnalysisWorker, environment = () => process.env, changed = () => {}, report = () => {}, status = () => {}, isReaderOutput, showPending, configurationDiagnostics = () => {}, trace = () => {} }: ControllerOptions = {}) {
  let disposed = false;
  let epoch = 0;
  const states = new Map<string, State>();
  const subscriptions: Disposable[] = [];
  const folderWatches = new Map<string, Disposable[]>();
  const folderWatchRoots = new Map<string, string>();
  const ownedAnalysisPaths = new Set<string>();
  const ownedAnalysisDirectories = new Set<string>();
  const pendingGenerationRemovals = new Set<string>();
  const ownedProjectConfigHashes = new Map<string, string>();
  const pendingOwnedProjectConfigWrites = new Map<string, { previousHash: string; nextHash: string; temporaryPath: string }>();
  const ownedProjectConfigTemporaryPaths = new Map<string, TemporaryConfig>();
  const managedProjectTomlStubPaths = new Map<string, { file: string; value: string; previousValue: string | null; previousPresent: boolean }>();
  const recentDiskInvalidations = new Map<string, { fingerprint: string; ownedDeletion: boolean }>();
  const interpreters = new Map<string, Interpreter>();
  let pythonApiPromise: Promise<PythonAPI | typeof activationFailed> | null | undefined;
  let pythonEnvironments: PythonEnvironments | undefined;
  const configuredPython = (folder: WorkspaceFolder) => vscode.workspace.getConfiguration("graphqlDesk", folder.uri).get("pythonPath", "");
  // The status bar is shared across workspaces. A fast reply must not hide another
  // request's pending notice, and the notice must not change worker deadlines.
  const notices = new Map<() => void, State>();
  let slowRequests = 0;
  function watchRequest(state: State, token?: CancellationToken, signal?: AbortSignal) {
    if (!showPending) return () => {};
    let visible = false;
    let cancellation: Disposable | undefined;
    const timer = setTimeout(() => {
      if (!notices.has(finish) || token?.isCancellationRequested || signal?.aborted || !trusted()) return;
      visible = true;
      if (++slowRequests === 1) showPending(true);
    }, 5000);
    timer.unref?.();
    function finish() {
      if (!notices.delete(finish)) return;
      clearTimeout(timer);
      cancellation?.dispose();
      signal?.removeEventListener("abort", finish);
      if (visible && --slowRequests === 0) showPending?.(false);
    }
    notices.set(finish, state);
    cancellation = token?.onCancellationRequested?.(finish);
    signal?.addEventListener("abort", finish);
    return finish;
  }
  function clearNotices(state?: State) {
    for (const [finish, owner] of notices) if (!state || owner === state) finish();
  }
  function stopPolling(state: State) {
    clearTimeout(state.pollTimer); state.pollTimer = null;
    state.pollPaused = true; state.pollAbort?.abort();
  }
  function dropState(root: string) {
    const state = states.get(root);
    if (state) {
      clearNotices(state);
      stopPolling(state); state.polls.clear();
      state.artifactsAbort?.abort();
      clearCache(state, "drop-state"); state.worker.dispose();
      reconcileSchemaWatches(state, new Set()); reconcileSourcePolls(state, new Set()); states.delete(root);
    }
  }
  function clearCache(state: State, reason: string) {
    if (state.cached) {
      try { trace(`analysis cache cleared: ${reason}`); } catch { /* Logging must not affect freshness. */ }
    }
    state.cached = null;
  }
  const selectedKey = (selected: SelectedEnvironment | undefined) => selected && typeof selected.id === "string" && selected.id && typeof selected.path === "string" && selected.path ? JSON.stringify([selected.id, selected.path]) : null;
  async function environments(ticket: number, skip?: Skip) {
    check(ticket);
    if (!pythonApiPromise) {
      const extension = vscode.extensions?.getExtension<PythonAPI>("ms-python.python");
      if (!extension) { skip?.("python-extension-unavailable"); return null; }
      const activation = Promise.resolve().then(() => { check(ticket); return extension.activate(); });
      const pending = activation.catch((): typeof activationFailed => {
        if (pythonApiPromise === pending) pythonApiPromise = undefined;
        skip?.(!trusted() || epoch !== ticket ? "capture-invalidated" : "python-extension-activation-failed");
        return activationFailed;
      });
      pythonApiPromise = pending;
    }
    const api = await pythonApiPromise;
    check(ticket);
    if (api === activationFailed) return null;
    const current = api?.environments;
    if (!current || typeof current.getActiveEnvironmentPath !== "function" || typeof current.resolveEnvironment !== "function" || typeof current.onDidChangeActiveEnvironmentPath !== "function") { pythonApiPromise = null; skip?.("python-environment-api-unavailable"); return null; }
    if (!pythonEnvironments) {
      pythonEnvironments = current;
      subscriptions.push(current.onDidChangeActiveEnvironmentPath(event => {
        if (!trusted()) return;
        const resource = (event.resource as { uri?: Uri } | undefined)?.uri ?? event.resource as Uri | undefined;
        if (resource && (resource.scheme !== "file" || !path.isAbsolute(resource.fsPath))) return;
        const filename = resource && canonical(resource.fsPath);
        let affected = false;
        const folders = new Map((vscode.workspace.workspaceFolders ?? [])
          .filter(folder => folder.uri.scheme === "file")
          .map(folder => [canonical(folder.uri.fsPath), folder]));
        for (const [root, state] of states) folders.set(root, state.folder);
        for (const [root, entry] of interpreters) folders.set(root, entry.folder);
        for (const [root, folder] of folders) {
          if (configuredPython(folder) !== "" || (filename && !inside(root, filename) && !inside(filename, root))) continue;
          interpreters.delete(root); dropState(root); affected = true;
        }
        if (affected) changed();
      }));
    }
    return current;
  }
  async function selectedPython(folder: WorkspaceFolder, root: string, ticket: number, skip?: Skip) {
    const api = await environments(ticket, skip);
    check(ticket);
    if (!api || configuredPython(folder) !== "") return null;
    const selected = api.getActiveEnvironmentPath(folder.uri);
    const key = selectedKey(selected);
    if (!key) { interpreters.delete(root); dropState(root); skip?.("python-interpreter-not-selected"); return null; }
    let entry = interpreters.get(root);
    if (entry?.key !== key) {
      dropState(root);
      entry = { key, folder, promise: Promise.resolve().then(() => {
        check(ticket);
        if (configuredPython(folder) !== "" || interpreters.get(root) !== entry) return undefined;
        return api.resolveEnvironment({ id: selected!.id, path: selected!.path });
      }) };
      interpreters.set(root, entry);
    }
    let resolved;
    try { resolved = await entry.promise; }
    catch (error: unknown) {
      if (interpreters.get(root) === entry) { interpreters.delete(root); dropState(root); }
      throw error;
    }
    check(ticket);
    if (configuredPython(folder) !== "" || interpreters.get(root) !== entry || selectedKey(api.getActiveEnvironmentPath(folder.uri)) !== key) {
      if (interpreters.get(root) === entry) { interpreters.delete(root); dropState(root); }
      return null;
    }
    const executable = resolved?.executable?.uri;
    if (!executable || executable.scheme !== "file" || !path.isAbsolute(executable.fsPath)) { interpreters.delete(root); dropState(root); skip?.("python-interpreter-invalid"); return null; }
    return executable.fsPath;
  }
  const trusted = () => {
    const allowed = !disposed && vscode.workspace.isTrusted === true;
    if (!allowed) { if (!disposed) status(null); clearNotices(); }
    if (!allowed) for (const state of states.values()) { stopPolling(state); reconcileSourcePolls(state, new Set()); clearCache(state, "workspace-trust-revoked"); state.worker.invalidate(); }
    return allowed;
  };
  const localPath = (document: Pick<TextDocument, "uri">) => {
    const uri = document.uri;
    if (!["file", "untitled"].includes(uri.scheme) || !path.isAbsolute(uri.fsPath)) return null;
    return canonical(uri.fsPath);
  };
  const watchesInput = (state: State, filename: string) => [...state.watches.keys()].some(watched => canonical(watched) === filename);
  const isDeclaredStandalone = (uri: Uri) => {
    if (!isStandaloneGraphqlUri(uri) || !trusted()) return false;
    const filename = canonical(uri.fsPath);
    const folder = workspaceOwner(filename);
    return !!folder && states.get(canonical(folder.uri.fsPath))?.standalonePaths.has(filename) === true;
  };
  const isGraphqlDocument = (filename: string) => /\.(?:graphql|graphqls|gql)$/i.test(filename);
  function verifiedManagedArtifactDocument(folder: WorkspaceFolder | undefined, filename: string) {
    if (!folder || !filename) return false;
    const pythonConfig = vscode.workspace.getConfiguration("python", folder.uri);
    const inspection = pythonConfig.inspect?.("analysis.stubPath");
    const explicitlyConfigured = inspection && [inspection.globalValue, inspection.workspaceValue, inspection.workspaceFolderValue]
      .some(value => value !== undefined);
    const configuredPath = explicitlyConfigured ? pythonConfig.get("analysis.stubPath", "") : "";
    const selectedPath = typeof configuredPath === "string" ? configuredPath.trim() : "";
    const root = canonical(folder.uri.fsPath);
    const selectedRoot = path.resolve(root, selectedPath || (explicitlyConfigured ? "typings" : ".graphql-desk/typings"));
    const artifactRoot = artifactRootFor(filename, selectedRoot);
    if (!artifactRoot) return false;
    return isVerifiedArtifact(filename, artifactRoot) || isVerifiedGenerationFile(filename, artifactRoot);
  }
  function workspaceOwner(filename: string) {
    // Worker facts use real paths; lexical aliases must not hide a deeper owner.
    const owners = (vscode.workspace.workspaceFolders ?? [])
      .filter(item => item.uri.scheme === "file" && inside(canonical(item.uri.fsPath), filename))
      .sort((left, right) => canonical(right.uri.fsPath).length - canonical(left.uri.fsPath).length);
    const deepest = owners.filter(item => canonical(item.uri.fsPath) === (owners[0] && canonical(owners[0].uri.fsPath)));
    return deepest.length === 1 ? deepest[0] : null;
  }
  async function stateFor(snapshot: Snapshot, skip?: Skip) {
    const ticket = epoch;
    if (!trusted()) { skip?.("workspace-untrusted"); return null; }
    const uri = vscode.Uri.parse(snapshot.uri);
    if (uri.scheme !== "file" || !path.isAbsolute(uri.fsPath)) { skip?.("document-not-file-backed"); return null; }
    const folder = workspaceOwner(canonical(uri.fsPath));
    if (!folder || folder.uri.scheme !== "file") { skip?.("document-outside-workspace"); return null; }
    const root = canonical(folder.uri.fsPath);
    const setting = configuredPython(folder);
    let python: string | null = setting;
    if (setting === "") {
      try { python = await selectedPython(folder, root, ticket, skip); } catch { skip?.("python-environment-resolution-failed"); return null; }
    }
    if (!trusted() || epoch !== ticket || configuredPython(folder) !== setting) { skip?.("capture-invalidated"); return null; }
    if (python === null) return null;
    let state: State | null | undefined = states.get(root);
    if (typeof python !== "string" || !path.isAbsolute(python)) {
      dropState(root);
      skip?.("python-interpreter-invalid");
      return null;
    }
    if (state && (state.python !== python || state.setting !== setting)) { dropState(root); state = null; }
    if (!state) {
      state = { root, folder, python, setting, worker: workerFactory({ python, workspace: root, isTrusted: trusted, configFiles: true }),
        running: false, pending: new Map(), cached: null, artifactsAbort: null, targets: [], credentials: new Map(), revisions: [], watches: new Map(), sourcePolls: new Map(),
        standalonePaths: new Set(), polls: new Map(), pollTimer: null, pollAbort: null, polling: false, pollPaused: false };
      states.set(root, state);
    }
    return state;
  }
  function rememberDiskFingerprint(filename: string, fingerprint: string | undefined, ownedDeletion = false) {
    const previous = recentDiskInvalidations.get(filename);
    if (fingerprint === undefined) { recentDiskInvalidations.delete(filename); return false; }
    if (previous?.fingerprint === fingerprint) return true;
    recentDiskInvalidations.set(filename, { fingerprint, ownedDeletion });
    if (recentDiskInvalidations.size > 512) {
      const oldest = [...recentDiskInvalidations.keys()].slice(0, 128);
      for (const key of oldest) recentDiskInvalidations.delete(key);
    }
    return false;
  }
  function ignoreOwnedDeletion(filename: string, ownedPaths: Set<string>) {
    if (!ownedPaths.delete(filename)) return false;
    // Keep duplicate cleanup reports in the same bounded cache as other disk events.
    rememberDiskFingerprint(filename, "missing", true);
    return true;
  }
  function finishOwnedConfigWrite(key: string, fingerprint?: string) {
    const pending = pendingOwnedProjectConfigWrites.get(key);
    pendingOwnedProjectConfigWrites.delete(key);
    if (!pending) return;
    const temporary = ownedProjectConfigTemporaryPaths.get(pending.temporaryPath);
    if (temporary && (temporary.owner !== key || temporary.hash !== pending.nextHash)) return;
    if (temporary) {
      clearTimeout(temporary.timer);
      ownedProjectConfigTemporaryPaths.delete(pending.temporaryPath);
    }
    if (fingerprint !== undefined && fingerprint !== pending.nextHash) return;
    try { fs.lstatSync(pending.temporaryPath); }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") rememberDiskFingerprint(pending.temporaryPath, "missing");
    }
  }
  function armOwnedConfigTemporary(key: string, temporary: TemporaryConfig) {
    clearTimeout(temporary.timer);
    temporary.timer = setTimeout(() => {
      if (pendingOwnedProjectConfigWrites.get(temporary.owner)?.temporaryPath === key) return;
      if (ownedProjectConfigTemporaryPaths.get(key) === temporary) ownedProjectConfigTemporaryPaths.delete(key);
    }, 5000);
    temporary.timer.unref?.();
  }
  function invalidate(source?: string | Uri | null, ranges?: Span[] | null, diskEvent = false) {
    if (disposed) return;
    if (diskEvent && ranges == null && (source as Uri | null | undefined)?.scheme === "file") {
      const filename = canonical((source as Uri).fsPath);
      let fingerprint;
      try {
        const stat = fs.lstatSync((source as Uri).fsPath);
        if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= 8 * 1024 * 1024) {
          fingerprint = createHash("sha256").update(fs.readFileSync((source as Uri).fsPath)).digest("hex");
        }
      } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") fingerprint = "missing"; }
      if (rememberDiskFingerprint(filename, fingerprint)) return;
    }
    epoch += 1;
    clearNotices();
    for (const state of states.values()) { stopPolling(state); state.artifactsAbort?.abort(); clearCache(state, "invalidate"); if (!trusted()) state.worker.invalidate(); }
    const uri = typeof source === "string" ? source : source?.toString?.();
    changed(typeof uri === "string" && uri ? uri : null, Array.isArray(ranges) ? ranges : null);
  }
  function snapshot(document: TextDocument) {
    const filename = localPath(document);
    return { uri: filename ? vscode.Uri.file(filename).toString() : document.uri.toString(), version: document.version, text: document.getText() };
  }
  function mapSnapshot<S extends Snapshot>(value: S, bundle: { request: { modules: readonly ModuleIdentity[] } }) {
    const parsed = vscode.Uri.parse(value.uri);
    if (parsed.scheme !== "file") return value;
    const matches = bundle.request.modules.filter(item => {
      const candidate = vscode.Uri.parse(item.uri);
      return candidate.scheme === "file" && canonical(candidate.fsPath) === canonical(parsed.fsPath);
    });
    return matches.length === 1 ? { ...value, uri: matches[0].uri } : value;
  }
  function resolveUri(uri: string) {
    const parsed = vscode.Uri.parse(uri);
    if (parsed.scheme !== "file") return parsed;
    const matches = vscode.workspace.textDocuments.filter(document => localPath(document) === canonical(parsed.fsPath));
    return matches.length === 1 ? matches[0].uri : parsed;
  }
  function captureSignature(captured: Captured, inputPaths: string[], standalonePaths: Set<string>) {
    // Dirty status is irrelevant when the buffer still matches its on-disk input.
    const matchesDisk = (buffer: CapturedBuffer) => {
      try { return fs.readFileSync(buffer.path, "utf8") === buffer.text; }
      catch { return false; }
    };
    const relevantPaths = new Set(captured.request.buffers.map(buffer => canonical(buffer.path)));
    const inputPathSet = new Set(inputPaths.map(canonical));
    const buffers = captured.request.buffers.filter(buffer => buffer.is_dirty && !matchesDisk(buffer));
    const documents = captured.request.documents.filter(document => {
      if (!document.is_dirty) return false;
      const filename = canonical(document.path);
      if (standalonePaths.has(filename)) return true;
      return (relevantPaths.has(filename) || inputPathSet.has(filename)) && !matchesDisk(captured.texts.get(document.id)!());
    });
    const inputBuffers = documents.filter(document => inputPathSet.has(canonical(document.path)))
      .map(document => [document.id, captured.texts.get(document.id)!()]);
    return JSON.stringify([captured.request.workspace, captured.request.candidates, buffers,
      documents, captured.request.editor_fallback, [...inputPathSet].sort(), inputBuffers,
      captured.request.standalone_candidate_ids, captured.request.standalone_excluded_roots]);
  }
  function captureSignatureChanges(left: string, right: string) {
    const names = ["workspace", "candidates", "dirty-buffers", "dirty-documents", "editor-fallback", "input-paths", "dirty-inputs",
      "standalone-hints", "standalone-exclusions"];
    try {
      const before: unknown[] = JSON.parse(left);
      const after: unknown[] = JSON.parse(right);
      return names.filter((_name, index) => JSON.stringify(before[index]) !== JSON.stringify(after[index])).join(",") || "unknown";
    } catch { return "unavailable"; }
  }
  function currentOwnedProjectConfigRequest(state: State, request: AnalysisRequest) {
    const managed = managedProjectTomlStubPaths.get(state.root);
    if (!managed || managed.file !== canonical(path.join(state.root, "pyproject.toml"))) return request;
    return { ...request, managed_pyright_config_path: path.relative(state.root, managed.file).split(path.sep).join("/"),
      managed_pyright_stub_path: managed.value,
      managed_pyright_previous_stub_path_present: managed.previousPresent,
      ...(managed.previousPresent ? { managed_pyright_previous_stub_path: managed.previousValue } : {}) };
  }
  function credential(state: State, target: RemoteTarget) {
    const values: Record<string, string> = Object.create(null);
    const source = environment();
    for (const name of target.environment_names) if (typeof source[name] === "string") values[name] = source[name];
    // Keep secret-derived fingerprints private; wire revisions are random capabilities.
    const fingerprint = createHash("sha256").update(JSON.stringify(values)).digest("hex");
    const previous = state.credentials.get(key(target));
    const revision = previous?.fingerprint === fingerprint ? previous.revision : randomUUID();
    state.credentials.set(key(target), { fingerprint, revision });
    return { values, revision };
  }
  function revisions(state: State) {
    return state.targets.map(target => ({ project: target.project, schema_name: target.schema_name, revision: credential(state, target).revision }));
  }
  async function capture(state: State): Promise<Captured> {
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(state.folder, "**/*.py"), null);
    let documents = vscode.workspace.textDocuments.filter(document => {
      const filename = localPath(document);
      return filename && (inside(state.root, filename) || isGraphqlDocument(filename));
    });
    const pythonConfig = vscode.workspace.getConfiguration("python", state.folder.uri);
    const inspection = pythonConfig.inspect?.("analysis.stubPath");
    const explicitlyConfigured = inspection && [inspection.globalValue, inspection.workspaceValue, inspection.workspaceFolderValue]
      .some(value => value !== undefined);
    const configuredStubPath = explicitlyConfigured ? pythonConfig.get("analysis.stubPath", "") : "";
    const selectedStubPath = typeof configuredStubPath === "string" ? configuredStubPath.trim() : "";
    const selectedStubRoot = path.resolve(state.root, selectedStubPath || (explicitlyConfigured ? "typings" : ".graphql-desk/typings"));
    let generatedRoot = inside(state.root, selectedStubRoot) ? selectedStubRoot : null;
    if (generatedRoot && path.basename(path.dirname(generatedRoot)) === "generations") {
      generatedRoot = path.resolve(generatedRoot, "..", "..");
    }
    const isGeneratedRuntime = (filename: string) => {
      if (isReaderOutput?.(filename) || ownedAnalysisPaths.has(filename)) return true;
      if (!generatedRoot || !inside(generatedRoot, filename)) return false;
      const artifactRoot = artifactRootFor(filename, generatedRoot);
      if (artifactRoot === null || !isVerifiedArtifact(filename, artifactRoot)) return false;
      ownedAnalysisPaths.add(filename);
      return true;
    };
    // Pylance may open files from the selected immutable generation while it
    // resolves imports. Those generated documents are outputs, not source
    // inputs; including them in the editor-document inventory makes each
    // stubPath rotation look like a source edit and republishes forever.
    documents = documents.filter(document => {
      const filename = localPath(document);
      return !filename || !isGeneratedRuntime(filename);
    });
    // A search started before reader cleanup can still list a retired module.
    // Only ignore verified removals on disk. Dirty buffers below remain inputs.
    const candidates = new Set(found.filter(uri => uri.scheme === "file").map(uri => canonical(uri.fsPath))
      .filter(filename => !isGeneratedRuntime(filename) &&
        !(pendingGenerationRemovals.has(filename) && isMissing(filename))));
    const diskCandidates = new Set(candidates);
    for (const document of documents) {
      const filename = localPath(document)!;
      // VS Code can retain a clean document after its backing file was renamed or deleted.
      if (filename.endsWith(".py") && inside(state.root, filename) &&
          (document.isDirty || document.uri.scheme === "untitled") && !isGeneratedRuntime(filename)) candidates.add(filename);
    }
    const allowed = new Set([canonical(path.join(state.root, "pyproject.toml")), ...candidates]);
    const workspacePath = path.resolve(state.folder.uri.fsPath);
    for (const document of documents) {
      const filename = localPath(document)!;
      if (document.isDirty && document.uri.scheme === "file" &&
          path.basename(document.uri.fsPath).toLowerCase() === "pyproject.toml" &&
          path.basename(filename).toLowerCase() === "pyproject.toml" &&
          inside(workspacePath, path.resolve(document.uri.fsPath)) && inside(state.root, filename)) allowed.add(filename);
    }
    for (const filename of candidates) {
      if (!inside(state.root, filename)) throw new Error("Source escapes workspace");
      let parent = path.dirname(filename);
      while (true) {
        allowed.add(canonical(path.join(parent, "pyproject.toml")));
        if (parent === state.root) break;
        const next = path.dirname(parent);
        if (next === parent) throw new Error("Source escapes workspace");
        parent = next;
      }
    }
    // The first document filter admitted only non-null local paths; IDs also key texts.
    const inventory = documents.map(document => ({ id: document.uri.toString(), path: localPath(document)!, version: document.version, is_dirty: document.isDirty }));
    inventory.sort((a, b) => a.id.localeCompare(b.id));
    // Keep external SDL buffer metadata, but discover raw document projects only in their owning folder.
    const standalone_candidate_ids = inventory.filter(document =>
      isStandaloneGraphqlUri(vscode.Uri.parse(document.id)) && path.extname(document.path).toLowerCase() === ".graphql" &&
      workspaceOwner(document.path)?.uri.toString() === state.folder.uri.toString()).map(document => document.id);
    const standalone_excluded_roots = [...new Set((vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === "file")
      .map(folder => canonical(folder.uri.fsPath))
      .filter(folder => folder !== state.root && inside(state.root, folder)))].sort();
    const buffers = documents.filter(document => allowed.has(localPath(document)!)).map(document => ({ path: localPath(document)!, version: document.version, text: document.getText(), is_dirty: document.isDirty }));
    buffers.sort((a, b) => a.path.localeCompare(b.path));
    const request: CapturedRequest = { workspace: state.root, candidates: [...candidates].sort(), buffers, documents: inventory,
      standalone_candidate_ids, standalone_excluded_roots,
      editor_fallback: vscode.workspace.getConfiguration("graphqlDesk", state.folder.uri).get("project", null) };
    const managedToml = managedProjectTomlStubPaths.get(state.root);
    if (managedToml) {
      request.managed_pyright_config_path = path.relative(state.root, managedToml.file).split(path.sep).join("/");
      request.managed_pyright_stub_path = managedToml.value;
      request.managed_pyright_previous_stub_path_present = managedToml.previousPresent;
      if (managedToml.previousPresent) {
        request.managed_pyright_previous_stub_path = managedToml.previousValue;
      }
    }
    const texts = new Map(documents.map(document => {
      const filename = localPath(document)!;
      const version = document.version;
      const dirty = document.isDirty;
      let captured: CapturedBuffer | undefined;
      const read = () => {
        if (document.isClosed || document.version !== version || document.isDirty !== dirty) throw new Error("Open document changed");
        return captured ??= { path: filename, version, text: document.getText(), is_dirty: dirty };
      };
      return [document.uri.toString(), read] as const;
    }));
    return { request, texts, diskCandidates };
  }
  // Coalesce analysis work; config transactions need each captured text's reply.
  // Coalescing keys identify one reply family; the heterogeneous pending queue stores unknown.
  function enqueue<T>(state: State, action: () => T | PromiseLike<T>, kind = "analyze", ticket = epoch, configRequest = false): Promise<T | null> {
    const key = configRequest ? Symbol(kind) : kind;
    if (state.running) {
      if (!configRequest && state.pending.has("refresh") && kind !== "refresh") return Promise.resolve(null);
      const existing = !configRequest && state.pending.get(kind);
      if (existing) { existing.action = action; existing.ticket = ticket; return existing.promise as Promise<T | null>; }
      if (kind === "refresh") {
        for (const [pendingKey, pending] of state.pending) if (!pending.configRequest) {
          pending.resolve(null);
          state.pending.delete(pendingKey);
        }
      }
      let resolve!: (value: unknown) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
      state.pending.set(key, { key, action, kind, ticket, configRequest, promise, resolve, reject });
      return promise as Promise<T | null>;
    }
    state.running = true;
    return Promise.resolve().then(() => (configRequest || ticket === epoch) && trusted() && states.get(state.root) === state ? action() : null).finally(() => {
      state.running = false;
      const pending = state.pending.values().next().value;
      if (pending) {
        state.pending.delete(pending.key);
        enqueue(state, pending.action, pending.kind, pending.ticket, pending.configRequest).then(pending.resolve, pending.reject);
      }
      schedulePolling(state);
    });
  }
  function reconcileSourcePolls(state: State, filenames: Set<string>, diskCandidates = new Set<string>()) {
    state.sourceDiskCandidates = diskCandidates;
    for (const [filename, listener] of state.sourcePolls) if (!filenames.has(filename)) {
      fs.unwatchFile(filename, listener); state.sourcePolls.delete(filename);
    }
    for (const filename of filenames) if (!state.sourcePolls.has(filename)) {
      const listener: StatListener = (current, previous) => {
        if (trusted() && states.get(state.root) === state && state.sourcePolls.get(filename) === listener) {
          if (canonical(filename) !== filename) {
            fs.unwatchFile(filename, listener); state.sourcePolls.delete(filename);
            invalidate(null);
            return;
          }
          // Node reports one all-zero stat when a never-saved source starts absent.
          if (!state.sourceDiskCandidates!.has(filename) && current?.nlink === 0n && previous?.nlink === 0n) return;
          invalidate(vscode.Uri.file(filename), null, true);
        }
      };
      state.sourcePolls.set(filename, listener);
      // Stable VS Code subscriptions share native events; stat polling also sees a lost rename.
      try { fs.watchFile(filename, { persistent: false, bigint: true }, listener); }
      catch (error: unknown) { fs.unwatchFile(filename, listener); state.sourcePolls.delete(filename); throw error; }
    }
  }
  function reconcileSchemaWatches(state: State, filenames: Set<string>) {
    for (const [filename, handles] of state.watches) if (!filenames.has(filename)) {
      handles.forEach(handle => handle.dispose());
      state.watches.delete(filename);
    }
    for (const filename of filenames) if (!state.watches.has(filename)) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(filename), path.basename(filename)));
      const changedOnDisk = (resource: Uri) => invalidate(resource, null, true);
      state.watches.set(filename, [watcher, watcher.onDidChange(changedOnDisk), watcher.onDidCreate(changedOnDisk), watcher.onDidDelete(changedOnDisk)]);
    }
  }
  function check(ticket: number, token?: CancellationToken, state?: State, signal?: AbortSignal) {
    if (!trusted() || epoch !== ticket || token?.isCancellationRequested || signal?.aborted || (state && states.get(state.root) !== state)) throw new Error("Superseded analysis");
  }
  function schedulePolling(state: State) {
    clearTimeout(state.pollTimer); state.pollTimer = null;
    if (disposed || states.get(state.root) !== state || state.pollPaused || state.polling || state.running || !state.polls.size) return;
    const next = [...state.polls.values()].sort((a, b) => a.due - b.due)[0];
    // Node converts overflowing delays into 1ms; long intervals need bounded chunks.
    state.pollTimer = setTimeout(async () => {
      state.pollTimer = null;
      if (!trusted() || states.get(state.root) !== state || state.pollPaused) return;
      if (Date.now() < next.due) { schedulePolling(state); return; }
      state.polling = true;
      const abort = new AbortController(); state.pollAbort = abort;
      let attempted = false;
      try {
        if (await stateFor({ uri: state.folder.uri.toString() }) !== state) {
          if (states.get(state.root) === state) dropState(state.root);
          return;
        }
        if (abort.signal.aborted) return;
        if (state.running) return;
        attempted = true;
        await enqueue(state, () => build(state, undefined, next.target, abort), "poll");
      } catch { clearCache(state, "refresh-schema-error"); if (!abort.signal.aborted && trusted()) status("Schema unavailable"); }
      finally {
        if (attempted && state.polls.get(key(next.target)) === next) next.due = Date.now() + next.interval * 1000;
        state.pollAbort = null; state.polling = false;
        schedulePolling(state);
        if (attempted && !abort.signal.aborted && states.get(state.root) === state && trusted()) changed();
      }
    }, Math.min(2_147_483_647, Math.max(1, next.due - Date.now())));
    state.pollTimer.unref?.();
  }
  function reconcilePolling(state: State) {
    const targets = new Map(state.targets.filter(target => target.refresh_interval > 0).map(target => [key(target), target]));
    for (const identity of state.polls.keys()) if (!targets.has(identity)) state.polls.delete(identity);
    for (const [identity, target] of targets) {
      const previous = state.polls.get(identity);
      if (!previous || previous.interval !== target.refresh_interval) state.polls.set(identity,
        { target, interval: target.refresh_interval, due: Date.now() + target.refresh_interval * 1000 });
      else previous.target = target;
    }
    state.pollPaused = false;
    schedulePolling(state);
  }
  async function build(state: State, token?: CancellationToken, refreshTarget?: RemoteTarget, pollAbort?: AbortController, stage: Skip = () => {}, operationAbort?: AbortController, allowPolling = true): Promise<Cached | null> {
    const ticket = epoch;
    stage("analysis-capture-failed");
    check(ticket, token, state, pollAbort?.signal);
    const captured = await capture(state);
    check(ticket, token, state, pollAbort?.signal);
    const wanted = revisions(state);
    const revisionSignature = JSON.stringify(wanted);
    if (!refreshTarget && state.cached && captureSignature(captured, state.cached.inputPaths, state.standalonePaths) === state.cached.signature &&
        state.cached.revisionSignature === revisionSignature) {
      if (allowPolling && !state.cached.pollingPrepared) { reconcilePolling(state); state.cached.pollingPrepared = true; }
      return state.cached;
    }
    // shortcut: stale jobs finish without publishing to retain fetched schemas; refine if measured edit latency needs interruption.
    const abort = operationAbort ?? pollAbort ?? (refreshTarget ? new AbortController() : null);
    const cancellation = !operationAbort && abort ? token?.onCancellationRequested?.(() => abort.abort()) : undefined;
    const requestWorker = <O extends keyof WorkerReplies>(message: WorkerMessage<O>) => state.worker.request(message, abort ? { signal: abort.signal } : undefined);
    try {
      stage("worker-prepare-failed");
      const prepared = await requestWorker({ op: "prepare", ...captured.request, remote_revisions: wanted });
      check(ticket, token, state, abort?.signal);
      state.targets = prepared.remote_schemas;
      state.revisions = prepared.remote_revisions;
      const standalonePaths = new Set((prepared.local_documents ?? []).map(document => canonical(document.canonical_path)));
      const inputPaths = [...prepared.local_schemas, ...(prepared.local_documents ?? [])].map(input => input.path);
      const authorizedPaths = new Set(inputPaths.map(canonical));
      const documentPaths = new Map(captured.request.documents.map(item => [item.id, item.path]));
      const schema_buffers = prepared.required_buffers.map(id => {
        const document = documentPaths.get(id);
        const read = captured.texts.get(id);
        if (!document || !read || !authorizedPaths.has(canonical(document))) throw new Error("Unexpected GraphQL input buffer");
        return read();
      });
      state.standalonePaths = standalonePaths;
      const watchPaths = new Set(inputPaths);
      // Keep prior input repair watches until every invalid project config is fixed.
      if (prepared.configuration_diagnostics.length) {
        for (const filename of state.watches.keys()) watchPaths.add(filename);
      }
      reconcileSchemaWatches(state, watchPaths);
      let identity = prepared.id;
      let refreshStatus;
      if (refreshTarget) {
        const target = state.targets.find(item => key(item) === key(refreshTarget));
        if (pollAbort) {
          reconcilePolling(state);
          const scheduled = target && state.polls.get(key(target));
          if (!scheduled || scheduled.interval !== refreshTarget.refresh_interval || Date.now() < scheduled.due) {
            clearCache(state, "poll-target-changed"); return null;
          }
        }
        if (!target) throw new Error("Remote target changed");
        const credentials = credential(state, target);
        const refreshed = await requestWorker({ op: "refresh", ...captured.request, id: identity, schema_buffers,
          project: target.project, schema_name: target.schema_name, credential_revision: credentials.revision, environment: credentials.values });
        check(ticket, token, state, abort?.signal);
        identity = refreshed.id;
        state.revisions = state.revisions.filter(item => key(item) !== key(target));
        state.revisions.push({ project: target.project, schema_name: target.schema_name, revision: credentials.revision });
        state.revisions.sort((a, b) => key(a).localeCompare(key(b)));
        refreshStatus = refreshed.status;
      }
      const request = { ...captured.request, id: identity, schema_buffers, remote_revisions: state.revisions };
      stage("worker-analyze-failed");
      const bundle = await requestWorker({ op: "analyze", ...request });
      stage("analysis-freshness-check-failed");
      check(ticket, token, state, abort?.signal);
      const latest = await capture(state);
      check(ticket, token, state, abort?.signal);
      if (captureSignature(latest, inputPaths, standalonePaths) !== captureSignature(captured, inputPaths, standalonePaths)) throw new Error("Capture changed");
      configurationDiagnostics(state.folder.uri.toString(), prepared.configuration_diagnostics);
      const latestRevisions = revisions(state);
      if (state.revisions.some(active => !latestRevisions.some(current => key(current) === key(active) && current.revision === active.revision))) throw new Error("Credentials changed during analysis");
      if (refreshStatus && !pollAbort) report(refreshStatus === "ready" ? "Schema refreshed." : "Schema refresh failed; this schema is unavailable for analysis.");
      // Bind newly discovered targets before computing the credential freshness key.
      const result = { bundle, request, ticket, preferences: prepared.project_preferences, pollingPrepared: allowPolling,
        inputPaths, signature: captureSignature(captured, inputPaths, standalonePaths),
        revisionSignature: JSON.stringify(latestRevisions) };
      state.cached = result;
      const candidates = new Set(captured.request.candidates);
      const sourcePaths = new Set(bundle.request.modules.map(module => vscode.Uri.parse(module.uri))
        .filter(uri => uri.scheme === "file").map(uri => canonical(uri.fsPath))
        .filter(filename => inside(state.root, filename) && candidates.has(filename)));
      if (prepared.configuration_diagnostics.length) {
        for (const filename of state.sourcePolls.keys()) if (candidates.has(filename)) sourcePaths.add(filename);
      }
      reconcileSourcePolls(state, sourcePaths, latest.diskCandidates);
      if (allowPolling) reconcilePolling(state);
      return result;
    } finally { cancellation?.dispose(); }
  }
  async function analyze(value: Snapshot, token?: CancellationToken) {
    if (!trusted() || token?.isCancellationRequested) return null;
    const state = await stateFor(value);
    if (!state || token?.isCancellationRequested) return null;
    const uri = vscode.Uri.parse(value.uri);
    const standalone = isStandaloneGraphqlUri(uri);
    if (standalone && state.cached && !isDeclaredStandalone(uri) &&
        state.cached.request.documents.some(document => canonical(document.path) === canonical(uri.fsPath))) return null;
    const ticket = epoch;
    const finish = watchRequest(state, token);
    try {
      const result = await enqueue(state, () => build(state));
      if (token?.isCancellationRequested || !trusted() || result?.ticket !== epoch || states.get(state.root) !== state) return null;
      if (standalone && !isDeclaredStandalone(uri)) return null;
      status(result.bundle.unavailable_schemas.length ? "Schema unavailable" : null);
      return result.bundle;
    } catch {
      clearCache(state, "analysis-failed");
      if (!token?.isCancellationRequested && trusted() && epoch === ticket && states.get(state.root) === state) status("Analysis unavailable");
      return null;
    } finally { finish(); }
  }
  async function isCurrent(bundle: unknown, value: Snapshot, token?: CancellationToken) {
    if (!trusted() || token?.isCancellationRequested) return false;
    const state = await stateFor(value);
    if (!state || token?.isCancellationRequested) return false;
    const finish = watchRequest(state, token);
    try {
      const current = await enqueue(state, async () => {
        const cached = state.cached;
        if (!cached || cached.bundle !== bundle) return false;
        check(cached.ticket, undefined, state);
        const latest = await capture(state);
        check(cached.ticket, undefined, state);
        if (captureSignature(latest, cached.inputPaths, state.standalonePaths) !== cached.signature ||
            JSON.stringify(revisions(state)) !== cached.revisionSignature) { clearCache(state, "current-snapshot-stale"); return false; }
        // A concurrent publication may rotate only GraphQL Desk's owned TOML stubPath
        // after this analysis snapshot was captured. Keep the snapshot's content, but
        // ask freshness to normalize the exact currently-owned setting value.
        const reply = await state.worker.request({ op: "current", ...currentOwnedProjectConfigRequest(state, cached.request) });
        check(cached.ticket, undefined, state);
        const final = await capture(state);
        check(cached.ticket, undefined, state);
        const current = reply.current && captureSignature(final, cached.inputPaths, state.standalonePaths) === cached.signature &&
          JSON.stringify(revisions(state)) === cached.revisionSignature;
        if (!current) clearCache(state, "current-check-failed");
        return current;
      }, "current");
      return Boolean(current) && !token?.isCancellationRequested && trusted() && state.cached?.bundle === bundle;
    } catch { clearCache(state, "current-check-error"); return false; }
    finally { finish(); }
  }
  async function capturedPayload(value: Snapshot, token: CancellationToken | undefined, onSkip: Skip, operation: "artifacts" | "doctor") {
    const skip = (reason: string) => { try { onSkip(reason); } catch { /* Diagnostics must not affect analysis. */ } };
    if (!trusted()) { skip("workspace-untrusted"); return null; }
    if (token?.isCancellationRequested) { skip("request-cancelled"); return null; }
    const state = await stateFor(value, skip);
    if (!state) return null;
    if (token?.isCancellationRequested) { skip("request-cancelled"); return null; }
    if (operation === "artifacts") state.artifactsAbort?.abort();
    const abort = new AbortController();
    if (operation === "artifacts") state.artifactsAbort = abort;
    const cancellation = token?.onCancellationRequested?.(() => abort.abort());
    const finish = watchRequest(state, undefined, abort.signal);
    let failureReason = "analysis-artifacts-failed";
    try {
      return await enqueue(state, async () => {
        const cached = state.cached ?? await build(state, token, undefined, undefined, reason => { failureReason = reason; }, abort, operation !== "doctor");
        if (!cached) { skip("analysis-unavailable"); return null; }
        if (operation !== "doctor" && !cached.pollingPrepared) { reconcilePolling(state); cached.pollingPrepared = true; }
        failureReason = "artifact-preflight-failed";
        check(cached.ticket, token, state);
        const latest = await capture(state);
        check(cached.ticket, token, state);
        const signature = captureSignature(latest, cached.inputPaths, state.standalonePaths);
        if (signature !== cached.signature || JSON.stringify(revisions(state)) !== cached.revisionSignature) {
          clearCache(state, "artifacts-capture-stale");
          skip(`analysis-snapshot-stale:${captureSignatureChanges(cached.signature, signature)}`); return null;
        }
        failureReason = "worker-artifacts-failed";
        const reply = await state.worker.request({ op: operation, ...currentOwnedProjectConfigRequest(state, cached.request) }, { signal: abort.signal });
        check(cached.ticket, token, state);
        if (reply.current === false) {
          clearCache(state, "worker-artifacts-stale");
          skip("worker-artifacts-stale");
          return null;
        }
        failureReason = "artifact-freshness-check-failed";
        const final = await capture(state);
        check(cached.ticket, token, state);
        const finalSignature = captureSignature(final, cached.inputPaths, state.standalonePaths);
        if (finalSignature !== cached.signature || JSON.stringify(revisions(state)) !== cached.revisionSignature) {
          clearCache(state, "artifacts-final-capture-stale");
          skip("analysis-snapshot-stale"); return null;
        }
        if (operation === "doctor") return { ...reply, isCurrent: () => isCurrent(cached.bundle, value, token) };
        return { ...reply, python: state.python, isCurrent: () => trusted() && !token?.isCancellationRequested &&
          epoch === cached.ticket && states.get(state.root) === state && state.cached === cached };
      }, operation).finally(() => {
        finish();
        cancellation?.dispose();
        if (state.artifactsAbort === abort) state.artifactsAbort = null;
      });
    } catch {
      clearCache(state, failureReason);
      skip(failureReason);
      return null;
    }
  }
  const artifacts = (value: Snapshot, token?: CancellationToken, onSkip: Skip = () => {}) => capturedPayload(value, token, onSkip, "artifacts");
  const doctor = (value: Snapshot, token?: CancellationToken, onSkip: Skip = () => {}) => capturedPayload(value, token, onSkip, "doctor");
  async function editPyrightConfig(folder: WorkspaceFolder, text: string, action: string, managedPath = ".graphql-desk/live-typings", ownership: ConfigOwnership = {}) {
    if (!folder?.uri || folder.uri.scheme !== "file" || !trusted()) throw new Error("Trusted file workspace required");
    const state = await stateFor({ uri: folder.uri.toString() });
    if (!state || !trusted()) throw new Error("Python environment unavailable for Pyright config update");
    const request = { op: "pyright_config" as const, workspace: state.root, text, action,
      managed_path: managedPath, ownership: { topLevel: ownership.topLevel === true,
        executionEnvironmentRoots: Array.isArray(ownership.executionEnvironmentRoots) ? ownership.executionEnvironmentRoots : [],
        expected_stub_path_present: ownership.expectedStubPathPresent,
        expected_stub_path: ownership.expectedStubPath,
        restore_stub_path_present: ownership.restoreStubPathPresent,
        restore_stub_path: ownership.restoreStubPath,
        custom_stub_path: ownership.customStubPath,
        custom_stub_path_added: ownership.customStubPathAdded,
        remove_extra_paths_key: ownership.removeExtraPathsKey,
        original_stub_path_present: ownership.originalStubPathPresent,
        original_stub_path: ownership.originalStubPath,
        remove_managed_paths: ownership.removeManagedPaths,
        legacy_top_level: ownership.legacyTopLevel,
        legacy_execution_environment_roots: ownership.legacyExecutionEnvironmentRoots } };
    let reply;
    try {
      reply = await enqueue(state, async () => {
        try { return await state.worker.request(request); }
        catch (error: unknown) {
          // Quarantine can invalidate the shared worker while it reads TOML.
          if (action !== "inspect" || !trusted() || states.get(state.root) !== state ||
              vscode.workspace.getWorkspaceFolder(folder.uri) !== folder || configuredPython(folder) !== state.setting) throw error;
          return state.worker.request(request);
        }
      }, `pyright_config:${action}`, epoch, true);
    }
    catch (error: unknown) { throw new Error(`Pyright config worker action '${action}' failed: ${String(error)}`); }
    if (!trusted() || states.get(state.root) !== state || !reply || reply.ok !== true) throw new Error("Pyproject Pyright config could not be edited safely");
    return reply;
  }
  async function configFile(folder: WorkspaceFolder, action: string, payload: Record<string, unknown>) {
    if (!folder?.uri || folder.uri.scheme !== "file" || !trusted()) throw new Error("Trusted file workspace required");
    const state = await stateFor({ uri: folder.uri.toString() });
    if (!state || !trusted()) throw new Error("Python environment unavailable for safe config publication");
    const reply = await enqueue(state, async () => {
      const temporaryKey = action === "stage" && typeof payload?.temporary === "string" ? canonical(payload.temporary) : null;
      const temporary = ownedProjectConfigTemporaryPaths.get(temporaryKey!);
      const pending = temporary && pendingOwnedProjectConfigWrites.get(temporary.owner);
      const activeStage = temporary && pending && trusted() && states.get(state.root) === state &&
        ["pyrightconfig.json", "pyproject.toml"].includes(payload.file as string) &&
        temporary.owner === canonical(path.join(state.root, payload.file as string)) && pending.temporaryPath === temporaryKey &&
        pending.previousHash === payload.expected_hash && typeof payload.text === "string" &&
        pending.nextHash === createHash("sha256").update(payload.text, "utf8").digest("hex") && temporary.hash === pending.nextHash;
      if (activeStage) { clearTimeout(temporary.timer); temporary.staging = true; }
      const wire = action === "stage" && typeof payload?.temporary === "string" && path.isAbsolute(payload.temporary)
        ? { ...payload, temporary: temporaryKey } : payload;
      try { return await state.worker.request({ ...wire, op: "config_file", workspace: state.root, action }); }
      finally {
        if (activeStage && ownedProjectConfigTemporaryPaths.get(temporaryKey!) === temporary) {
          delete temporary.staging;
          armOwnedConfigTemporary(temporaryKey, temporary);
        }
      }
    },
      `config_file:${action}`, epoch, true);
    if (!trusted() || states.get(state.root) !== state || !reply || reply.ok !== true) throw new Error("Config file could not be verified safely; preserved");
    return reply;
  }
  function resetConfigWorkspace(folder: WorkspaceFolder) {
    if (!folder?.uri || folder.uri.scheme !== "file" || !trusted()) throw new Error("Trusted file workspace required");
    const root = canonical(folder.uri.fsPath);
    const owners = (vscode.workspace.workspaceFolders ?? []).filter(item => item.uri.scheme === "file" && canonical(item.uri.fsPath) === root);
    if (owners.length !== 1) throw new Error("Pyright config workspace changed; preserved");
    epoch += 1;
    clearNotices();
    dropState(root);
    interpreters.delete(root);
    for (const name of ["pyrightconfig.json", "pyproject.toml"]) {
      const key = canonical(path.join(root, name));
      finishOwnedConfigWrite(key);
      ownedProjectConfigHashes.delete(key);
    }
  }
  async function quarantine({ workspace, projects, invalidated_owners, preserve_current = false }: { workspace?: string; projects?: unknown[]; invalidated_owners?: unknown[]; preserve_current?: boolean } = {}) {
    if (!trusted() || typeof workspace !== "string" || !path.isAbsolute(workspace) ||
        !Array.isArray(projects) || !Array.isArray(invalidated_owners)) return null;
    const root = canonical(workspace);
    const state = states.get(root);
    if (!state) return null;
    const retireIdleJob = !preserve_current && !state.running;
    if (!preserve_current) {
      state.artifactsAbort?.abort();
      clearCache(state, "source-quarantine");
      // Keep the native staging receipt alive until its owned transaction finishes.
      if (state.running && ![...pendingOwnedProjectConfigWrites.keys()].some(file => path.dirname(file) === root)) state.worker.invalidate();
    }
    const ticket = epoch;
    try {
      const reply = await enqueue(state, () => state.worker.request({
        op: "quarantine", id: randomUUID(), workspace: state.root, projects, invalidated_owners,
        ...(retireIdleJob ? { retire_job: true } : {}),
      }), "quarantine", ticket);
      return ticket === epoch && trusted() && states.get(root) === state ? reply : null;
    } catch { return null; }
  }
  async function refresh() {
    if (!trusted()) { report("Trust this workspace before refreshing a schema."); return; }
    const document = vscode.window.activeTextEditor?.document;
    const state = document && await stateFor(snapshot(document));
    if (!state) { report("Open a Python file and select a Python environment, or configure an absolute GraphQL Desk Python interpreter."); return; }
    const ticket = epoch;
    stopPolling(state);
    try {
      const finish = watchRequest(state);
      const result = await enqueue(state, () => build(state)).finally(finish);
      if (!result || result.ticket !== ticket || ticket !== epoch || !trusted() || states.get(state.root) !== state) return;
      stopPolling(state);
      const choices = state.targets.map(target => ({ label: target.schema_name, description: target.project, target }));
      const choice = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, { placeHolder: "Select a remote GraphQL schema to refresh" });
      if (ticket !== epoch || !trusted() || states.get(state.root) !== state) return;
      if (!choice) { if (!choices.length) report("No remote schema is configured for this project."); return; }
      const run = (token?: CancellationToken) => enqueue(state, () => build(state, token, choice.target), "refresh", ticket);
      if (vscode.window.withProgress) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: "Refreshing GraphQL schema", cancellable: true }, (_progress, token) => run(token));
      else await run();
      changed();
    } catch { report("GraphQL Desk could not refresh this schema. Check configuration and the selected interpreter."); }
    finally { if (epoch === ticket && states.get(state.root) === state && trusted()) reconcilePolling(state); }
  }
  function clientDirectives(bundle: object, call: { identity: { module: ModuleIdentity } }) {
    for (const state of states.values()) if (state.cached?.bundle === bundle) return state.cached.preferences.find(item => item.project === call.identity.module.project)?.client_directives ?? [];
    return [];
  }
  function analysisGenerationStagingFile(filename: string) {
    const parts = path.resolve(filename).split(path.sep);
    const lower = parts.map(part => part.toLowerCase());
    const marker = lower.lastIndexOf(".graphql-desk");
    if (marker < 0 || !["typings", "live-typings"].includes(lower[marker + 1])) return false;
    if (lower[marker + 1] === "live-typings" && marker + 3 === lower.length) {
      return lower[marker + 2] === "project-config-owner.json" ||
        /^\.graphql-desk-owner-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(parts[marker + 2]);
    }
    if (lower[marker + 2] !== "generations") return false;
    const relative = parts.slice(marker + 3);
    const generationId = /^g-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (relative.length === 1 && generationId.test(relative[0].replace(/\.staging\.json$/i, "")) && /\.staging\.json$/i.test(relative[0])) return true;
    if (relative.length === 1 && /^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(?:marker|receipt)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(relative[0])) return true;
    return generationId.test(relative[0] ?? "") &&
      /^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-(?:manifest-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))?\.tmp$/i.test(path.basename(filename));
  }
  function reconcileFolderWatches() {
    const folders = new Map((vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === "file").map(folder => [folder.uri.toString(), folder]));
    for (const [uri, handles] of folderWatches) if (!folders.has(uri)) {
      handles.forEach(handle => handle.dispose());
      const root = folderWatchRoots.get(uri);
      if (root) {
        const remainingRoots = [...folders.values()].map(folder => canonical(folder.uri.fsPath));
        for (const owned of [ownedAnalysisPaths, ownedAnalysisDirectories, pendingGenerationRemovals]) {
          for (const filename of owned) {
            if (inside(root, filename) && !remainingRoots.some(remaining => inside(remaining, filename))) owned.delete(filename);
          }
        }
      }
      folderWatchRoots.delete(uri);
      folderWatches.delete(uri);
    }
    for (const [uri, folder] of folders) if (!folderWatches.has(uri)) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
      const sourceChanged = (resource: Uri) => {
        if (isStandaloneGraphqlUri(resource) && ![...states.values()].some(state => watchesInput(state, canonical(resource.fsPath)))) return;
        if (resource?.scheme === "file" && isReaderOutput?.(resource.fsPath)) return;
        if (resource?.scheme === "file" && pendingGenerationRemovals.size) {
          const filename = generationRemovalKey(resource.fsPath);
          if (pendingGenerationRemovals.delete(filename)) {
            ownedAnalysisPaths.delete(filename);
            ownedAnalysisDirectories.delete(filename);
            recentDiskInvalidations.delete(filename);
            if (isMissing(resource.fsPath)) {
              // Keep exact search hits through cleanup bursts larger than the disk event history.
              if (filename.endsWith(".py")) pendingGenerationRemovals.add(filename);
              rememberDiskFingerprint(filename, "missing", true);
              return;
            }
          }
        }
        if (resource?.scheme === "file" && analysisGenerationStagingFile(resource.fsPath)) return;
        if (resource?.scheme === "file") {
          const temporary = canonical(resource.fsPath);
          const ownedTemporary = ownedProjectConfigTemporaryPaths.get(temporary);
          if (ownedTemporary) {
            try {
              const stat = fs.lstatSync(resource.fsPath);
              if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= 1024 * 1024) {
                const bytes = fs.readFileSync(resource.fsPath);
                if (ownedTemporary.staging || createHash("sha256").update(bytes).digest("hex") === ownedTemporary.hash) return;
              }
            } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; }
            clearTimeout(ownedTemporary.timer);
            ownedProjectConfigTemporaryPaths.delete(temporary);
          }
        }
        if (resource?.scheme === "file" && path.basename(resource.fsPath).toLowerCase() === "settings.json" &&
            path.basename(path.dirname(resource.fsPath)).toLowerCase() === ".vscode") return;
        if (resource?.scheme === "file" && ["pyrightconfig.json", "pyproject.toml"].includes(path.basename(resource.fsPath).toLowerCase())) {
          const filename = canonical(resource.fsPath);
          const expected = ownedProjectConfigHashes.get(filename);
          const pending = pendingOwnedProjectConfigWrites.get(filename);
          if (expected || pending) {
            try {
              const current = createHash("sha256").update(fs.readFileSync(resource.fsPath)).digest("hex");
              if (current === expected && expected !== undefined) return;
              if (pending && (current === pending.previousHash || current === pending.nextHash)) return;
            } catch { /* A missing or unreadable config is a user-visible change. */ }
            if (pending) {
              try { fs.lstatSync(resource.fsPath); }
              catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; }
            }
            ownedProjectConfigHashes.delete(filename);
            finishOwnedConfigWrite(filename);
          }
        }
        if (resource?.scheme === "file") {
          const parts = path.resolve(resource.fsPath).split(path.sep);
          const lower = parts.map(part => part.toLowerCase());
          const marker = lower.lastIndexOf(".graphql-desk");
          const managedRoot = marker >= 0 && ["typings", "live-typings"].includes(lower[marker + 1]) &&
            (marker + 2 === parts.length || lower[marker + 2] === "generations" && marker + 3 === parts.length);
          const generation = marker >= 0 && ["typings", "live-typings"].includes(lower[marker + 1]) && lower[marker + 2] === "generations" &&
            /^g-\d+-[0-9a-f-]{36}$/i.test(parts[marker + 3] ?? "");
          const generationDirectory = generation && marker + 4 < parts.length;
          if (managedRoot || generation) {
            const filename = canonical(resource.fsPath);
            try {
              const stat = fs.lstatSync(resource.fsPath);
              if (stat.isDirectory() && !stat.isSymbolicLink() && (managedRoot || generationDirectory || marker + 4 === parts.length)) {
                ownedAnalysisDirectories.add(filename);
                recentDiskInvalidations.delete(filename);
                return;
              }
            } catch (error: unknown) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT" && ignoreOwnedDeletion(filename, ownedAnalysisDirectories)) return;
            }
            ownedAnalysisDirectories.delete(filename);
            const name = path.basename(resource.fsPath).toLowerCase();
            if (generation && (name === "complete.json" || /^\.graphql-desk-[0-9a-f-]+\.tmp$/i.test(name))) {
              try {
                if (readGenerationControl(resource.fsPath)?.owner === "graphql-desk-analysis-generation") {
                  ownedAnalysisPaths.add(filename);
                  recentDiskInvalidations.delete(filename);
                  return;
                }
              } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && ignoreOwnedDeletion(filename, ownedAnalysisPaths)) return; }
              ownedAnalysisPaths.delete(filename);
            }
          }
        }
        // Pylance inputs include our generated stubs. Their writes must not invalidate the
        // capture that produced them, or publication recursively restarts analysis. VS Code
        // configuration changes are delivered separately by onDidChangeConfiguration.
        const extension = resource?.scheme === "file" ? path.extname(resource.fsPath).toLowerCase() : "";
        const stagedArtifact = extension === ".tmp" && path.basename(resource.fsPath).startsWith(".graphql-desk-");
        const filename = extension === ".pyi" || extension === ".py" || extension === ".typed" || stagedArtifact ? canonical(resource.fsPath) : null;
        if (extension === ".pyi" || extension === ".py" || extension === ".typed" || stagedArtifact) {
          // This is exactly the predicate that gave filename its non-null value.
          const pythonConfig = vscode.workspace.getConfiguration("python", folder.uri);
          const inspection = pythonConfig.inspect?.("analysis.stubPath");
          const explicitlyConfigured = inspection && [inspection.globalValue, inspection.workspaceValue, inspection.workspaceFolderValue]
            .some(value => value !== undefined);
          const configuredPath = explicitlyConfigured ? pythonConfig.get("analysis.stubPath", "") : "";
          const selectedPath = typeof configuredPath === "string" ? configuredPath.trim() : "";
          const selectedRoot = path.resolve(canonical(folder.uri.fsPath), selectedPath || (explicitlyConfigured ? "typings" : ".graphql-desk/typings"));
          if (stagedArtifact && inside(selectedRoot, filename!) && /^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(path.basename(filename!))) return;
          let descriptor;
          let missing = false;
          try {
            descriptor = fs.openSync(resource.fsPath, "r");
            const header = Buffer.alloc(96);
            const size = fs.readSync(descriptor, header, 0, header.length, 0);
            const marker = header.subarray(0, size).toString("utf8");
            const artifactRoot = artifactRootFor(filename!, selectedRoot);
            if (marker.startsWith("# Generated by GraphQL Desk; analysis session ") ||
                artifactRoot !== null && (isVerifiedArtifact(filename!, artifactRoot) ||
                  extension === ".typed" && marker === "partial\n" && ownedAnalysisDirectories.has(canonical(artifactRoot)) ||
                  isVerifiedGenerationFile(filename!, artifactRoot))) {
              ownedAnalysisPaths.add(filename!);
              recentDiskInvalidations.delete(filename!);
              return;
            }
          } catch (error: unknown) { missing = (error as NodeJS.ErrnoException).code === "ENOENT"; /* Deleted or inaccessible user stubs remain source changes. */ }
          finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
          if (missing && filename && ignoreOwnedDeletion(filename, ownedAnalysisPaths)) return;
          if (filename) ownedAnalysisPaths.delete(filename);
        }
        invalidate(resource?.scheme === "file" ? resource : null, null, true);
      };
      const handles = [watcher, watcher.onDidChange(sourceChanged), watcher.onDidCreate(sourceChanged), watcher.onDidDelete(sourceChanged)];
      folderWatches.set(uri, handles);
      folderWatchRoots.set(uri, canonical(folder.uri.fsPath));
    }
  }
  const extensionSettingsDocument = (document: Partial<TextDocument> | null | undefined) => {
    const uri = document?.uri;
    return uri?.scheme === "file" && path.basename(uri.fsPath).toLowerCase() === "settings.json" &&
      path.basename(path.dirname(uri.fsPath)).toLowerCase() === ".vscode";
  };
  // Each named VS Code event supplies its matching document/configuration view below.
  for (const event of ["onDidOpenTextDocument", "onDidChangeTextDocument", "onDidCloseTextDocument", "onDidSaveTextDocument", "onDidChangeConfiguration", "onDidChangeWorkspaceFolders", "onDidGrantWorkspaceTrust"] as const) {
    if (vscode.workspace[event]) subscriptions.push((vscode.workspace[event] as unknown as Subscription)(change => {
      const document = change?.document ?? (["onDidOpenTextDocument", "onDidCloseTextDocument", "onDidSaveTextDocument"].includes(event) ? change as TextDocument : null);
      if (event !== "onDidChangeConfiguration" && extensionSettingsDocument(document)) return;
      const filename = event !== "onDidChangeConfiguration" && document ? localPath(document) : null;
      if (filename && analysisGenerationStagingFile(filename)) return;
      if (filename && document && isStandaloneGraphqlUri(document.uri) &&
          ![...states.values()].some(state => watchesInput(state, filename))) return;
      if (filename && document?.uri?.scheme === "file" &&
          [".py", ".pyi", ".typed"].includes(path.extname(filename).toLowerCase())) {
        // Pylance can close a clean generated document after its owned file was removed.
        if (!document.isDirty && recentDiskInvalidations.get(filename)?.ownedDeletion) {
          if (isMissing(filename)) return;
          recentDiskInvalidations.delete(filename);
        }
        const folder = (vscode.workspace.workspaceFolders ?? []).find(item => item.uri.scheme === "file" &&
          inside(canonical(item.uri.fsPath), filename));
        if (verifiedManagedArtifactDocument(folder, filename)) {
          ownedAnalysisPaths.add(filename);
          recentDiskInvalidations.delete(filename);
          if (!(event === "onDidChangeTextDocument" && document.isDirty)) return;
        }
      }
      if (document && event !== "onDidChangeConfiguration" && (!filename ||
          (!(vscode.workspace.workspaceFolders ?? []).some(folder => folder.uri.scheme === "file" &&
            inside(canonical(folder.uri.fsPath), filename)) &&
           ![...states.values()].some(state => watchesInput(state, filename))))) return;
      if (event !== "onDidChangeConfiguration" && document?.uri?.scheme === "file" &&
          ownedAnalysisPaths.has(canonical(document.uri.fsPath)) && !(event === "onDidChangeTextDocument" && document.isDirty)) return;
      if (event === "onDidChangeConfiguration" && change?.affectsConfiguration &&
          !change.affectsConfiguration("graphqlDesk") &&
          !(change.affectsConfiguration("python") && !change.affectsConfiguration("python.analysis.stubPath"))) return;
      if (event === "onDidChangeConfiguration" && change?.affectsConfiguration?.("python.analysis.stubPath") &&
          !change.affectsConfiguration("graphqlDesk")) return;
      if (event === "onDidChangeConfiguration") {
        for (const [root, state] of states) {
          const python = vscode.workspace.getConfiguration("graphqlDesk", state.folder.uri).get("pythonPath", "");
          if (python !== state.setting) { interpreters.delete(root); dropState(root); }
        }
      }
      if (event === "onDidChangeWorkspaceFolders") {
        for (const root of states.keys()) dropState(root);
        interpreters.clear();
        reconcileFolderWatches();
      }
    if (event === "onDidChangeTextDocument" && Array.isArray(change?.contentChanges) && !change.contentChanges.length) return;
      const ranges = event === "onDidChangeTextDocument" && Array.isArray(change?.contentChanges)
        ? change.contentChanges.map(item => ({ start: item.rangeOffset, end: item.rangeOffset + item.rangeLength })) : null;
      invalidate(document?.uri ?? (change?.scheme === "file" ? change as unknown as Uri : null), ranges);
    }));
  }
  reconcileFolderWatches();
  return { analyze, isCurrent, artifacts, doctor, quarantine, editPyrightConfig, configFile, resetConfigWorkspace, isTrusted: trusted, isDeclaredStandalone, snapshot, mapSnapshot, resolveUri, clientDirectives, refresh, invalidate,
    noteOwnedGenerationRemoval(removed: string) {
      if (disposed) return;
      // Hold one cleanup burst separately from the history of delivered events.
      pendingGenerationRemovals.add(generationRemovalKey(removed));
      if (pendingGenerationRemovals.size > MAX_PENDING_GENERATION_REMOVALS) {
        pendingGenerationRemovals.delete(pendingGenerationRemovals.values().next().value!);
      }
    },
    markOwnedProjectConfig(filename: string, fingerprint: string) {
      if (typeof filename !== "string" || !path.isAbsolute(filename) || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) return false;
      const key = canonical(filename);
      ownedProjectConfigHashes.set(key, fingerprint);
      finishOwnedConfigWrite(key, fingerprint);
      return true;
    },
    trackOwnedProjectConfigWrite(filename: string, fingerprint: string, { phase, previousHash, temporaryPath }: OwnedWrite = {}) {
      if (typeof filename !== "string" || !path.isAbsolute(filename)) return false;
      const key = canonical(filename);
      if (phase === "begin") {
        if (typeof previousHash !== "string" || !/^[a-f0-9]{64}$/.test(previousHash) ||
            typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) ||
            typeof temporaryPath !== "string" || !path.isAbsolute(temporaryPath) ||
            canonical(path.dirname(temporaryPath)) !== canonical(path.dirname(filename)) ||
            !/^\.graphql-desk-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(path.basename(temporaryPath))) return false;
        const current = ownedProjectConfigHashes.get(key);
        if (current !== undefined && current !== previousHash) return false;
        const temporaryKey = canonical(temporaryPath);
        const temporary = { owner: key, hash: fingerprint, timer: null };
        ownedProjectConfigTemporaryPaths.set(temporaryKey, temporary);
        pendingOwnedProjectConfigWrites.set(key, { previousHash, nextHash: fingerprint, temporaryPath: temporaryKey });
        armOwnedConfigTemporary(temporaryKey, temporary);
        return true;
      }
      if (phase === "cancel") {
        finishOwnedConfigWrite(key);
        return true;
      }
      if (phase === "commit") return this.markOwnedProjectConfig(filename, fingerprint);
      return false;
    },
    setManagedProjectStubPath(workspace: string, filename: string | null, value: string | null, previousValue: string | null = null, previousPresent = false) {
      if (typeof workspace !== "string" || !path.isAbsolute(workspace)) return false;
      const root = canonical(workspace);
      if (filename === null && value === null) { managedProjectTomlStubPaths.delete(root); return true; }
      if (typeof filename !== "string" || !path.isAbsolute(filename) || typeof value !== "string" ||
          !/^\.graphql-desk\/live-typings(?:\/generations\/g-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/.test(value) ||
          canonical(filename) !== canonical(path.join(root, "pyproject.toml")) ||
          typeof previousPresent !== "boolean" ||
          (previousPresent && (typeof previousValue !== "string" || !previousValue || previousValue.length > 4096 || previousValue.includes("\0"))) ||
          (!previousPresent && previousValue !== null)) return false;
      managedProjectTomlStubPaths.set(root, { file: canonical(filename), value, previousValue, previousPresent });
      return true;
    },
    dispose() { disposed = true; epoch += 1; for (const root of states.keys()) dropState(root); interpreters.clear(); for (const handles of folderWatches.values()) handles.forEach(handle => handle.dispose()); folderWatches.clear(); folderWatchRoots.clear(); ownedAnalysisPaths.clear(); ownedAnalysisDirectories.clear(); pendingGenerationRemovals.clear(); ownedProjectConfigHashes.clear(); pendingOwnedProjectConfigWrites.clear(); for (const temporary of ownedProjectConfigTemporaryPaths.values()) clearTimeout(temporary.timer); ownedProjectConfigTemporaryPaths.clear(); managedProjectTomlStubPaths.clear(); recentDiskInvalidations.clear(); subscriptions.forEach(item => item.dispose()); } };
}
export = { createAnalysisController, isStandaloneGraphqlUri };


