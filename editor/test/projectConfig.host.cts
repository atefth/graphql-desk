import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");
import workerModule = require("../src/analysisWorker");
import projectConfigModule = require("../src/projectPyrightConfig");
import managedPaths = require("../src/managedStubPath");
import { hoverText, requiredEnv } from "./recoveryHost.cjs";

const { isManagedGeneration } = managedPaths;
type WorkerRequestArgs = Parameters<ReturnType<typeof workerModule.createAnalysisWorker>["request"]>;
type OwnerRecord = { phase?: string; currentStubPath?: string; pythonStubPath?: { current?: string; pending?: string } };
type ProjectConfig = { stubPath?: string; extraPaths: string[]; executionEnvironments: { extraPaths: string[] }[] };
type PublishedManifest = { files: { path: string }[]; analysisId?: string; operationManifest?: { operations: {
  binding: string | null; operation_name: string | null; status: string;
}[] }[] };
type GenerationObservation = {
  setting?: string; current?: ProjectConfig; pythonSetting?: string; text?: string; generatedStubExists?: boolean;
  generatedStub?: string; generatedFiles?: string[]; generationAnalysisId?: string; operationCount?: number;
  operationStatuses?: { binding: string | null; operation: string | null; status: string }[];
  consumerImport?: string; diagnostics?: unknown[]; graphqlDefinitions?: { uri?: string; range?: vscode.Range }[];
  managedErrors: string[]; publicationErrors: string[]; skipReasons: string[]; missing?: string;
};
const createProjectConfig = projectConfigModule.createManagedProjectConfig;
let fixtureState: vscode.Memento | undefined;
projectConfigModule.createManagedProjectConfig = (...args) => {
  fixtureState = args[2] as vscode.Memento;
  return createProjectConfig(...args);
};
const createWorker = workerModule.createAnalysisWorker;
const interruptedArtifacts: { id: unknown; changedSchema: boolean }[] = [];
let failuresRemaining = 0;
let restartInspectionInterrupted = false;
workerModule.createAnalysisWorker = options => new Proxy(createWorker(options), { get(target, property) {
  if (property === "request") return async (message: WorkerRequestArgs[0], requestOptions: WorkerRequestArgs[1]) => {
    if (!restartInspectionInterrupted && process.env.GRAPHQL_DESK_RESTART_PHASE === "after-restart" &&
        process.env.GRAPHQL_DESK_TEST_SUITE === "projectConfigToml" &&
        message.op === "pyright_config" && message.action === "inspect") {
      restartInspectionInterrupted = true;
      const pending = target.request(message, requestOptions);
      target.invalidate();
      await pending;
      assert.fail("An interrupted project config inspection must fail");
    }
    if (message.op === "artifacts" && failuresRemaining > 0) {
      failuresRemaining -= 1;
      const pending = target.request(message, requestOptions);
      target.invalidate();
      try { await pending; }
      catch (error) {
        interruptedArtifacts.push({ id: message.id,
          changedSchema: (message.schema_buffers as { text: string }[] | undefined)?.some(schema => schema.text.includes("selected: Boolean")) === true });
        throw error;
      }
      assert.fail("An interrupted artifact request must fail");
    }
    return target.request(message, requestOptions);
  };
  const value = Reflect.get(target, property, target);
  return typeof value === "function" ? value.bind(target) : value;
} });

