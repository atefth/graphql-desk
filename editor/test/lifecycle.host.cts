import assert = require("node:assert/strict");
import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");
import workerModule = require("../src/analysisWorker");
import artifactModule = require("../src/ownedAnalysisArtifacts");
import { type HostResult, hoverText, requiredEnv, until as waitFor } from "./recoveryHost.cjs";

type WorkerRequest = Parameters<ReturnType<typeof workerModule.createAnalysisWorker>["request"]>;
type BufferSnapshot = { path: string; is_dirty?: boolean; text?: string };
type ArtifactStarted = { id?: unknown; signal?: AbortSignal | null };
type ArtifactBarrier<T> = { started: (value: T) => void; release: Promise<void> };
type WorkerTrace = { op: string; id: unknown; ok?: boolean; current?: boolean; error?: string;
  buffers?: { path: string; dirty?: boolean; hasSelected?: boolean; hasChangedQuery?: boolean }[];
  configs?: { dirty?: boolean; mapsStringToInt?: boolean }[];
  schemas?: { path: string; hasBoolean?: boolean }[] };
type Generation = { stubPath: string; files: [string, string][]; readError?: string; manifest?: {
  owner: string; analysisId?: string; files: { path: string; sha256: string }[];
  operationManifest: { operations: { operation_name: string | null; binding: string | null; status: string; declaration_path: string | null }[] }[];
} };

