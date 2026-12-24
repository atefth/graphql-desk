import type { CancellationToken, CancellationTokenSource, ConfigurationChangeEvent, ExtensionContext, OutputChannel, TextEditor, WorkspaceFolder } from "vscode";

type VscodeHost = typeof import("vscode");
type Current = () => boolean;
type ArtifactFile = { relative_path: string; text: string };
type Span = { start: number; end: number };
type DependencyFact = { coordinate?: string; fingerprint?: string; kind?: string; name?: string; value?: unknown };
type Publisher = ReturnType<typeof createAnalysisGenerations>;
type OperationManifest = ReturnType<Publisher["current"]>[number]["manifest"]["operationManifest"];
type OperationGroup = OperationManifest[number];
type Operation = OperationGroup["operations"][number];
type Owner = Operation["owner"];
type Packages = Map<string, ArtifactFile[]>;
type OwnedArtifacts = ReturnType<typeof createOwnedAnalysisArtifacts>;
type Project = { project: string; generated_package: string; provenance: Operation[]; files: ArtifactFile[]; diagnostics: FactoryDiagnostic[] };
type ArtifactResult = { id: string; python: string; projects: Project[]; parser_overlay: ArtifactFile[]; input_fingerprint: string; saved_source_fingerprint: string; isCurrent: Current };
type Snapshot = { uri: string; version: number; text: string };
type RealController = ReturnType<typeof import("./analysisController").createAnalysisController>;
// The worker validates these replies before the controller exposes their fields.
type Controller = Omit<RealController, "artifacts" | "quarantine" | "doctor"> & {
  artifacts(snapshot: Snapshot, token: CancellationToken | undefined, skip: (reason: string) => void): Promise<ArtifactResult | null>;
  quarantine(request: { workspace: string; projects: Omit<Project, "diagnostics">[]; invalidated_owners: Owner[]; preserve_current: boolean }): Promise<{ ok: boolean; projects: { project: string; files: ArtifactFile[] }[] } | null>;
  doctor(snapshot: { uri: string }): Promise<{ id: string; report: unknown; isCurrent(): Promise<boolean> } | null>;
};
type ConfigDiagnostic = { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } }; message: string; code: string };
type FactoryDiagnostic = { module: { uri: string }; range: { utf16: Span }; message: string; code: string };
type ManagedRoot = (Awaited<ReturnType<typeof createManagedStubPath>> | NonNullable<Awaited<ReturnType<typeof createManagedProjectConfig>>>) & {
  projectConfig?: boolean; configurationFile?: string | null;
  validateGeneratedPackages?(names: string[]): PromiseLike<void> | void;
  ownershipStatus?(): unknown;
};
type Roots = Map<string, Promise<ManagedRoot>>;
type RootOptions = { roots: Roots; folders: readonly WorkspaceFolder[] | (() => readonly WorkspaceFolder[]); create(folder: WorkspaceFolder): Promise<ManagedRoot>;
  retire(root: string, managed: ManagedRoot, reroute?: boolean): Promise<void>; routeCurrent?(folder: WorkspaceFolder, current: ManagedRoot): Promise<boolean>; abandon?(managed: ManagedRoot): void };
type Route = { file: string | null; isCurrent(): boolean; workspaceSettingsCurrent(): boolean };
type Publication = { managedRoot: string; selectedSetting: string; operationManifest: OperationManifest; projects: Omit<Project, "diagnostics">[]; parserOverlay: ArtifactFile[];
  inputFingerprint: string; savedSourceFingerprint: string | undefined; analysisId: unknown; typingFingerprint?: string; inPlace?: { managed: ManagedRoot; groups: Packages } | null };
type QuarantineContext = { previousByFolder: Map<string, Publication>; refined: Set<string> };
type QuarantineResult = { folderRoot: string; previous: Publication };
type Lifecycle = { dispose(): Promise<void> };

import path = require("node:path");
import { createManagedFeedback } from "./managedFeedback";
import fs = require("node:fs");
const { createHash }: typeof import("node:crypto") = require("node:crypto");
const { fileURLToPath }: typeof import("node:url") = require("node:url");
const { TextDocument }: typeof import("vscode-languageserver-textdocument") = require("vscode-languageserver-textdocument");
require("./minimatchCompatibility");
const { createAnalysisController, isStandaloneGraphqlUri }: typeof import("./analysisController") = require("./analysisController");
const { registerLanguageFeatures }: typeof import("./languageFeatures") = require("./languageFeatures");
const { createRenameLanguageClient }: typeof import("./renameLanguageClient") = require("./renameLanguageClient");
const { registerHighlighting }: typeof import("./highlighting") = require("./highlighting");
const { createManagedStubPath }: typeof import("./managedStubPath") = require("./managedStubPath");
const { analysisPackageAbsent, createOwnedAnalysisArtifacts }: typeof import("./ownedAnalysisArtifacts") = require("./ownedAnalysisArtifacts");
const { createAnalysisGenerations }: typeof import("./analysisGenerations") = require("./analysisGenerations");
const { collectEditorDoctor }: typeof import("./doctor") = require("./doctor");
const { createManagedProjectConfig, inspectProjectConfigRoute, acknowledgePendingConfigWrite }: typeof import("./projectPyrightConfig") = require("./projectPyrightConfig");

function operationDependencyImpact(previous: OperationManifest | null | undefined, current: OperationManifest | null | undefined) {
  if (!Array.isArray(previous) || !Array.isArray(current)) return null;
  if ([...previous, ...current].some(group => !group || !Array.isArray(group.operations))) return null;
  const location = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    let filename = value;
    try { if (value.startsWith("file:")) filename = fileURLToPath(value); }
    catch { return value; }
    if (!path.isAbsolute(filename)) return value;
    try { filename = fs.realpathSync.native(filename); } catch { filename = path.resolve(filename); }
    return process.platform === "win32" ? filename.toLowerCase() : filename;
  };
  const canonicalPaths = (value: unknown): unknown => Array.isArray(value) ? value.map(canonicalPaths)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, item]) =>
      [name, name === "uri" || name === "project" ? location(item) : canonicalPaths(item)])) : value;
  const same = (left: unknown, right: unknown) => JSON.stringify(canonicalPaths(left)) === JSON.stringify(canonicalPaths(right));
  const sameSchemaIdentity = (left: unknown, right: unknown) => left === null || right === null ? left === right
    : Array.isArray(left) && Array.isArray(right) && left.length === 2 && right.length === 2
      ? location(left[0]) === location(right[0]) && left[1] === right[1] : same(left, right);
  const key = (item: Operation) => {
    const module = item?.owner?.module;
    return module && typeof item.binding === "string"
      ? JSON.stringify([location(module.project), module.module, location(module.uri), item.binding, item.selector, item.operation_name, item.operation_kind])
      : null;
  };
  const flatten = (manifest: OperationManifest) => manifest.flatMap(group => group.operations);
  const before = flatten(previous);
  const after = flatten(current);
  const previousKeyCounts = new Map<string, number>();
  for (const item of before) {
    const identity = key(item);
    if (!identity) return null;
    previousKeyCounts.set(identity, (previousKeyCounts.get(identity) ?? 0) + 1);
  }
  const byKey = new Map<string, Operation[]>();
  for (const item of after) {
    const identity = key(item);
    if (!identity) return null;
    const matches = byKey.get(identity) ?? [];
    matches.push(item);
    byKey.set(identity, matches);
  }
  const impacted: Owner[] = [];
  const impactedKeys = new Set();
  const markImpacted = (owner: Owner) => {
    const encoded = JSON.stringify(owner);
    if (!impactedKeys.has(encoded)) {
      impactedKeys.add(encoded);
      impacted.push(owner);
    }
  };
  const factsChanged = (left: Operation, right: Operation, name: "schema_dependencies" | "config_dependencies") => {
    const a = left[name];
    const b = right[name];
    if (!Array.isArray(a) || !Array.isArray(b)) return null;
    const encode = (value: unknown) => JSON.stringify(canonicalPaths(value));
    const leftMap = new Map(a.map((item: DependencyFact) => [name === "schema_dependencies" ? item.coordinate : `${item.kind}\0${item.name}`, name === "schema_dependencies" ? item.fingerprint : item.value]));
    const rightMap = new Map(b.map((item: DependencyFact) => [name === "schema_dependencies" ? item.coordinate : `${item.kind}\0${item.name}`, name === "schema_dependencies" ? item.fingerprint : item.value]));
    if (leftMap.size !== a.length || rightMap.size !== b.length) return null;
    const keys = new Set([...leftMap.keys(), ...rightMap.keys()]);
    return [...keys].some(item => encode(leftMap.get(item)) !== encode(rightMap.get(item)));
  };
  for (const old of before) {
    const identity = key(old);
    if (!identity) return null;
    if (previousKeyCounts.get(identity) !== 1) {
      markImpacted(old.owner);
      continue;
    }
    const matches = byKey.get(identity) ?? [];
    const next = matches.length === 1 ? matches[0] : null;
    if (!next) {
      markImpacted(old.owner);
      continue;
    }
    byKey.delete(identity);
    if (old.status !== "precise" || next.status !== "precise" ||
        !old.source_dependencies_known || !next.source_dependencies_known ||
        old.mapping_dependencies === "unknown" || next.mapping_dependencies === "unknown" ||
        old.schema_dependencies === "unknown" || next.schema_dependencies === "unknown" ||
        old.config_dependencies === "unknown" || next.config_dependencies === "unknown" ||
        !Array.isArray(old.schema_identity) || old.schema_identity.length !== 2 ||
        !Array.isArray(next.schema_identity) || next.schema_identity.length !== 2) {
      markImpacted(old.owner);
      continue;
    }
    const schemaChanged = factsChanged(old, next, "schema_dependencies");
    const configChanged = factsChanged(old, next, "config_dependencies");
    if (schemaChanged === null || configChanged === null ||
        schemaChanged || configChanged ||
        !same(old.mapping_dependencies, next.mapping_dependencies) ||
        !same(old.owner, next.owner) || !same(old.canonical_owner, next.canonical_owner) ||
        !same(old.definition_owners, next.definition_owners) || !same(old.direct_fragments, next.direct_fragments) ||
        !same(old.dependencies, next.dependencies) || !same(old.source_exports, next.source_exports) ||
        old.selector_known !== next.selector_known ||
        !sameSchemaIdentity(old.schema_identity, next.schema_identity)) markImpacted(old.owner);
  }
  return impacted;
}

