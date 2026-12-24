import assert = require("node:assert/strict");
import { randomUUID } from "node:crypto";
import fsSync = require("node:fs");
import fs = require("node:fs/promises");
import path = require("node:path");
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { downloadAndUnzipVSCode, runTests, runVSCodeCommand } from "@vscode/test-electron";
type StubFile = [path: string, text: string];
type WorkerArtifacts = { ok: boolean; projects: { files: { relative_path: string; text: string }[] }[] };
type HostObservation = Record<string, unknown> & { host?: string; outcome: string; error?: unknown; progress?: unknown;
  pylance?: { failureEvidence?: unknown };
  lifecycle: Record<string, unknown> & {
    stubPath?: string; activeStubRoot?: string; activeStubFiles?: StubFile[]; configuredStubPath?: string;
    activeDefaultStub?: string; coldTrace?: unknown[]; skipTraces?: unknown[];
    debug?: { sourceChanges?: unknown; stubPath?: unknown; readError?: unknown; types?: unknown;
      requests?: unknown[]; publications?: unknown[]; refreshCallbacks?: unknown[]; artifactCalls?: unknown[]; skipReasons?: unknown[] };
  };
};
let mappingFixtureCleanup: (() => Promise<void>) | undefined;

function generatedFactoryFiles(python: string, workspace: string, sourcePath: string,
    typingMatrix: boolean, externalMappings: boolean, mixedLists = false, fragmentSourcePath: string | null = null) {
  const base = { workspace, candidates: [sourcePath, ...(fragmentSourcePath ? [fragmentSourcePath] : [])], buffers: [], documents: [], editor_fallback: null };
  const script = [
    "import json, sys",
    "from graphql_desk.editor_worker import EditorWorker",
    "base = json.loads(sys.argv[1])",
    "worker = EditorWorker()",
    "prepared = worker.handle({'op': 'prepare', **base, 'remote_revisions': []})",
    "assert prepared['ok'], prepared",
    "request = {**base, 'id': prepared['id'], 'schema_buffers': [], 'remote_revisions': []}",
    "analyzed = worker.handle({'op': 'analyze', **request})",
    "assert analyzed['ok'], analyzed",
    "print(json.dumps(worker.handle({'op': 'artifacts', **request})))",
  ].join("\n");
  function generate() {
    const child = spawnSync(python, ["-c", script, JSON.stringify(base)], {
      cwd: workspace,
      env: { ...process.env, PYTHONPATH: path.resolve(__dirname, "..", "..", "src") },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout) as WorkerArtifacts;
    assert.equal(result.ok, true, JSON.stringify(result));
    const files = result.projects[0].files.filter(file => file.relative_path.endsWith(".pyi"));
    assert.ok(files.length > 1, JSON.stringify(result.projects[0]));
    return files;
  }
  const initial = generate();
  const shapeFields = typingMatrix ? ` nested: [[String!]!]! nullable: [String]${mixedLists ? " nullableList: [String!] nullableItems: [String]!" : ""}` : "";
  const mappedSchema = externalMappings ? "scalar ExternalDate\nenum ExternalColor { RED BLUE }\n" : "";
  const mappedFields = externalMappings ? " externalDate(value: ExternalDate!): ExternalDate! externalColor(value: ExternalColor!): ExternalColor!" : "";
  fsSync.writeFileSync(path.join(workspace, "schema.graphql"), `${mappedSchema}type User { id: ID! name: String! }\ntype Query { selected: String count(limit: Int!): Int! user: User!${mappedFields}${shapeFields} }\n`);
  const nullable = generate();
  fsSync.writeFileSync(path.join(workspace, "schema.graphql"), `${mappedSchema}type User { id: ID! name: String! }\ntype Query { selected: String! count(limit: Int!): Int! user: User!${mappedFields}${shapeFields} }\n`);
  return { initial, nullable };
}

async function readStubFiles(root: string) {
  const files: StubFile[] = [];
  async function visit(directory: string, relative = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(child, childRelative);
      else if (entry.isFile() && entry.name.endsWith(".pyi")) {
        files.push([childRelative, await fs.readFile(child, "utf8")]);
      }
    }
  }
  await visit(root);
  return files.sort(([left], [right]) => left.localeCompare(right));
}

async function installMappingStub(python: string) {
  const site = spawnSync(python, ["-I", "-X", "utf8", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], { encoding: "utf8" });
  assert.equal(site.status, 0, site.stderr);
  const purelib = path.resolve(site.stdout.trim());
  assert.ok(path.isAbsolute(purelib), "Selected interpreter must report an absolute purelib path");
  const packageName = `graphql_desk_mapping_fixture_${randomUUID().replaceAll("-", "")}`;
  const directory = path.join(purelib, `${packageName}-stubs`);
  assert.equal(path.dirname(directory), purelib, "The fixture must be directly under the selected interpreter's purelib");
  const files = new Map([
    ["__init__.pyi", ""],
    ["alpha.pyi", "from enum import Enum\nclass AlphaDateInput: ...\nclass AlphaDateOutput: ...\nclass AlphaColor(Enum):\n    RED = ...\n    BLUE = ...\n"],
    ["beta.pyi", "from enum import Enum\nclass BetaDateInput: ...\nclass BetaDateOutput: ...\nclass BetaColor(Enum):\n    RED = ...\n    BLUE = ...\n"],
  ]);
  await fs.mkdir(directory);
  const created = [];
  try {
    for (const [name, text] of files) {
      await fs.writeFile(path.join(directory, name), text, { flag: "wx" });
      created.push(name);
    }
  } catch (error) {
    try {
      for (const name of created) {
        if (await fs.readFile(path.join(directory, name), "utf8") === files.get(name)) {
          await fs.unlink(path.join(directory, name));
        }
      }
      await fs.rmdir(directory);
    } catch { /* Preserve anything that is not the exact fixture created above. */ }
    throw error;
  }
  const fixture = {
    packageName,
    async cleanup() {
      for (const [name, text] of files) {
        assert.equal(await fs.readFile(path.join(directory, name), "utf8"), text,
          "Do not remove a changed mapping fixture");
      }
      for (const name of [...files.keys()].reverse()) await fs.unlink(path.join(directory, name));
      await fs.rmdir(directory);
    },
  };
  mappingFixtureCleanup = fixture.cleanup;
  return fixture;
}