async function until<T>(action: () => T | PromiseLike<T>, accept: (value: T) => unknown, description: string, timeout = 45000): Promise<T> {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await action();
    if (accept(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  let ownership;
  try {
    const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
    const base = projectConfigModule.MANAGED_PATH;
    const disk = await fs.readFile(path.join(workspace, base, "project-config-owner.json"), "utf8")
      .then(text => JSON.parse(text) as OwnerRecord, (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
    const owner = (record: OwnerRecord | undefined) => record && { phase: record.phase, current: record.currentStubPath,
      python: record.pythonStubPath?.current, target: record.pythonStubPath?.pending };
    const key = (prefix: string) => fixtureState?.keys().find(name => name.startsWith(prefix) && name.includes(":project-"));
    const record = <T,>(prefix: string) => { const name = key(prefix); return name ? fixtureState?.get<T>(name) : undefined; };
    const selection = record<{ previous?: string; current?: string }>("managed-analysis-stub:");
    const ledger = record<Record<string, unknown>>("managed-analysis-generations:") ?? {};
    const stored = fixtureState?.get<OwnerRecord>(projectConfigModule.stateKey(workspace));
    const settings = [disk?.currentStubPath, disk?.pythonStubPath?.pending, stored?.currentStubPath,
      stored?.pythonStubPath?.pending, selection?.previous, selection?.current];
    const generations = [...new Set(settings.filter(setting => typeof setting === "string"))].map(setting => ({
      setting, complete: isManagedGeneration(workspace, setting, base), registered: Object.hasOwn(ledger, path.basename(setting)),
    }));
    ownership = { disk: owner(disk), stored: owner(stored), selection, generations };
  } catch (error) { ownership = { readError: String(error) }; }
  try {
    await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify({
      outcome: "project-config-host-failed",
      error: description,
      progress: { phase: process.env.GRAPHQL_DESK_RESTART_PHASE, suite: process.env.GRAPHQL_DESK_TEST_SUITE,
        ownership, lastGeneration: value },
    }, null, 2));
  } catch (error) { console.error(`Project-config failure evidence could not be saved: ${String(error)}`); }
  assert.fail(`${description}: ${JSON.stringify(value)?.slice(0, 5000)}`);
}

async function runFixture() {
  const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
  const resultPath = requiredEnv("GRAPHQL_DESK_RESULT_PATH");
  const configFile = path.join(workspace, "pyrightconfig.json");
  const schemaFile = path.join(workspace, "schema.graphql");
  const projectToml = process.env.GRAPHQL_DESK_TEST_SUITE === "projectConfigToml";
  const phase = process.env.GRAPHQL_DESK_RESTART_PHASE;
  const config = (): ProjectConfig => {
    const fsSync = require("node:fs");
    if (!projectToml) return JSON.parse(fsSync.readFileSync(configFile, "utf8")) as ProjectConfig;
    const text = fsSync.readFileSync(path.join(workspace, "pyproject.toml"), "utf8");
    const setting = /^stubPath\s*=\s*"([^"]+)"/m.exec(text)?.[1];
    const extraPaths = [...(text.match(/^extraPaths\s*=\s*\[([^\]]*)\]/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]);
    const environmentPaths = [...(text.match(/\[\[tool\.pyright\.executionEnvironments\]\][\s\S]*?extraPaths\s*=\s*\[([^\]]*)\]/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]);
    return { stubPath: setting, extraPaths, executionEnvironments: [{ extraPaths: environmentPaths }] };
  };
  const pythonStubPath = async (): Promise<string | undefined> => {
    const filename = path.join(workspace, ".vscode", "settings.json");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { return JSON.parse(await fs.readFile(filename, "utf8"))["python.analysis.stubPath"]; }
      catch (error) {
        if (!(error instanceof SyntaxError) || attempt === 7) throw error;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  };

  const pinnedVersions: Record<string, string> = {};
  for (const [id, version] of [["ms-python.python", "2026.10.0"], ["ms-python.vscode-pylance", "2026.4.1"]]) {
    const native = vscode.extensions.getExtension(id);
    assert.ok(native);
    assert.equal(native.packageJSON.version, version);
    await native.activate();
    pinnedVersions[id] = native.packageJSON.version;
  }
  const managedErrors: string[] = [];
  const publicationErrors: string[] = [];
  const skipReasons: string[] = [];
  const createOutputChannel = vscode.window.createOutputChannel;
  vscode.window.createOutputChannel = ((name: string, ...args: unknown[]) => {
    const channel = Reflect.apply(createOutputChannel, vscode.window, [name, ...args]) as vscode.OutputChannel;
    if (name !== "GraphQL Desk") return channel;
    return new Proxy(channel, { get(target, property) {
      if (property === "appendLine") return (value: string) => {
        if (typeof value === "string" && value.startsWith("Managed stub root unavailable: ")) {
          managedErrors.push(value); if (managedErrors.length > 20) managedErrors.shift();
        }
        if (typeof value === "string" && (value.startsWith("Managed stub publication failed: ") || value.startsWith("Typing quarantine failed: "))) {
          publicationErrors.push(value); if (publicationErrors.length > 20) publicationErrors.shift();
        }
        if (typeof value === "string" && (value.startsWith("Live typing skipped: ") || value.startsWith("GraphQL Desk trace:"))) {
          skipReasons.push(value); if (skipReasons.length > 40) skipReasons.shift();
        }
        return target.appendLine(value);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }) as typeof createOutputChannel;
  const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
  assert.ok(extension);
  await extension.activate();
  const entry = require.resolve("../src/extension");
  const canonical = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
  const active = Object.values(require.cache).filter(module => module && canonical(module.filename) === canonical(entry));
  assert.equal(active.length, 1, "The fixture must instrument the active product module");
  assert.equal(active[0], require.cache[entry]);
  const loadedConfig = require.cache[require.resolve("../src/projectPyrightConfig")];
  assert.ok(active[0] && loadedConfig && active[0].children.includes(loadedConfig));

  const file = path.join(workspace, "consumer.py");
  let document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  if (document.languageId !== "python") document = await vscode.languages.setTextDocumentLanguage(document, "python");
  await vscode.window.showTextDocument(document);
  const selectedLine = document.getText().indexOf("needs_str: str = selected");
  assert.notEqual(selectedLine, -1);
  const selectedOffset = selectedLine + "needs_str: str = ".length;
  const hover = async () => {
    const position = document.positionAt(selectedOffset);
    return hoverText(document.uri, position);
  };
  const generation = async (): Promise<GenerationObservation> => {
    const current = config();
    const setting = current.stubPath;
    if (typeof setting !== "string" || !setting.includes("generations")) return { setting, current, pythonSetting: await pythonStubPath(),
      managedErrors: [...managedErrors], publicationErrors: [...publicationErrors], skipReasons: [...skipReasons] };
    try {
      const text = await hover();
      const generationRoot = path.resolve(workspace, setting);
      const stubFile = path.join(generationRoot, "graphql_desk_generated", "_documents", "default", "d0.pyi");
      const manifest = JSON.parse(await fs.readFile(path.join(generationRoot, "complete.json"), "utf8")) as PublishedManifest;
      const importLine = document.getText().split(/\r?\n/).find(line => line.startsWith("from graphql_desk_generated.default import graphql"));
      const graphqlOffset = document.getText().indexOf("graphql('query Pick");
      const definitions = graphqlOffset < 0 ? [] : await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", document.uri,
        document.positionAt(graphqlOffset));
      const generatedStub = await fs.readFile(stubFile, "utf8").catch(() => "");
      return { setting, current, pythonSetting: await pythonStubPath(), text,
        generatedStubExists: await fs.access(stubFile).then(() => true, () => false),
        generatedStub: generatedStub.split(/\r?\n/).filter(line => /selected/.test(line)).join("\n"),
        generatedFiles: manifest.files.map(item => item.path),
        generationAnalysisId: manifest.analysisId,
        operationStatuses: manifest.operationManifest?.flatMap(group => group.operations.map(operation =>
          ({ binding: operation.binding, operation: operation.operation_name, status: operation.status }))),
        operationCount: manifest.operationManifest?.reduce((sum, group) => sum + group.operations.length, 0) ?? 0,
        consumerImport: importLine,
        diagnostics: vscode.languages.getDiagnostics(document.uri).map(item => ({ message: item.message, code: item.code, severity: item.severity })),
        managedErrors: [...managedErrors], publicationErrors: [...publicationErrors], skipReasons: [...skipReasons],
        graphqlDefinitions: (definitions ?? []).map(item => ({ uri: item.uri?.toString?.(), range: item.range })) };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      if (failure.code === "ENOENT") return { setting, pythonSetting: await pythonStubPath(), missing: failure.path,
        managedErrors: [...managedErrors], publicationErrors: [...publicationErrors], skipReasons: [...skipReasons] };
      throw error;
    }
  };
  let initialType: string | undefined;
  let refreshedType: string | undefined;
  let current: GenerationObservation;
  const precisePick = (value: GenerationObservation) => value?.operationStatuses?.some(item => item.operation === "Pick" && item.status === "precise") &&
    value.pythonSetting === value.setting;
  const nullablePick = (value: GenerationObservation) => precisePick(value) && value.text?.includes("None") && value.generatedStub?.includes("None");
  if (phase === "before-restart") {
    const configured = await until(generation, value => value.generatedStubExists && (value.operationCount ?? 0) > 0,
      "GraphQL Desk publishes a complete operation generation and resolves the generated package path", 45000);
    assert.equal(configured.consumerImport, "from graphql_desk_generated.default import graphql");
    await vscode.commands.executeCommand("python.analysis.restartLanguageServer");
    const first = await until(generation, value => precisePick(value) && value.text?.includes("String") && !value.text.includes("None"),
      "Pylance infers the non-null project-config result after its managed settings refresh");
    assert.ok(first.generatedStub && first.generatedStub.includes("selected"),
      `The generated operation result contains selected: ${JSON.stringify(first)}`);
    assert.ok(first.graphqlDefinitions?.some(item => item.uri?.endsWith("graphql_desk_generated/default.py")),
      `Pylance resolves the GraphQL factory import to its runtime module while using the generated overload stub: ${JSON.stringify(first.graphqlDefinitions)}`);
    initialType = first.text;
    assert.match(first.generatedStub, /selected.*String/,
      `The generated operation stub has its expected field: ${JSON.stringify(first)}`);
    assert.ok(first.setting);
    assert.match(first.setting.replaceAll("\\", "/"), /^\.graphql-desk\/live-typings\/generations\/g-/);
    assert.equal(await pythonStubPath(), first.setting, "The managed Pylance setting and effective project setting select the same complete generation");
    await fs.access(path.join(path.resolve(workspace, first.setting), "complete.json"));
    const before = await fs.readFile(schemaFile, "utf8");
    assert.match(before, /selected: String!/);
    await fs.writeFile(schemaFile, before.replace("selected: String!", "selected: String"), "utf8");
    current = await until(generation, value => value?.setting !== first.setting && nullablePick(value),
      "Pylance refreshes live from a nullable schema edit and selects the same completed generation as Pyright");
    assert.equal(await pythonStubPath(), current.setting, "Pylance setting rotates with the completed project generation");
    refreshedType = current.text;
  } else {
    current = await until(generation, nullablePick,
      "Pylance recovers the selected project-config generation after a VS Code restart");
    if (projectToml) assert.equal(restartInspectionInterrupted, true,
      "The after-restart TOML fixture interrupted the first config inspection");
    initialType = current.text;
    refreshedType = current.text;
  }
  const beforeCleanupConfig = config();
  if (!projectToml) {
    assert.deepEqual(config().extraPaths, ["vendor", "custom-stubs"]);
    if (process.env.GRAPHQL_DESK_TEST_SUITE === "projectConfigEnvironment") {
      assert.deepEqual(config().executionEnvironments[0].extraPaths, ["environment-vendor", "custom-stubs"]);
    }
    const toml = await fs.readFile(path.join(workspace, "pyproject.toml"), "utf8");
    assert.match(toml, /stubPath = "toml-ignored"/, "pyrightconfig.json takes precedence over pyproject.toml");
  } else {
    assert.deepEqual(config().extraPaths, ["vendor", "custom-stubs"]);
    assert.deepEqual(config().executionEnvironments[0].extraPaths, ["environment-vendor", "custom-stubs"]);
  }
  assert.ok(current.setting);
  await fs.access(path.join(path.resolve(workspace, current.setting), "complete.json"));
  const evidence: Record<string, unknown> = { outcome: "project-config-live-typing-observed", vscode: vscode.version,
    pythonExtension: pinnedVersions["ms-python.python"],
    pylance: pinnedVersions["ms-python.vscode-pylance"],
    managedConfigGeneration: current.setting, initialPylanceType: initialType, refreshedPylanceType: refreshedType };
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder);
  if (phase === "before-restart") {
    assert.ok(fixtureState, "The real GraphQL Desk manager supplied its workspace state");
    const marker = { workspace: folder.uri.toString(), process: process.pid };
    assert.equal(fixtureState.get("graphqlDesk.fixture.projectConfigRestart"), undefined);
    await fixtureState.update("graphqlDesk.fixture.projectConfigRestart", marker);
    await fs.writeFile(resultPath, JSON.stringify(evidence, null, 2));
    return;
  }
  const marker = fixtureState?.get<{ workspace: string; process: number }>("graphqlDesk.fixture.projectConfigRestart");
  assert.equal(marker?.workspace, folder.uri.toString(),
    "The second process must recover the product's real workspace state");
  assert.ok(marker);
  assert.notEqual(marker.process, process.pid);
  evidence.persistedWorkspaceState = { previousProcess: marker.process, currentProcess: process.pid };
  const settingsFile = path.join(workspace, ".vscode", "settings.json");
  const settingsBefore = JSON.parse(await fs.readFile(settingsFile, "utf8"));
  delete settingsBefore["python.analysis.stubPath"];
  const originalSource = await fs.readFile(file);
  const originalSchema = await fs.readFile(schemaFile);
  const lowerToml = projectToml ? null : await fs.readFile(path.join(workspace, "pyproject.toml"));
  const neighbor = path.join(workspace, ".graphql-desk", "keep.txt");
  const originalNeighbor = await fs.readFile(neighbor);
  const schemaDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(schemaFile));
  const schemaText = schemaDocument.getText();
  const offset = schemaText.indexOf("selected: String");
  assert.notEqual(offset, -1);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(schemaDocument.uri, new vscode.Range(schemaDocument.positionAt(offset + "selected: ".length),
    schemaDocument.positionAt(offset + "selected: String".length)), "Boolean");
  failuresRemaining = 2;
  assert.equal(await vscode.workspace.applyEdit(edit), true);
  await until(async () => interruptedArtifacts, requests => requests.length === 2 && requests.every(item => item.changedSchema),
    "Both artifact attempts fail for the unsaved schema before deactivation");
  const failedGeneration = await until(generation, value => value?.setting !== current.setting &&
    value.pythonSetting === value.setting && value.generationAnalysisId?.startsWith("quarantine-") &&
    value.operationStatuses?.some(operation => operation.operation === "Pick" && operation.status === "unavailable") &&
    /Never|NoReturn|Unknown|object/.test(value.text ?? ""), "Failed analysis leaves unavailable typing selected before deactivation");
  const dirtySchema = schemaDocument.getText();
  assert.equal(schemaDocument.isDirty, true);
  await require("../src/extension").deactivate();
  await until(async () => config(), value => value.stubPath === "custom-stubs" && value.extraPaths?.join("\0") === "vendor",
    "Deactivation restores the user's project config");
  await until(pythonStubPath, value => value === "python-custom-stubs", "Deactivation restores the user's Pylance setting");
  if (projectToml || process.env.GRAPHQL_DESK_TEST_SUITE === "projectConfigEnvironment") {
    assert.deepEqual(config().executionEnvironments[0].extraPaths, ["environment-vendor"],
      "Deactivation removes only the custom-stub search path owned by GraphQL Desk");
  }
  evidence.restoredProjectStubPath = config().stubPath;
  evidence.projectConfigBeforeCleanup = beforeCleanupConfig;
  evidence.projectConfigAfterCleanup = config();
  evidence.preservedExtraPaths = config().extraPaths;
  const settingsAfter = JSON.parse(await fs.readFile(settingsFile, "utf8"));
  delete settingsAfter["python.analysis.stubPath"];
  assert.deepEqual(settingsAfter, settingsBefore, "Failure cleanup preserves unrelated workspace settings");
  assert.deepEqual(await fs.readFile(file), originalSource, "Failure cleanup preserves saved Python source");
  assert.deepEqual(await fs.readFile(schemaFile), originalSchema, "Failure cleanup preserves the saved schema");
  assert.deepEqual(await fs.readFile(neighbor), originalNeighbor, "Failure cleanup preserves neighboring user data");
  if (lowerToml) assert.deepEqual(await fs.readFile(path.join(workspace, "pyproject.toml")), lowerToml,
    "Failure cleanup preserves the lower-priority TOML config exactly");
  assert.equal(schemaDocument.getText(), dirtySchema, "Failure cleanup preserves the unsaved schema edit");
  assert.equal(schemaDocument.isDirty, true);
  evidence.failureRestoration = { interruptedArtifacts, selectedGeneration: failedGeneration.setting,
    unavailableType: failedGeneration.text, restoredPythonStubPath: await pythonStubPath(),
    dirtySchemaPreserved: true, savedFilesPreserved: true, unrelatedSettingsPreserved: true,
    lowerPriorityTomlPreserved: lowerToml !== null };
  await fs.writeFile(resultPath, JSON.stringify(evidence, null, 2));
}

export async function run() {
  try { await runFixture(); }
  finally {
    workerModule.createAnalysisWorker = createWorker;
    projectConfigModule.createManagedProjectConfig = createProjectConfig;
  }
}