function planQuarantine(projects: Publication["projects"], manifest: OperationManifest, affected: readonly Pick<Operation, "owner">[]) {
  const operations = manifest.flatMap(group => group.operations);
  // Match quarantine.py's source identity, independent of UTF-16 offsets and key order.
  const sourceKey = ({ module, codepoint }: Owner) =>
    JSON.stringify([module.project, module.module, module.uri, module.version, codepoint.start, codepoint.end]);
  const selected = new Set(affected.map(item => sourceKey(item.owner)));
  const canonicalKey = (operation: Operation) =>
    JSON.stringify([operation.owner.module.project, sourceKey(operation.canonical_owner ?? operation.owner)]);
  const canonical = new Set(operations.filter(item => selected.has(sourceKey(item.owner))).map(canonicalKey));
  const owners = operations.filter(item => canonical.has(canonicalKey(item)));
  const byProject = new Map<string, Operation[]>();
  for (const owner of owners) {
    const project = owner.owner.module.project;
    const provenance = byProject.get(project) ?? [];
    provenance.push(owner);
    byProject.set(project, provenance);
  }
  return { owners, projects: projects.flatMap(project => {
    const provenance = byProject.get(project.project);
    if (!provenance) return [];
    const paths = new Set(provenance.filter(item => item.status === "precise").flatMap(item =>
      [item.declaration_path, ...item.source_exports.map(entry => entry.relative_path)]));
    return [{ project: project.project, generated_package: project.generated_package, provenance,
      files: project.files.filter(file => file.relative_path.endsWith(".pyi") && paths.has(file.relative_path)) }];
  }) };
}