async function preparePinnedPythonExtensions(cache: string, destination: string) {
  const pinned = [
    ["ms-python.python", "2026.10.0", "ms-python.python-2026.10.0-win32-x64"],
    ["ms-python.vscode-pylance", "2026.4.1", "ms-python.vscode-pylance-2026.4.1"],
    ["ms-python.debugpy", "2026.6.0", "ms-python.debugpy-2026.6.0-win32-x64"],
    ["ms-python.vscode-python-envs", "1.40.0", "ms-python.vscode-python-envs-1.40.0-win32-x64"],
  ];
  const installed = new Map<string, { manifest: { publisher: string; name: string; version: string; extensionPack?: string[] }; source: string; directory: string }>();
  for (const [expectedId, expectedVersion, directory] of pinned) {
    const source = path.join(cache, directory);
    const manifestPath = path.join(source, "package.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const actualId = `${manifest.publisher}.${manifest.name}`;
    assert.equal(actualId, expectedId, `Pinned VS Code extension ID at ${source}`);
    assert.equal(manifest.version, expectedVersion, `Pinned VS Code extension version at ${source}`);
    installed.set(expectedId, { manifest, source, directory });
  }
  const python = installed.get("ms-python.python")?.manifest;
  assert.ok(python);
  for (const dependency of python.extensionPack ?? []) {
    assert.ok(installed.has(dependency), `Pinned test extension cache must include declared Python extension pack dependency ${dependency}`);
  }
  for (const [extensionId, { source, directory }] of installed) {
    await fs.cp(source, path.join(destination, directory), { recursive: true, errorOnExist: true });
  }
  return [...installed.keys()];
}

async function crashDuringPublication(workspace: string, stubRoot: string, temporary: string) {
  const marker = path.join(temporary, "interrupted-publication.json");
  const child = spawn(process.execPath, [path.join(__dirname, "crashDuringGeneration.cjs"), workspace, stubRoot, marker], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  let spawnError: Error | undefined;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", value => { stderr += value; });
  child.on("error", error => { spawnError = error; });
  const stopChild = async () => {
    if (spawnError) return child.exitCode;
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    const [code] = await exited;
    return code;
  };
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null && !fsSync.existsSync(marker)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!fsSync.existsSync(marker)) {
    await stopChild();
    assert.fail(`The real generation writer did not reach the crash point: ${spawnError ?? stderr}`);
  }
  const interrupted = JSON.parse(await fs.readFile(marker, "utf8")) as { directory: string; file: string };
  const generations = path.resolve(stubRoot, "generations");
  const relative = path.relative(generations, interrupted.directory);
  assert.ok(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`),
    "The interrupted generation must stay under GraphQL Desk's managed directory");
  const code = await stopChild();
  assert.notEqual(code, 0, "The writer process must end before it can finish the manifest");
  assert.equal(fsSync.existsSync(path.join(interrupted.directory, "complete.json")), false,
    "The hard-stopped writer must leave an uncommitted generation");
  return { ...interrupted, bytes: await fs.readFile(interrupted.file) };
}

async function main() {
  const version = process.argv[2];
  assert.ok(["1.141.0", "1.142.0"].includes(version), "Choose a pinned host version");
  const suite = process.argv[3] || "features";
  assert.ok(["features", "standaloneDocuments", "renameProtocol", "managedFeedback", "discovery", "activation", "symbols", "ownedAnalysis", "factoryArtifacts", "typingMatrix", "mixedLists", "fragmentTyping", "factoryPrecision", "externalMappings", "parserOverlay", "malformedRecovery", "workspaceRemoval", "restartRecovery", "restartRecoveryChangedInputs", "lifecycle", "projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite), "Choose a known isolated suite");
  const factorySuite = ["factoryArtifacts", "typingMatrix", "mixedLists", "fragmentTyping", "factoryPrecision", "externalMappings", "parserOverlay", "malformedRecovery", "workspaceRemoval", "restartRecovery", "restartRecoveryChangedInputs", "lifecycle", "projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite);
  // Keep host fixtures under the project directory instead of the system temp folder.
  const temporaryRoot = path.resolve(__dirname, "../../.tmp/host");
  const cachePath = path.resolve(process.env.GRAPHQL_DESK_VSCODE_CACHE || path.join(__dirname, "../.cache/vscode-test"));
  await fs.mkdir(cachePath, { recursive: true });
  await fs.mkdir(temporaryRoot, { recursive: true });
  const temporary = await fs.mkdtemp(path.join(temporaryRoot, "graphql-desk-features-"));
  const osTemp = path.join(temporary, "os-temp");
  await fs.mkdir(osTemp);
  try {
    await runHost(version, suite, factorySuite, temporary, osTemp, cachePath);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    await assert.rejects(fs.access(osTemp), { code: "ENOENT" }, "Host operating-system temporary data must be removed");
    await assert.rejects(fs.access(temporary), { code: "ENOENT" }, "Host-test temporary data must be removed");
    for (const directory of [temporaryRoot, path.dirname(temporaryRoot)]) {
      try { await fs.rmdir(directory); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    }
  }
}

async function runHost(version: string, suite: string, factorySuite: boolean, temporary: string, osTemp: string, cachePath: string) {
  assert.deepEqual(await fs.readdir(temporary), ["os-temp"], "Every host run starts with only its owned operating-system temp directory");
  const workspace = path.join(temporary, "workspace");
  const profile = path.join(temporary, "profile");
  assert.equal(fsSync.existsSync(workspace), false, "The host workspace must not be reused");
  assert.equal(fsSync.existsSync(profile), false, "The host user-data directory must not be reused");
  const extensions = path.join(temporary, `extensions-${version}`);
  await fs.mkdir(extensions);
  assert.deepEqual(await fs.readdir(extensions), [], "Every host run starts with an empty extensions directory");
  const result = path.join(temporary, "result.json");
  const artifacts = path.join(temporary, "artifacts.json");
  const managedBase = factorySuite ? "live-typings" : "typings";
  const stubRoot = factorySuite ? path.join(workspace, ".graphql-desk", managedBase) : path.join(workspace, "owned_analysis_stubs");
  const python = process.env.GRAPHQL_DESK_PYTHON || path.resolve(__dirname, "..", "..", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  assert.ok(path.isAbsolute(python), "Choose an absolute trusted Python interpreter");
  const mappingFixture = suite === "externalMappings" ? await installMappingStub(python) : null;
  const mappingPackage = mappingFixture?.packageName;
  if (suite === "externalMappings") assert.ok(mappingPackage);
  const profileSettings = path.join(profile, "User");
  await fs.mkdir(profileSettings, { recursive: true });
  await fs.writeFile(path.join(profileSettings, "settings.json"), JSON.stringify({
    ...(["managedFeedback", "standaloneDocuments"].includes(suite) ? {} : { "graphqlDesk.managedPyright": false }),
    "extensions.autoUpdate": "off",
    "extensions.autoCheckUpdates": false,
    "telemetry.telemetryLevel": "off",
  }), { flag: "wx" });
  await fs.mkdir(path.join(workspace, ".vscode"), { recursive: true });
  await fs.writeFile(path.join(workspace, ".vscode", "settings.json"), JSON.stringify({
    "files.autoSave": "off",
    "python.defaultInterpreterPath": python,
    "graphqlDesk.pythonPath": factorySuite || suite === "standaloneDocuments" || suite === "managedFeedback" ? python : "",
    ...(suite === "managedFeedback" ? { "python.analysis.stubPath": "custom" } : {}),
    "python.experiments.enabled": false,
    "python.analysis.aiHoverSummaries": false,
    ...(suite === "ownedAnalysis" ? { "python.analysis.typeCheckingMode": "strict", "python.analysis.stubPath": stubRoot } : {}),
    ...(["projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite) ? { "python.analysis.stubPath": "python-custom-stubs" } : {}),
    ...(factorySuite || suite === "standaloneDocuments" ? { "python.analysis.typeCheckingMode": "strict" } : {}),
    ...(suite === "workspaceRemoval" ? { "python.analysis.stubPath": ".graphql-desk/live-typings" } : {}),
  }));
  if (suite === "projectConfig" || suite === "projectConfigEnvironment") await fs.writeFile(path.join(workspace, "pyrightconfig.json"), JSON.stringify({
    stubPath: "custom-stubs", extraPaths: ["vendor"], typeCheckingMode: "strict",
    ...(suite === "projectConfigEnvironment" ? { executionEnvironments: [{ root: ".", extraPaths: ["environment-vendor"] }] } : {}),
  }, null, 2));
  if (suite === "ownedAnalysis") {
    await fs.mkdir(stubRoot);
    const files = {
      "owned_analysis_stubs/preexisting.txt": "preserve",
      "generated.pyi": "from typing import TypedDict\nclass Result(TypedDict):\n    selected: str\ndef execute() -> Result: ...\n",
      "generated.py": "def execute():\n    raise NotImplementedError\n",
      "consumer.py": "import generated\nresult = generated.execute()\nselected = result['selected']\nneeds_str: str = selected\n",
      "user.py": "value = 1\n",
    };
    await Promise.all(Object.entries(files).map(([name, text]) => fs.writeFile(path.join(workspace, name), text)));
  }
  if (factorySuite) {
    await fs.mkdir(path.join(workspace, ".graphql-desk"));
    await fs.writeFile(path.join(workspace, ".graphql-desk", "keep.txt"), "preserve this user file");
    const sourcePath = path.join(workspace, "consumer.py");
    const source = suite === "factoryPrecision" ? [
      "from typing import Final, Literal, TypeVar",
      "from graphql_desk import TypedDocument",
      "from graphql_desk_generated.default import graphql",
      "from fragments import card",
      "R = TypeVar('R')",
      "V = TypeVar('V')",
      "def execute(document: TypedDocument[R, V], variables: V) -> R: ...",
      "# café 😀 keeps operand mapping honest after a non-BMP character",
      'SOURCE_LOOSE = "query SourceLoose { selected }"',
      'SOURCE_FINAL: Final = "query SourceFinal { selected }"',
      'SOURCE_LITERAL: Literal["query SourceLiteral { selected }"] = "query SourceLiteral { selected }"',
      'SELECTOR_LOOSE = "Second"',
      "loose_source_doc = graphql(SOURCE_LOOSE)",
      "final_source_doc = graphql(SOURCE_FINAL)",
      "literal_source_doc = graphql(SOURCE_LITERAL)",
      "loose_source_operation = loose_source_doc.operation_name",
      "final_source_operation = final_source_doc.operation_name",
      "literal_source_operation = literal_source_doc.operation_name",
      'loose_operation_doc = graphql("query First { selected } query Second($limit: Int!) { count(limit: $limit) }", operation=SELECTOR_LOOSE)',
      'precise_operation_doc = graphql("query First { selected } query Second($limit: Int!) { count(limit: $limit) }", operation="Second")',
      "loose_operation_name = loose_operation_doc.operation_name",
      'loose_fragment_doc = graphql("query FragmentList { user { id ...Card } }", [card])',
      'tuple_fragment_doc = graphql("query FragmentTuple { user { id ...Card } }", (card,))',
      "loose_source_result = execute(loose_source_doc, {})",
      "final_source_result = execute(final_source_doc, {})",
      "final_source_value = final_source_result['selected']",
      "final_source_ok: str = final_source_value",
      "final_source_bad: int = final_source_value",
      "literal_source_result = execute(literal_source_doc, {})",
      "literal_source_value = literal_source_result['selected']",
      "literal_source_ok: str = literal_source_value",
      "literal_source_bad: int = literal_source_value",
      "loose_operation_result = execute(loose_operation_doc, {'limit': 1})",
      "precise_operation_result = execute(precise_operation_doc, {'limit': 1})",
      "precise_operation_name = precise_operation_doc.operation_name",
      "precise_operation_value = precise_operation_result['count']",
      "precise_operation_ok: int = precise_operation_value",
      "precise_operation_bad: str = precise_operation_value",
      "precise_operation_bad_variables = execute(precise_operation_doc, {'limit': 'bad'})",
      "loose_fragment_result = execute(loose_fragment_doc, {})",
      "loose_operation_value = loose_operation_result['count']",
      "tuple_fragment_result = execute(tuple_fragment_doc, {})",
      "tuple_fragment_id = tuple_fragment_result['user']['id']",
      "loose_fragment_id = loose_fragment_result['user']['id']",
      "tuple_fragment_id_ok: str = tuple_fragment_id",
      "tuple_fragment_id_bad: int = tuple_fragment_id",
      "from graphql_desk_generated.sources.fragments import read_card",
      "loose_fragment_name = read_card(loose_fragment_result['user'])['name']",
      "tuple_fragment_name = read_card(tuple_fragment_result['user'])['name']",
      "tuple_fragment_name_ok: str = tuple_fragment_name",
      "tuple_fragment_name_bad: int = tuple_fragment_name",
      "",
    ].join("\n") : [
      "from graphql_desk import TypedDocument",
      "from graphql_desk_generated.default import graphql",
      ...(suite === "fragmentTyping" ? ["from fragments import card, inner, outer", "from graphql_desk.testing import read_result", "from graphql_desk.typed_document import TypedDocument as CarrierDocument", "from graphql_desk.fragment_refs import FixtureDocument as CarrierBase", "from graphql import parse as graphql_parse", "from graphql_desk_generated.sources.consumer import FragmentDocResult, FragmentDocVariables"] : []),
      "from typing import TypeVar",
      ...(suite === "externalMappings" ? [
        "from graphql_desk_generated.beta import graphql as beta",
        `from ${mappingPackage}.alpha import AlphaDateInput, AlphaDateOutput, AlphaColor`,
        `from ${mappingPackage}.beta import BetaDateInput, BetaDateOutput, BetaColor`,
      ] : []),
      "R = TypeVar('R')",
      "V = TypeVar('V')",
      "def execute(document: TypedDocument[R, V], variables: V) -> R: ...",
      "doc = graphql('query Pick($limit: Int!) { selected count(limit: $limit) }')",
      "result = execute(doc, {'limit': 1})",
      "selected = result['selected']",
      "count = result['count']",
      "needs_str: str = selected",
      "wrong = execute(doc, {'limit': 'bad'})",
      ...(suite === "externalMappings" ? [
        "mapped_doc = graphql('query Mapped($date: ExternalDate!, $color: ExternalColor!) { externalDate(value: $date) externalColor(value: $color) }')",
        "mapped_result = execute(mapped_doc, {'date': AlphaDateInput(), 'color': AlphaColor.RED})",
        "mapped_date = mapped_result['externalDate']",
        "mapped_color = mapped_result['externalColor']",
        "mapped_date_ok: AlphaDateOutput = mapped_date",
        "mapped_color_ok: AlphaColor = mapped_color",
        "mapped_date_bad: str = mapped_date",
        "mapped_color_bad: str = mapped_color",
        "mapped_wrong_date = execute(mapped_doc, {'date': AlphaDateOutput(), 'color': AlphaColor.RED})",
        "mapped_wrong_color = execute(mapped_doc, {'date': AlphaDateInput(), 'color': 'RED'})",
        "beta_mapped_doc = beta('query BetaMapped($date: ExternalDate!, $color: ExternalColor!) { externalDate(value: $date) externalColor(value: $color) }')",
        "beta_mapped_result = execute(beta_mapped_doc, {'date': BetaDateInput(), 'color': BetaColor.BLUE})",
        "beta_mapped_date = beta_mapped_result['externalDate']",
        "beta_mapped_color = beta_mapped_result['externalColor']",
        "beta_mapped_date_ok: BetaDateOutput = beta_mapped_date",
        "beta_mapped_color_ok: BetaColor = beta_mapped_color",
        "beta_mapped_date_bad: str = beta_mapped_date",
        "beta_mapped_color_bad: str = beta_mapped_color",
        "mapped_cross_input = execute(mapped_doc, {'date': BetaDateInput(), 'color': BetaColor.RED})",
        "beta_cross_input = execute(beta_mapped_doc, {'date': AlphaDateInput(), 'color': AlphaColor.RED})",
        "mapped_cross_date_result: AlphaDateOutput = beta_mapped_date",
        "beta_cross_date_result: BetaDateOutput = mapped_date",
        "mapped_cross_color_result: AlphaColor = beta_mapped_color",
        "beta_cross_color_result: BetaColor = mapped_color",
      ] : []),
      "other_doc = graphql('query Other { user { id } }')",
      "other_result = execute(other_doc, {})",
      "other_id = other_result['user']['id']",
      "other_needs_id: str = other_id",
      ...(suite === "typingMatrix" ? [
        "nested_doc = graphql('query Nested { alias: nested }')",
        "nested_result = execute(nested_doc, {})",
        "nested_value = nested_result['alias']",
        "nested_bad: str = nested_value",
        "nullable_doc = graphql('query Nullable { nullable }')",
        "nullable_result = execute(nullable_doc, {})",
        "nullable_value = nullable_result['nullable']",
        "nullable_bad: list[str] = nullable_value",
        "defaults_doc = graphql('query Defaults($limit: Int! = 1) { count(limit: $limit) }')",
        "defaults_result = execute(defaults_doc, {})",
        "defaults_bad = execute(defaults_doc, {'limit': None})",
      ] : []),
      ...(suite === "mixedLists" ? [
        "nullable_list_doc = graphql('query NullableList { nullableList }')",
        "nullable_list_result = execute(nullable_list_doc, {})",
        "nullable_list_value = nullable_list_result['nullableList']",
        "nullable_list_ok: list[str] | None = nullable_list_value",
        "nullable_list_bad: list[str] = nullable_list_value",
        "nullable_items_doc = graphql('query NullableItems { nullableItems }')",
        "nullable_items_result = execute(nullable_items_doc, {})",
        "nullable_items_value = nullable_items_result['nullableItems']",
        "nullable_items_ok: list[str | None] = nullable_items_value",
        "nullable_items_bad: list[str] = nullable_items_value",
      ] : []),
      ...(suite === "fragmentTyping" ? [
        "constructed_document: TypedDocument[FragmentDocResult, FragmentDocVariables] = TypedDocument(graphql_parse('query FragmentRead($limit: Int!) { count(limit: $limit) }'), 'FragmentRead', schema_name='default', persisted_id='doc-1')",
        "constructed_document.ast = graphql_parse('query { user { id } }')",
        "bad_document_ast = TypedDocument('not a DocumentNode')",
        "bad_document_keyword_position = TypedDocument(graphql_parse('query { user { id } }'), 'Query', 'default')",
        "basic_doc = graphql('query Basic($limit: Int!) { count(limit: $limit) }')",
        "basic_result = execute(basic_doc, {'limit': 1})",
        "basic_wrong = execute(basic_doc, {'limit': 'bad'})",
        "fragment_doc = graphql('query FragmentRead($limit: Int!) { count(limit: $limit) user { id ...Card } }', (card,))",
        "fragment_doc_carrier: TypedDocument[FragmentDocResult, FragmentDocVariables] = fragment_doc",
        "fragment_result = execute(fragment_doc, {'limit': 1})",
        "bad_fragment_result = execute(fragment_doc, {'limit': 'wrong'})",
        "hidden_name = fragment_result['user']['name']",
        "from graphql_desk_generated.sources.fragments import read_card",
        "visible_name = read_card(fragment_result['user'])['name']",
        "fragment_name_ok: str = visible_name",
        "helper_doc = graphql('query HelperRead { user { id ...Outer } }', (outer, inner))",
        "partial_helper = read_result(helper_doc, {'user': {'id': 'u', 'name': 'Ada'}}, (outer,))",
        "partial_id = partial_helper['user']['id']",
        "partial_id_ok: str = partial_id",
        "partial_name = partial_helper['user']['name']",
        "complete_helper = read_result(helper_doc, {'user': {'id': 'u', 'name': 'Ada'}}, (outer, inner))",
        "complete_name = complete_helper['user']['name']",
        "complete_name_ok: str = complete_name",
      ] : []),
      "",
    ].join("\n");
    const shapeFields = ["typingMatrix", "mixedLists"].includes(suite)
      ? ` nested: [[String!]!]! nullable: [String]${suite === "mixedLists" ? " nullableList: [String!] nullableItems: [String]!" : ""}` : "";
    await Promise.all([
      fs.writeFile(path.join(workspace, "pyproject.toml"), suite === "externalMappings"
        ? `[tool.graphql-desk]\ngenerated_package = "graphql_desk_generated"\n[[tool.graphql-desk.schemas]]\nname = "default"\nschema = "schema.graphql"\nschema_output = "graphql_desk_generated/default.pyi"\nscalars = { ExternalDate = { input = "${mappingPackage}.alpha.AlphaDateInput", output = "${mappingPackage}.alpha.AlphaDateOutput" } }\nenums = { ExternalColor = "${mappingPackage}.alpha.AlphaColor" }\n[[tool.graphql-desk.schemas]]\nname = "beta"\nschema = "beta.graphql"\nschema_output = "graphql_desk_generated/beta.pyi"\nscalars = { ExternalDate = { input = "${mappingPackage}.beta.BetaDateInput", output = "${mappingPackage}.beta.BetaDateOutput" } }\nenums = { ExternalColor = "${mappingPackage}.beta.BetaColor" }\n`
        : `[tool.graphql-desk]\nschema="schema.graphql"\nschema_output="graphql_desk_generated/default.pyi"\n${["projectConfig", "projectConfigEnvironment"].includes(suite) ? '[tool.pyright]\nstubPath = "toml-ignored"\n' : ""}${suite === "projectConfigToml" ? '[tool.pyright]\nstubPath = "custom-stubs"\nextraPaths = ["vendor"]\n[[tool.pyright.executionEnvironments]]\nroot = "."\nextraPaths = ["environment-vendor"]\n' : ""}`),
      fs.writeFile(path.join(workspace, "schema.graphql"), `${suite === "externalMappings" ? "scalar ExternalDate\nenum ExternalColor { RED BLUE }\n" : ""}type User { id: ID! name: String! }\ntype Query { selected: String! count(limit: Int!): Int! user: User!${suite === "externalMappings" ? " externalDate(value: ExternalDate!): ExternalDate! externalColor(value: ExternalColor!): ExternalColor!" : ""}${shapeFields} }\n`),
      ...(suite === "externalMappings" ? [fs.writeFile(path.join(workspace, "beta.graphql"),
        "scalar ExternalDate\nenum ExternalColor { RED BLUE }\n" +
        "type User { id: ID! name: String! }\n" +
        "type Query { selected: String! count(limit: Int!): Int! user: User! " +
        "externalDate(value: ExternalDate!): ExternalDate! " +
        "externalColor(value: ExternalColor!): ExternalColor! }\n") ] : []),
      fs.writeFile(sourcePath, suite === "factoryPrecision" ? source.replace(/\n/g, "\r\n") : source),
      ...(suite === "typingMatrix" ? [fs.writeFile(path.join(workspace, "operation_semantics.py"),
        "from graphql_desk_generated.default import graphql\nseed = graphql('query Seed { selected }')\n")] : []),
      ...(["typingMatrix", "parserOverlay"].includes(suite) ? [fs.writeFile(path.join(workspace, "parser_consumer.py"),
        "from graphql_desk import parse\ndocument = parse('query ParserQuery { selected }')\nparsed_name = document.definitions[0].name.value\n")] : []),
      fs.writeFile(path.join(workspace, "fragments.py"), suite === "fragmentTyping"
        ? "from graphql_desk_generated.default import graphql\ninner = graphql('fragment Inner on User { name }')\ncard = graphql('fragment Card on User { name }')\nouter = graphql('fragment Outer on User { id ...Inner }', (inner,))\n"
        : "from graphql_desk_generated.default import graphql\ncard = graphql('fragment Card on User { name }')\n"),
      ...(suite === "lifecycle" ? [fs.writeFile(path.join(workspace, "lifecycle_calls.py"), "from graphql_desk_generated.default import graphql\nextra = graphql('query Extra { user { id } }')\n")] : []),
      ...(suite === "lifecycle" ? [fs.writeFile(path.join(workspace, "preserved_user.py"), "value = 'saved'\n")] : []),
    ]);
    // The test workspaces live under the checkout, so give them a project boundary instead of inheriting the checkout's Pyright config.
    if (factorySuite && !["projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite)) {
      await fs.writeFile(path.join(workspace, "pyrightconfig.json"), JSON.stringify({
        extraPaths: ["vendor"], typeCheckingMode: "strict",
      }));
    }
    const runtimePackage = path.join(workspace, "graphql_desk_generated");
    await fs.mkdir(path.join(runtimePackage, "sources"), { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(runtimePackage, "__init__.py"), ""),
      fs.writeFile(path.join(runtimePackage, "default.py"), 'from graphql_desk import init_graphql\ngraphql = init_graphql("default")\n'),
      ...(suite === "externalMappings" ? [fs.writeFile(path.join(runtimePackage, "beta.py"),
        'from graphql_desk import init_graphql\ngraphql = init_graphql("beta")\n')] : []),
      fs.writeFile(path.join(runtimePackage, "sources", "__init__.py"), ""),
      fs.writeFile(path.join(runtimePackage, "sources", "fragments.py"), [
        "from graphql_desk_generated.default import graphql",
        "card = graphql('fragment Card on User { name }')",
        "def read_card(data): return data",
        "",
      ].join("\n")),
    ]);
    const generated = generatedFactoryFiles(python, workspace, sourcePath,
      ["typingMatrix", "mixedLists", "fragmentTyping"].includes(suite), suite === "externalMappings", suite === "mixedLists",
      ["fragmentTyping", "factoryPrecision"].includes(suite) ? path.join(workspace, "fragments.py") : null);
    await fs.writeFile(artifacts, JSON.stringify(generated));
    console.log(`Captured ${generated.initial.length} initial and ${generated.nullable.length} nullable factory stub files.`);
  }
  const isolation = [`--user-data-dir=${profile}`, `--extensions-dir=${extensions}`, `--shared-data-dir=${path.join(temporary, "shared")}`];
  let launchTarget = workspace;
  let precisionRemovedWorkspace;
  if (suite === "factoryPrecision") {
    precisionRemovedWorkspace = path.join(temporary, "factory-precision-removed");
    await fs.mkdir(path.join(precisionRemovedWorkspace, ".vscode"), { recursive: true });
    await fs.mkdir(path.join(precisionRemovedWorkspace, ".graphql-desk"));
    // Copy the pristine fixture before activation can rotate its project config.
    for (const name of ["pyproject.toml", "pyrightconfig.json", "schema.graphql", "consumer.py", "fragments.py"]) {
      await fs.copyFile(path.join(workspace, name), path.join(precisionRemovedWorkspace, name));
    }
    await fs.copyFile(path.join(workspace, ".graphql-desk", "keep.txt"), path.join(precisionRemovedWorkspace, ".graphql-desk", "keep.txt"));
    await fs.writeFile(path.join(precisionRemovedWorkspace, ".vscode", "settings.json"), JSON.stringify({
      "python.defaultInterpreterPath": python,
      "graphqlDesk.pythonPath": python,
      "python.analysis.typeCheckingMode": "strict",
      "python.analysis.stubPath": "python-custom-stubs",
    }, null, 2));
    await fs.cp(path.join(workspace, "graphql_desk_generated"), path.join(precisionRemovedWorkspace, "graphql_desk_generated"), { recursive: true });
    const pristineConfig = JSON.parse(await fs.readFile(path.join(precisionRemovedWorkspace, "pyrightconfig.json"), "utf8"));
    assert.deepEqual(pristineConfig, { extraPaths: ["vendor"], typeCheckingMode: "strict" },
      "The second project starts with its original config, without a managed generation or owner");
    const managedEntries = await fs.readdir(path.join(precisionRemovedWorkspace, ".graphql-desk"));
    assert.deepEqual(managedEntries, ["keep.txt"], "No first-project ownership or managed files cross into the second project");
    console.log(`Factory precision second-project setup: ${JSON.stringify({ config: pristineConfig, managedEntries })}`);
    launchTarget = path.join(temporary, "factory-precision.code-workspace");
    await fs.writeFile(launchTarget, JSON.stringify({
      folders: [{ path: workspace }, { path: precisionRemovedWorkspace }],
      settings: JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8")),
    }));
  }
  if (suite === "workspaceRemoval") {
    const removedWorkspace = path.join(temporary, "removed-workspace");
    await fs.mkdir(removedWorkspace);
    launchTarget = path.join(temporary, "lifecycle.code-workspace");
    await fs.writeFile(launchTarget, JSON.stringify({
      folders: [{ path: workspace }, { path: removedWorkspace }],
      settings: JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8")),
    }));
  }
  if (!["discovery", "renameProtocol", "managedFeedback"].includes(suite)) {
    if (process.env.GRAPHQL_DESK_VSCODE_EXTENSION_CACHE) {
      await preparePinnedPythonExtensions(process.env.GRAPHQL_DESK_VSCODE_EXTENSION_CACHE, extensions);
    } else {
      for (const extension of ["ms-python.python@2026.10.0", "ms-python.vscode-pylance@2026.4.1"]) {
        await runVSCodeCommand([...isolation, "--install-extension", extension, "--force"], {
          version,
          cachePath,
          spawn: { env: { ...process.env, TEMP: osTemp, TMP: osTemp } },
        });
      }
    }
  }
  let developmentPath = path.resolve(__dirname, "..");
  if (factorySuite) {
    // Keep the retired producer in an isolated component fixture. It is not
    // distributed and cannot be selected by an installed extension setting.
    console.log("Historical Pylance component regression (not a product live typing test):", suite);
    const manifest = JSON.parse(await fs.readFile(path.join(developmentPath, "package.json"), "utf8"));
    developmentPath = path.join(temporary, "legacy-component");
    await fs.mkdir(developmentPath);
    await fs.writeFile(path.join(developmentPath, "package.json"), JSON.stringify({ ...manifest, main: "./index.cjs" }));
    // Resolve from the host entry so Windows uses the same drive case and
    // module cache as the observers loaded by VS Code.
    const entry = path.relative(developmentPath, require.resolve("./legacyExtension.cjs"));
    await fs.writeFile(path.join(developmentPath, "index.cjs"), 'module.exports = require(' + JSON.stringify(entry) + ');');
  }
  if (suite === "ownedAnalysis") {
    // The component fixture owns the entire stub directory.
    developmentPath = path.join(temporary, "owned-analysis-component");
    await fs.mkdir(developmentPath);
    await fs.writeFile(path.join(developmentPath, "package.json"), JSON.stringify({
      name: "owned-analysis-component", publisher: "graphql-desk-test", version: "0.0.0",
      engines: { vscode: version },
    }));
  }
  const options = {
    version,
    cachePath,
    extensionDevelopmentPath: developmentPath,
    extensionTestsPath: path.join(__dirname, `${suite === "symbols" ? "activation" : suite === "restartRecoveryChangedInputs" ? "restartRecovery" : ["projectConfigToml", "projectConfigEnvironment"].includes(suite) ? "projectConfig" : ["parserOverlay", "externalMappings", "mixedLists", "fragmentTyping"].includes(suite) ? "typingMatrix" : suite}.host.cjs`),
    extensionTestsEnv: {
      GRAPHQL_DESK_TEST_WORKSPACE: workspace,
      GRAPHQL_DESK_TEST_EXTENSIONS: extensions,
      GRAPHQL_DESK_TEST_TEMP_ROOT: temporary,
      TEMP: osTemp,
      TMP: osTemp,
      GRAPHQL_DESK_TEST_REMOVED_WORKSPACE: precisionRemovedWorkspace || "",
      GRAPHQL_DESK_TEST_PROFILE: profile,
      GRAPHQL_DESK_RESULT_PATH: result,
      GRAPHQL_DESK_PYTHON: python,
      GRAPHQL_DESK_ALTERNATE_PYTHON: process.env.GRAPHQL_DESK_ALTERNATE_PYTHON || "",
      GRAPHQL_DESK_HOST_VERSION: version,
      GRAPHQL_DESK_TEST_SUITE: suite,
      GRAPHQL_DESK_STUB_ROOT: stubRoot,
      GRAPHQL_DESK_ARTIFACTS_PATH: artifacts,
      GRAPHQL_DESK_SYMBOLS_ONLY: suite === "symbols" ? "1" : "",
      GRAPHQL_DESK_TEST_NODE_PATH: process.env.NODE_PATH || "",
    },
    launchArgs: [launchTarget, ...isolation, "--disable-updates", "--disable-telemetry", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust"],
  };
  const projectConfigRestart = ["projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite);
  const sessions = suite === "restartRecovery" ? ["before-restart", "after-restart"]
    : suite === "restartRecoveryChangedInputs" ? ["before-restart", "after-input-change"] : [null];
  let beforeRestart: HostObservation | undefined;
  let interruptedGenerationFile: string | undefined;
  let interruptedPublication: Awaited<ReturnType<typeof crashDuringPublication>> | undefined;
  let selectedGenerationBeforeRestart: string | undefined;
  let selectedGenerationFilesBeforeRestart: StubFile[] | undefined;
  let userFilesBeforeInterruption: Map<string, Buffer> | undefined;
  for (const phase of sessions) {
    const sessionEnv = phase ? { ...options.extensionTestsEnv, GRAPHQL_DESK_RESTART_PHASE: phase } : options.extensionTestsEnv;
    try {
      if (projectConfigRestart) {
        // --extensionTestsPath forces VS Code's workspace database into memory.
        const executable = await downloadAndUnzipVSCode({ version, cachePath });
        const run = spawnSync(python, ["-m", "scripts.check_project_config_restart", executable,
          `--extensionDevelopmentPath=${options.extensionDevelopmentPath}`,
          `--extensionDevelopmentPath=${path.join(__dirname, "projectConfigDriver")}`, ...options.launchArgs], {
          cwd: path.resolve(__dirname, "../.."), env: { ...process.env, ...sessionEnv }, stdio: "inherit",
        });
        if (run.error) throw run.error;
        assert.equal(run.status, 0, "Persistent VS Code project-config host failed");
      } else await runTests({ ...options, extensionTestsEnv: sessionEnv });
    } catch (error) {
      try {
        const observed = JSON.parse(await fs.readFile(result, "utf8")) as HostObservation;
        const debug = observed.lifecycle?.debug;
        const pylanceLogLines: string[] = [];
        async function readPylanceLogs(directory: string) {
          for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) await readPylanceLogs(file);
            else if (entry.isFile() && /\.log$/i.test(entry.name)) {
              const text = await fs.readFile(file, "utf8").catch(() => "");
              const pythonServerLog = /python language server/i.test(entry.name);
              for (const line of text.split(/\r?\n/)) if (pythonServerLog ||
                  (suite === "managedFeedback" && /GraphQL Desk trace|Live typing skipped|Managed Pyright/i.test(line)) ||
                  /stub.?path|graphql_desk|pyrightconfig|pyproject\.toml/i.test(line)) {
                pylanceLogLines.push(`${entry.name}: ${line}`);
              }
            }
          }
        }
        await readPylanceLogs(path.join(profile, "logs"));
        console.error(`Host test evidence: ${JSON.stringify({
          outcome: observed.outcome,
          error: observed.error,
          progress: observed.progress,
          probes: Object.fromEntries(Object.entries(observed.lifecycle || {}).filter(([key]) => /probe/i.test(key))),
          trace: observed.lifecycle?.coldTrace?.slice(-60),
          skipTraces: observed.lifecycle?.skipTraces?.slice(-30),
          pylanceLogLines: pylanceLogLines.slice(-120),
          pylanceFailure: observed.pylance?.failureEvidence,
          debug: debug && {
            sourceChanges: debug.sourceChanges,
            stubPath: debug.stubPath,
            readError: debug.readError,
            types: debug.types,
            requests: debug.requests?.slice(-8),
            publications: debug.publications?.slice(-8),
            refreshCallbacks: debug.refreshCallbacks?.slice(-8),
            artifactCalls: debug.artifactCalls?.slice(-8),
            skipReasons: debug.skipReasons?.slice(-16),
          },
        })}`);
      } catch { /* The extension host may fail before it writes its result file. */ }
      throw error;
    } finally {
      if (mappingFixtureCleanup) {
        await mappingFixtureCleanup();
        mappingFixtureCleanup = undefined;
      }
    }
    if (phase === "before-restart") {
      beforeRestart = JSON.parse(await fs.readFile(result, "utf8")) as HostObservation;
      assert.equal(beforeRestart.outcome, "owned-output-restart-observed");
      const oldStubPath = beforeRestart.lifecycle.stubPath;
      assert.ok(oldStubPath);
      assert.ok(oldStubPath.includes("generations"), "The first host must select a complete owned generation");
      selectedGenerationBeforeRestart = path.resolve(workspace, oldStubPath);
      await fs.access(path.join(selectedGenerationBeforeRestart, "complete.json"));
      selectedGenerationFilesBeforeRestart = await readStubFiles(selectedGenerationBeforeRestart);
      if (suite === "restartRecovery") {
        userFilesBeforeInterruption = new Map(await Promise.all([
          ".vscode/settings.json", "pyproject.toml", "schema.graphql", "consumer.py",
          "graphql_desk_generated/default.py", "graphql_desk_generated/sources/fragments.py", ".graphql-desk/keep.txt",
        ].map(async name => [name, await fs.readFile(path.join(workspace, name))] as const)));
        const settingsBytes = userFilesBeforeInterruption.get(".vscode/settings.json");
        assert.ok(settingsBytes);
        const settings = JSON.parse(settingsBytes.toString("utf8"));
        delete settings["python.analysis.stubPath"];
        userFilesBeforeInterruption.set(".vscode/settings.json", Buffer.from(JSON.stringify(settings)));
      }
      interruptedPublication = await crashDuringPublication(workspace, stubRoot, temporary);
      interruptedGenerationFile = interruptedPublication.file;
      if (suite === "restartRecoveryChangedInputs") {
        await fs.writeFile(path.join(workspace, "schema.graphql"),
          "type User { id: ID! name: String! }\ntype Query { count(limit: Int!): Int! user: User! }\n");
      }
    }
  }
  const observed = JSON.parse(await fs.readFile(result, "utf8")) as HostObservation;
  if (suite === "managedFeedback") {
    assert.equal(observed.outcome, "managed-feedback-observed");
    assert.deepEqual(await fs.readdir(path.join(workspace, ".graphql-desk")), ["keep.txt"]);
    assert.equal(await fs.readFile(path.join(workspace, ".graphql-desk", "keep.txt"), "utf8"), "mine");
    assert.equal(JSON.parse(await fs.readFile(path.join(workspace, ".vscode/settings.json"), "utf8"))["python.analysis.stubPath"], "custom");
    return;
  }
  if (suite === "standaloneDocuments") {
    await assert.rejects(fs.stat(path.join(workspace, ".graphql-desk", "reader-managed")), { code: "ENOENT" });
    const settings = JSON.parse(await fs.readFile(path.join(workspace, ".vscode/settings.json"), "utf8"));
    assert.equal(settings["python.analysis.stubPath"], undefined);
  }
  if (observed.lifecycle) observed.lifecycle.freshWorkspaceUserDataAndExtensions = true;
  else observed.isolatedHostDirectoriesFresh = true;
  if (suite === "restartRecovery") {
    assert.ok(beforeRestart && interruptedPublication && interruptedGenerationFile && selectedGenerationBeforeRestart && userFilesBeforeInterruption);
    assert.ok(observed.lifecycle?.stubPath);
    observed.lifecycle.beforeRestartHost = beforeRestart.host;
    observed.lifecycle.afterRestartHost = observed.host;
    observed.lifecycle.beforeRestartStubPath = beforeRestart.lifecycle.stubPath;
    observed.lifecycle.writerProcessKilledDuringPublication = true;
    const selectedAfterRestart = path.resolve(workspace, observed.lifecycle.stubPath);
    assert.notEqual(selectedAfterRestart, interruptedPublication.directory, "Restart cannot select an incomplete generation");
    await fs.access(path.join(selectedAfterRestart, "complete.json"));
    assert.deepEqual(await readStubFiles(selectedGenerationBeforeRestart), selectedGenerationFilesBeforeRestart,
      "The previous complete generation remains unchanged across the interrupted publication");
    observed.lifecycle.processRestartSelectedCompleteGeneration = true;
    observed.lifecycle.previousCompleteGenerationUnchanged = true;
    assert.deepEqual(await fs.readFile(interruptedGenerationFile), interruptedPublication.bytes,
      "Recovery must ignore and preserve the artifact written before the publisher process was killed");
    await assert.rejects(fs.access(path.join(interruptedPublication.directory, "complete.json")), { code: "ENOENT" });
    observed.lifecycle.abandonedGenerationIgnoredAndPreserved = true;
    assert.equal(await fs.readFile(path.join(workspace, ".graphql-desk", "keep.txt"), "utf8"), "preserve this user file");
    observed.lifecycle.userFilePreserved = true;
    for (const [name, bytes] of userFilesBeforeInterruption) {
      let actual = await fs.readFile(path.join(workspace, name));
      if (name === ".vscode/settings.json") {
        const settings = JSON.parse(actual.toString("utf8"));
        assert.ok(settings["python.analysis.stubPath"].replaceAll("\\", "/").startsWith(`.graphql-desk/${managedBase}/generations/g-`),
          "Only GraphQL Desk's managed stubPath may rotate during restart recovery");
        delete settings["python.analysis.stubPath"];
        actual = Buffer.from(JSON.stringify(settings));
      }
      assert.deepEqual(actual, bytes, `${name} must survive interrupted publication and restart`);
    }
    observed.lifecycle.preExistingFilesPreserved = [...userFilesBeforeInterruption.keys()];
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  } else if (suite === "restartRecoveryChangedInputs") {
    assert.ok(beforeRestart && interruptedPublication && interruptedGenerationFile && selectedGenerationBeforeRestart);
    assert.ok(observed.lifecycle?.stubPath);
    assert.equal(observed.outcome, "owned-output-restart-observed");
    observed.lifecycle.beforeRestartHost = beforeRestart.host;
    observed.lifecycle.afterRestartHost = observed.host;
    observed.lifecycle.writerProcessKilledDuringPublication = true;
    const selectedAfterRestart = path.resolve(workspace, observed.lifecycle.stubPath);
    assert.notEqual(selectedAfterRestart, interruptedPublication.directory, "Restart cannot select an incomplete generation");
    await fs.access(path.join(selectedAfterRestart, "complete.json"));
    observed.lifecycle.processRestartSelectedCompleteGeneration = true;
    assert.deepEqual(await readStubFiles(selectedGenerationBeforeRestart), selectedGenerationFilesBeforeRestart,
      "The previous complete generation remains unchanged across the interrupted publication");
    observed.lifecycle.previousCompleteGenerationUnchanged = true;
    assert.ok(observed.lifecycle.staleInputQuarantined && observed.lifecycle.changedInputRepair,
      "Changed-input restart must quarantine stale output and recover after repair");
    assert.deepEqual(await fs.readFile(interruptedGenerationFile), interruptedPublication.bytes,
      "Recovery must ignore and preserve the artifact written before the publisher process was killed");
    await assert.rejects(fs.access(path.join(interruptedPublication.directory, "complete.json")), { code: "ENOENT" });
    observed.lifecycle.abandonedGenerationIgnoredAndPreserved = true;
    assert.equal(await fs.readFile(path.join(workspace, ".graphql-desk", "keep.txt"), "utf8"), "preserve this user file");
    observed.lifecycle.userFilePreserved = true;
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  } else if (suite === "workspaceRemoval") {
    const project = JSON.parse(await fs.readFile(path.join(workspace, "pyrightconfig.json"), "utf8"));
    const settings = JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8"));
    assert.equal(settings["python.analysis.stubPath"], project.stubPath);
    assert.equal(settings["files.autoSave"], "off");
    assert.deepEqual(project.extraPaths, ["vendor", "typings"]);
    const selected = path.resolve(workspace, project.stubPath);
    assert.equal(path.dirname(selected), path.join(stubRoot, "generations"));
    await fs.access(path.join(selected, "complete.json"));
    await fs.access(path.join(selected, "graphql_desk_generated", "default.pyi"));
    assert.equal(await fs.readFile(path.join(workspace, ".graphql-desk", "keep.txt"), "utf8"), "preserve this user file");
    observed.lifecycle.ownedArtifactsRemoved = true;
    observed.lifecycle.userConfigurationPreserved = true;
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  } else if (["typingMatrix", "mixedLists"].includes(suite)) {
    const project = JSON.parse(await fs.readFile(path.join(workspace, "pyrightconfig.json"), "utf8"));
    assert.match(project.stubPath.replaceAll("\\", "/"), /^\.graphql-desk\/live-typings\/generations\/g-/,
      "GraphQL Desk publishes through the effective project config");
    assert.deepEqual(project.extraPaths, ["vendor", "typings"], "GraphQL Desk preserves project extraPaths and Pyright's default stub root");
    const settings = JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8"));
    assert.equal(settings["python.analysis.stubPath"], project.stubPath,
      "Pylance uses the same complete generation as the project config");
    const generations = await fs.readdir(path.join(stubRoot, "generations"));
    assert.ok(generations.some(name => name.startsWith("g-") && fsSync.existsSync(path.join(stubRoot, "generations", name, "complete.json"))),
      "A complete immutable generation is selected");
    observed.lifecycle.managedProjectStubPath = project.stubPath;
    observed.lifecycle.preservedProjectExtraPaths = project.extraPaths;
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  } else if (["projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite)) {
    assert.equal(observed.outcome, "project-config-live-typing-observed");
    const toml = await fs.readFile(path.join(workspace, "pyproject.toml"), "utf8");
    const project = suite !== "projectConfigToml" ? JSON.parse(await fs.readFile(path.join(workspace, "pyrightconfig.json"), "utf8")) : null;
    if (suite !== "projectConfigToml") {
      console.log(`Project config lifecycle: ${JSON.stringify({ project, lifecycle: observed.lifecycle })}`);
      assert.equal(project.stubPath, "custom-stubs", "Deactivation restores the original project stubPath");
      assert.deepEqual(project.extraPaths, ["vendor"], "Deactivation preserves the user extraPaths");
      if (suite === "projectConfigEnvironment") assert.deepEqual(project.executionEnvironments[0].extraPaths, ["environment-vendor"]);
      assert.match(toml, /stubPath = "toml-ignored"/, "The lower-precedence TOML setting stays untouched");
    } else {
      assert.match(toml, /stubPath = "custom-stubs"/);
      assert.match(toml, /extraPaths = \["vendor"\]/);
      assert.match(toml, /extraPaths = \["environment-vendor"\]/);
    }
    const settings = JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8"));
    assert.equal(settings["python.analysis.stubPath"], "python-custom-stubs", "Deactivation restores Pylance's original workspace stubPath");
    observed.lifecycle = { restoredProjectStubPath: project?.stubPath ?? "custom-stubs", preservedExtraPaths: project?.extraPaths ?? ["vendor"],
      lowerPrecedenceTomlUntouched: suite !== "projectConfigToml", managedConfigGeneration: observed.managedConfigGeneration,
      initialPylanceType: observed.initialPylanceType, refreshedPylanceType: observed.refreshedPylanceType };
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  } else if (factorySuite) {
    assert.ok(observed.lifecycle);
    if (["factoryArtifacts", "typingMatrix", "mixedLists", "fragmentTyping", "factoryPrecision", "externalMappings", "malformedRecovery"].includes(suite)) {
      const selectedStubRoot = path.resolve(workspace, JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8"))["python.analysis.stubPath"]);
      await fs.access(path.join(selectedStubRoot, "complete.json"));
      await fs.access(path.join(selectedStubRoot, "graphql_desk_generated", "default.pyi"));
    } else if (suite === "parserOverlay") {
      assert.ok(observed.lifecycle.activeStubRoot);
      await fs.access(path.join(observed.lifecycle.activeStubRoot, "complete.json"));
      await fs.access(path.join(observed.lifecycle.activeStubRoot, "graphql_desk-stubs", "__init__.pyi"));
      assert.equal(await fs.readFile(path.join(observed.lifecycle.activeStubRoot, "graphql_desk-stubs", "py.typed"), "utf8"), "partial\n");
    } else if (suite === "lifecycle") {
      assert.ok(observed.lifecycle.configuredStubPath);
      assert.ok(observed.lifecycle.configuredStubPath.replaceAll("\\", "/").startsWith(`.graphql-desk/${managedBase}/generations/g-`),
        "live typing uses GraphQL Desk's managed immutable generation path");
    } else {
      assert.ok(observed.lifecycle.activeStubRoot);
      await assert.rejects(fs.access(path.join(observed.lifecycle.activeStubRoot, "graphql_desk_generated")), { code: "ENOENT" }, "Test cleanup must remove only its owned generated package");
    }
    if (suite !== "lifecycle") {
      const generationsRoot = path.join(stubRoot, "generations");
      const generations = await fs.readdir(generationsRoot);
      assert.ok(generations.some(name => name.startsWith("g-") && fsSync.existsSync(path.join(generationsRoot, name, "complete.json"))), "A complete immutable generation survives shutdown for restart recovery");
      await assert.rejects(fs.access(path.join(stubRoot, "graphql_desk_generated")), { code: "ENOENT" }, "Generated artifacts stay isolated in immutable generations");
    }
    assert.equal(await fs.readFile(path.join(workspace, ".graphql-desk", "keep.txt"), "utf8"), "preserve this user file");
    const settings = JSON.parse(await fs.readFile(path.join(workspace, ".vscode", "settings.json"), "utf8"));
    const persistedStubPath = settings["python.analysis.stubPath"];
    if (suite === "lifecycle") {
      assert.ok(persistedStubPath.replaceAll("\\", "/").startsWith(`.graphql-desk/${managedBase}/generations/g-`),
        "The persisted path remains a GraphQL Desk managed generation");
      const persistedRoot = path.resolve(workspace, persistedStubPath);
      await fs.access(path.join(persistedRoot, "complete.json"));
      const persistedFiles = await readStubFiles(persistedRoot);
      const withoutFingerprint = (files: StubFile[]) => files.map(([file, text]) => [
        file, text.replace(/^# Generated by GraphQL Desk; analysis artifact [a-f0-9]{64}\n/, ""),
      ]);
      assert.ok(observed.lifecycle.activeStubFiles);
      assert.deepEqual(withoutFingerprint(persistedFiles), withoutFingerprint(observed.lifecycle.activeStubFiles),
        "A later selected lifecycle generation keeps the generated typing observed after deletion");
      const persistedText = persistedFiles.map(([, text]) => text).join("\n");
      assert.equal(persistedText.includes("query Extra { user { id } }"), false,
        "The persisted generation does not restore the deleted source operation");
      assert.equal(persistedText.includes("'selected': 'String'"), false,
        "The persisted generation does not restore the removed operation field");
      if (persistedStubPath !== observed.lifecycle.configuredStubPath) {
        observed.lifecycle.persistedStubPath = persistedStubPath;
      }
    } else if ((suite === "factoryArtifacts" || suite === "typingMatrix" || suite === "factoryPrecision" || suite === "externalMappings" || suite === "malformedRecovery") && persistedStubPath !== observed.lifecycle.configuredStubPath) {
      assert.ok(persistedStubPath.replaceAll("\\", "/").startsWith(`.graphql-desk/${managedBase}/generations/g-`),
        "A later typing refresh may select another managed generation before shutdown");
      const persistedRoot = path.resolve(workspace, persistedStubPath);
      await fs.access(path.join(persistedRoot, "complete.json"));
      let expectedDefaultStub = observed.lifecycle.activeDefaultStub;
      if (suite !== "factoryArtifacts") {
        assert.ok(observed.lifecycle.activeStubRoot);
        expectedDefaultStub = await fs.readFile(
          path.join(observed.lifecycle.activeStubRoot, "graphql_desk_generated", "default.pyi"), "utf8");
      }
      assert.equal(
        await fs.readFile(path.join(persistedRoot, "graphql_desk_generated", "default.pyi"), "utf8"),
        expectedDefaultStub,
        "The persisted generation keeps the exact typing Pylance observed",
      );
      observed.lifecycle.persistedStubPath = persistedStubPath;
    } else {
      assert.equal(persistedStubPath, observed.lifecycle.configuredStubPath);
    }
    assert.equal(settings["files.autoSave"], "off");
    observed.lifecycle.ownedArtifactsRemoved = true;
    observed.lifecycle.userConfigurationPreserved = true;
    await fs.writeFile(result, JSON.stringify(observed, null, 2));
  }
  assert.equal(observed.outcome, suite === "ownedAnalysis" ? "bounded-owned-analysis-observed" : suite === "factoryArtifacts" ? "generated-factory-artifacts-observed" : suite === "typingMatrix" ? "live-typing-matrix-observed" : suite === "mixedLists" ? "mixed-list-nullability-observed" : suite === "fragmentTyping" ? "fragment-masking-live-typing-observed" : suite === "factoryPrecision" ? "factory-precision-diagnostics-observed" : suite === "externalMappings" ? "external-mappings-observed" : suite === "parserOverlay" ? "parser-overlay-observed" : suite === "malformedRecovery" ? "malformed-graphql-recovery-observed" : suite === "workspaceRemoval" ? "managed-workspace-removal-observed" : suite === "restartRecovery" || suite === "restartRecoveryChangedInputs" ? "owned-output-restart-observed" : suite === "lifecycle" ? "managed-output-lifecycle-observed" : ["projectConfig", "projectConfigEnvironment", "projectConfigToml"].includes(suite) ? "project-config-live-typing-observed" : suite === "renameProtocol" ? "fragment-rename-lsp-observed" : `read-only-${suite}-observed`);
  console.log(`${suite} evidence: ${result}`);
}

main().catch(async error => {
  try { await mappingFixtureCleanup?.(); }
  catch (cleanupError) { console.error(`Mapping fixture cleanup failed safely: ${String(cleanupError)}`); }
  console.error(error);
  process.exitCode = 1;
});