type DocumentNotice = vscode.TextDocument | vscode.TextDocumentChangeEvent;
type DocumentObserver = (notice: DocumentNotice) => void;
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}
const workerRequests: WorkerTrace[] = [];
const publications: { count: number; paths: string[]; changed: unknown }[] = [];
const freshnessChecks: { id: unknown; current: boolean | Promise<boolean> }[] = [];
const refreshCallbacks: { visible: string[]; documents: { path: string; language: string; dirty: boolean }[] }[] = [];
const artifactCalls: { result: boolean; id: unknown; cancelled?: boolean }[] = [];
const skipReasons: string[] = [];
let crashArtifactsRemaining = 0;
let delayedArtifact: ArtifactBarrier<{ id?: unknown }> | null = null;
let pendingWorkerArtifact: { started: (value: ArtifactStarted | null) => void; signal?: AbortSignal | null } | null = null;
const createWorker = workerModule.createAnalysisWorker;
workerModule.createAnalysisWorker = options => {
  const worker = createWorker({ ...options, spawn: ((...args: unknown[]) => {
    const process = Reflect.apply(spawn, undefined, args) as ChildProcessWithoutNullStreams;
    const write = process.stdin.write.bind(process.stdin);
    process.stdin.write = ((chunk: string | Uint8Array, ...writeArgs: unknown[]) => {
      if (pendingWorkerArtifact && Buffer.from(chunk).includes(Buffer.from('"op":"artifacts"'))) {
        const held = pendingWorkerArtifact;
        pendingWorkerArtifact = null;
        process.stdout.pause();
        held.started({ id: JSON.parse(String(chunk)).id, signal: held.signal });
      }
      return Reflect.apply(write, undefined, [chunk, ...writeArgs]) as boolean;
    }) as typeof process.stdin.write;
    return process;
  }) as typeof spawn });
  return new Proxy(worker, { get(target, property) {
    if (property === "request") return async (message: WorkerRequest[0], requestOptions: WorkerRequest[1]) => {
      const buffers = message.buffers as BufferSnapshot[] | undefined;
      const schemas = message.schema_buffers as BufferSnapshot[] | undefined;
      const record: WorkerTrace = { op: message.op, id: message.id, buffers: buffers?.map(item => ({
        path: item.path, dirty: item.is_dirty, hasSelected: item.text?.includes("{ selected count(limit: $limit) }"),
        hasChangedQuery: item.text?.includes("{ user { id } count(limit: $limit) }")
      })), configs: buffers?.filter(item => /(?:^|[\\/])pyproject\.toml$/i.test(item.path)).map(item => ({
        dirty: item.is_dirty, mapsStringToInt: item.text?.includes('String = { input = "builtins.str", output = "builtins.int" }'),
      })), schemas: schemas?.map(item => ({ path: item.path, hasBoolean: item.text?.includes("selected: Boolean!") })) };
      try {
        if (message.op === "artifacts" && pendingWorkerArtifact) {
          pendingWorkerArtifact.signal = requestOptions?.signal;
          target.invalidate();
        }
        if (message.op === "artifacts" && crashArtifactsRemaining > 0) {
          crashArtifactsRemaining -= 1;
          const pending = target.request(message, requestOptions);
          target.invalidate();
          await pending;
        }
        const reply = await target.request(message, requestOptions);
        const observation = reply as { ok?: boolean; current?: boolean };
        record.ok = observation.ok;
        record.current = observation.current;
        workerRequests.push(record);
        return reply;
      } catch (error) { record.error = String(error); workerRequests.push(record); throw error; }
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
};
import controllerModule = require("../src/analysisController");
const createController = controllerModule.createAnalysisController;
controllerModule.createAnalysisController = (...args) => {
  const [vscodeApi, options] = args;
  const originalChanged = options?.changed;
  const controller = createController(vscodeApi, { ...options, changed: () => {
    refreshCallbacks.push({ visible: vscodeApi.window.visibleTextEditors.map(editor => editor.document.uri.fsPath),
      documents: vscodeApi.workspace.textDocuments.map(document => ({ path: document.uri.fsPath, language: document.languageId, dirty: document.isDirty })) });
    originalChanged?.();
  } });
  const artifacts = controller.artifacts;
  controller.artifacts = async (...artifactArgs) => {
    const onSkip = artifactArgs[2];
    artifactArgs[2] = reason => { skipReasons.push(reason); onSkip?.(reason); };
    const rawResult = await artifacts(...artifactArgs);
    const result = rawResult as (typeof rawResult & { id?: unknown }) | null;
    artifactCalls.push({ result: Boolean(result), id: result?.id, cancelled: artifactArgs[1]?.isCancellationRequested });
    if (result) {
      if (delayedArtifact) {
        const delay = delayedArtifact;
        delayedArtifact = null;
        delay.started({ id: result.id });
        await delay.release;
      }
      const isCurrent = result.isCurrent;
      result.isCurrent = (() => {
        const current = isCurrent();
        freshnessChecks.push({ id: result.id, current });
        return current;
      }) as typeof result.isCurrent;
    }
    return result;
  };
  return controller;
};
const createArtifacts = artifactModule.createOwnedAnalysisArtifacts;
artifactModule.createOwnedAnalysisArtifacts = (...args) => {
  const handle = createArtifacts(...args);
  const publish = handle.publish;
  handle.publish = async (...publishArgs) => {
    const changed = await publish(...publishArgs);
    publications.push({ count: publishArgs[0].length, paths: publishArgs[0].map(file => file.relative_path), changed });
    return changed;
  };
  return handle;
};

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 45000) {
  await waitFor(check, label, timeout);
}

export async function run() {
  const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
  const managedStubRoot = requiredEnv("GRAPHQL_DESK_STUB_ROOT");
  const results: HostResult & { extensions?: Record<string, string> } = { host: vscode.version, lifecycle: {} };
  let releaseDelayedArtifact: (() => void) | null = null;
  let delayedArtifactTimer: NodeJS.Timeout | null = null;
  const sourcePath = path.join(workspace, "consumer.py");
  const sourceUri = vscode.Uri.file(sourcePath);
  const initialManagedStubRoot = path.resolve(managedStubRoot);
  const initialStubRoots = new Set([
    path.resolve(workspace, "typings"),
    initialManagedStubRoot,
  ]);
  const source = await fs.readFile(sourcePath, "utf8");
  let sourceChanges = 0;
  const outputMessages: string[] = [];
  const documentEvents: { eventName: string; path: string; language: string; dirty: boolean; source: boolean }[] = [];
  const observers: [string, (handler: DocumentObserver) => vscode.Disposable][] = [
    ["open", handler => vscode.workspace.onDidOpenTextDocument(handler)],
    ["close", handler => vscode.workspace.onDidCloseTextDocument(handler)],
    ["change", handler => vscode.workspace.onDidChangeTextDocument(handler)],
  ];
  for (const [eventName, subscribe] of observers) subscribe(document => {
    const item = "document" in document ? document.document : document;
    if (item.uri?.scheme === "file") documentEvents.push({ eventName, path: item.uri.fsPath,
      language: item.languageId, dirty: item.isDirty, source: item.uri.toString() === sourceUri.toString() });
  });
  const createOutputChannel = vscode.window.createOutputChannel.bind(vscode.window);
  vscode.window.createOutputChannel = ((name: string, ...args: unknown[]) => {
    const channel = Reflect.apply(createOutputChannel, vscode.window, [name, ...args]) as vscode.OutputChannel;
    if (name !== "GraphQL Desk") return channel;
    return new Proxy(channel, { get(target, property) {
      if (property === "appendLine") return (value: string) => { outputMessages.push(value); return target.appendLine(value); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }) as typeof createOutputChannel;
  const changedSubscription = vscode.workspace.onDidChangeTextDocument(event => {
    if (event.document.uri.toString() === sourceUri.toString()) sourceChanges += 1;
  });
  const oldQuery = "query Pick($limit: Int!) { selected count(limit: $limit) }";
  const newQuery = "query Pick($limit: Int!) { user { id } count(limit: $limit) }";
  const stubPath = () => vscode.workspace.getConfiguration("python", sourceUri)
    .get("analysis.stubPath", path.relative(workspace, managedStubRoot));
  let generationObserved = false;
  const readGeneration = async (selectedOverride: string | null = null): Promise<Generation> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const selected = selectedOverride ?? stubPath();
      const root = path.resolve(workspace, selected);
      const found: [string, string][] = [];
      let stale = false;
      let rootMissing = false;
      let manifestMissing = false;
      async function visit(directory: string) {
        let entries;
        try {
          entries = await fs.readdir(directory, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          if (directory === root) rootMissing = true;
          else stale = true;
          return;
        }
        for (const entry of entries) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) await visit(file);
          else if (entry.name.endsWith(".pyi")) {
            try {
              found.push([file, await fs.readFile(file, "utf8")]);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              stale = true;
              return;
            }
          }
        }
      }
      await visit(root);
      let manifest: Generation["manifest"];
      if (!rootMissing && !stale) {
        try {
          manifest = JSON.parse(await fs.readFile(path.join(root, "complete.json"), "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          manifestMissing = true;
          stale = true;
        }
      }
      if (!selectedOverride && stubPath() !== selected) continue;
      if (rootMissing) {
        assert.ok(initialStubRoots.has(root), "A selected generated typing directory is missing");
        assert.equal(generationObserved, false, "The selected generated typing directory disappeared");
        return { stubPath: selected, files: found, manifest };
      }
      if (manifestMissing && !generationObserved && root === initialManagedStubRoot) {
        return { stubPath: selected, files: found };
      }
      assert.equal(stale, false, "The selected generated typing directory is incomplete");
      assert.equal(manifest?.owner, "graphql-desk-analysis-generation", "The selected generation has no valid manifest");
      const expected = manifest.files.filter(item => item.path.endsWith(".pyi")).map(item => item.path).sort();
      const actual = found.map(([file]) => path.relative(root, file).replaceAll("\\", "/")).sort();
      assert.deepEqual(actual, expected, "The selected generation has missing or unexpected stubs");
      for (const [file, text] of found) {
        const relative = path.relative(root, file).replaceAll("\\", "/");
        const record: { path: string; sha256: string } | undefined =
          manifest.files.find(item => item.path === relative);
        assert.ok(record);
        assert.equal(createHash("sha256").update(text).digest("hex"), record.sha256,
          `Generated stub ${relative} does not match its manifest`);
      }
      if (found.length) generationObserved = true;
      return { stubPath: selected, files: found, manifest };
    }
    throw new Error("The selected generated typing directory changed repeatedly while being read");
  };
  const hasSelected = (generation: Generation) => generation.files.some(([file, text]) =>
    file.includes(`${path.sep}_documents${path.sep}`) && text.split("\n").some(line =>
      line.startsWith("class GraphqlDeskDocument(") && line.includes("FixtureDocument[") && !line.includes("FixtureDocument[__graphql_desk_Q,")));
  const hasUnavailable = (generation: Generation, operationName: string) => generation.manifest?.operationManifest
    ?.some(group => group.operations.some(operation => operation.operation_name === operationName && operation.status === "unavailable")) ?? false;
  const assertRootTypedDocumentExport = (generation: Generation) => {
    const rootStub = generation.files.find(([file]) =>
      file.endsWith(path.join("graphql_desk-stubs", "__init__.pyi")))?.[1] ?? "";
    const explicit = /^from \.typed_document import TypedDocument as TypedDocument$/m.test(rootStub);
    const listed = /__all__ = \[[^\]]*['"]TypedDocument['"]/.test(rootStub);
    assert.ok(explicit || listed, "The SDK overlay must publicly export TypedDocument from its root");
  };
  const hasExtra = (generation: Generation) => generation.files.some(([, text]) => text.includes("query Extra { user { id } }"));
  const selectedHover = async () => {
    return hoverText(sourceUri, new vscode.Position(8, 2));
  };
  const otherIdHover = async () => {
    return hoverText(sourceUri, new vscode.Position(14, 2));
  };
  const selectedDiagnostic = () => vscode.languages.getDiagnostics(sourceUri)
    .some(item => item.severity === vscode.DiagnosticSeverity.Error && item.range.start.line === 8);
  const replaceQuery = async (editor: vscode.TextEditor, fromQuery: string, value: string) => {
    const text = editor.document.getText();
    const offset = text.indexOf(fromQuery);
    assert.notEqual(offset, -1, "The fixture query remains present");
    assert.equal(await editor.edit(edit => edit.replace(
      new vscode.Range(editor.document.positionAt(offset), editor.document.positionAt(offset + fromQuery.length)),
      `query Pick($limit: Int!) { ${value} }`)), true);
  };
  const runEditorCommand = async (document: vscode.TextDocument, command: string) => {
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand(command);
  };
  try {
    assert.equal(vscode.version, process.env.GRAPHQL_DESK_HOST_VERSION);
    for (const [id, version] of [["ms-python.python", "2026.10.0"], ["ms-python.vscode-pylance", "2026.4.1"]]) {
      const extension = vscode.extensions.getExtension(id);
      assert.ok(extension);
      assert.equal(extension.packageJSON.version, version);
      await extension.activate();
      results.extensions ??= {};
      results.extensions[id] = version;
    }
    const document = await vscode.workspace.openTextDocument(sourceUri);
    let editor = await vscode.window.showTextDocument(document, { preview: false });
    const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
    assert.ok(extension);
    await extension.activate();
    await until(async () => hasSelected(await readGeneration()), "initial saved operation is published");
    await until(async () => /selected:\s*(?:str|String)\b/.test(await selectedHover()), "Pylance sees the saved result field type");
    const savedGeneration = await readGeneration();
    assertRootTypedDocumentExport(savedGeneration);
    results.lifecycle.savedBaselinePublished = true;

    const schemaUri = vscode.Uri.file(path.join(workspace, "schema.graphql"));
    const schemaDocument = await vscode.workspace.openTextDocument(schemaUri);
    const baselineSelectedHover = await selectedHover();
    const replaceSelectedSchemaType = async (from: string, to: string) => {
      const text = schemaDocument.getText();
      const offset = text.indexOf(`selected: ${from}!`);
      assert.notEqual(offset, -1, `Schema contains selected: ${from}!`);
      const start = schemaDocument.positionAt(offset + "selected: ".length);
      const end = schemaDocument.positionAt(offset + "selected: ".length + from.length);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(schemaUri, new vscode.Range(start, end), to);
      assert.equal(await vscode.workspace.applyEdit(edit), true);
    };
    crashArtifactsRemaining = 2;
    await replaceSelectedSchemaType("String", "Boolean");
    const failedArtifacts = () => workerRequests.filter(request => request.op === "artifacts" && request.error &&
      request.schemas?.some(schema => schema.hasBoolean));
    await until(() => failedArtifacts().length === 2,
      "both artifact attempts fail for the changed schema before quarantine is checked");
    const failedArtifact = failedArtifacts()[0];
    assert.ok(failedArtifact.schemas?.some(schema => schema.hasBoolean),
      "The interrupted artifact request contains the changed schema snapshot");
    const failure: { active?: Generation; quarantine?: Generation } = {};
    await until(async () => {
      const active = await readGeneration();
      if (active.stubPath === savedGeneration.stubPath || hasSelected(active)) return false;
      const generationsRoot = path.join(managedStubRoot, "generations");
      for (const entry of await fs.readdir(generationsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const candidate = await readGeneration(path.join(path.relative(workspace, managedStubRoot), "generations", entry.name));
          if (candidate.manifest?.analysisId?.startsWith("quarantine-") && hasUnavailable(candidate, "Pick")) {
            failure.quarantine = candidate;
          }
        } catch { /* Ignore a generation that has not finished publishing. */ }
      }
      if (!failure.quarantine) return false;
      failure.active = active;
      return true;
    }, "worker failure publishes unavailable typing and leaves no stale type selected");
    const { active: failedGeneration, quarantine: failedQuarantineGeneration } = failure;
    assert.ok(failedGeneration && failedQuarantineGeneration);
    assert.notEqual(failedGeneration.stubPath, savedGeneration.stubPath,
      "The affected operation switches away from stale typing before analysis succeeds");
    assert.match(failedGeneration.manifest?.analysisId ?? "", /^quarantine-/,
      "The active generation remains in quarantine after worker failure");
    assert.equal(hasUnavailable(failedGeneration, "Pick") || failedGeneration.files.length === 0, true,
      "The active generation either marks Pick unavailable or publishes no stubs");
    assert.equal(hasUnavailable(failedQuarantineGeneration, "Pick"), true,
      "A complete quarantine generation marks the failed Pick operation unavailable");
    assertRootTypedDocumentExport(failedQuarantineGeneration);
    assert.equal(hasSelected(failedQuarantineGeneration), false,
      "The quarantine generation does not retain the stale selected-field type");
    assert.equal(hasSelected(failedGeneration), false,
      "The active generation does not retain the stale selected-field type");
    await fs.access(path.join(path.resolve(workspace, failedQuarantineGeneration.stubPath), "complete.json"));
    let failedRefreshHover;
    const unavailableHover = /Never|NoReturn|Unknown|object/;
    const unavailableDeadline = Date.now() + 45000;
    do {
      failedRefreshHover = await selectedHover();
      if (unavailableHover.test(failedRefreshHover)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < unavailableDeadline);
    results.lifecycle.workerFailureQuarantineRequests = workerRequests.filter(request => request.op === "quarantine")
      .map(({ ok, error }) => ({ ok: Boolean(ok), ...(error ? { error } : {}) }));
    const workerFailureProbe = {
      hover: failedRefreshHover,
      generation: { path: failedGeneration.stubPath, analysisId: failedGeneration.manifest?.analysisId,
        operations: failedGeneration.manifest?.operationManifest.flatMap(group => group.operations
          .map(({ binding, status, declaration_path }) => ({ binding, status, declaration_path }))),
        stubs: failedGeneration.files.map(([file]) => path.relative(workspace, file).replaceAll("\\", "/")) },
      quarantineRequests: results.lifecycle.workerFailureQuarantineRequests,
      pylanceDiagnostics: vscode.languages.getDiagnostics(sourceUri).slice(0, 10)
        .map(({ source, message }) => ({ source, message: message.slice(0, 500) })),
      output: outputMessages.filter(message => /quarantine|publish|error/i.test(message)).slice(-10)
        .map(message => message.slice(0, 500)),
    };
    assert.match(failedRefreshHover, unavailableHover,
      `Worker failure must leave the affected operation unavailable, never untyped Any: ${JSON.stringify(workerFailureProbe)}`);
    results.lifecycle.workerFailureKeepsAffectedTypingUnavailable = true;

    await replaceSelectedSchemaType("Boolean", "Int");
    await until(async () => {
      const current = await readGeneration();
      return current.stubPath !== savedGeneration.stubPath && /selected:\s*(?:int|Int)\b/i.test(await selectedHover());
    }, "a fresh schema edit restarts analysis and publishes the current selected type");
    await until(async () => /other_id:\s*ID\b/.test(await otherIdHover()),
      "the independent ID sibling remains precisely typed after recovery");
    assert.match(await otherIdHover(), /other_id:\s*ID\b/,
      "The unaffected sibling keeps its exact GraphQL ID hover");
    assert.match(await selectedHover(), /selected:\s*Int\b/,
      "The recovered operation uses the new GraphQL Int type");
    results.lifecycle.workerFailureRecoversOnFreshEdit = true;
    results.lifecycle.workerFailurePreservesSiblingId = true;
    results.lifecycle.workerFailureTyping = {
      selectedBeforeFailure: baselineSelectedHover,
      selectedDuringFailure: failedRefreshHover,
      selectedAfterRecovery: await selectedHover(),
      siblingIdAfterRecovery: await otherIdHover(),
    };
    const failedArtifactIndex = workerRequests.findIndex(request => request.op === "artifacts" && request.error);
    const recoveryRequests = workerRequests.slice(failedArtifactIndex + 1);
    assert.ok(recoveryRequests.some(request => request.op === "prepare" && request.ok),
      "Recovery starts a fresh worker session");
    assert.ok(recoveryRequests.some(request => request.op === "artifacts" && request.ok),
      "The fresh worker completes artifact generation");
    results.lifecycle.workerFailureRequests = workerRequests.filter(request => request.op === "artifacts").slice(-3);
    results.lifecycle.workerRecoveryOperations = recoveryRequests.filter(request => ["prepare", "analyze", "artifacts"].includes(request.op))
      .map(({ op, ok, error }) => ({ op, ok: Boolean(ok), ...(error ? { error } : {}) }));

    const pendingStart = deferred<ArtifactStarted | null>();
    const pendingWorkerTimer = setTimeout(() => pendingStart.resolve(null), 45000);
    pendingWorkerArtifact = { signal: null, started: pendingStart.resolve };
    const cancelBaseline = await readGeneration();
    await replaceSelectedSchemaType("Int", "Boolean");
    let cancelledWorker;
    try { cancelledWorker = await pendingStart.promise; }
    finally { clearTimeout(pendingWorkerTimer); }
    assert.ok(cancelledWorker?.signal, "The held live worker request has an abort signal");
    assert.notEqual(cancelledWorker.id, undefined);
    assert.equal(cancelledWorker.signal.aborted, false, "The worker request is pending before invalidation");
    await replaceSelectedSchemaType("Boolean", "String");
    const cancelledSignal = cancelledWorker.signal;
    await until(() => cancelledSignal.aborted, "schema invalidation aborts the pending worker request");
    await until(async () => {
      const current = await readGeneration();
      return current.stubPath !== cancelBaseline.stubPath &&
        current.files.some(([, text]) => /'selected': 'String'/.test(text)) &&
        /selected:\s*(?:str|String)\b/.test(await selectedHover());
    }, "Pylance receives the replacement type after cancelling stale worker work");
    const cancelledRecord = workerRequests.find(request => request.op === "artifacts" && request.id === cancelledWorker.id);
    assert.match(cancelledRecord?.error ?? "", /failed/,
      "The aborted worker request cannot return its stale artifact response");
    assert.equal(await fs.readFile(sourcePath, "utf8"), source,
      "Cancellation does not write GraphQL edits to the user's Python source");
    assert.equal(document.isDirty, false, "Cancellation does not dirty the user's Python document");
    results.lifecycle.pendingWorkerRequestAborted = true;
    results.lifecycle.cancelledWorkerRequests = workerRequests.filter(request => request.op === "artifacts").slice(-3);
    await replaceSelectedSchemaType("String", "Int");
    await until(async () => /selected:\s*Int\b/.test(await selectedHover()),
      "restoring the schema baseline after cancellation restores Pylance typing");

    const delayedStart = deferred<{ id?: unknown }>();
    const settingsPath = path.join(workspace, ".vscode", "settings.json");
    const settingsBeforeRace = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    const preservedSettings = { ...settingsBeforeRace };
    delete preservedSettings["python.analysis.stubPath"];
    const preservedSourcePath = path.join(workspace, "preserved_user.py");
    const preservedSourceBefore = await fs.readFile(preservedSourcePath);
    const preservedSource = await vscode.workspace.openTextDocument(vscode.Uri.file(preservedSourcePath));
    const configPath = path.join(workspace, "pyproject.toml");
    const configUri = vscode.Uri.file(configPath);
    const configDocument = await vscode.workspace.openTextDocument(configUri);
    const originalConfig = configDocument.getText();
    delayedArtifactTimer = setTimeout(() => delayedStart.reject(
      new Error("The host never produced a result for the delayed schema snapshot"),
    ), 45000);
    const delayedRelease = deferred<void>();
    releaseDelayedArtifact = delayedRelease.resolve;
    delayedArtifact = { started: delayedStart.resolve, release: delayedRelease.promise };
    await replaceSelectedSchemaType("Int", "Boolean");
    let delayed;
    try { delayed = await delayedStart.promise; }
    finally { clearTimeout(delayedArtifactTimer); delayedArtifactTimer = null; }
    const delayedRequest = workerRequests.find(request => request.op === "artifacts" && request.id === delayed.id);
    assert.ok(delayedRequest?.schemas?.some(schema => schema.hasBoolean),
      "The held worker result captured the first schema edit");
    const preservedBufferEdit = new vscode.WorkspaceEdit();
    preservedBufferEdit.replace(preservedSource.uri,
      new vscode.Range(preservedSource.positionAt(0), preservedSource.positionAt(preservedSource.getText().length)),
      "value = 'unsaved'\n");
    assert.equal(await vscode.workspace.applyEdit(preservedBufferEdit), true);
    assert.equal(preservedSource.isDirty, true, "The preservation fixture remains an unsaved user buffer");

    const mappedConfig = originalConfig.replace("[tool.graphql-desk]\n",
      '[tool.graphql-desk]\nscalars = { String = { input = "builtins.str", output = "builtins.int" } }\n');
    assert.notEqual(mappedConfig, originalConfig, "The fixture config has a GraphQL Desk table");
    const configEdit = new vscode.WorkspaceEdit();
    configEdit.replace(configUri,
      new vscode.Range(configDocument.positionAt(0), configDocument.positionAt(configDocument.getText().length)),
      mappedConfig);
    assert.equal(await vscode.workspace.applyEdit(configEdit), true);
    assert.equal(configDocument.isDirty, true, "The config invalidation uses the unsaved config buffer");
    await replaceSelectedSchemaType("Boolean", "String");
    await until(async () => {
      const generation = await readGeneration();
      const generatedText = generation.files.map(([, text]) => text).join("\n");
      return generation.files.some(([, text]) => /'selected': 'StringOutput'/.test(text)) &&
        generatedText.includes("StringOutput") && /selected:\s*StringOutput\b/.test(await selectedHover());
    }, "the current schema and unsaved scalar config publish while the earlier worker callback is held");
    assert.ok(workerRequests.some(request => request.op === "artifacts" &&
      request.configs?.some(config => config.dirty && config.mapsStringToInt)),
    "The current worker request consumes the unsaved scalar config, not only the old schema snapshot");
    const currentBeforeStaleRelease = await readGeneration();
    const publicationsBeforeStaleRelease = publications.length;
    releaseDelayedArtifact();
    await new Promise(resolve => setTimeout(resolve, 500));
    const afterStaleRelease = await readGeneration();
    assert.equal(afterStaleRelease.stubPath, currentBeforeStaleRelease.stubPath,
      "The stale callback cannot rotate the selected managed generation");
    assert.ok(afterStaleRelease.files.some(([, text]) => /'selected': 'StringOutput'/.test(text)),
      "A delayed earlier callback cannot replace the newer generated type");
    assert.match(await selectedHover(), /selected:\s*StringOutput\b/);
    assert.equal(publications.length, publicationsBeforeStaleRelease,
      "The stale callback is rejected before managed artifacts are published");
    assert.equal(await fs.readFile(preservedSourcePath, "utf8"), preservedSourceBefore.toString(),
      "Invalidation preserves the pre-existing user file on disk");
    assert.equal(preservedSource.getText(), "value = 'unsaved'\n");
    assert.equal(preservedSource.isDirty, true, "Invalidation preserves the user's dirty buffer");
    assert.equal(await fs.readFile(configPath, "utf8"), originalConfig,
      "The unsaved config edit does not write the user's config file");
    const configRestore = new vscode.WorkspaceEdit();
    configRestore.replace(configUri,
      new vscode.Range(configDocument.positionAt(0), configDocument.positionAt(configDocument.getText().length)),
      originalConfig);
    assert.equal(await vscode.workspace.applyEdit(configRestore), true);
    assert.equal(configDocument.getText(), originalConfig, "Restoring the config edit restores the saved config text");
    assert.equal(await configDocument.save(), true);
    assert.equal(configDocument.isDirty, false, "Saving the restored config clears only the test's own temporary edit");
    assert.equal(await fs.readFile(configPath, "utf8"), originalConfig,
      "Saving the restored config leaves the user's on-disk config unchanged");
    let restoredConfigHover;
    const configRestoreDeadline = Date.now() + 45000;
    do {
      restoredConfigHover = await selectedHover();
      if (/selected:\s*(?:str|String)\b/.test(restoredConfigHover)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < configRestoreDeadline);
    let restoredConfigGeneration;
    try { restoredConfigGeneration = await readGeneration(); } catch { /* Keep the hover and path even if the generation is incomplete. */ }
    const restoredConfigProbe = {
      hover: restoredConfigHover,
      stubPath: stubPath(),
      analysisId: restoredConfigGeneration?.manifest?.analysisId,
      operations: restoredConfigGeneration?.manifest?.operationManifest.flatMap(group => group.operations
        .map(({ binding, status, declaration_path }) => ({ binding, status, declaration_path }))),
      stubs: restoredConfigGeneration?.files.map(([file]) => path.relative(workspace, file).replaceAll("\\", "/")),
      configDirty: configDocument.isDirty,
      configRestored: configDocument.getText() === originalConfig,
    };
    assert.match(restoredConfigHover, /selected:\s*(?:str|String)\b/,
      `Restoring the original config should restore schema typing: ${JSON.stringify(restoredConfigProbe).slice(0, 2000)}`);
    const settingsAfterRace = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    const settingsWithoutManagedPath = { ...settingsAfterRace };
    const managedStubPath = settingsWithoutManagedPath["python.analysis.stubPath"];
    delete settingsWithoutManagedPath["python.analysis.stubPath"];
    assert.deepEqual(settingsWithoutManagedPath, preservedSettings,
      "Config invalidation preserves every unrelated workspace setting");
    assert.ok(managedStubPath.replaceAll("\\", "/").startsWith(
      `${path.relative(workspace, managedStubRoot).replaceAll("\\", "/")}/generations/g-`),
      "Only GraphQL Desk's authorized managed stubPath may rotate");
    results.lifecycle.delayedStaleCallbackRejected = {
      staleRequestId: delayed.id,
      newerTypeRemainedSelected: true,
      stalePublicationCount: 0,
      configChangedWhilePublicationInFlight: true,
      dirtyUserBufferPreserved: true,
      preExistingUserFilePreserved: true,
      unrelatedWorkspaceSettingsPreserved: true,
    };

    await replaceQuery(editor, oldQuery, "user { id } count(limit: $limit)");
    await until(async () => {
      const current = await readGeneration();
      return !hasSelected(current);
    }, "unsaved GraphQL edit publishes a complete changed generation");
    assert.equal(document.isDirty, true);
    await until(selectedDiagnostic, "Pylance rejects the removed result field in the unsaved edit");
    results.lifecycle.unsavedEditRotatesGeneration = true;

    await runEditorCommand(document, "undo");
    await until(async () => document.getText() === source && hasSelected(await readGeneration()), "undo restores the saved query typing");
    assert.equal(document.isDirty, false);
    await until(async () => !selectedDiagnostic() && /selected:\s*(?:str|String)\b/.test(await selectedHover()), "Pylance restores the saved result field after undo");
    results.lifecycle.undoRestoresSavedTyping = true;

    await runEditorCommand(document, "redo");
    await until(async () => document.getText().includes(newQuery) && !hasSelected(await readGeneration()), "redo republishes the changed query typing");
    assert.equal(document.isDirty, true);
    await until(selectedDiagnostic, "Pylance rejects the removed result field after redo");
    results.lifecycle.redoRepublishesChangedTyping = true;

    assert.equal(await document.save(), true);
    const savedChangedText = document.getText();
    assert.equal(await fs.readFile(sourcePath, "utf8"), savedChangedText);
    await until(async () => !hasSelected(await readGeneration()), "saved edit remains published");
    results.lifecycle.savePersistsSourceAndTyping = true;

    await replaceQuery(editor, newQuery, "selected count(limit: $limit)");
    await until(async () => hasSelected(await readGeneration()), "a later unsaved edit publishes before discard");
    await runEditorCommand(document, "workbench.action.files.revert");
    await until(async () => document.getText() === savedChangedText && !hasSelected(await readGeneration()), "revert discards only the active source buffer edit");
    assert.equal(document.isDirty, false);
    assert.equal(await fs.readFile(sourcePath, "utf8"), savedChangedText);
    results.lifecycle.discardRestoresSavedTyping = true;

    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    const reopened = await vscode.workspace.openTextDocument(sourceUri);
    editor = await vscode.window.showTextDocument(reopened, { preview: false });
    assert.equal(reopened.getText(), savedChangedText);
    await until(async () => !hasSelected(await readGeneration()), "reopened saved source retains the generated type state");
    await until(selectedDiagnostic, "Pylance restores the saved changed result type after close and reopen");
    results.lifecycle.savedDocumentCloseReopenRetainsTyping = true;

    const extraPath = path.join(workspace, "lifecycle_calls.py");
    const renamedPath = path.join(workspace, "renamed_lifecycle_calls.py");
    await until(async () => hasExtra(await readGeneration()), "the additional operation is indexed");
    const beforeRename = await readGeneration();
    await fs.rename(extraPath, renamedPath);
    await until(async () => {
      const current = await readGeneration();
      return current.stubPath !== beforeRename.stubPath && hasExtra(current);
    }, "rename triggers a replacement generation with the operation retained");
    results.lifecycle.sourceRenameReindexes = true;

    const beforeDelete = await readGeneration();
    await fs.unlink(renamedPath);
    await until(async () => {
      const current = await readGeneration();
      return current.stubPath !== beforeDelete.stubPath && !hasExtra(current);
    }, "delete removes the deleted source operation from generated artifacts");
    results.lifecycle.sourceDeleteRemovesOwnedTyping = true;

    const keep = path.join(workspace, ".graphql-desk", "keep.txt");
    assert.equal(await fs.readFile(keep, "utf8"), "preserve this user file");
    assert.equal(await fs.readFile(sourcePath, "utf8"), savedChangedText);
    assert.equal(savedGeneration.files.length > 0, true);
    const finalGeneration = await readGeneration();
    const activeStubRoot = path.resolve(workspace, finalGeneration.stubPath);
    results.lifecycle.activeStubRoot = activeStubRoot;
    results.lifecycle.configuredStubPath = finalGeneration.stubPath;
    results.lifecycle.activeStubFiles = finalGeneration.files.map(([file, text]) => [
      path.relative(activeStubRoot, file).replaceAll("\\", "/"), text,
    ]).sort(([left], [right]) => left.localeCompare(right));
    results.lifecycle.userSourceAndNeighborFilePreserved = true;
    results.outcome = "managed-output-lifecycle-observed";
  } catch (error) {
    results.error = String(error instanceof Error ? error.stack || error : error);
    let current: Generation = { stubPath: stubPath(), files: [] };
    try { current = await readGeneration(); } catch (readError) {
      current.readError = String(readError instanceof Error ? readError.stack || readError : readError);
    }
    results.lifecycle.debug = { sourceChanges, stubPath: current.stubPath,
      ...(current.readError ? { readError: current.readError } : {}),
      types: current.files.map(([file, text]) => ({ file: path.relative(workspace, file), hasSelected: text.includes("'selected': 'String'"), hasChangedQuery: text.includes(newQuery) })),
      text: vscode.workspace.textDocuments.find(document => document.uri.toString() === sourceUri.toString())?.getText(), outputMessages,
      requests: workerRequests, publications, freshnessChecks, documentEvents: documentEvents.slice(-80),
      refreshCallbacks, artifactCalls, skipReasons };
    results.outcome = "managed-output-lifecycle-failed";
    throw error;
  } finally {
    if (delayedArtifactTimer) clearTimeout(delayedArtifactTimer);
    pendingWorkerArtifact = null;
    releaseDelayedArtifact?.();
    changedSubscription.dispose();
    await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify(results, null, 2));
  }
}