const stripArtifactHeader = (text: string) =>
  text.replace(/^# Generated by GraphQL Desk; analysis artifact [a-f0-9]{64}\n/, "");

function readPublishedArtifacts(files: ReadonlyMap<string, { bytes: Buffer }>): ArtifactFile[] {
  return [...files].map(([relative_path, record]) => ({ relative_path, text: stripArtifactHeader(record.bytes.toString("utf8")) }));
}

function typingFingerprint(groups: Packages) {
  const files = [...groups].flatMap(([packageName, artifacts]) =>
    artifacts.filter(file => file.relative_path.endsWith(".pyi") || file.relative_path.endsWith(".typed"))
      .map(file => [packageName, file.relative_path,
        stripArtifactHeader(file.text)]))
    .sort(([a, aPath], [b, bPath]) => a.localeCompare(b) || aPath.localeCompare(bPath));
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

const rootReconfigurationQueues = new WeakMap<Roots, Promise<void>>();
const stubPathChangeQueues = new WeakMap<Roots, Promise<unknown>>();
function serializeStubPathChange<T>(roots: Roots, operation: () => T | PromiseLike<T>) {
  const previous = stubPathChangeQueues.get(roots) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  stubPathChangeQueues.set(roots, next.catch(() => {}));
  return next;
}
function dispatchConfigurationChange(roots: Roots, event: ConfigurationChangeEvent, stubPathChanged: () => Promise<boolean>, projectChanged: () => unknown) {
  return serializeStubPathChange(roots, async () => {
    await waitForRootReconfigurations(roots);
    let changed = false;
    for (const promise of roots.values()) {
      try {
        const managed = await promise;
        let pending;
        do {
          pending = managed.waitForGenerationSelection?.();
          await pending;
        } while (managed.waitForGenerationSelection?.() !== pending);
        if (managed.routingSettingsCurrent?.() === false) { changed = true; break; }
      } catch { changed = true; break; }
    }
    const refreshed = (changed || event.affectsConfiguration("python.analysis.stubPath")) && await stubPathChanged() === true;
    if (!refreshed && event.affectsConfiguration("graphqlDesk")) projectChanged();
  });
}
function reconfigureWorkspaceRoots(options: RootOptions) {
  const previous = rootReconfigurationQueues.get(options.roots) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => reconfigureWorkspaceRootsNow({
    ...options, folders: typeof options.folders === "function" ? options.folders() : options.folders,
  }));
  rootReconfigurationQueues.set(options.roots, next);
  return next;
}
async function waitForRootReconfigurations(roots: Roots) {
  let pending;
  do {
    pending = rootReconfigurationQueues.get(roots);
    await (pending ?? Promise.resolve()).catch(() => {});
  } while (rootReconfigurationQueues.get(roots) !== pending);
}

async function acquireManagedRoot(roots: Roots, folder: WorkspaceFolder, folderRoot: string, generatedPackages: string[], create: RootOptions["create"]) {
  await waitForRootReconfigurations(roots);
  let promise = roots.get(folderRoot);
  if (!promise) {
    promise = create(folder);
    roots.set(folderRoot, promise);
    promise.catch(() => { if (roots.get(folderRoot) === promise) roots.delete(folderRoot); });
  }
  return promise.then(async managed => {
    await managed.validateGeneratedPackages?.(generatedPackages);
    return managed;
  });
}

async function drainPublications(publications: Set<Promise<unknown>>, cancel: () => void) {
  await Promise.allSettled([...publications]);
  cancel();
}

function trackPublication<T>(publications: Set<Promise<unknown>>, promise: Promise<T>) {
  publications.add(promise);
  void promise.then(() => publications.delete(promise), () => publications.delete(promise));
  return promise;
}

function analysisRequestIsCurrent(ticket: number, generation: number, disposed: boolean, result: { isCurrent: Current }) {
  return !disposed && ticket === generation && result.isCurrent();
}

async function reconfigureWorkspaceRootsNow({ roots, folders, create, retire, routeCurrent = async () => true, abandon = () => {} }: Omit<RootOptions, "folders"> & { folders: readonly WorkspaceFolder[] }) {
  const errors = [];
  for (const [folderRoot, promise] of [...roots]) {
    let current;
    try { current = await promise; }
    catch (error) { if (roots.get(folderRoot) === promise) roots.delete(folderRoot); errors.push(error); continue; }
    const stillOwnsSetting = await current.checkSettingOwnership();
    const folder = folders.find(item => path.resolve(item.uri.fsPath) === folderRoot);
    if (!folder) {
      if (roots.get(folderRoot) === promise) roots.delete(folderRoot);
      try { await retire(folderRoot, current); } catch (error) { errors.push(error); }
      continue;
    }
    let sameRoute;
    try { sameRoute = await routeCurrent(folder, current); }
    catch (error) { errors.push(error); continue; }
    const sameSettings = current.routingSettingsCurrent?.() !== false;
    if (sameRoute && sameSettings && (stillOwnsSetting || current.ownsSetting === false)) continue;
    if ((!sameRoute || !sameSettings) && typeof current.releaseForRouting === "function") {
      if (roots.get(folderRoot) === promise) roots.delete(folderRoot);
      try {
        await retire(folderRoot, current, true);
        const next = create(folder);
        roots.set(folderRoot, next);
        try { await next; } catch (error) { if (roots.get(folderRoot) === next) roots.delete(folderRoot); throw error; }
      } catch (error) { errors.push(error); }
      continue;
    }
    let next;
    try { next = await create(folder); }
    catch (error) {
      if (roots.get(folderRoot) === promise) roots.delete(folderRoot);
      try { await retire(folderRoot, current); } catch (cleanupError) { errors.push(cleanupError); }
      errors.push(error);
      continue;
    }
    if (next.root === current.root) {
      const replacement = Promise.resolve(next);
      if (roots.get(folderRoot) === promise) {
        roots.set(folderRoot, replacement);
        abandon(current);
      } else next.cleanup();
      continue;
    }
    const replacement = Promise.resolve(next);
    if (roots.get(folderRoot) === promise) roots.set(folderRoot, replacement);
    try { await retire(folderRoot, current); }
    catch (error) {
      if (roots.get(folderRoot) === replacement) roots.delete(folderRoot);
      next.cleanup();
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "One or more workspace stub roots could not be reconfigured");
}

async function artifactsWithRetry(controller: Pick<Controller, "artifacts">, snapshot: Snapshot, token: CancellationToken | undefined, onFailure: (reason: string) => void, canRetry: Current) {
  let failureReason: string | undefined;
  const captureFailure = (reason: string) => { failureReason = reason; onFailure(reason); };
  const result = await controller.artifacts(snapshot, token, captureFailure);
  if (result || !canRetry() || !["worker-artifacts-failed", "worker-artifacts-stale"].includes(failureReason!)) return result;
  return controller.artifacts(snapshot, token, captureFailure);
}

async function verifyDoctorPublication(managed: ManagedRoot | null | undefined, publisher: Publisher | undefined, publication: Publication | undefined, folderRoot: string, isCurrent: Current, observe: (current: Current) => void = () => {}) {
  const unavailable = { ownership: false, current: false };
  // On-disk manifests alone cannot establish this session's native ownership.
  if (!managed || !publication || typeof publisher?.verification !== "function" ||
      typeof managed.checkSettingOwnership !== "function" || !isCurrent()) return unavailable;
  let result = unavailable;
  let verifiedCurrent = () => false;
  const owned = await managed.checkSettingOwnership(() => {
    if (!isCurrent()) return false;
    const setting = managed.selectedSetting;
    const verified = publisher.verification(managed);
    if (!verified || typeof setting !== "string" ||
        path.resolve(verified.directory) !== path.resolve(folderRoot, setting)) return false;
    result = { ownership: true, current: verified.manifest.inputFingerprint === publication.inputFingerprint &&
      typeof verified.analysisId === "string" && verified.analysisId === publication.analysisId };
    verifiedCurrent = () => {
      try { return isCurrent() && managed.selectedSetting === setting && managed.stillOwnsSetting(); }
      catch { return false; }
    };
    return verifiedCurrent();
  });
  if (owned !== true || !verifiedCurrent()) return unavailable;
  observe(verifiedCurrent);
  return result;
}

async function verifyInPlaceDoctorPublication(managed: ManagedRoot, publication: Publication | undefined, outputs: Map<string, OwnedArtifacts>, folderRoot: string, inspectRoute: () => Promise<Route>, isCurrent: Current, observe: (current: Current) => void = () => {}) {
  const unavailable = { ownership: false, current: false };
  const proof = publication?.inPlace;
  const current = () => isCurrent() && publication!.inPlace === proof && managed.customSettingCurrent();
  if (!proof || proof.managed !== managed || !current()) return unavailable;
  const route = await inspectRoute();
  if (!route.workspaceSettingsCurrent() || !current()) return unavailable;
  const prefix = `${folderRoot}\0${managed.root}\0`;
  for (const [name, files] of proof.groups) {
    const handle = outputs.get(prefix + name);
    if (handle ? !handle.verifyExact(files) : files.length > 0 || !analysisPackageAbsent(managed.root, name)) {
      return unavailable;
    }
  }
  for (const [key, handle] of outputs) {
    if (key.startsWith(prefix) && !proof.groups.has(key.slice(prefix.length)) && !handle.verifyExact([])) return unavailable;
  }
  const verified = () => current() && route.workspaceSettingsCurrent();
  if (!verified()) return unavailable;
  observe(verified);
  return { ownership: true, current: true };
}

function presentDoctorReport(vscode: VscodeHost, report: Awaited<ReturnType<typeof collectEditorDoctor>>, folder: WorkspaceFolder | undefined, isCurrent: Current, output: OutputChannel) {
  if (vscode.workspace.isTrusted !== true || !vscode.workspace.workspaceFolders?.includes(folder!) || !isCurrent()) {
    return { checks: [{ name: "live-bridge", status: "unavailable", message: "Editor state changed; run Doctor again.", project: null }],
      runtime: null, versions: { vscode: null, graphql_desk: null, python: null, pylance: null }, exitCode: 1 };
  }
  output.appendLine("GraphQL Desk Doctor (work in progress)");
  for (const item of report.checks) output.appendLine(`${item.name}: ${item.status}; ${item.message}`);
  if (report.runtime) output.appendLine(`Python ${report.runtime.python_version}: ${report.runtime.executable}`);
  output.show(true);
  return report;
}

type RestartRoute = Pick<ManagedRoot, "routingSettingsCurrent">;

function createPylanceRestartBatch(
  workspace: Pick<VscodeHost["workspace"], "getWorkspaceFolder">,
  roots: ReadonlyMap<string, Promise<RestartRoute>>,
  trusted: Current,
  restart: () => void,
) {
  const pending = new Map<WorkspaceFolder, Current>();
  let timer: NodeJS.Timeout | undefined;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
  }
  return {
    async schedule(folder: WorkspaceFolder, managed: RestartRoute) {
      const folderRoot = path.resolve(folder.uri.fsPath);
      const entry = roots.get(folderRoot);
      if (!entry || await entry.catch(() => undefined) !== managed ||
          roots.get(folderRoot) !== entry || !trusted()) return;
      pending.set(folder, () =>
        roots.get(folderRoot) === entry && managed.routingSettingsCurrent());
      clearTimeout(timer);
      // This command returns before Pylance finishes restarting, so batch writes.
      timer = setTimeout(() => {
        const current = trusted() && [...pending].some(([requested, routeCurrent]) =>
          workspace.getWorkspaceFolder(requested.uri) === requested && routeCurrent());
        cancel();
        if (current) restart();
      }, 250);
    },
    cancel,
  };
}

let active: Lifecycle | undefined;
function activate(context: ExtensionContext) {
  const vscode: VscodeHost = require("vscode");
  let language: ReturnType<typeof registerLanguageFeatures>;
  let highlighting: ReturnType<typeof registerHighlighting>;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  let disposing = false;
  let disposePromise: Promise<void> | undefined;
  let generation = 0;
  let refreshCancellation: CancellationTokenSource | undefined;
  let lastSkipReason: string | undefined;
  const publications = new Set<Promise<unknown>>();
  const outputs = new Map<string, OwnedArtifacts>();
  const generations = new Map<string, Publisher>();
  const roots: Roots = new Map();
  const supersededRoots: ManagedRoot[] = [];
  const latestArtifacts = new Map<string, Publication>();
  const factoryDiagnosticCollection = vscode.languages.createDiagnosticCollection("graphql-desk-factory");
  const factoryDiagnosticsByWorkspace = new Map<string, Map<string, import("vscode").Diagnostic[]>>();
  const invalidatedDiagnostics = vscode.languages.createDiagnosticCollection("graphql-desk-typing");
  const invalidatedDiagnosticUris = new Map<string, Set<string>>();
  const configDiagnosticCollection = vscode.languages.createDiagnosticCollection("graphql-desk-config");
  const configDiagnosticsByWorkspace = new Map<string, Map<string, import("vscode").Diagnostic[]>>();
  function updateConfigDiagnostics(workspace: string, items: ConfigDiagnostic[]) {
    const previous = configDiagnosticsByWorkspace.get(workspace) ?? new Map();
    const current = new Map<string, import("vscode").Diagnostic[]>();
    for (const item of items) {
      const diagnostics = current.get(item.uri) ?? [];
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(new vscode.Position(item.range.start.line, item.range.start.character),
          new vscode.Position(item.range.end.line, item.range.end.character)),
        item.message, vscode.DiagnosticSeverity.Error);
      diagnostic.source = "GraphQL Desk";
      diagnostic.code = item.code;
      diagnostics.push(diagnostic);
      current.set(item.uri, diagnostics);
    }
    configDiagnosticsByWorkspace.set(workspace, current);
    for (const uri of new Set([...previous.keys(), ...current.keys()])) {
      const merged = [...configDiagnosticsByWorkspace.values()].flatMap(byUri => byUri.get(uri) ?? []);
      if (merged.length) configDiagnosticCollection.set(vscode.Uri.parse(uri), merged);
      else configDiagnosticCollection.delete(vscode.Uri.parse(uri));
    }
  }
  function updateFactoryDiagnostics(folderRoot: string, items: FactoryDiagnostic[]) {
    const previous = factoryDiagnosticsByWorkspace.get(folderRoot) ?? new Map();
    const current = new Map<string, import("vscode").Diagnostic[]>();
    const sourceCache = new Map<string, string | null>();
    for (const item of items) {
      const uri = controller.resolveUri(item.module.uri);
      const range = item.range.utf16;
      const key = uri.toString();
      let text = sourceCache.get(key);
      const document = vscode.workspace.textDocuments.find(value => value.uri.toString() === key);
      if (text === undefined) {
        if (document) text = document.getText();
        else if (uri.scheme === "file") {
          try { text = fs.readFileSync(uri.fsPath, "utf8").replace(/^\uFEFF/, ""); }
          catch { text = null; }
        } else text = null;
        sourceCache.set(key, text);
      }
      if (typeof text !== "string") continue;
      const textDocument = document ?? TextDocument.create(key, "python", 0, text);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(textDocument.positionAt(range.start) as import("vscode").Position, textDocument.positionAt(range.end) as import("vscode").Position),
        item.message, item.code === "factory-precision" || item.code === "source-not-static"
          ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
      diagnostic.source = "GraphQL Desk";
      diagnostic.code = item.code;
      const diagnostics = current.get(key) ?? [];
      if (!diagnostics.some(value => value.code === diagnostic.code && value.message === diagnostic.message &&
        value.range.isEqual(diagnostic.range))) diagnostics.push(diagnostic);
      current.set(key, diagnostics);
    }
    factoryDiagnosticsByWorkspace.set(folderRoot, current);
    for (const key of new Set([...previous.keys(), ...current.keys()])) {
      const merged = [...factoryDiagnosticsByWorkspace.values()].flatMap(byUri => byUri.get(key) ?? []);
      const uri = vscode.Uri.parse(key);
      if (merged.length) factoryDiagnosticCollection.set(uri, merged);
      else factoryDiagnosticCollection.delete(uri);
    }
    if (!current.size) factoryDiagnosticsByWorkspace.delete(folderRoot);
  }
  function clearFactoryDiagnostics(folderRoot: string) { updateFactoryDiagnostics(folderRoot, []); }
  function clearAllFactoryDiagnostics() {
    for (const folderRoot of factoryDiagnosticsByWorkspace.keys()) clearFactoryDiagnostics(folderRoot);
  }
  const output = vscode.window.createOutputChannel("GraphQL Desk");
  // Choose one owner for this window. Switching owners requires a reload so the
  // previous route can drain without handing an active folder to another reader.
  const feedback = vscode.workspace.getConfiguration("graphqlDesk").get<boolean>("managedPyright", true) !== false
    ? createManagedFeedback(vscode, message => output.appendLine(message), file => controller.noteOwnedGenerationRemoval(file),
      { state: context.workspaceState, machine: vscode.env.remoteName ? "" : vscode.env.machineId }) : undefined;
  const unavailableReaders = new Set<string>();
  function clearReaderFailure(root: string) {
    if (unavailableReaders.delete(root) && !unavailableReaders.size &&
        status.text === "GraphQL Desk: managed Pyright unavailable") status.hide();
  }
  const pylanceRestarts = createPylanceRestartBatch(vscode.workspace, roots,
    () => !disposing && !disposed && controller.isTrusted(), () => {
    void (vscode.commands.executeCommand("python.analysis.restartLanguageServer") as Promise<unknown>)
      .catch((error: unknown) => output.appendLine(`Pylance restart failed: ${String(error)}`));
  });
  function traceSkip(reason: string) {
    if (reason === lastSkipReason) return;
    lastSkipReason = reason;
    output.appendLine(`Live typing skipped: ${reason}`);
  }
  function createManagedRoot(folder: WorkspaceFolder) {
    if (disposing || disposed || !controller.isTrusted() || !(vscode.workspace.workspaceFolders ?? []).includes(folder) ||
        vscode.workspace.getWorkspaceFolder(folder.uri) !== folder) {
      return Promise.reject(new Error("Trusted current workspace folder required"));
    }
    let acquired = false;
    return createManagedProjectConfig(vscode, folder, context.workspaceState,
      (target, text, action, managedPath, ownership) => controller.editPyrightConfig(target, text, action, managedPath, ownership), {
        // Shutdown drains existing publications before revoking their ownership.
        ownerCurrent: () => (acquired || !disposing) && !disposed && controller.isTrusted() &&
          (vscode.workspace.workspaceFolders ?? []).includes(folder) && vscode.workspace.getWorkspaceFolder(folder.uri) === folder,
        configFile: (target, action, payload) => controller.configFile(target, action, payload),
        onOwnedWrite: (filename, fingerprint, operation) => operation
          ? controller.trackOwnedProjectConfigWrite(filename, fingerprint!, operation)
          : controller.markOwnedProjectConfig(filename, fingerprint!),
        onOwnership: (filename, value, previousValue, previousPresent) =>
          controller.setManagedProjectStubPath(folder.uri.fsPath, filename, value, previousValue, previousPresent),
      }).then(project => {
        if (project) {
          acquired = true;
          return project;
        }
        if (disposing || disposed) throw new Error("GraphQL Desk is deactivating");
        return createManagedStubPath(vscode, folder, context.workspaceState);
      }).catch(error => {
        output.appendLine(`Managed stub root unavailable: ${String(error)}`);
        throw error;
      });
  }
  async function managedRoot(folder: WorkspaceFolder, folderRoot: string, generatedPackages: string[] = []) {
    await reconfigureRoots();
    return acquireManagedRoot(roots, folder, folderRoot, generatedPackages, createManagedRoot);
  }
  async function retireRoot(folderRoot: string, managed: ManagedRoot, reroute = false) {
    const ticket = generation;
    latestArtifacts.delete(folderRoot);
    const prefix = `${folderRoot}\0${managed.root}\0`;
    for (const [key, handle] of outputs) if (key.startsWith(prefix)) {
      await handle.cleanup();
      outputs.delete(key);
    }
    if (reroute) await managed.releaseForRouting(() => !disposing && !disposed && ticket === generation &&
      (vscode.workspace.workspaceFolders ?? []).some(folder => path.resolve(folder.uri.fsPath) === folderRoot));
    else await managed.release?.();
    managed.cleanup();
  }
  async function reconfigureRoots() {
    await reconfigureWorkspaceRoots({ roots, folders: () => vscode.workspace.workspaceFolders ?? [],
      create: createManagedRoot, retire: retireRoot,
      routeCurrent: async (folder, current) => {
        const route = await inspectProjectConfigRoute(vscode, folder,
          (target, text, action, managedPath, ownership) => controller.editPyrightConfig(target, text, action, managedPath, ownership));
        if (!route.isCurrent()) throw new Error("Pyright routing inputs changed during inspection; preserved");
        return route.file === (current.configurationFile ?? null);
      },
      abandon: managed => supersededRoots.push(managed) });
  }
  async function managedStubPathsAreCurrent() {
    if (!roots.size) return false;
    for (const [folderRoot, promise] of roots) {
      const folder = (vscode.workspace.workspaceFolders ?? []).find(item => path.resolve(item.uri.fsPath) === folderRoot);
      if (!folder) return false;
      try {
        const managed = await promise;
        const settingCurrent = managed.ownsSetting
          ? await managed.checkSettingOwnership()
          : managed.customSettingCurrent();
        if (!settingCurrent || managed.routingSettingsCurrent?.() === false) {
          output.appendLine(`GraphQL Desk trace: ownership details ${JSON.stringify(managed.ownershipStatus?.() ?? { managerCurrent: false })}`);
          return false;
        }
      } catch { return false; }
    }
    return true;
  }
  function clearInvalidatedDiagnostics(folderRoot: string) {
    for (const uri of invalidatedDiagnosticUris.get(folderRoot) ?? []) invalidatedDiagnostics.delete(vscode.Uri.parse(uri));
    invalidatedDiagnosticUris.delete(folderRoot);
  }
  function setInvalidatedDiagnostics(folderRoot: string, operations: Operation[]) {
    const byUri = new Map<string, import("vscode").Diagnostic[]>();
    for (const operation of operations) {
      const uri = controller.resolveUri(operation.owner.module.uri);
      const document = vscode.workspace.textDocuments.find(item => item.uri.toString() === uri.toString());
      const position = document?.positionAt(operation.owner.utf16.start) ?? new vscode.Position(0, 0);
      const diagnostic = new vscode.Diagnostic(new vscode.Range(position, position),
        `GraphQL Desk has suspended typing for ${operation.binding ?? operation.operation_name ?? "this GraphQL document"} until analysis succeeds.`,
        vscode.DiagnosticSeverity.Error);
      diagnostic.source = "GraphQL Desk";
      diagnostic.code = "typing-suspended";
      const key = uri.toString();
      byUri.set(key, [...(byUri.get(key) ?? []), diagnostic]);
    }
    const previous = invalidatedDiagnosticUris.get(folderRoot) ?? new Set();
    for (const uri of previous) if (!byUri.has(uri)) invalidatedDiagnostics.delete(vscode.Uri.parse(uri));
    for (const [uri, diagnostics] of byUri) invalidatedDiagnostics.set(vscode.Uri.parse(uri), diagnostics);
    invalidatedDiagnosticUris.set(folderRoot, new Set(byUri.keys()));
  }
  async function quarantinePublishedTyping(sourceUri: string | null | undefined, ticket: number, broad = false, sourceRanges: Span[] | null = null,
    previousOverride: Publication | null = null, ownersOverride: { owner: Owner }[] | null = null, preserveCurrent = false): Promise<QuarantineResult[] | undefined> {
    if (!sourceUri && broad) {
      const results = await Promise.all((vscode.workspace.workspaceFolders ?? []).map(folder =>
        quarantinePublishedTyping(folder.uri.toString(), ticket, true, null, null, null, preserveCurrent)));
      return results.flat().filter(Boolean) as QuarantineResult[];
    }
    const parsed = sourceUri ? vscode.Uri.parse(sourceUri) : null;
    if (!parsed || parsed.scheme !== "file") return;
    const folder = vscode.workspace.getWorkspaceFolder(parsed);
    if (!folder) return;
    const folderRoot = path.resolve(folder.uri.fsPath);
    let previous = previousOverride ?? latestArtifacts.get(folderRoot);
    let managed;
    try { managed = await managedRoot(folder, folderRoot, previous?.operationManifest?.map(item => item.generated_package) ?? []); } catch { return; }
    if (disposed || ticket !== generation || !controller.isTrusted()) return;
    const key = `${folderRoot}\0${managed.root}`;
    let publisher = generations.get(key);
    if (!publisher && managed.ownsSetting) {
      publisher = createAnalysisGenerations(vscode, folderRoot, managed.root, controller.noteOwnedGenerationRemoval);
      generations.set(key, publisher);
    }
    if (publisher && managed.selectedSetting && (!previous || previous.managedRoot !== managed.root ||
        (!previousOverride && previous.selectedSetting !== managed.selectedSetting))) {
      const selectedDirectory = path.resolve(folderRoot, managed.selectedSetting);
      const [selected] = publisher.current(managed, { directory: selectedDirectory });
      if (selected) {
        const packageCounts = new Map();
        for (const group of selected.manifest.operationManifest) {
          packageCounts.set(group.generated_package, (packageCounts.get(group.generated_package) ?? 0) + 1);
        }
        if ([...packageCounts.values()].every(count => count === 1)) {
          const files = readPublishedArtifacts(selected.files);
          previous = { managedRoot: managed.root, selectedSetting: managed.selectedSetting,
            operationManifest: selected.manifest.operationManifest,
            projects: selected.manifest.operationManifest.map(group => {
              const prefix = `${group.generated_package.replaceAll(".", "/")}/`;
              return { project: group.project, generated_package: group.generated_package,
                provenance: group.operations,
                files: files.filter(file => file.relative_path.startsWith(prefix)) };
            }),
            parserOverlay: files.filter(file => file.relative_path.startsWith("graphql_desk-stubs/")),
            inputFingerprint: selected.manifest.inputFingerprint,
            savedSourceFingerprint: selected.manifest.savedSourceFingerprint,
            analysisId: selected.manifest.analysisId };
          latestArtifacts.set(folderRoot, previous);
        }
      }
    }
    if (!previous || previous.managedRoot !== managed.root ||
        (!previousOverride && previous.selectedSetting !== managed.selectedSetting)) {
      if (publisher && managed.ownsSetting) {
        if (disposing || disposed) return [];
        const isCurrent = () => !disposed && ticket === generation && controller.isTrusted();
        await publisher.publish(new Map(), `quarantine-startup-${Date.now()}`, isCurrent, managed,
          "0".repeat(64), "0".repeat(64), []);
      }
      return [];
    }
    const operationManifest = previous.operationManifest;
    const normalizePath = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
    const sourcePath = parsed.scheme === "file"
      ? (() => { try { return normalizePath(fs.realpathSync.native(parsed.fsPath)); } catch { return normalizePath(path.resolve(parsed.fsPath)); } })() : null;
    const projectScope = new Set<string>();
    const workspaceWide = broad && sourcePath === normalizePath(folderRoot);
    if (workspaceWide) {
      for (const group of operationManifest) projectScope.add(group.project);
    } else if (sourcePath) {
      const candidates = operationManifest.flatMap(group => group.operations.map(operation => operation.owner.module.project))
        .filter(project => project.startsWith("file:"))
        .map(project => {
          try { return { project, config: normalizePath(vscode.Uri.parse(project).fsPath) }; } catch { return null; }
        }).filter(Boolean) as { project: string; config: string }[];
      const matching = candidates.filter(({ config }) => {
        const relative = path.relative(path.dirname(config), sourcePath);
        return normalizePath(config) === sourcePath || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
      });
      const deepest = Math.max(0, ...matching.map(({ config }) => path.dirname(config).length));
      for (const item of matching) if (path.dirname(item.config).length === deepest) projectScope.add(item.project);
    }
    const sameSource = (uri: string) => {
      try {
        const candidate = vscode.Uri.parse(uri);
        if (candidate.scheme !== "file") return false;
        let filename;
        try { filename = fs.realpathSync.native(candidate.fsPath); } catch { filename = path.resolve(candidate.fsPath); }
        return normalizePath(filename) === sourcePath;
      } catch { return false; }
    };
    const hasRanges = Array.isArray(sourceRanges) && sourceRanges.length > 0 && sourceRanges.every(range =>
      Number.isSafeInteger(range?.start) && range.start >= 0 && Number.isSafeInteger(range?.end) && range.end >= range.start);
    const touches = (identity: Owner) => hasRanges && sourceIdentities(identity).some(span => sourceRanges.some(range =>
      range.start === range.end ? range.start >= span.start && range.start <= span.end : range.start < span.end && range.end > span.start));
    const sourceIdentities = (identity: Owner) => {
      const moduleUri = identity?.module?.uri;
      const span = identity?.utf16;
      return moduleUri && span && sameSource(moduleUri) ? [span] : [];
    };
    const affected = ownersOverride ?? operationManifest.flatMap(group => group.operations).filter(operation => {
      if (!sourcePath || !projectScope.size) return true;
      if (broad) return projectScope.has(operation.owner.module.project);
      if (!operation.source_dependencies_known && projectScope.has(operation.owner.module.project)) return true;
      if (hasRanges) {
        const identities = [operation.owner, ...(operation.definition_owners ?? []), ...(operation.direct_fragments ?? [])];
        if (identities.some(touches)) return true;
        if (operation.mapping_dependencies === "unknown" ||
            operation.mapping_dependencies.some(item => sameSource(item.uri))) return true;
        if (identities.some(identity => sourceIdentities(identity).length)) return false;
      }
      return sameSource(operation.owner.module.uri) || operation.dependencies.some(item => sameSource(item.uri));
    });
    if (!affected.length) return broad && !previousOverride ? [{ folderRoot, previous }] : [];
    const { projects, owners: quarantinedOwners } = planQuarantine(previous.projects, operationManifest, affected);
    const isCurrent = () => !disposed && ticket === generation && controller.isTrusted();
    const reply = await controller.quarantine({ workspace: folderRoot, projects,
      invalidated_owners: affected.map(item => item.owner), preserve_current: preserveCurrent });
    if (!isCurrent()) return;
    const quarantinedKeys = new Set(quarantinedOwners.map(item => JSON.stringify(item.owner)));
    const nextManifest: OperationManifest = operationManifest.map(group => ({ ...group, operations: group.operations.map(item =>
      quarantinedKeys.has(JSON.stringify(item.owner)) ? { ...item, status: "unavailable" } : item) }));
    const packages = new Map<string, ArtifactFile[]>();
    for (const group of operationManifest) packages.set(group.generated_package, []);
    packages.set("graphql_desk-stubs", [{ relative_path: "graphql_desk-stubs/typed_document.pyi",
      text: "from dataclasses import dataclass as _dataclass\nfrom typing import Generic as _Generic, TypeVar as _TypeVar\nfrom graphql import DocumentNode as _DocumentNode\n_Result = _TypeVar('_Result')\n_Variables = _TypeVar('_Variables')\n@_dataclass(frozen=True)\nclass TypedDocument(_Generic[_Result, _Variables]):\n    def __init__(self, ast: _DocumentNode, operation_name: str | None = None, *, schema_name: str | None = None, persisted_id: str | None = None) -> None: ...\n    ast: _DocumentNode\n    operation_name: str | None\n    schema_name: str | None\n    persisted_id: str | None\n" },
    { relative_path: "graphql_desk-stubs/fragment_refs.pyi",
      text: "from collections.abc import Callable as _Callable\nfrom typing import Generic as _Generic, TypeVar as _TypeVar\nfrom typing_extensions import ReadOnly as _ReadOnly, TypedDict as _TypedDict\nfrom .typed_document import TypedDocument\n_Key = _TypeVar('_Key')\n_Identity = _TypeVar('_Identity')\n_Identity_contra = _TypeVar('_Identity_contra', contravariant=True)\n_Result = _TypeVar('_Result')\n_Variables = _TypeVar('_Variables')\n_ReadInput = _TypeVar('_ReadInput')\nclass FragmentIdentity(_Generic[_Key]): ...\nclass FragmentRef(_TypedDict, _Generic[_Identity_contra]):\n    _graphql_desk_φ: _ReadOnly[_Callable[[_Identity_contra], None]]\nclass FragmentDocument(TypedDocument[_Result, _Variables], _Generic[_Identity, _Result, _Variables]): ...\nclass ReadableFragmentDocument(FragmentDocument[_Identity, _Result, _Variables], _Generic[_Identity, _Result, _Variables, _ReadInput]): ...\nclass FixtureDocument(TypedDocument[_Result, _Variables], _Generic[_Result, _Variables, _ReadInput]): ...\ndef fragment_identity_key(owner: object, definition: object) -> str: ...\n" },
    { relative_path: "graphql_desk-stubs/__init__.pyi",
      text: "from graphql import DocumentNode as _DocumentNode, Source as _Source\nfrom .typed_document import TypedDocument as TypedDocument\ndef parse(source: str | _Source, no_location: bool = False, max_tokens: int | None = None, experimental_fragment_arguments: bool = False) -> _DocumentNode: ...\n" },
    { relative_path: "graphql_desk-stubs/testing.pyi",
      text: "from collections.abc import Sequence as _Sequence\nfrom graphql_desk.fragment_helpers import mask_fragments as mask_fragments\ndef read_result(document: object, data: object, fragments: _Sequence[object]) -> object: ...\n" },
    { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }]);
    let nextProjects;
    if (reply?.ok) {
      const quarantinedFiles = new Map(reply.projects.map(project => [project.project, new Map(project.files.map(file => [file.relative_path, file]))]));
      nextProjects = previous.projects.map(project => ({ ...project, files: project.files.map(file =>
        file.relative_path.endsWith(".pyi") ? quarantinedFiles.get(project.project)?.get(file.relative_path) ?? file : file) }));
      for (const project of nextProjects) for (const file of project.files) packages.get(project.generated_package)!.push(file);
    } else {
      // A failed quarantine drops every stub so no prior precise type remains selectable.
      for (const group of nextManifest) group.operations = group.operations.map(item =>
        ({ ...item, status: "unavailable", declaration_path: null, declaration_symbol: null }));
      packages.clear();
      for (const group of operationManifest) packages.set(group.generated_package, []);
      nextProjects = previous.projects.map(project => ({ ...project, files: [] }));
    }
    try {
      if (disposing || disposed) return [];
      if (managed.ownsSetting) {
        await publisher!.publish(packages, `quarantine-${Date.now()}`, isCurrent, managed,
          previous.inputFingerprint, previous.savedSourceFingerprint, nextManifest);
      } else {
        const published = latestArtifacts.get(folderRoot);
        if (published) published.inPlace = null;
        for (const [key, handle] of outputs) if (key.startsWith(`${folderRoot}\0${managed.root}\0`) && !packages.has(key.split("\0")[2])) {
          await handle.publish([], isCurrent);
        }
        for (const [packageName, files] of packages) {
          const key = `${folderRoot}\0${managed.root}\0${packageName}`;
          const handle = outputs.get(key);
          if (handle) await handle.publish(files, isCurrent);
        }
        if (!managed.projectConfig) void pylanceRestarts.schedule(folder, managed);
      }
      if (isCurrent()) {
        latestArtifacts.set(folderRoot, { ...previous, selectedSetting: managed.selectedSetting,
          operationManifest: nextManifest, projects: nextProjects, inPlace: null });
        setInvalidatedDiagnostics(folderRoot, reply?.ok ? quarantinedOwners : operationManifest.flatMap(group => group.operations));
      }
    } catch (error) {
      output.appendLine(`Typing quarantine failed: ${String(error)}`);
      traceSkip("typing-quarantine-failed");
    }
    return broad && !previousOverride ? [{ folderRoot, previous }] : [];
  }
  function retryStaleAnalysis(ticket: number, token: CancellationToken | undefined, recoveryAttempt: number, reason: string) {
    traceSkip(reason);
    if (!disposing && !disposed && ticket === generation && !token?.isCancellationRequested && recoveryAttempt === 0) {
      refreshVisible(null, true, null, 1);
    }
  }
  async function publishTypes(editor: TextEditor, ticket: number, token: CancellationToken, quarantineContext: QuarantineContext | undefined, recoveryAttempt = 0) {
    const document = editor.document;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) { traceSkip("document-outside-workspace"); return; }
    const folderRoot = path.resolve(folder.uri.fsPath);
    // Establish ownership before asking the worker to recheck its snapshot. On
    // restart, an existing project stubPath is already in the config and must be
    // distinguished from an external edit by the persisted owner record.
    try { if (!feedback) await managedRoot(folder, folderRoot); }
    catch (error) {
      output.appendLine(`Managed stub root unavailable: ${String(error)}`);
      traceSkip("managed-stub-root-unavailable");
      status.text = "GraphQL Desk: managed typing unavailable";
      status.show();
      return;
    }
    const snapshot = controller.snapshot(document);
    const result = await artifactsWithRetry(controller, snapshot, token, traceSkip,
      () => !disposed && ticket === generation && !token?.isCancellationRequested);
    if (!result) return;
    const isCurrent = () => analysisRequestIsCurrent(ticket, generation, disposed, result);
    output.appendLine(`GraphQL Desk trace: artifacts projects=${result.projects.length} files=${result.projects.reduce((sum, item) => sum + item.files.length, 0)} operations=${result.projects.reduce((sum, item) => sum + item.provenance.length, 0)} input=${result.input_fingerprint} saved=${result.saved_source_fingerprint}`);
    const analysisCurrent = isCurrent();
    if (disposed || ticket !== generation || !analysisCurrent) {
      if (ticket === generation && !disposed && !analysisCurrent) retryStaleAnalysis(ticket, token, recoveryAttempt, "analysis-snapshot-stale-before-managed-root");
      else traceSkip("analysis-snapshot-stale-before-managed-root");
      return;
    }
    if (feedback) {
      updateFactoryDiagnostics(folderRoot, result.projects.flatMap(project => project.diagnostics));
      const unavailable = result.projects.flatMap(project => project.provenance).filter(item => item.status !== "precise");
      if (unavailable.length) setInvalidatedDiagnostics(folderRoot, unavailable);
      else clearInvalidatedDiagnostics(folderRoot);
      const files = result.projects.flatMap(project => project.files);
      files.push(...result.parser_overlay);
      try {
        if (!files.length) {
          await feedback.remove(folderRoot);
          if (isCurrent()) clearReaderFailure(folderRoot);
        } else if (await feedback.publish(folderRoot, result.python, files, isCurrent)) clearReaderFailure(folderRoot);
      } catch (error) {
        if (isCurrent()) {
          output.appendLine('Managed Pyright unavailable: ' + String(error));
          unavailableReaders.add(folderRoot);
          status.text = "GraphQL Desk: managed Pyright unavailable";
          status.show();
        }
      }
      return;
    }
    if (quarantineContext?.previousByFolder.has(folderRoot) && !quarantineContext.refined.has(folderRoot)) {
      quarantineContext.refined.add(folderRoot);
      const previous = quarantineContext.previousByFolder.get(folderRoot);
      const operations = operationDependencyImpact(previous!.operationManifest, result.projects.map(
        ({ project, generated_package, provenance }) => ({ project, generated_package, operations: provenance })));
      if (operations?.length) {
        await quarantinePublishedTyping(document.uri.toString(), ticket, true, null, previous,
          operations.map(owner => ({ owner })), true);
      }
    }
    let managed;
    try {
      const managedPromise = managedRoot(folder, folderRoot, result.projects.map(project => project.generated_package));
      managed = await managedPromise;
    } catch (error) {
      output.appendLine(`Managed stub root unavailable: ${String(error)}`);
      traceSkip("managed-stub-root-unavailable");
      status.text = "GraphQL Desk: managed typing unavailable";
      status.show();
      return;
    }
    const analysisStillCurrent = isCurrent();
    if (disposed || ticket !== generation || !analysisStillCurrent) {
      if (ticket === generation && !disposed && !analysisStillCurrent) retryStaleAnalysis(ticket, token, recoveryAttempt, "analysis-snapshot-stale-after-managed-root");
      else traceSkip("analysis-snapshot-stale-after-managed-root");
      return;
    }
    try {
      const groups = new Map<string, ArtifactFile[]>();
      const operationManifest = result.projects.map(({ project, generated_package, provenance }) =>
        ({ project, generated_package, operations: provenance }));
      for (const project of result.projects) {
        const files = project.files;
        if (!groups.has(project.generated_package)) groups.set(project.generated_package, []);
        groups.get(project.generated_package)!.push(...files);
      }
      groups.set("graphql_desk-stubs", result.parser_overlay);
      const artifactTypingFingerprint = managed.ownsSetting ? undefined : typingFingerprint(groups);
      const typingChanged = artifactTypingFingerprint !== undefined &&
        latestArtifacts.get(folderRoot)?.typingFingerprint !== artifactTypingFingerprint;
      let changedArtifacts = false;
      if (managed.ownsSetting) {
        if (disposing || disposed) return;
        const key = `${folderRoot}\0${managed.root}`;
        let publisher = generations.get(key);
        if (!publisher) {
          publisher = createAnalysisGenerations(vscode, folderRoot, managed.root, controller.noteOwnedGenerationRemoval);
          generations.set(key, publisher);
        }
        const published = await publisher.publish(groups, result.id, isCurrent, managed,
          result.input_fingerprint, result.saved_source_fingerprint, operationManifest);
        output.appendLine(`GraphQL Desk trace: publish changed=${published} selected=${managed.selectedSetting} files=${[...groups.values()].reduce((sum, files) => sum + files.length, 0)} operations=${operationManifest.reduce((sum, item) => sum + item.operations.length, 0)}`);
        const publishStillCurrent = isCurrent();
        if (!publishStillCurrent) {
          if (!disposed && ticket === generation && !result.isCurrent()) retryStaleAnalysis(ticket, token, recoveryAttempt, "analysis-snapshot-stale-after-publish");
          else traceSkip("analysis-snapshot-stale-after-publish");
          return;
        }
      } else {
        if (disposing || disposed) return;
        const published = latestArtifacts.get(folderRoot);
        if (published) published.inPlace = null;
        for (const [key, handle] of outputs) if (key.startsWith(`${folderRoot}\0${managed.root}\0`) && !groups.has(key.split("\0")[2])) {
          if (disposing || disposed) return;
          changedArtifacts = (await handle.publish([], isCurrent)) || changedArtifacts;
        }
        for (const [packageName, files] of groups) {
          if (disposing || disposed || !isCurrent()) { traceSkip("analysis-snapshot-stale"); return; }
          const key = `${folderRoot}\0${managed.root}\0${packageName}`;
          let handle = outputs.get(key);
          if (!handle && files.length) {
            handle = createOwnedAnalysisArtifacts(vscode, folderRoot, managed.root, packageName, files, null,
              { inMemoryManagedUpdates: managed.projectConfig });
            outputs.set(key, handle);
            changedArtifacts = true;
          } else if (handle) changedArtifacts = (await handle.publish(files, isCurrent)) || changedArtifacts;
        }
        if (!isCurrent()) { traceSkip("analysis-snapshot-stale-after-publish"); return; }
      }
      if (changedArtifacts && !managed.ownsSetting && !managed.projectConfig && typingChanged) void pylanceRestarts.schedule(folder, managed);
      latestArtifacts.set(folderRoot, { managedRoot: managed.root, selectedSetting: managed.selectedSetting,
        operationManifest, projects: result.projects.map(({ project, generated_package, provenance, files }) =>
          ({ project, generated_package, provenance, files })),
        parserOverlay: result.parser_overlay,
        ...(!managed.ownsSetting && !managed.projectConfig && result.projects.some(project => project.files.length)
          ? { inPlace: { managed, groups } } : {}),
        ...(artifactTypingFingerprint === undefined ? {} : { typingFingerprint: artifactTypingFingerprint }),
        inputFingerprint: result.input_fingerprint, savedSourceFingerprint: result.saved_source_fingerprint, analysisId: result.id });
      updateFactoryDiagnostics(folderRoot, result.projects.flatMap(project => project.diagnostics));
      if (![...groups.values()].some(files => files.length)) traceSkip("no-generated-stub-files");
      else lastSkipReason = undefined;
      const unavailable = operationManifest.flatMap(group => group.operations)
        .filter(operation => operation.status !== "precise");
      if (unavailable.length) setInvalidatedDiagnostics(folderRoot, unavailable);
      else clearInvalidatedDiagnostics(folderRoot);
    } catch (error) {
      output.appendLine(`Managed stub publication failed: ${String(error)}`);
      if (!result.isCurrent()) {
        retryStaleAnalysis(ticket, token, recoveryAttempt, "analysis-snapshot-stale-during-publish");
        return;
      }
      traceSkip("managed-stub-publish-failed");
      status.text = "GraphQL Desk: managed typing unavailable";
      status.show();
    }
  }
  const refreshVisible = (sourceUri?: string | null, invalidateTypes = Boolean(sourceUri), sourceRanges: Span[] | null = null, recoveryAttempt = 0) => {
    if (disposing || disposed) return;
    if (sourceUri) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(sourceUri));
      if (folder) clearFactoryDiagnostics(path.resolve(folder.uri.fsPath));
    } else if (invalidateTypes) clearAllFactoryDiagnostics();
    const ticket = invalidateTypes ? ++generation : generation;
    const parsed = sourceUri ? vscode.Uri.parse(sourceUri) : null;
    const targetedSource = parsed?.scheme === "file" &&
      (path.extname(parsed.fsPath).toLowerCase() === ".py" || controller.isDeclaredStandalone(parsed));
    const quarantineContext: QuarantineContext = { previousByFolder: new Map(), refined: new Set() };
    feedback?.invalidate();
    const quarantine = trackPublication(publications, (invalidateTypes && !feedback ? quarantinePublishedTyping(sourceUri, ticket, !targetedSource,
      sourceRanges, null, null, !sourceUri) : Promise.resolve([]))
      .then(results => { for (const item of results ?? []) quarantineContext.previousByFolder.set(item.folderRoot, item.previous); })
      .catch(error => { output.appendLine(`Typing quarantine failed: ${String(error)}`); traceSkip("typing-quarantine-failed"); }));
    refreshCancellation?.cancel();
    refreshCancellation?.dispose();
    refreshCancellation = new vscode.CancellationTokenSource();
    const token = refreshCancellation.token;
    clearTimeout(timer);
    // Drop published semantic diagnostics immediately; rebuild after the edit settles.
    for (const document of vscode.workspace.textDocuments) language?.close(document.uri);
    timer = setTimeout(() => {
      if (disposing || disposed) return;
      const editors = vscode.window.visibleTextEditors.filter(editor => editor.document.languageId === "python" ||
        (editor.document.languageId === "graphql" && isStandaloneGraphqlUri(editor.document.uri)));
      const workspaceRoots = new Set<string>();
      for (const editor of editors) {
        void Promise.allSettled([language.refresh(editor.document), highlighting.refresh(editor)]).then(() => {
          if (disposing || disposed || ticket !== generation || token.isCancellationRequested) return;
          if (editor.document.languageId === "graphql" && !controller.isDeclaredStandalone(editor.document.uri)) return;
          const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
          if (!folder) return;
          const root = path.resolve(folder.uri.fsPath);
          if (workspaceRoots.has(root)) return;
          workspaceRoots.add(root);
          return quarantine.then(() => {
            if (disposing || disposed || ticket !== generation) return;
            return trackPublication(publications, publishTypes(editor, ticket, token, quarantineContext, recoveryAttempt));
          });
        });
      }
    }, 100);
  };
  const pendingAnalysis = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  pendingAnalysis.name = "GraphQL Desk analysis";
  pendingAnalysis.text = "$(sync~spin) GraphQL Desk: Analysis pending";
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  status.name = "GraphQL Desk";
  status.command = "graphqlDesk.refreshSchema";
  status.tooltip = "GraphQL Desk: refresh a remote schema; positive schema_refresh_interval enables trusted background polling. Check configuration and interpreter settings if unavailable.";
  const controller = createAnalysisController(vscode, { changed: (sourceUri, ranges) => {
      output.appendLine(`GraphQL Desk trace: input invalidated ${sourceUri ?? "configuration"}`);
      return refreshVisible(sourceUri, true, ranges);
    },
    isReaderOutput: feedback?.isReaderOutput,
    trace: message => output.appendLine(`GraphQL Desk trace: ${message}`),
    configurationDiagnostics: updateConfigDiagnostics as (workspace: string, items: unknown[]) => void,
    showPending: visible => {
      if (disposing || disposed) return;
      if (visible) pendingAnalysis.show();
      else pendingAnalysis.hide();
    },
    status: message => {
      if (!message && unavailableReaders.size && vscode.workspace.isTrusted) message = "managed Pyright unavailable";
      if (message) { status.text = `GraphQL Desk: ${message}`; status.show(); }
      else status.hide();
    }, report: message => vscode.window.showInformationMessage(message) }) as Controller;
  language = registerLanguageFeatures(vscode, controller);
  const renameClient = createRenameLanguageClient(vscode, language);
  const renameStarted = renameClient.start().catch(error => {
    output.appendLine(`Fragment rename language server failed to start: ${String(error)}`);
  });
  const extractFragment = vscode.commands.registerCommand("graphqlDesk.extractFragment", async params => {
    await renameStarted;
    try { return await renameClient.extract(params); } catch { return false; }
  });
  highlighting = registerHighlighting(vscode, controller);
  const visible = vscode.window.onDidChangeVisibleTextEditors(() => refreshVisible());
  const configChanged = vscode.workspace.onDidChangeConfiguration(event => {
    if (feedback) return;
    void dispatchConfigurationChange(roots, event, async () => {
      const settingsCurrent = await managedStubPathsAreCurrent();
      if (disposed) return true;
      output.appendLine(`GraphQL Desk trace: stubPath event current=${settingsCurrent}`);
      if (settingsCurrent) return false;
      generation += 1;
      try { await reconfigureRoots(); await refreshVisible(null, true); }
      catch { status.text = "GraphQL Desk: managed typing unavailable"; status.show(); refreshVisible(null, true); }
      return true;
    }, () => refreshVisible(null, true));
  });
  const foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders(event => {
    generation += 1;
    const activeWorkspaces = new Set((vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.toString()));
    const activeRoots = new Set((vscode.workspace.workspaceFolders ?? []).map(folder => path.resolve(folder.uri.fsPath)));
    for (const folderRoot of factoryDiagnosticsByWorkspace.keys()) {
      if (!activeRoots.has(folderRoot)) clearFactoryDiagnostics(folderRoot);
    }
    for (const workspace of configDiagnosticsByWorkspace.keys()) {
      if (!activeWorkspaces.has(workspace)) updateConfigDiagnostics(workspace, []);
    }
    if (feedback) {
      for (const folder of event.removed) {
        const root = path.resolve(folder.uri.fsPath);
        clearInvalidatedDiagnostics(root);
        clearReaderFailure(root);
        void feedback.remove(root).catch(error => output.appendLine("Reader cleanup deferred: " + String(error)));
      }
      refreshVisible(null, true);
      return;
    }
    void reconfigureRoots().then(refreshVisible as () => void, () => {
      status.text = "GraphQL Desk: managed typing unavailable";
      status.show();
      refreshVisible();
    });
  });
  const command = vscode.commands.registerCommand("graphqlDesk.refreshSchema", () => controller.refresh());
  const doctor = vscode.commands.registerCommand("graphqlDesk.doctor", async () => {
    const document = vscode.window.activeTextEditor?.document;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file");
    const folder = document?.uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(document.uri) :
      folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick();
    const ticket = generation;
    const observation = folder && await controller.doctor({ uri: folder.uri.toString() });
    let publicationCurrent = () => true;
    const report = await collectEditorDoctor(vscode, {
      folder,
      managedPyright: !!feedback,
      workerHealth: async () => observation?.report,
      isCurrent: async () => !disposing && !disposed && ticket === generation &&
        observation !== null && observation !== undefined && await observation.isCurrent(),
      verifyPublication: async () => {
        publicationCurrent = () => true;
        const folderRoot = path.resolve(folder!.uri.fsPath);
        if (feedback) {
          const snapshot = feedback.verifiedSnapshot(folderRoot);
          if (snapshot) publicationCurrent = () => feedback.verifiedSnapshot(folderRoot) === snapshot;
          return { ownership: !!snapshot, current: !!snapshot };
        }
        await waitForRootReconfigurations(roots);
        const promise = roots.get(folderRoot);
        const managed = promise && await promise;
        const publication = latestArtifacts.get(folderRoot);
        let settingsRoute: Route | undefined;
        const current = () => !disposing && !disposed && ticket === generation &&
          roots.get(folderRoot) === promise && latestArtifacts.get(folderRoot) === publication &&
          publication?.analysisId === observation?.id && (!settingsRoute || settingsRoute.workspaceSettingsCurrent()) &&
          vscode.workspace.getConfiguration("python", document?.uri.scheme === "file" ? document.uri : folder!.uri)
            .get<boolean>("analysis.useNearestConfiguration", false) !== true;
        const inspectRoute = () => inspectProjectConfigRoute(vscode, folder!, (target, text, action, managedPath, ownership) =>
          controller.editPyrightConfig(target, text, action, managedPath, ownership));
        if (managed && !managed.ownsSetting && !managed.projectConfig) {
          return verifyInPlaceDoctorPublication(managed, publication, outputs, folderRoot, inspectRoute, current,
            verified => { publicationCurrent = verified; });
        }
        if (managed && !managed.projectConfig) settingsRoute = await inspectRoute();
        return verifyDoctorPublication(managed, managed && generations.get(`${folderRoot}\0${managed.root}`),
          publication, folderRoot, current, verified => { publicationCurrent = verified; });
      },
    });
    return presentDoctorReport(vscode, report, folder,
      () => !disposing && !disposed && ticket === generation && publicationCurrent(), output);
  });
  const recoverConfig = vscode.commands.registerCommand("graphqlDesk.reviewConfigRecovery", async () => {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file");
    const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick();
    if (!folder) return false;
    try {
      const acknowledged = await acknowledgePendingConfigWrite(vscode, folder, context.workspaceState, () => controller.resetConfigWorkspace(folder));
      if (acknowledged) { generation += 1; refreshVisible(null, true); }
      return acknowledged;
    } catch (error) {
      await vscode.window.showErrorMessage(`GraphQL Desk: ${error instanceof Error ? error.message : "Could not review the pending config write; preserved"}`);
      return false;
    }
  });
  const lifecycle = { dispose() {
    if (disposePromise) return disposePromise;
    if (disposed) return Promise.resolve();
    disposing = true;
    feedback?.invalidate();
    disposePromise = (async () => {
      clearTimeout(timer); pylanceRestarts.cancel(); command.dispose(); doctor.dispose(); recoverConfig.dispose(); extractFragment.dispose(); pendingAnalysis.dispose(); status.dispose(); visible.dispose(); foldersChanged.dispose(); configChanged.dispose();
      await renameStarted;
      await renameClient.stop();
      await drainPublications(publications, () => {
        refreshCancellation?.cancel(); refreshCancellation?.dispose();
        disposed = true; generation += 1;
      });
      await feedback?.close().catch(error => output.appendLine("Reader cleanup deferred: " + String(error)));
      language.dispose(); highlighting.dispose(); factoryDiagnosticCollection.dispose(); invalidatedDiagnostics.dispose(); configDiagnosticCollection.dispose();
      factoryDiagnosticsByWorkspace.clear();
      await waitForRootReconfigurations(roots);
      await Promise.all([...outputs.values()].map(handle => handle.cleanup().catch(() => {})));
      outputs.clear();
      for (const managed of supersededRoots.splice(0)) managed.cleanup();
      const managedRoots = await Promise.all([...roots.values()].map(promise => promise.catch(() => null)));
      for (const managed of managedRoots) {
        try { await managed?.release?.(); } catch (error) { output.appendLine(`Pyright config cleanup failed: ${String(error)}`); }
        managed?.cleanup();
      }
      controller.dispose();
      output.dispose();
      roots.clear();
      latestArtifacts.clear();
      if (feedback) return;
      try { await vscode.commands.executeCommand("python.analysis.restartLanguageServer"); } catch { /* Pylance may already be deactivating. */ }
    })();
    return disposePromise;
  } };
  context.subscriptions.push(lifecycle);
  active = lifecycle;
  refreshVisible(null, true);
}
async function deactivate() { await active?.dispose(); active = undefined; }
export = { activate, deactivate, acquireManagedRoot, analysisRequestIsCurrent, artifactsWithRetry, createPylanceRestartBatch, dispatchConfigurationChange, drainPublications, operationDependencyImpact, planQuarantine, presentDoctorReport, readPublishedArtifacts, reconfigureWorkspaceRoots, serializeStubPathChange, typingFingerprint, verifyDoctorPublication, verifyInPlaceDoctorPublication, waitForRootReconfigurations };

