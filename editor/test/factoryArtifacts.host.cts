import assert = require("node:assert/strict");
import path = require("node:path");
import fsSync = require("node:fs");
import { createHash } from "node:crypto";
import vscode = require("vscode");
import fs = require("node:fs/promises");
import artifactModule = require("../src/ownedAnalysisArtifacts");
import type generationTypes = require("../src/analysisGenerations");
import type workerTypes = require("../src/analysisWorker");
import { type HostResult, hoverText, requiredEnv } from "./recoveryHost.cjs";

type ArtifactWorker = ReturnType<typeof workerTypes.createAnalysisWorker>;
type Publisher = ReturnType<typeof generationTypes.createAnalysisGenerations>;
type ReadGeneration = NonNullable<ReturnType<typeof generationTypes.generationFiles>>;
type ColdTrace = Record<string, unknown> & { stage: string; elapsedMs: number; setting?: string; files?: number };
type Doctor = { exitCode: number; checks: { name: string; status: string }[]; runtime: { executable: string }; versions: unknown };
type FactoryResult = HostResult & { pylance: Record<string, unknown>; generatedFiles: boolean; doctor?: unknown; lifecycle: {
  coldTrace: ColdTrace[]; skipTraces: string[];
  unsavedEditBefore?: { embeddedOperation: string | null; [name: string]: unknown };
  unsavedEditAfter?: { embeddedOperation: string | null; [name: string]: unknown };
} };
const { createOwnedAnalysisArtifacts } = artifactModule;

async function until(check: () => unknown | Promise<unknown>, label: string, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  console.log(`NOT_OBSERVED: ${label}`);
  return false;
}

