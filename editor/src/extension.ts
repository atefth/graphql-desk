import type { CancellationToken, CancellationTokenSource, ExtensionContext, OutputChannel, TextEditor, WorkspaceFolder } from "vscode";

type VscodeHost = typeof import("vscode");
type Current = () => boolean;
type ArtifactFile = { relative_path: string; text: string };
type Span = { start: number; end: number };
type Project = { project: string; generated_package: string; provenance: Operation[]; files: ArtifactFile[]; diagnostics: FactoryDiagnostic[] };
type ArtifactResult = { id: string; python: string; projects: Project[]; parser_overlay: ArtifactFile[]; input_fingerprint: string; saved_source_fingerprint: string; isCurrent: Current };
type Snapshot = { uri: string; version: number; text: string };
type RealController = ReturnType<typeof import("./analysisController").createAnalysisController>;
// The worker validates these replies before the controller exposes their fields.
type Controller = Omit<RealController, "artifacts" | "doctor"> & {
  artifacts(snapshot: Snapshot, token: CancellationToken | undefined, skip: (reason: string) => void): Promise<ArtifactResult | null>;
  doctor(snapshot: { uri: string }): Promise<{ id: string; report: unknown; isCurrent(): Promise<boolean> } | null>;
};
type ConfigDiagnostic = { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } }; message: string; code: string };
type FactoryDiagnostic = { module: { uri: string }; range: { utf16: Span }; message: string; code: string };
type Lifecycle = { dispose(): Promise<void> };

import path = require("node:path");
import { createManagedFeedback } from "./managedFeedback";
import fs = require("node:fs");
const { TextDocument }: typeof import("vscode-languageserver-textdocument") = require("vscode-languageserver-textdocument");
require("./minimatchCompatibility");
const { createAnalysisController, isStandaloneGraphqlUri }: typeof import("./analysisController") = require("./analysisController");
const { registerLanguageFeatures }: typeof import("./languageFeatures") = require("./languageFeatures");
const { createRenameLanguageClient }: typeof import("./renameLanguageClient") = require("./renameLanguageClient");
const { registerHighlighting }: typeof import("./highlighting") = require("./highlighting");
type Publisher = ReturnType<typeof import("./analysisGenerations").createAnalysisGenerations>;
type Operation = ReturnType<Publisher["current"]>[number]["manifest"]["operationManifest"][number]["operations"][number];
const { collectEditorDoctor, liveTypingDisabled }: typeof import("./doctor") = require("./doctor");
const { acknowledgePendingConfigWrite }: typeof import("./projectPyrightConfig") = require("./projectPyrightConfig");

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

async function artifactsWithRetry(controller: Pick<Controller, "artifacts">, snapshot: Snapshot, token: CancellationToken | undefined, onFailure: (reason: string) => void, canRetry: Current) {
  let failureReason: string | undefined;
  const captureFailure = (reason: string) => { failureReason = reason; onFailure(reason); };
  const result = await controller.artifacts(snapshot, token, captureFailure);
  if (result || !canRetry() || !["worker-artifacts-failed", "worker-artifacts-stale"].includes(failureReason!)) return result;
  return controller.artifacts(snapshot, token, captureFailure);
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
  const feedback = vscode.workspace.getConfiguration("graphqlDesk").get<boolean>("managedPyright", true) !== false
    ? createManagedFeedback(vscode, message => output.appendLine(message), file => controller.noteOwnedGenerationRemoval(file),
      { state: context.workspaceState, machine: vscode.env.remoteName ? "" : vscode.env.machineId }) : undefined;
  if (!feedback && vscode.workspace.isTrusted) {
    void vscode.window.showInformationMessage(liveTypingDisabled);
  }
  const unavailableReaders = new Set<string>();
  function clearReaderFailure(root: string) {
    if (unavailableReaders.delete(root) && !unavailableReaders.size &&
        status.text === "GraphQL Desk: managed Pyright unavailable") status.hide();
  }
  function traceSkip(reason: string) {
    if (reason === lastSkipReason) return;
    lastSkipReason = reason;
    output.appendLine(`Live typing skipped: ${reason}`);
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
  function retryStaleAnalysis(ticket: number, token: CancellationToken | undefined, recoveryAttempt: number, reason: string) {
    traceSkip(reason);
    if (!disposing && !disposed && ticket === generation && !token?.isCancellationRequested && recoveryAttempt === 0) {
      refreshVisible(null, true, 1);
    }
  }
  async function publishTypes(editor: TextEditor, ticket: number, token: CancellationToken, recoveryAttempt = 0) {
    const document = editor.document;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) { traceSkip("document-outside-workspace"); return; }
    const folderRoot = path.resolve(folder.uri.fsPath);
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
    updateFactoryDiagnostics(folderRoot, result.projects.flatMap(project => project.diagnostics));
    if (!feedback) return;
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
  }
  const refreshVisible = (sourceUri?: string | null, invalidateTypes = Boolean(sourceUri), recoveryAttempt = 0) => {
    if (disposing || disposed) return;
    if (sourceUri) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(sourceUri));
      if (folder) clearFactoryDiagnostics(path.resolve(folder.uri.fsPath));
    } else if (invalidateTypes) clearAllFactoryDiagnostics();
    const ticket = invalidateTypes ? ++generation : generation;
    feedback?.invalidate();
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
          return trackPublication(publications, publishTypes(editor, ticket, token, recoveryAttempt));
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
  const controller = createAnalysisController(vscode, { changed: sourceUri => {
      output.appendLine(`GraphQL Desk trace: input invalidated ${sourceUri ?? "configuration"}`);
      return refreshVisible(sourceUri, true);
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
    for (const folder of event.removed) {
      const root = path.resolve(folder.uri.fsPath);
      clearInvalidatedDiagnostics(root);
      clearReaderFailure(root);
      void feedback?.remove(root).catch(error => output.appendLine("Reader cleanup deferred: " + String(error)));
    }
    refreshVisible(null, true);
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
        const snapshot = feedback?.verifiedSnapshot(folderRoot);
        if (snapshot) publicationCurrent = () => feedback?.verifiedSnapshot(folderRoot) === snapshot;
        return { ownership: !!snapshot, current: !!snapshot };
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
      clearTimeout(timer); command.dispose(); doctor.dispose(); recoverConfig.dispose(); extractFragment.dispose(); pendingAnalysis.dispose(); status.dispose(); visible.dispose(); foldersChanged.dispose();
      await renameStarted;
      await renameClient.stop();
      await drainPublications(publications, () => {
        refreshCancellation?.cancel(); refreshCancellation?.dispose();
        disposed = true; generation += 1;
      });
      await feedback?.close().catch(error => output.appendLine("Reader cleanup deferred: " + String(error)));
      language.dispose(); highlighting.dispose(); factoryDiagnosticCollection.dispose(); invalidatedDiagnostics.dispose(); configDiagnosticCollection.dispose();
      factoryDiagnosticsByWorkspace.clear();
      controller.dispose();
      output.dispose();
    })();
    return disposePromise;
  } };
  context.subscriptions.push(lifecycle);
  active = lifecycle;
  refreshVisible(null, true);
}
async function deactivate() { await active?.dispose(); active = undefined; }
export = { activate, deactivate, analysisRequestIsCurrent, artifactsWithRetry, drainPublications, presentDoctorReport, trackPublication };