export async function run() {
  const started = Date.now();
  const results: FactoryResult = { host: vscode.version, pylance: {}, generatedFiles: true, lifecycle: { coldTrace: [], skipTraces: [] } };
  const mark = (stage: string, details: Record<string, unknown> = {}) => results.lifecycle.coldTrace.push({ stage, elapsedMs: Date.now() - started, ...details });
  const workerCalls = new Map<string, number>();
  const consumerUri = vscode.Uri.file(path.join(requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE"), "consumer.py"));
  const settingChanges = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration("python.analysis.stubPath", consumerUri)) {
      mark("pylance.stubPath.changed", {
        setting: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", ""),
        affectsWorkspaceFolder: event.affectsConfiguration("python.analysis.stubPath", vscode.workspace.getWorkspaceFolder(consumerUri)?.uri),
      });
    }
  });
  const executeCommand = vscode.commands.executeCommand.bind(vscode.commands);
  vscode.commands.executeCommand = async <T = unknown,>(command: string, ...args: unknown[]): Promise<T> => {
    if (command !== "python.analysis.restartLanguageServer") return executeCommand<T>(command, ...args);
    mark("pylance.restart.started", { setting: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", "") });
    try {
      const result = await executeCommand<T>(command, ...args);
      mark("pylance.restart.returned", { setting: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", "") });
      return result;
    } catch (error) {
      mark("pylance.restart.failed", { error: String(error) });
      throw error;
    }
  };
  const createOutputChannel = vscode.window.createOutputChannel.bind(vscode.window);
  vscode.window.createOutputChannel = ((name: string, ...args: unknown[]) => {
    const channel = Reflect.apply(createOutputChannel, vscode.window, [name, ...args]) as vscode.OutputChannel;
    if (name !== "GraphQL Desk") return channel;
    return new Proxy(channel, { get(target, property) {
      if (property === "appendLine") return (value: string) => {
        results.lifecycle.skipTraces.push(value);
        return target.appendLine(value);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }) as typeof createOutputChannel;
  try {
    for (const id of ["ms-python.python", "ms-python.vscode-pylance"]) {
      const extension = vscode.extensions.getExtension(id);
      assert.ok(extension);
      await extension.activate();
      results.pylance[id] = extension.packageJSON.version;
      assert.equal(extension.packageJSON.version, id === "ms-python.python" ? "2026.10.0" : "2026.4.1");
    }
    const generated = JSON.parse(await fs.readFile(requiredEnv("GRAPHQL_DESK_ARTIFACTS_PATH"), "utf8"));
    assert.ok(generated.initial.length > 1 && generated.nullable.length > 1);
    const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
    let stubRoot = requiredEnv("GRAPHQL_DESK_STUB_ROOT");
    const workerModule: typeof workerTypes = require("../src/analysisWorker");
    const createWorker = workerModule.createAnalysisWorker;
    workerModule.createAnalysisWorker = options => {
      const worker = createWorker(options);
      return new Proxy(worker, { get(target, property) {
        if (property === "request") return async (...requestArgs: Parameters<ArtifactWorker["request"]>) => {
          const [message, requestOptions] = requestArgs;
          const count = (workerCalls.get(message.op) ?? 0) + 1;
          workerCalls.set(message.op, count);
          const traceCall = count === 1 || message.op === "artifacts";
          if (traceCall) mark(`worker.${message.op}.started`, { candidates: (message.candidates as unknown[] | undefined)?.length, buffers: (message.buffers as unknown[] | undefined)?.length });
          try {
            const reply = await target.request(message, requestOptions);
            const observed = reply as { ok?: boolean; projects?: { files?: unknown[] }[]; unavailable_schemas?: unknown[] };
            if (traceCall) mark(`worker.${message.op}.returned`, { ok: observed.ok, projects: observed.projects?.length,
              files: observed.projects?.reduce((total, project) => total + (project.files?.length ?? 0), 0),
              unavailableSchemas: observed.unavailable_schemas?.length });
            return reply;
          } catch (error) { if (traceCall) mark(`worker.${message.op}.failed`, { error: String(error) }); throw error; }
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    const createArtifacts = artifactModule.createOwnedAnalysisArtifacts;
    artifactModule.createOwnedAnalysisArtifacts = (...args) => {
      mark("publisher.create.started", { files: args[4]?.length, root: args[2], generatedPackage: args[3] });
      try {
        const handle = createArtifacts(...args);
        mark("publisher.create.returned", { files: args[4]?.length });
        return new Proxy(handle, { get(target, property) {
          if (property === "publish") return async (...publishArgs: Parameters<typeof handle.publish>) => {
            const changed = await target.publish(...publishArgs);
            const signature = createHash("sha256").update(JSON.stringify(publishArgs[0])).digest("hex").slice(0, 12);
            mark("publisher.publish.returned", { files: publishArgs[0]?.length, root: args[2], generatedPackage: args[3], changed, signature });
            return changed;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        } });
      } catch (error) { mark("publisher.create.failed", { error: String(error) }); throw error; }
    };
    const generationModule: typeof generationTypes = require("../src/analysisGenerations");
    const createGenerations = generationModule.createAnalysisGenerations;
    generationModule.createAnalysisGenerations = (...args) => {
      const publisher = createGenerations(...args);
      return new Proxy(publisher, { get(target, property) {
        if (property === "recover" || property === "publish") return async (...methodArgs: Parameters<Publisher["publish"]> | Parameters<Publisher["recover"]>) => {
          const publishing = property === "publish";
          const inputFingerprint = methodArgs[publishing ? 4 : 2];
          const savedSourceFingerprint = methodArgs[publishing ? 5 : 3];
          const operationManifest = methodArgs[publishing ? 6 : 4];
          const operationManifestSignature = createHash("sha256").update(JSON.stringify(operationManifest)).digest("hex");
          const publishArgs = publishing ? methodArgs as Parameters<Publisher["publish"]> : null;
          const outputFiles = publishArgs ? [...publishArgs[0]].flatMap(([packageName, files]) => files.map(file => {
            const prefix = `${packageName.replaceAll(".", "/")}/`;
            return { path: file.relative_path, sha256: createHash("sha256").update(
              artifactModule.renderOwnedAnalysisArtifact(packageName, file.relative_path.slice(prefix.length), file.text),
            ).digest("hex") };
          })).sort((left, right) => left.path.localeCompare(right.path)) : [];
          const packagesSignature = createHash("sha256").update(JSON.stringify(outputFiles)).digest("hex");
          const selectedSetting = vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", "");
          mark(`generation.${property}.started`, {
            analysisId: methodArgs[1], inputFingerprint, savedSourceFingerprint,
            operationManifestSignature, packagesSignature, selectedSetting,
          });
          try {
            const changed: unknown = await Reflect.apply(target[property], target, methodArgs);
            mark(`generation.${property}.returned`, {
              changed: Boolean(changed),
              analysisId: methodArgs[1],
              inputFingerprint,
              savedSourceFingerprint,
              operationManifestSignature, packagesSignature, selectedSetting,
              setting: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", ""),
            });
            return changed;
          } catch (error) {
            mark(`generation.${property}.failed`, { error: error instanceof Error ? error.name : "Error" });
            throw error;
          }
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
    assert.ok(extension, "GraphQL Desk extension must be loaded in the host");
    const consumer = await vscode.workspace.openTextDocument(consumerUri);
    await vscode.window.showTextDocument(consumer, { preview: false });
    const selectedStubRoot = () => {
      try {
        const projectStubPath = JSON.parse(fsSync.readFileSync(path.join(workspace, "pyrightconfig.json"), "utf8")).stubPath;
        if (typeof projectStubPath === "string") return path.resolve(workspace, projectStubPath);
      } catch { /* Use the Pylance setting when no project stubPath is active. */ }
      return path.resolve(workspace, vscode.workspace.getConfiguration("python", consumerUri)
        .get("analysis.stubPath", path.relative(workspace, requiredEnv("GRAPHQL_DESK_STUB_ROOT"))));
    };
    stubRoot = selectedStubRoot();
    const documentStubPath = () => path.join(selectedStubRoot(), "graphql_desk_generated", "_documents", "default", "d0.pyi");
    await extension.activate();
    mark("extension.activation.returned", { active: extension.isActive });
    const hover = (line: number, character: number) => hoverText(consumerUri, new vscode.Position(line, character));
    const hoverAt = (position: vscode.Position) => hoverText(consumerUri, position);
    const diagnostics = () => vscode.languages.getDiagnostics(consumerUri);
    const observed = { result: "", selected: "", count: "", diagnostics: [] as string[] };
    const ready = await until(async () => {
      observed.result = await hover(7, 2);
      observed.selected = await hover(8, 2);
      observed.count = await hover(9, 2);
      observed.diagnostics = diagnostics().filter(item => item.range.start.line === 11).map(item => item.message);
      try {
        stubRoot = selectedStubRoot();
        results.lifecycle.publishedPaths = await fs.readdir(path.join(stubRoot, "graphql_desk_generated"));
        results.lifecycle.defaultStub = await fs.readFile(path.join(stubRoot, "graphql_desk_generated", "default.pyi"), "utf8");
      } catch { results.lifecycle.publishedPaths = []; }
      results.pylance = { ...results.pylance, ...observed };
      if (/String|str/.test(observed.selected) && !results.lifecycle.coldTrace.some(item => item.stage === "pylance.hover.indexed")) {
        mark("pylance.hover.indexed", { hover: observed.selected });
      }
      if (observed.diagnostics.length && !results.lifecycle.coldTrace.some(item => item.stage === "pylance.diagnostic.indexed")) {
        mark("pylance.diagnostic.indexed", { count: observed.diagnostics.length });
      }
      try { await fs.access(path.join(stubRoot, "graphql_desk_generated", "__init__.pyi")); } catch { return false; }
      try {
        await Promise.all(["default.py", "default.pyi"].map(name =>
          fs.access(path.join(stubRoot, "graphql_desk_generated", name))));
      } catch { return false; }
      return /String|str/.test(observed.selected) && observed.diagnostics.length > 0;
    }, "generated result and variable types");
    results.pylance = { ...results.pylance, ...observed };
    assert.ok(ready, JSON.stringify(observed));
    let doctor: Doctor | undefined;
    const doctorReady = await until(async () => {
      doctor = await vscode.commands.executeCommand<Doctor>("graphqlDesk.doctor");
      return doctor?.exitCode === 0;
    }, "Doctor verifies the selected live generation");
    assert.ok(doctorReady && doctor, JSON.stringify(doctor));
    for (const name of ["configuration", "project-ownership", "active-editor", "active-python-extension", "active-checker",
      "generated-ownership", "live-bridge"]) {
      assert.equal(doctor.checks.find(item => item.name === name)?.status, "ready", JSON.stringify(doctor));
    }
    assert.equal(fsSync.realpathSync.native(doctor.runtime.executable).toLowerCase(),
      fsSync.realpathSync.native(requiredEnv("GRAPHQL_DESK_PYTHON")).toLowerCase());
    results.doctor = { exitCode: doctor.exitCode, checks: doctor.checks, versions: doctor.versions };
    const trace = results.lifecycle.coldTrace;
    const artifactsIndex = trace.findIndex(item => item.stage === "worker.artifacts.returned" && item.ok && (item.files ?? 0) > 0);
    const publicationIndex = trace.findIndex((item, index) => index > artifactsIndex &&
      item.stage === "generation.publish.returned" && item.changed && item.setting?.includes("/generations/"));
    const hoverIndex = trace.findIndex(item => item.stage === "pylance.hover.indexed");
    assert.ok(artifactsIndex >= 0 && publicationIndex > artifactsIndex && hoverIndex > publicationIndex,
      JSON.stringify(trace));
    const hoverElapsedMs = trace[hoverIndex].elapsedMs;
    const publicationAtHover = trace.filter(item => item.stage === "generation.publish.returned" && item.changed &&
      item.setting?.includes("/generations/") && item.elapsedMs <= hoverElapsedMs).at(-1);
    const rootAtHover = trace.filter(item => item.stage === "pylance.stubPath.changed" && item.elapsedMs <= hoverElapsedMs).at(-1)?.setting;
    assert.ok(publicationAtHover?.setting && rootAtHover, JSON.stringify(trace));
    assert.equal(path.resolve(workspace, publicationAtHover.setting), path.resolve(workspace, rootAtHover));
    await Promise.all([
      fs.access(path.join(workspace, publicationAtHover.setting, "complete.json")),
      fs.access(path.join(workspace, publicationAtHover.setting, "graphql_desk_generated", "default.pyi")),
    ]);
    results.pylance.resultType = observed.result;
    results.pylance.selectedType = observed.selected;
    results.pylance.countType = observed.count;
    results.pylance.variableError = observed.diagnostics;
    assert.match(observed.selected, /String|str/);
    assert.match(observed.count, /Int|int/);
    assert.ok(observed.diagnostics.length);
    results.lifecycle.publishedRealWorkerArtifacts = generated.initial.length;
    const snapshotKey = (item: ColdTrace) => JSON.stringify([item.inputFingerprint, item.savedSourceFingerprint,
      item.operationManifestSignature, item.packagesSignature, item.selectedSetting]);
    const previousSnapshots = new Set(trace.filter(item => item.stage === "generation.publish.started").map(snapshotKey));
    const peerUri = vscode.Uri.file(path.join(workspace, "peer.py"));
    await fs.writeFile(peerUri.fsPath, "# second visible Python editor\n");
    const peer = await vscode.workspace.openTextDocument(peerUri);
    await vscode.window.showTextDocument(peer, { viewColumn: vscode.ViewColumn.Two, preview: false });
    assert.ok(await until(() => vscode.window.visibleTextEditors.some(editor => editor.document.uri.toString() === peerUri.toString()),
      "second Python editor becomes visible"));
    assert.ok(await until(() => trace.some(item => item.stage === "generation.publish.started" && !previousSnapshots.has(snapshotKey(item))),
      "visible-editor refresh republishes one workspace snapshot"));
    let refreshEventCount = 0;
    let refreshQuietSince = Date.now();
    const refreshSettled = await until(() => {
      const starts = trace.filter(item => item.stage === "generation.publish.started" && !previousSnapshots.has(snapshotKey(item)));
      const returns = trace.filter(item => item.stage === "generation.publish.returned" && !previousSnapshots.has(snapshotKey(item)));
      const eventCount = starts.length + returns.length;
      if (eventCount !== refreshEventCount) { refreshEventCount = eventCount; refreshQuietSince = Date.now(); }
      return starts.length > 0 && starts.length === returns.length && Date.now() - refreshQuietSince >= 1000;
    }, "visible-editor workspace publications settle", 60000);
    assert.ok(refreshSettled);
    const refreshSnapshots = trace.filter(item => item.stage === "generation.publish.returned" && item.changed === true &&
      !previousSnapshots.has(snapshotKey(item))).map(snapshotKey);
    assert.equal(new Set(refreshSnapshots).size, refreshSnapshots.length,
      "one captured source snapshot is published once even when multiple Python editors are visible");
    results.lifecycle.onePublicationForMultipleVisibleEditors = true;
    await vscode.window.showTextDocument(peer, { preview: false });
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    assert.ok(await until(() => !vscode.window.visibleTextEditors.some(editor => editor.document.uri.toString() === peerUri.toString()),
      "second Python editor closes after the multi-editor publication check"));
    await vscode.window.showTextDocument(consumer, { preview: false });
    const consumerOnDisk = await fs.readFile(consumerUri.fsPath, "utf8");
    const originalSource = consumer.getText();
    const selectedPosition = consumer.positionAt(originalSource.indexOf("selected = ") + 2);
    const otherIdPosition = consumer.positionAt(originalSource.indexOf("other_id = ") + 2);
    const invalidSource = originalSource.replace("query Pick($limit: Int!) { selected count", "query Pick($limit: Int!) { missing count");
    assert.notEqual(invalidSource, originalSource);
    const invalidEdit = new vscode.WorkspaceEdit();
    invalidEdit.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), invalidSource);
    assert.equal(await vscode.workspace.applyEdit(invalidEdit), true);
    results.lifecycle.invalidOperationIsolation = await until(async () => {
      const root = selectedStubRoot();
      const affected = await fs.readFile(path.join(root, "graphql_desk_generated", "_documents", "default", "d0.pyi"), "utf8").catch(() => "");
      const unaffected = await fs.readFile(path.join(root, "graphql_desk_generated", "_documents", "default", "d1.pyi"), "utf8").catch(() => "");
      const diagnostic = diagnostics().some(item => /Cannot query field.*missing/.test(item.message));
      const affectedHover = await hoverAt(selectedPosition);
      const unaffectedHover = await hoverAt(otherIdPosition);
      const probe = { diagnostic, diagnosticMessages: diagnostics().map(item => `${item.source}:${item.message}`), affectedUnavailable: /GraphqlDeskUnavailable/.test(affected),
        affectedHover, unaffectedHover, unaffectedPrecise: /\bID\b|\bstr\b/.test(unaffectedHover) && !/\bAny\b/.test(unaffectedHover),
        unaffectedDocumentTyped: /GraphqlDeskDocument/.test(unaffected) };
      results.lifecycle.invalidOperationProbe = probe;
      return diagnostic && probe.affectedUnavailable &&
        /Unknown/i.test(affectedHover) && !/String|\bstr\b/i.test(affectedHover) &&
        probe.unaffectedPrecise && probe.unaffectedDocumentTyped;
    }, "invalid operation is unavailable with a diagnostic while the independent operation stays precisely typed", 45000);
    assert.ok(results.lifecycle.invalidOperationIsolation, JSON.stringify(results.lifecycle.invalidOperationProbe));
    const repair = new vscode.WorkspaceEdit();
    repair.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), originalSource);
    assert.equal(await vscode.workspace.applyEdit(repair), true);
    results.lifecycle.invalidOperationRepair = await until(async () => {
      const root = selectedStubRoot();
      const affected = await fs.readFile(path.join(root, "graphql_desk_generated", "_documents", "default", "d0.pyi"), "utf8").catch(() => "");
      const affectedHover = await hoverAt(selectedPosition);
      const unaffectedHover = await hoverAt(otherIdPosition);
      const invalidDiagnostic = diagnostics().some(item => /Cannot query field.*missing/.test(item.message));
      const probe = { affectedDocumentTyped: /GraphqlDeskDocument/.test(affected),
        affectedHover, unaffectedHover, invalidDiagnostic };
      results.lifecycle.repairedOperationProbe = probe;
      return probe.affectedDocumentTyped && /String|str/.test(affectedHover) &&
        /\bID\b|\bstr\b/.test(unaffectedHover) && !invalidDiagnostic;
    }, "repair restores affected typing and removes its validation diagnostic", 45000);
    assert.ok(results.lifecycle.invalidOperationRepair, JSON.stringify(results.lifecycle.repairedOperationProbe));
    results.lifecycle.unaffectedOperationPreserved = true;
    const documentStubBefore = await fs.readFile(documentStubPath(), "utf8");
    const pinned = generationModule.generationFiles(vscode, workspace, selectedStubRoot());
    assert.ok(pinned);
    const pinnedDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(documentStubPath()));
    await vscode.window.showTextDocument(pinnedDocument, { viewColumn: vscode.ViewColumn.Two, preview: false, preserveFocus: true });
    assert.equal(pinnedDocument.isDirty, false);
    const pinnedVersion = pinnedDocument.version;
    const pinnedText = pinnedDocument.getText();
    const sequence = (directory: string) => Number(/^g-(\d+)-/.exec(path.basename(directory))?.[1]);
    async function preciseGenerationAfter(previous: string, integer: boolean) {
      const selected = selectedStubRoot();
      if (!(sequence(selected) > sequence(previous)) || !trace.some(item => item.stage === "generation.publish.returned" &&
          item.changed && item.setting && path.resolve(workspace, item.setting) === selected)) return null;
      const currentHover = await hover(8, 2);
      const siblingHover = await hoverAt(otherIdPosition);
      const errors = new Set(diagnostics().filter(item => item.severity === vscode.DiagnosticSeverity.Error)
        .map(item => item.range.start.line));
      const expected = integer ? /selected:\s*(?:Int|int)\b(?!\s*\|)/ : /selected:\s*(?:String|str)\b(?!\s*\|)/;
      const precise = expected.test(currentHover) && /\b(?:ID|str)\b/.test(siblingHover) && !/Unknown|Any/.test(currentHover + siblingHover);
      const diagnosed = errors.has(10) === integer && errors.has(11) && !errors.has(15);
      return selected === selectedStubRoot() && precise && diagnosed ? selected : null;
    }
    results.lifecycle.unsavedEditBefore = {
      bufferVersion: consumer.version,
      dirty: consumer.isDirty,
      pythonBuffer: originalSource,
      pythonFile: consumerOnDisk,
      embeddedOperation: originalSource.match(/graphql\('([^']+)'\)/)?.[1] ?? null,
      documentStubBytes: documentStubBefore,
      pylanceHover: observed.selected,
      stubPath: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath"),
    };
    const changedSource = originalSource.replace("selected count(limit:", "count(limit:").replace("result['selected']", "result['count']");
    assert.notEqual(changedSource, originalSource);
    const sourceEdit = new vscode.WorkspaceEdit();
    sourceEdit.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), changedSource);
    assert.equal(await vscode.workspace.applyEdit(sourceEdit), true);
    results.lifecycle.unsavedArtifactRefresh = await until(async () => {
      const stub = await fs.readFile(documentStubPath(), "utf8").catch(() => "");
      return /'count': 'Int'/.test(stub) && !/'selected': 'String'/.test(stub);
    }, "unsaved embedded GraphQL edit republishes the changed result shape");
    results.pylance.unsavedOperationRefresh = results.lifecycle.unsavedArtifactRefresh && await until(async () => /Int/.test(await hover(8, 2)) && !/String/.test(await hover(8, 2)), "Pylance hover updates after the unsaved operation edit");
    if (!results.pylance.unsavedOperationRefresh) results.lifecycle.unsavedEditProbe = {
      buffer: consumer.getText(),
      disk: await fs.readFile(consumerUri.fsPath, "utf8"),
      hover: await hover(8, 2),
      documentStub: await fs.readFile(documentStubPath(), "utf8").catch(() => null),
    };
    assert.ok(results.pylance.unsavedOperationRefresh);
    const observedGenerations: { edited?: string | null; restored?: string | null } = {};
    assert.ok(await until(async () => observedGenerations.edited = await preciseGenerationAfter(pinned.directory, true),
      "a newer generation provides precise Int hover and the expected assignment errors"));
    results.lifecycle.unsavedPythonBufferPreserved = consumer.isDirty && await fs.readFile(consumerUri.fsPath, "utf8").then(text => text === consumerOnDisk);
    assert.ok(results.lifecycle.unsavedPythonBufferPreserved, "The GraphQL edit must remain unsaved and leave the Python file unchanged on disk");
    stubRoot = selectedStubRoot();
    const documentStubAfter = await fs.readFile(documentStubPath(), "utf8");
    results.lifecycle.unsavedEditAfter = {
      bufferVersion: consumer.version,
      dirty: consumer.isDirty,
      pythonBuffer: consumer.getText(),
      pythonFile: await fs.readFile(consumerUri.fsPath, "utf8"),
      embeddedOperation: consumer.getText().match(/graphql\('([^']+)'\)/)?.[1] ?? null,
      documentStubBytes: documentStubAfter,
      pylanceHover: await hover(8, 2),
      stubPath: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath"),
    };
    assert.notEqual(results.lifecycle.unsavedEditAfter.embeddedOperation, results.lifecycle.unsavedEditBefore.embeddedOperation);
    assert.notEqual(documentStubAfter, documentStubBefore, "The owned operation stub must change for the unsaved GraphQL edit");
    const restoreSource = new vscode.WorkspaceEdit();
    restoreSource.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), originalSource);
    assert.equal(await vscode.workspace.applyEdit(restoreSource), true);
    assert.ok(await until(async () => /String/.test(await hover(8, 2)) && !/None/.test(await hover(8, 2)), "restored operation republishes its original type"));
    const editedGeneration = observedGenerations.edited;
    assert.ok(editedGeneration);
    assert.ok(await until(async () => observedGenerations.restored = await preciseGenerationAfter(editedGeneration, false),
      "the restored operation has newer precise String typing and rejects bad variables"));
    const restoredGeneration = observedGenerations.restored;
    assert.ok(restoredGeneration);
    assert.notEqual(restoredGeneration, pinned.directory);
    assert.equal(pinnedDocument.isClosed, false);
    assert.equal(pinnedDocument.isDirty, false);
    assert.equal(pinnedDocument.version, pinnedVersion);
    assert.equal(pinnedDocument.getText(), pinnedText);
    const retained = pinned.verify();
    const identities = (generation: ReadGeneration) => [generation.identity, generation.manifestIdentity,
      ...[...generation.files.values()].map(item => item.identity)].map(({ dev, ino }) => [dev, ino]);
    assert.deepEqual(identities(retained), identities(pinned));
    assert.deepEqual(retained.manifestBytes, pinned.manifestBytes);
    results.lifecycle.openRetiredGeneration = { pinned: pinned.manifest.id,
      edited: path.basename(editedGeneration), restored: path.basename(restoredGeneration), files: retained.files.size };
    const pinnedTab = vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
      tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === pinnedDocument.uri.toString());
    assert.ok(pinnedTab);
    assert.equal(await vscode.window.tabGroups.close(pinnedTab, true), true);
    const fragmentUri = vscode.Uri.file(path.join(workspace, "fragments.py"));
    const fragmentSource = "from graphql_desk_generated.default import graphql\ncard = graphql('fragment Card on User { name }')\n";
    const fragmentFinalSource = fragmentSource.replace("{ name }", "{ name id }");
    const fragmentDocument = await vscode.workspace.openTextDocument(fragmentUri);
    const fragmentEdit = new vscode.WorkspaceEdit();
    fragmentEdit.replace(fragmentUri, new vscode.Range(fragmentDocument.positionAt(0), fragmentDocument.positionAt(fragmentDocument.getText().length)), fragmentFinalSource);
    const fragmentConsumerSource = [
      "from graphql_desk import TypedDocument",
      "from graphql_desk_generated.default import graphql",
      "from graphql_desk_generated.sources.fragments import read_card",
      "from fragments import card",
      "from typing import TypeVar",
      "R = TypeVar('R')",
      "V = TypeVar('V')",
      "def execute(document: TypedDocument[R, V], variables: V) -> R: ...",
      "doc = graphql('query WithCard { user { ...Card } }', (card,))",
      "result = execute(doc, {})",
      "user_id = read_card(result['user'])['id']",
      "needs_str: str = user_id",
      "wrong: int = user_id",
      "conditional_doc = graphql('query Conditional($show: Boolean!) { user { ...Card @include(if: $show) } }', (card,))",
      "conditional_result = execute(conditional_doc, {'show': True})",
      "conditional_user = read_card(conditional_result['user'])",
      "conditional_bad: str = conditional_user['id']",
      "if 'id' in conditional_user:",
      "    conditional_good: str = conditional_user['id']",
      "",
    ].join("\n");
    const fragmentConsumerEdit = new vscode.WorkspaceEdit();
    fragmentConsumerEdit.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), fragmentConsumerSource);
    const restartCalls: unknown[] = [];
    const executeCommand = vscode.commands.executeCommand.bind(vscode.commands);
    vscode.commands.executeCommand = async <T = unknown,>(command: string, ...args: unknown[]): Promise<T> => {
      if (command === "python.analysis.restartLanguageServer") restartCalls.push({ time: Date.now() });
      return executeCommand<T>(command, ...args);
    };
    try {
      assert.equal(await vscode.workspace.applyEdit(fragmentEdit), true);
      assert.equal(await vscode.workspace.applyEdit(fragmentConsumerEdit), true);
      await vscode.window.showTextDocument(consumer, { preview: false });
      const valueOffset = fragmentConsumerSource.indexOf("user_id = read_card") + 1;
      const valuePosition = consumer.positionAt(valueOffset);
      const fragmentHover = () => hoverText(consumerUri, valuePosition);
      const conditionalOffset = fragmentConsumerSource.indexOf("conditional_user =") + 1;
      const conditionalPosition = consumer.positionAt(conditionalOffset);
      const conditionalHover = () => hoverText(consumerUri, conditionalPosition);
      const fragmentDiagnostics = () => diagnostics().map(item => ({
        code: typeof item.code === "object" ? item.code.value : item.code ?? "", source: item.source, severity: item.severity, message: item.message,
      }));
      const sourceLine = (marker: string) => fragmentConsumerSource.slice(0, fragmentConsumerSource.indexOf(marker)).split("\n").length - 1;
      const lineDiagnostics = (marker: string) => diagnostics().filter(item => item.range.start.line === sourceLine(marker));
      results.lifecycle.crossFileFragmentRefresh = await until(async () => {
        const fragmentStubs = path.join(selectedStubRoot(), "graphql_desk_generated");
        const defaultStub = await fs.readFile(path.join(fragmentStubs, "default.pyi"), "utf8").catch(() => "");
        const fragmentStub = await fs.readFile(path.join(fragmentStubs, "sources", "fragments.pyi"), "utf8").catch(() => "");
        const hoverText = await fragmentHover();
        const conditionalText = await conditionalHover();
        const items = fragmentDiagnostics();
        const badReadDiagnostics = lineDiagnostics("conditional_bad:");
        const guardedReadDiagnostics = lineDiagnostics("conditional_good:");
        const probe = {
          hover: hoverText,
          conditionalHover: conditionalText,
          badReadDiagnostics: badReadDiagnostics.map(item => item.message),
          guardedReadDiagnostics: guardedReadDiagnostics.map(item => item.message),
          diagnostics: items.map(item => ({ code: item.code, severity: item.severity, message: item.message })),
          restartCount: restartCalls.length,
          generatedOperation: defaultStub.includes("query WithCard { user { ...Card } }"),
          generatedFragmentReader: fragmentStub.includes("GraphqlDeskReadFragment as read_card"),
        };
      results.lifecycle.crossFileFragmentProbe = probe;
        return probe.generatedOperation &&
          probe.generatedFragmentReader &&
          /\bID\b/.test(hoverText) &&
          /FragmentAbsent/.test(conditionalText) &&
          !items.some(item => /reportMissingImports|reportMissingModuleSource|could not be resolved|No overload/i.test(`${JSON.stringify(item.code)} ${item.message}`)) &&
          items.some(item => /reportAssignmentType|Incompatible/i.test(`${item.code} ${item.message}`)) &&
          badReadDiagnostics.length > 0 && guardedReadDiagnostics.length === 0;
      }, "cross-file fragment mutation converges in generated stubs, Pylance hover, and diagnostics", 45000);
      assert.ok(results.lifecycle.crossFileFragmentRefresh, JSON.stringify(results.lifecycle.crossFileFragmentProbe));
      await new Promise(resolve => setTimeout(resolve, 2000));
      results.lifecycle.fragmentLanguageServerRestarts = restartCalls.length;
      const settledRestartCount = restartCalls.length;
      assert.equal(settledRestartCount, 0, "Owned immutable stubPath rotation must refresh Pylance without an explicit restart command");
      await new Promise(resolve => setTimeout(resolve, 2000));
      assert.equal(restartCalls.length, settledRestartCount,
        "Pylance refreshes must settle after the generated fragment snapshot converges");
      const generationRoot = path.join(requiredEnv("GRAPHQL_DESK_STUB_ROOT"), "generations");
      const completeGenerationCount = async () => (await fs.readdir(generationRoot)).filter(name => /^g-\d+-/.test(name)).length;
      const countAfterConvergence = await completeGenerationCount();
      await new Promise(resolve => setTimeout(resolve, 2000));
      assert.equal(await completeGenerationCount(), countAfterConvergence,
        "A completed owned generation must not trigger repeated settings-driven analysis and publication");
      results.lifecycle.generationsStableAfterConvergence = countAfterConvergence;
      results.lifecycle.crossFileFragmentMutation = true;
    } finally {
      vscode.commands.executeCommand = executeCommand;
      const restoreFragment = new vscode.WorkspaceEdit();
      restoreFragment.replace(fragmentUri, new vscode.Range(fragmentDocument.positionAt(0), fragmentDocument.positionAt(fragmentDocument.getText().length)), fragmentSource);
      await vscode.workspace.applyEdit(restoreFragment);
      const restoreFragmentConsumer = new vscode.WorkspaceEdit();
      restoreFragmentConsumer.replace(consumer.uri, new vscode.Range(consumer.positionAt(0), consumer.positionAt(consumer.getText().length)), originalSource);
      await vscode.workspace.applyEdit(restoreFragmentConsumer);
      await vscode.window.showTextDocument(consumer, { preview: false });
      assert.ok(await until(async () => /String/.test(await hover(8, 2)) && !/None/.test(await hover(8, 2)), "fragment fixture cleanup restores original operation typing"));
    }
    const lifecycleUri = vscode.Uri.file(path.join(workspace, "lifecycle_source.py"));
    const diskUri = vscode.Uri.file(path.join(workspace, "lifecycle_disk.py"));
    const diskRenamedUri = vscode.Uri.file(path.join(workspace, "lifecycle_disk_renamed.py"));
    const lifecycleSource = "from graphql_desk_generated.default import graphql\ndoc = graphql('query Lifecycle { selected }')\n";
    await fs.writeFile(lifecycleUri.fsPath, lifecycleSource);
    const sourceAlias = (name: string) => path.join(selectedStubRoot(), "graphql_desk_generated", "sources", `${name}.pyi`);
    const exists = (file: string) => fs.access(file).then(() => true, () => false);
    const factoryText = () => fs.readFile(path.join(selectedStubRoot(), "graphql_desk_generated", "default.pyi"), "utf8").catch(() => "");
    assert.ok(await until(async () => await exists(sourceAlias("lifecycle_source")) && (await factoryText()).includes("query Lifecycle { selected }"), "new closed source publishes its companion"));
    const lifecycleDocument = await vscode.workspace.openTextDocument(lifecycleUri);
    await vscode.window.showTextDocument(lifecycleDocument, { preview: false });
    const lifecycleEdit = new vscode.WorkspaceEdit();
    lifecycleEdit.replace(lifecycleUri, new vscode.Range(lifecycleDocument.positionAt(0), lifecycleDocument.positionAt(lifecycleSource.length)), lifecycleSource.replace("{ selected }", "{ count(limit: 1) }"));
    assert.equal(await vscode.workspace.applyEdit(lifecycleEdit), true);
    assert.ok(await until(async () => (await factoryText()).includes("query Lifecycle { count(limit: 1) }"), "unsaved companion operation update"));
    await vscode.commands.executeCommand("undo");
    assert.ok(await until(async () => (await factoryText()).includes("query Lifecycle { selected }"), "undo restores the captured operation"));
    await vscode.commands.executeCommand("redo");
    assert.ok(await until(async () => (await factoryText()).includes("query Lifecycle { count(limit: 1) }"), "redo restores the new captured operation"));
    await vscode.commands.executeCommand("undo");
    assert.equal(lifecycleDocument.getText(), lifecycleSource);
    assert.equal(lifecycleDocument.isDirty, false);
    assert.equal(await fs.readFile(lifecycleUri.fsPath, "utf8"), lifecycleSource);
    const savedOperation = "query Lifecycle { count(limit: 2) }";
    const savedLifecycleSource = lifecycleSource.replace("query Lifecycle { selected }", savedOperation);
    const savedLifecycleEdit = new vscode.WorkspaceEdit();
    savedLifecycleEdit.replace(lifecycleUri, new vscode.Range(lifecycleDocument.positionAt(0), lifecycleDocument.positionAt(lifecycleDocument.getText().length)), savedLifecycleSource);
    assert.equal(await vscode.workspace.applyEdit(savedLifecycleEdit), true);
    assert.equal(await lifecycleDocument.save(), true);
    assert.ok(await until(async () => await fs.readFile(lifecycleUri.fsPath, "utf8") === savedLifecycleSource &&
      (await factoryText()).includes(savedOperation), "saving an operation publishes its persisted companion"));
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.window.showTextDocument(consumer, { preview: false });
    assert.ok(await until(async () => (await factoryText()).includes(savedOperation), "source close keeps the saved operation"));
    const reopenedLifecycle = await vscode.workspace.openTextDocument(lifecycleUri);
    assert.equal(reopenedLifecycle.getText(), savedLifecycleSource);
    assert.ok(await until(async () => {
      const factory = await factoryText();
      assert.ok(!factory.includes("query Lifecycle { selected }") && !factory.includes("query Lifecycle { count(limit: 1) }"),
        "reopening must never expose a superseded operation overload");
      return factory.includes(savedOperation);
    }, "reopening the saved source republishes its exact operation"));
    results.lifecycle.savedOperationSurvivesCloseReopen = true;
    const restoreLifecycle = new vscode.WorkspaceEdit();
    restoreLifecycle.replace(lifecycleUri, new vscode.Range(reopenedLifecycle.positionAt(0), reopenedLifecycle.positionAt(reopenedLifecycle.getText().length)), lifecycleSource);
    assert.equal(await vscode.workspace.applyEdit(restoreLifecycle), true);
    assert.equal(await reopenedLifecycle.save(), true);
    assert.ok(await until(async () => (await factoryText()).includes("query Lifecycle { selected }"), "saving the restored source republishes its companion"));
    await vscode.window.showTextDocument(reopenedLifecycle, { preview: false });
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    const diskSource = "from graphql_desk_generated.default import graphql\ndoc = graphql('query LifecycleDisk { selected }')\n";
    const diskEditedSource = diskSource.replace("{ selected }", "{ count(limit: 1) }");
    const diskAlias = (name: string) => sourceAlias(name);
    await fs.writeFile(diskUri.fsPath, diskSource);
    assert.equal(vscode.workspace.textDocuments.some(document => document.uri.toString() === diskUri.toString()), false,
      "the external source remains unopened before disk-only lifecycle checks");
    assert.ok(await until(async () => await exists(diskAlias("lifecycle_disk")) && (await factoryText()).includes("query LifecycleDisk { selected }"),
      "new unopened source publishes its companion"));
    await fs.writeFile(diskUri.fsPath, diskEditedSource);
    assert.ok(await until(async () => (await factoryText()).includes("query LifecycleDisk { count(limit: 1) }"), "unopened source disk edit refreshes its operation"));
    assert.equal(vscode.workspace.textDocuments.some(document => document.uri.toString() === diskUri.toString()), false);
    await fs.rename(diskUri.fsPath, diskRenamedUri.fsPath);
    const renamed = await until(async () => await exists(diskAlias("lifecycle_disk_renamed")) && !await exists(diskAlias("lifecycle_disk")), "rename replaces only the owned obsolete companion");
    if (!renamed) results.lifecycle.renameProbe = {
      documents: vscode.workspace.textDocuments.map(document => ({ uri: document.uri.toString(), dirty: document.isDirty, closed: document.isClosed })),
      aliases: await fs.readdir(path.dirname(diskAlias("lifecycle_disk"))),
      factory: await factoryText(),
    };
    assert.ok(renamed);
    assert.equal(vscode.workspace.textDocuments.some(document => document.uri.toString() === diskUri.toString() || document.uri.toString() === diskRenamedUri.toString()), false);
    assert.ok(await until(async () => /String/.test(await hover(8, 2)), "unaffected consumer converges after source rename"));
    await fs.unlink(diskRenamedUri.fsPath);
    assert.ok(await until(async () => !await exists(diskAlias("lifecycle_disk_renamed")) && !(await factoryText()).includes("query LifecycleDisk"), "deletion removes the owned companion and overload"));
    assert.equal(vscode.workspace.textDocuments.some(document => document.uri.toString() === diskUri.toString() || document.uri.toString() === diskRenamedUri.toString()), false);
    assert.ok(await until(async () => /String/.test(await hover(8, 2)), "unaffected consumer converges after source deletion"));
    results.lifecycle.sourceUndoRedoCloseRenameDelete = true;
    const settingsPath = path.join(workspace, ".vscode", "settings.json");
    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    const managedRoot = path.relative(workspace, requiredEnv("GRAPHQL_DESK_STUB_ROOT")).replaceAll("\\", "/");
    assert.ok(settings["python.analysis.stubPath"].replaceAll("\\", "/").startsWith(`${managedRoot}/generations/g-`));
    assert.equal(settings["files.autoSave"], "off", "Automatic stub setup must preserve unrelated workspace settings");
    results.lifecycle.settingsPreserved = true;
    const customRoot = path.join(workspace, "custom_stubs");
    const previouslySelected = selectedStubRoot();
    await vscode.workspace.getConfiguration("python", consumerUri).update("analysis.stubPath", "custom_stubs", vscode.ConfigurationTarget.WorkspaceFolder);
    assert.equal(vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath"), "custom_stubs");
    assert.equal(selectedStubRoot(), previouslySelected, "The project config remains the effective Pyright stubPath");
    await assert.rejects(fs.access(path.join(customRoot, "graphql_desk_generated")), { code: "ENOENT" },
      "A lower-priority workspace setting must not receive generated stubs");
    await vscode.workspace.getConfiguration("python", consumerUri).update(
      "analysis.stubPath", settings["python.analysis.stubPath"], vscode.ConfigurationTarget.WorkspaceFolder);
    let restoredHover;
    const typingRestored = await until(async () => {
      restoredHover = await hover(8, 2);
      return restoredHover.includes("String");
    }, "managed project typing survives a lower-priority setting edit");
    if (!typingRestored) {
      const selected = selectedStubRoot();
      const manifest = await fs.readFile(path.join(selected, "complete.json"), "utf8")
        .then(text => JSON.parse(text) as ReadGeneration["manifest"]).catch(() => null);
      results.lifecycle.projectPrecedenceProbe = {
        before: path.basename(previouslySelected),
        requested: path.basename(settings["python.analysis.stubPath"]),
        selected: path.basename(selected),
        mirror: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath"),
        hover: restoredHover,
        selectedFields: (await fs.readFile(documentStubPath(), "utf8").catch(() => ""))
          .split("\n").filter(line => line.includes("'selected':")).slice(0, 2),
        operationStatuses: manifest?.operationManifest?.flatMap(group => group.operations
          .map(operation => [operation.binding, operation.status])).slice(0, 8),
        lastGenerations: results.lifecycle.coldTrace.filter(item => item.stage.startsWith("generation."))
          .slice(-4).map(item => ({ stage: item.stage, analysis: item.analysisId, error: item.error })),
        routing: results.lifecycle.skipTraces.filter(value => typeof value === "string" &&
          /ownership details|Managed stub root|Typing quarantine failed|stubPath event/.test(value))
          .slice(-6).map(value => value.slice(0, 320)),
      };
      console.error("GRAPHQL_DESK_PROJECT_PRECEDENCE", JSON.stringify(results.lifecycle.projectPrecedenceProbe));
    }
    assert.ok(typingRestored);
    stubRoot = selectedStubRoot();
    results.lifecycle.projectConfigPrecedencePreserved = true;
    const schemaUri = vscode.Uri.file(path.join(workspace, "schema.graphql"));
    const schemaDocument = await vscode.workspace.openTextDocument(schemaUri);
    const schemaText = "type User { id: ID! name: String! }\ntype Query { selected: String count(limit: Int!): Int! user: User! }\n";
    const schemaEdit = new vscode.WorkspaceEdit();
    schemaEdit.replace(schemaUri, new vscode.Range(schemaDocument.positionAt(0), schemaDocument.positionAt(schemaDocument.getText().length)), schemaText);
    assert.equal(await vscode.workspace.applyEdit(schemaEdit), true);
    assert.equal(await schemaDocument.save(), true);
    results.pylance.nullableRefresh = await until(async () => {
      const stub = await fs.readFile(path.join(selectedStubRoot(), "graphql_desk_generated", "_documents", "default", "d0.pyi"), "utf8").catch(() => "");
      return stub.includes("'selected': 'String | None'") && (await hover(8, 2)).includes("None") && diagnostics().some(item => item.range.start.line === 10);
    }, "nullable output and Pylance refresh from GraphQL edit");
    stubRoot = selectedStubRoot();
    if (!results.pylance.nullableRefresh) results.lifecycle.nullableProbe = {
      stubHasNullableType: (await fs.readFile(path.join(selectedStubRoot(), "graphql_desk_generated", "_documents", "default", "d0.pyi"), "utf8").catch(() => "")).includes("'selected': 'String | None'"),
      hover: await hover(8, 2),
      diagnostics: diagnostics().map(item => ({ line: item.range.start.line, message: item.message })),
      stubPath: vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath"),
    };
    if (!results.pylance.nullableRefresh) console.error("GRAPHQL_DESK_NULLABLE_REFRESH_FAILURE " + JSON.stringify({
      probe: results.lifecycle.nullableProbe,
      traceCount: results.lifecycle.coldTrace.length,
      trace: results.lifecycle.coldTrace.filter(item => [
        "generation.publish.started", "generation.publish.returned", "pylance.stubPath.changed",
        "pylance.restart.started", "pylance.restart.returned", "pylance.restart.failed",
      ].includes(item.stage)).slice(-12),
    }));
    assert.ok(results.pylance.nullableRefresh);
    results.lifecycle.nullableArtifactsPublished = true;
    await vscode.commands.executeCommand("python.analysis.restartLanguageServer");
    results.pylance.checkerRestart = await until(async () =>
      (await hover(8, 2)).includes("None") && diagnostics().some(item => item.range.start.line === 10),
    "Pylance retains current managed types after an explicit analysis-server restart");
    assert.ok(results.pylance.checkerRestart);
    assert.equal(consumer.getText(), await fs.readFile(consumerUri.fsPath, "utf8"), "The saved consumer must remain unchanged before close/reopen");
    assert.equal(await consumer.save(), true);
    assert.equal(consumer.isDirty, false, "Close/reopen coverage must not discard an unsaved consumer edit");
    let consumerClosed = false;
    const closedListener = vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.toString() === consumerUri.toString()) consumerClosed = true;
    });
    await vscode.window.showTextDocument(consumer, { preview: false });
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    assert.ok(await until(async () => !vscode.window.visibleTextEditors.some(editor => editor.document.uri.toString() === consumerUri.toString()), "saved consumer editor closes"));
    await new Promise(resolve => setTimeout(resolve, 250));
    results.lifecycle.documentCloseEventObserved = consumerClosed;
    closedListener.dispose();
    const reopenedConsumer = await vscode.workspace.openTextDocument(consumerUri);
    await vscode.window.showTextDocument(reopenedConsumer, { preview: false });
    assert.ok(await until(async () => (await hover(8, 2)).includes("None") && diagnostics().some(item => item.range.start.line === 10), "saved consumer reopens with current Pylance types"));
    assert.equal(reopenedConsumer.isDirty, false);
    results.lifecycle.savedConsumerEditorReopen = true;
    const dirtyRoot = path.join(workspace, ".graphql-desk", "dirty-artifact-test");
    await fs.mkdir(dirtyRoot, { recursive: true });
    const dirtyFiles = [{ relative_path: "dirty_fixture/default.pyi", text: "value: str\n" }];
    const dirtyHandle = createOwnedAnalysisArtifacts(vscode, workspace, dirtyRoot, "dirty_fixture", dirtyFiles);
    const dirtyUri = vscode.Uri.file(path.join(dirtyRoot, "dirty_fixture", "default.pyi"));
    const dirtyDocument = await vscode.workspace.openTextDocument(dirtyUri);
    const dirtyEditor = await vscode.window.showTextDocument(dirtyDocument, { preview: false });
    const dirtyDisk = await fs.readFile(dirtyUri.fsPath);
    assert.equal(await dirtyEditor.edit(edit => edit.insert(new vscode.Position(0, 0), "# user edit\n")), true);
    const dirtyState = { text: dirtyDocument.getText(), version: dirtyDocument.version };
    await assert.rejects(dirtyHandle.publish(dirtyFiles, () => true), /user edits/);
    await assert.rejects(dirtyHandle.cleanup(), /user edits/);
    assert.equal(dirtyDocument.getText(), dirtyState.text);
    assert.equal(dirtyDocument.version, dirtyState.version);
    assert.equal(dirtyDocument.isDirty, true);
    assert.deepEqual(await fs.readFile(dirtyUri.fsPath), dirtyDisk);
    results.lifecycle.foreignDirtyGeneratedBufferPreserved = true;
    await vscode.window.showTextDocument(consumer, { preview: false });
    results.lifecycle.configuredStubPath = settings["python.analysis.stubPath"];
    stubRoot = selectedStubRoot();
    results.lifecycle.activeStubRoot = stubRoot;
    results.lifecycle.activeDefaultStub = await fs.readFile(path.join(stubRoot, "graphql_desk_generated", "default.pyi"), "utf8");
    results.lifecycle.ownedArtifactsRemoved = "verified after actual extension-host shutdown by the parent harness";
    results.lifecycle.userConfigurationPreserved = true;
    results.lifecycle.userFilesUntouched = await fs.readFile(path.join(workspace, "schema.graphql"), "utf8").then(text => text === "type User { id: ID! name: String! }\ntype Query { selected: String count(limit: Int!): Int! user: User! }\n");
    assert.ok(results.lifecycle.userFilesUntouched, "The extension must leave the user's GraphQL edit intact");
    results.outcome = "generated-factory-artifacts-observed";
  } catch (error) {
    results.error = String(error instanceof Error ? error.stack || error : error);
    results.outcome = "generated-factory-artifacts-failed";
    throw error;
  } finally {
    settingChanges.dispose();
    require("node:fs").writeFileSync(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify(results, null, 2));
    console.log(`GRAPHQL_DESK_FACTORY_ARTIFACTS ${JSON.stringify(results)}`);
  }
}
