import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import workerModule = require("../src/analysisWorker");
import generations = require("../src/analysisGenerations");
import artifacts = require("../src/ownedAnalysisArtifacts");
import managedPaths = require("../src/managedStubPath");

const { createAnalysisGenerations, generationFiles, validOperationManifest } = generations;
const { createOwnedAnalysisArtifacts, renderOwnedAnalysisArtifact } = artifacts;
const { isManagedGeneration } = managedPaths;
type Publisher = ReturnType<typeof createAnalysisGenerations>;
type GenerationHost = Parameters<typeof createAnalysisGenerations>[0];
type Publication = Parameters<Publisher["publish"]>;
type Manager = { -readonly [K in keyof Publication[3]]: Publication[3][K] } & {
  stagingEntries: NonNullable<Publication[3]["stagingEntries"]>;
};
type Artifact = { relative_path: string; text: string };
type PackageEntries = Iterable<[string, readonly Artifact[]]>;
type Manifest = ReturnType<Publisher["current"]>[number]["manifest"]["operationManifest"];
type ManifestFile = { path: string; sha256: string };
type MarkerFile = { path: string; sha256: unknown };
type MockDocument = { uri: Pick<import("vscode").Uri, "scheme" | "fsPath" | "toString">; isDirty: boolean; isClosed?: boolean };

function temporaryDirectory(t: test.TestContext, base = os.tmpdir()) {
  const directory = fs.mkdtempSync(path.join(base, "graphql-desk-generations-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t: test.TestContext, onRemoved?: (file: string) => void, workspace = temporaryDirectory(t)) {
  const root = path.join(workspace, ".graphql-desk", "typings");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "user.txt"), "keep");
  const owned = new Map<string, string>();
  const stagingOwned = new Map<string, { fingerprint: string; markerTemporary: string; refreshOf?: string }>();
  const documents: MockDocument[] = [];
  const workspaceState = { isTrusted: true, textDocuments: documents, getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }) };
  const vscode = {
    Uri: { file: (value: string) => ({ scheme: "file", fsPath: value, toString: () => value }) }, workspace: workspaceState,
  } as unknown as GenerationHost;
  const managed: Manager = { ownsSetting: true, selectedSetting: ".graphql-desk/typings",
    ownsGeneration(directory, fingerprint) { return owned.get(path.basename(directory)) === fingerprint; },
    async recordGeneration(directory, fingerprint) { owned.set(path.basename(directory), fingerprint); return true; },
    async forgetGeneration(directory, fingerprint) { if (owned.get(path.basename(directory)) === fingerprint) owned.delete(path.basename(directory)); return true; },
    ownsStaging(directory, fingerprint) { return stagingOwned.get(path.basename(directory))?.fingerprint === fingerprint; },
    async recordStaging(directory, fingerprint, markerTemporary, refreshOf) {
      stagingOwned.set(path.basename(directory), { fingerprint, markerTemporary, ...(refreshOf === undefined ? {} : { refreshOf }) });
      return this.ownsStaging(directory, fingerprint);
    },
    async forgetStaging(directory, fingerprint) { if (stagingOwned.get(path.basename(directory))?.fingerprint === fingerprint) stagingOwned.delete(path.basename(directory)); return true; },
    stagingEntries() { return Object.fromEntries(stagingOwned); },
    async selectGeneration(directory, isCurrent = () => true, verification) {
    if (isCurrent() !== true) return false;
    if (!this.ownsGeneration(directory, verification.manifestFingerprint)) return false;
    this.selectedSetting = path.relative(workspace, directory).split(path.sep).join("/");
    return true;
  } };
  return { workspace, root, vscode, workspaceState, managed, publisher: createAnalysisGenerations(vscode, workspace, root, onRemoved) };
}

type Fixture = ReturnType<typeof fixture>;

async function rewriteGenerationAsLegacyStubPackage(f: Fixture, directory: string, preserveUnknown = false) {
  const legacyPackage = path.join(directory, "graphql_desk-stubs");
  const manifestPath = path.join(directory, "complete.json");
  const manifest: { files: ManifestFile[]; artifactFingerprint: string } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.files = manifest.files.filter(item =>
    !["graphql_desk-stubs/typed_document.pyi", "graphql_desk-stubs/fragment_refs.pyi"].includes(item.path)
  ).sort((left, right) => left.path.localeCompare(right.path));
  manifest.artifactFingerprint = createHash("sha256").update(JSON.stringify(manifest.files)).digest("hex");
  for (const name of ["typed_document.pyi", "fragment_refs.pyi"]) {
    fs.rmSync(path.join(legacyPackage, name), { force: true });
  }
  if (preserveUnknown) fs.writeFileSync(path.join(legacyPackage, "keep.txt"), "preserve this user file");
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(manifestPath, bytes);
  await f.managed.recordGeneration(directory, createHash("sha256").update(bytes).digest("hex"));
  return legacyPackage;
}

const files = (text: string) => new Map<string, Artifact[]>([["graphql_desk_generated", [
  { relative_path: "graphql_desk_generated/default.py", text: "from graphql import parse\n" },
  { relative_path: "graphql_desk_generated/default.pyi", text: `selected: ${text}\n` },
  { relative_path: "graphql_desk_generated/_documents/default/d0.pyi", text: `class Result: value: ${text}\n` },
]], ["graphql_desk-stubs", [
  { relative_path: "graphql_desk-stubs/typed_document.pyi", text: "class TypedDocument: ...\n" },
  { relative_path: "graphql_desk-stubs/fragment_refs.pyi", text: "class FixtureDocument: ...\n" },
  { relative_path: "graphql_desk-stubs/__init__.pyi", text: "from graphql import DocumentNode as _DocumentNode\ndef parse(source: str) -> _DocumentNode: ...\n" },
  { relative_path: "graphql_desk-stubs/testing.pyi", text: "def read_result(...): ...\n" },
  { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" },
]]]);
const fingerprint = (packages: PackageEntries) => createHash("sha256").update(JSON.stringify(
  [...packages].flatMap(([, values]) => values.map(({ relative_path, text }) => [relative_path, text])).sort(([a], [b]) => a.localeCompare(b)),
)).digest("hex");
const savedSourceFingerprint = createHash("sha256").update("saved sources").digest("hex");
const operationManifest = (binding = "selected"): Manifest => [{ project: "p", generated_package: "graphql_desk_generated", operations: [{
  owner: { module: { project: "p", module: "consumer", uri: "file:///workspace/consumer.py", version: 1 },
    codepoint: { start: 0, end: 12 }, utf16: { start: 0, end: 12 } },
  selector: null, operation_name: "Selected", operation_kind: "query", schema_identity: ["p", "main"],
  context_token: "schema-1", binding, status: "precise",
  declaration_path: "graphql_desk_generated/_documents/default/d0.pyi", declaration_symbol: "SelectedDocument",
  source_exports: [], dependencies: [], direct_fragments: [], definition_owners: [], canonical_owner: null,
  selector_known: true, source_dependencies_known: true, mapping_dependencies: [],
  schema_dependencies: [{ coordinate: "field:Query.id", fingerprint: "a".repeat(64) }],
  config_dependencies: [{ kind: "scalar-output", name: "String", value: null }],
}] }];
const publish = (f: Fixture, packages: PackageEntries, id: string, isCurrent = () => true, inputFingerprint = fingerprint(packages), manifest: Publication[6] = operationManifest()) =>
  f.publisher.publish(packages, id, isCurrent, f.managed, inputFingerprint, savedSourceFingerprint, manifest);
const recover = (publisher: Publisher, managed: Manager, packages: PackageEntries, isCurrent = () => true, manifest: Manifest = operationManifest()) =>
  publisher.recover(managed, packages, isCurrent, fingerprint(packages), savedSourceFingerprint, manifest);
const markerBytes = (id: string, files: MarkerFile[], token: unknown = "11111111-1111-4111-8111-111111111111") => Buffer.from(`${JSON.stringify({
  owner: "graphql-desk-analysis-staging", format: 1, id,
  sequence: Number(/^g-(\d+)-/.exec(id)?.[1]), token, files,
}, null, 2)}\n`);
const markerPath = (root: string, id: string) => path.join(root, "generations", `${id}.staging.json`);
const markerTemporaryName = ".graphql-desk-11111111-1111-4111-8111-111111111111-marker-22222222-2222-4222-8222-222222222222.tmp";

test("generation verification detects manifest changes inside one millisecond", async t => {
  const f = fixture(t);
  assert.ok(await publish(f, files("str"), "first"));
  const directory = path.resolve(f.workspace, f.managed.selectedSetting);
  const manifest = path.join(directory, "complete.json");
  const lstat = fs.lstatSync;
  let revision = 0n;
  t.mock.method(fs, "lstatSync", (target: string, options?: fs.StatOptions) => {
    const stat = lstat(target, options);
    if (target === manifest && stat && "mtimeNs" in stat) {
      stat.mtimeNs = stat.mtimeMs * 1_000_000n + revision++;
    }
    return stat;
  });
  assert.throws(() => generationFiles(f.vscode, f.workspace, directory), /Generation manifest changed/);
});

test("receipt refresh rejects an adjacent 64-bit artifact ID with identical bytes", async t => {
  const f = fixture(t);
  const pkg = files("str");
  assert.ok(await publish(f, pkg, "before"));
  const directory = path.resolve(f.workspace, f.managed.selectedSetting);
  const file = path.join(directory, "graphql_desk_generated", "default.pyi");
  const manifest = path.join(directory, "complete.json");
  const bytes = fs.readFileSync(file);
  const receipt = fs.readFileSync(manifest);
  const original = 2n ** 55n;
  let id = original;
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target: string, options?: fs.StatOptions) => {
    const stat = lstat(target, options);
    if (target === file) stat!.ino = options?.bigint ? id : Number(id);
    return stat;
  });
  const register = f.managed.recordStaging.bind(f.managed);
  f.managed.recordStaging = (...args) => {
    fs.renameSync(file, path.join(f.workspace, "before.pyi"));
    fs.writeFileSync(file, bytes);
    id += 1n;
    return register(...args);
  };
  await assert.rejects(publish(f, pkg, "after", () => true, "b".repeat(64)), /Receipt changed during staging/);
  assert.equal(id, original + 1n);
  assert.equal(Number(original), Number(id));
  assert.deepEqual(fs.readFileSync(manifest), receipt);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(f.managed.stagingEntries(), {});
});

// Opt in from editor/ after building. This checks publication size, not latency.
const profile = process.env.GRAPHQL_DESK_PUBLICATION_PROFILE;
if (profile) test("publish the deterministic PERF-01 fixture through the real worker", async t => {
  assert.ok(profile === "small" || profile === "large");
  const repo = path.resolve("..");
  const python = process.env.GRAPHQL_DESK_PYTHON ?? path.join(repo, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const script = path.join(repo, "scripts", "make_performance_fixture.py");
  assert.ok(fs.existsSync(script), "Run the publication check from editor/");
  fs.mkdirSync(".tmp", { recursive: true });
  const workspace = path.join(temporaryDirectory(t, path.resolve(".tmp")), "fixture");
  execFileSync(python, ["-B", script, profile, workspace]);
  const f = fixture(t, undefined, workspace);
  const worker = workerModule.createAnalysisWorker({ python, workspace, isTrusted: () => true, timeoutMs: 600_000 });
  const candidates = fs.readdirSync(workspace).filter(name => name.endsWith(".py")).map(name => path.join(workspace, name));
  const capture = { workspace, candidates, buffers: [], documents: [], editor_fallback: null };
  try {
    const { id } = await worker.request({ op: "prepare", ...capture }) as { id: string };
    const job = { ...capture, id, schema_buffers: [] };
    await worker.request({ op: "analyze", ...job });
    const result = await worker.request({ op: "artifacts", ...job }) as {
      projects: { project: string; generated_package: string; provenance: Manifest[number]["operations"]; files: Artifact[]; diagnostics: unknown[] }[];
      parser_overlay: Artifact[]; input_fingerprint: string; saved_source_fingerprint: string;
    };
    assert.deepEqual(result.projects.flatMap(project => project.diagnostics), []);
    const manifest = result.projects.map(({ project, generated_package, provenance }) => ({ project, generated_package, operations: provenance }));
    const operations = manifest.flatMap(group => group.operations);
    assert.equal(operations.length, profile === "large" ? 3000 : 150);
    assert.ok(operations.every(row => row.status === "precise"));
    const groups = new Map(result.projects.map(project => [project.generated_package, project.files]));
    groups.set("graphql_desk-stubs", result.parser_overlay);
    assert.equal(await f.publisher.publish(groups, id, () => true, f.managed,
      result.input_fingerprint, result.saved_source_fingerprint, manifest), true);
    const selected = f.publisher.verification(f.managed);
    assert.ok(selected);
    assert.equal(selected.analysisId, id);
    const files = [...groups.values()].flat();
    const bytes = files.reduce((total, file) => total + fs.statSync(path.join(selected.directory, file.relative_path)).size, 0);
    t.diagnostic(JSON.stringify({ profile, files: files.length, bytes }));
    assert.ok(bytes <= 32 * 1024 * 1024);
    assert.deepEqual(f.managed.stagingEntries(), {});
  } finally { worker.dispose(); }
});

test("doctor proves only an exact generation selected for this session's analysis", async t => {
  const f = fixture(t);
  assert.equal(f.publisher.verification(f.managed), null);
  const packages = files("str");
  assert.equal(await publish(f, packages, "analysis-1"), true);
  const directory = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.deepEqual(f.publisher.verification(f.managed), {
    directory, manifest: { inputFingerprint: fingerprint(packages) }, analysisId: "analysis-1",
  });
  const restarted = createAnalysisGenerations(f.vscode, f.workspace, f.root);
  assert.equal(restarted.verification(f.managed), null, "saved ownership alone does not prove a live analysis");
  assert.equal(await publish({ ...f, publisher: restarted }, packages, "analysis-2"), false);
  assert.equal(restarted.verification(f.managed)?.analysisId, "analysis-2",
    "reproving equivalent current artifacts binds a new analysis without writing a generation");
  assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), directory);
  assert.equal(restarted.verification({ ...f.managed, selectedSetting: f.root }), null);
  const artifact = path.join(directory, "graphql_desk_generated", "default.pyi");
  fs.writeFileSync(artifact, "foreign edit\n");
  assert.throws(() => restarted.verification(f.managed), /Generation artifact changed/);
  assert.equal(fs.readFileSync(artifact, "utf8"), "foreign edit\n");
});

test("publishes immutable complete generations and recovers the latest verified one", async t => {
  const f = fixture(t);
  assert.equal(await publish(f, files("str"), "analysis-1"), true);
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.ok(fs.existsSync(path.join(first, "complete.json")));
  const firstBytes = fs.readFileSync(path.join(first, "graphql_desk_generated", "default.pyi"));
  assert.ok(fs.existsSync(path.join(first, "graphql_desk_generated", "default.py")));
  assert.deepEqual(f.publisher.current(f.managed)[0].manifest.operationManifest, operationManifest());

  assert.equal(await publish(f, files("int"), "analysis-2"), true);
  const second = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.notEqual(first, second);
  assert.deepEqual(fs.readFileSync(path.join(first, "graphql_desk_generated", "default.pyi")), firstBytes);
  assert.match(JSON.parse(fs.readFileSync(path.join(second, "complete.json"), "utf8")).owner, /graphql-desk/);

  const restarted = { ...f.managed, selectedSetting: ".graphql-desk/typings" };
  const afterRestart = createAnalysisGenerations(f.vscode, f.workspace, f.root);
  assert.equal(await recover(afterRestart, restarted, files("int")), true);
  assert.equal(path.resolve(f.workspace, restarted.selectedSetting), second);
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "keep");
});

test("immutable generations admit one package above the classic package limit", async t => {
  const f = fixture(t);
  const packageName = "graphql_desk_generated";
  const text = "#" + "x".repeat(1024 * 1024 - 2) + "\n";
  const stubs = (name: string, count: number) => Array.from({ length: count }, (_, index) =>
    ({ relative_path: `${name}/part${index}.pyi`, text }));
  const nineMiB = stubs(packageName, 9);
  assert.throws(() => createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, packageName, nineMiB),
    /Invalid analysis artifact set/);
  const eightMiB = nineMiB.slice(0, 8);
  const classic = createOwnedAnalysisArtifacts(f.vscode, f.workspace, f.root, packageName, eightMiB);
  await assert.rejects(classic.publish(nineMiB, () => true), /Invalid analysis artifact set/);
  assert.equal(classic.verifyExact(eightMiB), true);

  const packages = new Map([[packageName, nineMiB]]);
  assert.equal(await publish(f, packages, "large-package", () => true, fingerprint(packages), []), true);
  const selected = path.resolve(f.workspace, f.managed.selectedSetting);
  const generation = generationFiles(f.vscode, f.workspace, selected);
  assert.equal(generation.files.size, 9);
  for (const file of nineMiB) {
    const bytes = renderOwnedAnalysisArtifact(packageName, path.posix.basename(file.relative_path), text);
    assert.ok(generation.files.get(file.relative_path)?.bytes.equals(bytes));
  }
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "keep");

  f.managed.recordStaging = async () => assert.fail("An oversized generation must fail before staging");
  const tooLarge = new Map([...packages, ["other_generated", stubs("other_generated", 24)]]);
  await assert.rejects(publish(f, tooLarge, "oversized", () => true, "a".repeat(64), []),
    /Invalid or oversized generation artifact/);
  const oversizedWithHeaders = new Map([[packageName, stubs(packageName, 32)]]);
  await assert.rejects(publish(f, oversizedWithHeaders, "oversized-with-headers", () => true, "b".repeat(64), []),
    /Invalid or oversized generation artifact/);
  assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), selected);
  assert.deepEqual(fs.readdirSync(path.dirname(selected)), [path.basename(selected)]);
});

test("retention cleans owned legacy stub-package generations and preserves foreign entries", async t => {
  for (const preserveUnknown of [false, true]) {
    const removed: string[] = [];
    const f = fixture(t, directory => {
      assert.equal(fs.existsSync(directory), false);
      removed.push(directory);
    });
    assert.equal(await publish(f, files("str"), "legacy-1"), true);
    const legacy = path.resolve(f.workspace, f.managed.selectedSetting);
    const oldPackage = await rewriteGenerationAsLegacyStubPackage(f, legacy, preserveUnknown);
    assert.equal(f.publisher.current(f.managed).length, preserveUnknown ? 0 : 1,
      "only a fully verified ownership-recorded legacy generation participates in retention");
    assert.equal(await publish(f, files("int"), "legacy-2"), true);
    assert.equal(await publish(f, files("bool"), "legacy-3"), true);
    if (preserveUnknown) {
      assert.equal(fs.readFileSync(path.join(oldPackage, "keep.txt"), "utf8"), "preserve this user file");
      assert.equal(fs.existsSync(legacy), true, "unverified generation data must block cleanup");
    } else {
      assert.equal(fs.existsSync(legacy), false, "verified legacy output is pruned after two newer generations exist");
      assert.equal(removed.at(-1), legacy);
      assert.ok(removed.includes(path.join(legacy, "complete.json")));
      assert.ok(removed.includes(path.join(oldPackage, "__init__.pyi")));
      assert.ok(removed.includes(oldPackage));
    }
    if (preserveUnknown) assert.deepEqual(removed, []);
  }
});

test("publication skips unowned generation directories without adopting or changing them", async t => {
  const f = fixture(t);
  assert.equal(await publish(f, files("str"), "analysis-1"), true);
  const leftover = path.join(f.root, "generations", "g-2-00000000-0000-0000-0000-000000000000");
  fs.mkdirSync(leftover);
  fs.writeFileSync(path.join(leftover, "keep.txt"), "foreign data");

  assert.equal(await publish(f, files("int"), "analysis-2"), true);
  const selected = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.equal(path.basename(selected).split("-")[1], "3");
  assert.equal(fs.readFileSync(path.join(leftover, "keep.txt"), "utf8"), "foreign data");
  assert.equal(f.publisher.current(f.managed).some(item => item.directory === leftover), false);
});

test("rejects a runtime artifact without its stub before selecting a generation", async t => {
  const f = fixture(t);
  const unpaired = files("str");
  const declared = unpaired.get("graphql_desk_generated");
  assert.ok(declared);
  unpaired.set("graphql_desk_generated", declared.filter(file => !file.relative_path.endsWith(".pyi")));
  await assert.rejects(publish(f, unpaired, "analysis-unpaired"), /paired stub/);
  assert.equal(f.managed.selectedSetting, ".graphql-desk/typings");
  assert.equal(f.publisher.current(f.managed).length, 0);
});

test("rejects an aggregate artifact count over 4096 before creating staging output", async t => {
  const f = fixture(t);
  const pairs = (packageName: string) => Array.from({ length: 1024 }, (_, index) =>
    [".py", ".pyi"].map(extension => ({ relative_path: `${packageName}/d${index}${extension}`, text: "" }))).flat();
  const packages = new Map([["alpha", pairs("alpha")], ["beta", pairs("beta")]]);
  const generations = path.join(f.root, "generations");
  let stagingAttempts = 0;
  f.managed.recordStaging = async () => {
    stagingAttempts++;
    throw new Error("Stopped before writing a boundary-sized generation");
  };

  await assert.rejects(publish(f, packages, "at-limit", () => true, fingerprint(packages), []),
    /Stopped before writing a boundary-sized generation/);
  assert.equal(stagingAttempts, 1);
  const beta = packages.get("beta");
  assert.ok(beta);
  beta.push({ relative_path: "beta/extra.pyi", text: "" });
  await assert.rejects(publish(f, packages, "over-limit", () => true, fingerprint(packages), []),
    /Too many generation artifacts/);
  assert.equal(stagingAttempts, 1, "only the boundary-sized generation reaches staging");
  assert.deepEqual(f.managed.stagingEntries(), {});
  assert.deepEqual(fs.readdirSync(generations), []);
  assert.equal(f.managed.selectedSetting, ".graphql-desk/typings");
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "keep");
});

test("deduplicates only when both captured inputs and generated stubs match", async t => {
  const f = fixture(t);
  const input1 = createHash("sha256").update("source/schema/config 1").digest("hex");
  const input2 = createHash("sha256").update("source/schema/config 2").digest("hex");
  assert.equal(await publish(f, files("str"), "analysis-1", () => true, input1), true);
  assert.equal(await publish(f, files("str"), "analysis-2", () => true, input1), false);
  assert.equal(await publish(f, files("int"), "analysis-3", () => true, input1), true);
  assert.equal(await publish(f, files("int"), "analysis-4", () => true, input2), true);
  const latest = f.publisher.current(f.managed)[0];
  assert.equal(latest.manifest.inputFingerprint, input2);
  assert.ok(latest.manifest.savedSourceFingerprint);
  assert.match(latest.manifest.savedSourceFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(latest.manifest.files.some(item => item.path === "graphql_desk_generated/_documents/default/d0.pyi"));
});

test("metadata updates keep the selected stubs and open readers stable until the payload changes", async t => {
  const f = fixture(t);
  const packages = files("str");
  await publish(f, packages, "first");
  const first = f.publisher.current(f.managed)[0];
  const select = t.mock.method(f.managed, "selectGeneration");
  const input = "1".repeat(64), saved = "2".repeat(64);
  const updated = operationManifest();
  updated[0].operations[0].owner.module.version++;
  const stub = path.join(first.directory, "graphql_desk_generated/default.pyi");
  f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(stub), isDirty: false });
  const reader = await fs.promises.open(stub, "r");
  try {
    assert.equal(await publish(f, packages, "input", () => true, input), true);
    const refresh = (id: string, operations: Manifest) =>
      f.publisher.publish(packages, id, () => true, f.managed, input, saved, operations);
    assert.equal(await refresh("saved", operationManifest()), true);
    assert.equal(await f.publisher.recover(f.managed, packages, () => true, input, saved, updated), false);
    const before = f.publisher.current(f.managed)[0];
    assert.deepEqual(before.manifest.operationManifest, operationManifest());
    assert.equal(await refresh("version", updated), true);
    const current = f.publisher.current(f.managed)[0];
    assert.equal(current.directory, first.directory);
    assert.equal(current.manifest.inputFingerprint, input);
    assert.equal(current.manifest.savedSourceFingerprint, saved);
    assert.deepEqual(current.manifest.operationManifest, updated);
    assert.equal(current.manifest.analysisId, "version");
    for (const { file, identity } of first.files.values()) {
      const now = fs.statSync(file, { bigint: true });
      assert.deepEqual([now.dev, now.ino, now.mtimeNs], [identity.dev, identity.ino, identity.mtimeNs]);
    }
    assert.equal(await refresh("exact", updated), false);
    assert.equal(f.publisher.verification(f.managed)?.analysisId, "exact");
    assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), current.manifestBytes);
    assert.equal(select.mock.callCount(), 0);
    assert.deepEqual(f.managed.stagingEntries(), {});
    assert.deepEqual(fs.readdirSync(path.dirname(first.directory)), [first.manifest.id]);
    assert.equal(await f.publisher.publish(files("int"), "changed", () => true, f.managed, input, saved, updated), true);
    assert.equal(select.mock.callCount(), 1);
    assert.notEqual(f.publisher.verification(f.managed)?.directory, first.directory);
    assert.match(await reader.readFile("utf8"), /selected: str/);
    assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), current.manifestBytes);
  } finally { await reader.close(); }
});

for (const isDirty of [false, true]) {
  test(`an open ${isDirty ? "dirty" : "clean"} receipt forces normal generation rotation`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const manifest = path.join(first.directory, "complete.json");
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(manifest), isDirty });
    assert.equal(await publish(f, files("str"), "next", () => true, "3".repeat(64)), true);
    assert.notEqual(path.resolve(f.workspace, f.managed.selectedSetting), first.directory);
    assert.deepEqual(fs.readFileSync(manifest), first.manifestBytes);
    assert.deepEqual(f.managed.stagingEntries(), {});
  });
}

for (const change of ["superseded", "revoked", "reselected", "disowned", "manifest replaced"]) {
  test(`metadata refresh checks ownership after staging: ${change}`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const manifest = path.join(first.directory, "complete.json");
    const record = f.managed.recordStaging.bind(f.managed);
    let current = true, staged = false;
    f.managed.recordStaging = async (...args) => {
      const recorded = await record(...args);
      assert.equal(args[0], first.directory);
      assert.equal(args[3], first.manifestFingerprint);
      assert.match(args[2], /^\.graphql-desk-[0-9a-f-]{36}-receipt-[0-9a-f-]{36}\.tmp$/);
      staged = true;
      if (change === "superseded") current = false;
      if (change === "revoked") f.managed.stillOwnsSetting = () => false;
      if (change === "reselected") f.managed.selectedSetting = ".graphql-desk/typings";
      if (change === "disowned") await f.managed.forgetGeneration(first.directory, first.manifestFingerprint);
      if (change === "manifest replaced") {
        fs.renameSync(manifest, path.join(f.workspace, "original.json"));
        fs.writeFileSync(manifest, first.manifestBytes);
      }
      return recorded;
    };
    const attempt = publish(f, files("str"), "stale", () => current, "4".repeat(64));
    if (change === "superseded") assert.equal(await attempt, false);
    else await assert.rejects(attempt, Error);
    assert.ok(staged);
    assert.deepEqual(fs.readFileSync(manifest), first.manifestBytes);
    assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), change === "reselected" ? f.root : first.directory);
    assert.deepEqual(fs.readdirSync(path.dirname(first.directory)), [first.manifest.id]);
    assert.deepEqual(f.managed.stagingEntries(), {});
  });
}

test("restart verifies and registers a committed metadata refresh before rotating", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  const input = "5".repeat(64);
  const register = f.managed.recordGeneration;
  f.managed.recordGeneration = async () => { throw new Error("interrupted registration"); };
  await assert.rejects(publish(f, files("str"), "committed", () => true, input), /interrupted registration/);
  f.managed.recordGeneration = register;
  const committed = generationFiles(f.vscode, f.workspace, first.directory);
  assert.equal(committed.manifest.inputFingerprint, input);
  assert.equal(f.managed.ownsGeneration(first.directory, first.manifestFingerprint), true);
  const pending = f.managed.stagingEntries()[first.manifest.id];
  assert.equal(pending.refreshOf, first.manifestFingerprint);
  assert.equal(pending.fingerprint, committed.manifestFingerprint);
  const restarted = createAnalysisGenerations(f.vscode, f.workspace, f.root);
  assert.equal(await publish({ ...f, publisher: restarted }, files("str"), "restart", () => true, input), false);
  assert.equal(restarted.verification(f.managed)?.directory, first.directory);
  assert.equal(f.managed.ownsGeneration(first.directory, committed.manifestFingerprint), true);
  assert.deepEqual(f.managed.stagingEntries(), {});
  assert.deepEqual(fs.readdirSync(path.dirname(first.directory)), [first.manifest.id]);
});

for (const altered of [false, true]) {
  test(`restart ${altered ? "preserves an edited" : "removes an intact"} uncommitted receipt temporary`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const temporary = markerTemporaryName.replace("-marker-", "-receipt-");
    const file = path.join(path.dirname(first.directory), temporary);
    const bytes = Buffer.from(first.manifestBytes.toString("utf8").replace(first.manifest.inputFingerprint, "6".repeat(64)));
    const pending = createHash("sha256").update(bytes).digest("hex");
    await f.managed.recordStaging(first.directory, pending, temporary, first.manifestFingerprint);
    fs.writeFileSync(file, altered ? "user data" : bytes);
    const restarted = createAnalysisGenerations(f.vscode, f.workspace, f.root);
    assert.equal(await recover(restarted, f.managed, files("str")), false);
    if (altered) assert.equal(fs.readFileSync(file, "utf8"), "user data");
    else {
      assert.equal(fs.existsSync(file), false);
      assert.equal(f.managed.ownsStaging(first.directory, pending), false);
    }
    assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
    assert.equal(f.managed.ownsGeneration(first.directory, first.manifestFingerprint), true);
  });
}

test("an open receipt temporary defers retirement until it can be safely cleaned", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  const temporary = markerTemporaryName.replace("-marker-", "-receipt-");
  const file = path.join(path.dirname(first.directory), temporary);
  const bytes = Buffer.from(first.manifestBytes.toString("utf8").replace(first.manifest.inputFingerprint, "6".repeat(64)));
  const pending = createHash("sha256").update(bytes).digest("hex");
  await f.managed.recordStaging(first.directory, pending, temporary, first.manifestFingerprint);
  fs.writeFileSync(file, bytes);
  const document = { uri: f.vscode.Uri.file(file), isDirty: false, isClosed: false };
  f.workspaceState.textDocuments.push(document);
  await publish(f, files("int"), "second");
  await publish(f, files("bool"), "third");
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.ok(fs.existsSync(first.directory));
  document.isClosed = true;
  await publish(f, files("float"), "fourth");
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(first.directory), false);
  assert.deepEqual(f.managed.stagingEntries(), {});
});

test("reselecting an exact snapshot keeps it readable across the next selection", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  await publish(f, files("int"), "second");
  const second = f.managed.selectedSetting;
  const select = t.mock.method(f.managed, "selectGeneration");
  assert.equal(await publish(f, files("str"), "restored"), true);
  assert.equal(select.mock.callCount(), 1);
  assert.equal(f.publisher.verification(f.managed)?.directory, first.directory);
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "restored");
  assert.equal(await publish(f, files("str"), "unchanged"), false);
  assert.equal(select.mock.callCount(), 1);
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "unchanged");
  assert.equal(await publish(f, files("float"), "third"), true);
  assert.deepEqual(f.publisher.current(f.managed).map(item => item.manifest.sequence), [3, 1]);
  assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
  assert.equal(fs.existsSync(path.resolve(f.workspace, second)), false);
});

test("recovery skips unrelated payloads but verifies every matching snapshot", async t => {
  const f = fixture(t);
  const input = fingerprint(files("str"));
  await publish(f, files("str"), "first");
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  await publish(f, files("int"), "second");
  const second = path.resolve(f.workspace, f.managed.selectedSetting);
  const reads: string[] = [];
  t.mock.method(fs, "readFileSync", new Proxy(fs.readFileSync, {
    apply(target, receiver, args: unknown[]) {
      if (typeof args[0] === "string" && args[0].startsWith(f.root + path.sep)) reads.push(args[0]);
      return Reflect.apply(target, receiver, args);
    },
  }));
  const lookup = (source = input, saved = savedSourceFingerprint, manifest = operationManifest()) =>
    f.publisher.recover(f.managed, files("str"), () => true, source, saved, manifest);
  const changed = operationManifest();
  changed[0].operations[0].owner.module.version++;
  assert.equal(await lookup("0".repeat(64)), false);
  assert.equal(await lookup(input, "0".repeat(64)), false);
  assert.equal(await lookup(input, savedSourceFingerprint, changed), false);
  assert.equal(await f.publisher.recover(f.managed, files("bytes"), () => true, input, savedSourceFingerprint, operationManifest()), false);
  assert.ok(reads.length > 0 && reads.every(file => path.basename(file) === "complete.json"));
  reads.length = 0;
  assert.deepEqual(f.publisher.current(f.managed, { directory: second }).map(item => item.directory), [second]);
  assert.ok(reads.every(file => file.startsWith(second + path.sep)));
  reads.length = 0;
  const artifact = path.join(first, "graphql_desk_generated", "default.pyi");
  fs.writeFileSync(artifact, "changed by user");
  assert.equal(await lookup(), false);
  assert.ok(reads.includes(artifact));
  assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), second);
  assert.equal(fs.readFileSync(artifact, "utf8"), "changed by user");
});

test("undo leaves an inactive generation with an open editor and its receipt untouched", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  const file = path.join(first.directory, "graphql_desk_generated/default.pyi");
  f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(file), isDirty: false });
  await publish(f, files("int"), "second");
  assert.ok(await publish(f, files("str"), "undo", () => true, "c".repeat(64)));
  assert.notEqual(f.publisher.verification(f.managed)?.directory, first.directory);
  assert.deepEqual(first.verify().manifestBytes, first.manifestBytes);
  assert.match(fs.readFileSync(file, "utf8"), /selected: str/);
});

test("a cancelled metadata refresh cannot block a subsequent undo", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  await publish(f, files("int"), "second");
  const register = f.managed.recordGeneration.bind(f.managed);
  let current = true;
  f.managed.recordGeneration = async (...args) => {
    const ok = await register(...args);
    current = false;
    return ok;
  };
  assert.equal(await publish(f, files("int"), "stale", () => current, "a".repeat(64)), false);
  assert.equal(f.publisher.verification(f.managed), null);
  f.managed.recordGeneration = register;
  assert.ok(await publish(f, files("str"), "undo", () => true, "b".repeat(64)));
  const proof = f.publisher.verification(f.managed);
  assert.equal(proof?.analysisId, "undo");
  assert.equal(proof?.manifest.inputFingerprint, "b".repeat(64));
});

test("alternating edits keep both package trees readable with current provenance", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  await publish(f, files("int"), "second");
  const second = f.publisher.current(f.managed)[0];
  const reader = fs.openSync(path.join(first.directory, "graphql_desk_generated/default.pyi"), "r");
  try {
    for (let version = 2; version < 12; version++) {
      const undo = version % 2 === 0;
      const target = undo ? first : second;
      const updated = operationManifest();
      updated[0].operations[0].owner.module.version = version;
      const pkg = files(undo ? "str" : "int");
      const source = fingerprint(pkg);
      const saved = version.toString(16).padStart(64, "0");
      assert.equal(await f.publisher.recover(f.managed, pkg, () => true, source, saved, updated), false);
      assert.ok(await f.publisher.publish(pkg, String(version), () => true, f.managed, source, saved, updated));
      const proof = f.publisher.verification(f.managed);
      assert.equal(proof?.directory, target.directory);
      assert.equal(proof?.analysisId, String(version));
      const latest = target.verify();
      assert.deepEqual(latest.manifest.operationManifest, updated);
      assert.equal(latest.manifest.savedSourceFingerprint, saved);
      for (const tree of [first, second]) for (const { file, identity, bytes } of tree.files.values()) {
        const now = fs.statSync(file, { bigint: true });
        assert.deepEqual([now.dev, now.ino, now.mtimeNs], [identity.dev, identity.ino, identity.mtimeNs]);
        assert.deepEqual(fs.readFileSync(file), bytes);
      }
      assert.equal(fs.readdirSync(path.dirname(first.directory)).length, 2);
    }
    assert.match(fs.readFileSync(reader, "utf8"), /selected: str/);
  } finally { fs.closeSync(reader); }
});

for (const change of ["reselected", "disowned", "cancelled", "rejected", "interrupted"]) {
  test(`inactive receipt refresh preserves the existing selection on failure: ${change}`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    await publish(f, files("int"), "second");
    const second = f.publisher.current(f.managed)[0];
    const current = f.managed.selectedSetting;
    let valid = true;
    const stage = f.managed.recordStaging.bind(f.managed);
    f.managed.recordStaging = async (...args) => {
      const ok = await stage(...args);
      if (change === "reselected") f.managed.selectedSetting = ".graphql-desk/typings";
      if (change === "disowned") await f.managed.forgetGeneration(second.directory, second.manifestFingerprint);
      return ok;
    };
    const register = f.managed.recordGeneration.bind(f.managed);
    f.managed.recordGeneration = async (...args) => {
      if (change === "interrupted") return false;
      const result = await register(...args);
      if (change === "cancelled") valid = false;
      return result;
    };
    if (change === "rejected") f.managed.selectGeneration = async () => false;
    const input = "f".repeat(64);
    const attempt = publish(f, files("str"), "undo", () => valid, input);
    if (change === "reselected" || change === "disowned") {
      await assert.rejects(attempt, /Receipt no longer writable/);
      assert.deepEqual(first.verify().manifestBytes, first.manifestBytes);
    } else if (change === "interrupted") {
      await assert.rejects(attempt, /Could not register refreshed receipt/);
    } else if (change === "rejected") {
      await assert.rejects(attempt, /Generation selection rejected/);
    } else assert.equal(await attempt, false);
    assert.deepEqual(second.verify().manifestBytes, second.manifestBytes);
    assert.equal(f.managed.selectedSetting, change === "reselected" ? ".graphql-desk/typings" : current);
    assert.notEqual(f.publisher.verification(f.managed)?.analysisId, "undo");
    if (change === "interrupted") {
      f.managed.recordGeneration = register;
      const restart = createAnalysisGenerations(f.vscode, f.workspace, f.root);
      assert.equal(await recover(restart, f.managed, files("str")), false);
      assert.equal(f.managed.selectedSetting, current);
      assert.equal(await restart.recover(f.managed, files("str"), () => true, input, savedSourceFingerprint, operationManifest()), true);
      assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), first.directory);
    }
    assert.deepEqual(f.managed.stagingEntries(), {});
    assert.equal(fs.readdirSync(path.dirname(first.directory)).length, 2);
  });
}

test("recovery never selects older compiler output even transiently", async t => {
  const f = fixture(t);
  const input = fingerprint(files("str"));
  await publish(f, files("str"), "old");
  await publish(f, files("int"), "other");
  const select = t.mock.method(f.managed, "selectGeneration");
  assert.equal(await f.publisher.recover(f.managed, files("bytes"), () => true, input, savedSourceFingerprint, operationManifest()), false);
  assert.equal(await publish(f, files("bytes"), "new", () => true, input), true);
  assert.equal(select.mock.callCount(), 1);
  assert.equal(select.mock.calls[0].arguments[0], f.publisher.current(f.managed)[0].directory);
});

test("rejected reuse preserves both generations and does not attest the rejected analysis", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  await publish(f, files("int"), "second");
  f.managed.selectGeneration = async () => false;
  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  await assert.rejects(publish(f, files("str"), "rejected"), /Generation selection rejected/);
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "second");
  assert.deepEqual(f.publisher.current(f.managed).map(item => item.manifest.sequence), [2, 1]);
  await assert.rejects(publish(f, files("float"), "new"), /Generation selection rejected/);
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "second");
});

test("recovery does not select a complete generation from older captured inputs", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  f.managed.selectedSetting = ".graphql-desk/typings";
  assert.equal(await recover(f.publisher, f.managed, files("int")), false);
  assert.equal(f.managed.selectedSetting, ".graphql-desk/typings");
});

test("recovery requires matching operation provenance and rejects missing manifests", async t => {
  const f = fixture(t);
  assert.equal(await publish(f, files("str"), "analysis-1"), true);
  f.managed.selectedSetting = ".graphql-desk/typings";
  assert.equal(await recover(f.publisher, f.managed, files("str"), () => true, operationManifest("other")), false);
  assert.equal(await recover(f.publisher, f.managed, files("str")), true);
  assert.equal(await f.publisher.publish(files("int"), "missing-manifest", () => true, f.managed,
    fingerprint(files("int")), savedSourceFingerprint), false);
});

test("operation manifests reject duplicate owners, foreign declarations, and oversized payloads", async t => {
  const f = fixture(t);
  const duplicateOwner = operationManifest()[0].operations[0];
  assert.equal(await publish(f, files("str"), "duplicate", () => true, fingerprint(files("str")),
    [{ ...operationManifest()[0], operations: [duplicateOwner, duplicateOwner] }]), false);
  assert.equal(await publish(f, files("str"), "foreign", () => true, fingerprint(files("str")),
    [{ ...operationManifest()[0], operations: [{ ...duplicateOwner, declaration_path: "other/default.pyi" }] }]), false);
  assert.equal(await publish(f, files("str"), "bad-facts", () => true, fingerprint(files("str")),
    [{ ...operationManifest()[0], operations: [{ ...duplicateOwner, schema_dependencies: [
      { coordinate: "field:Query.name", fingerprint: "a".repeat(64) }, { coordinate: "field:Query.id", fingerprint: "b".repeat(64) },
    ] }] }]), false);
  assert.equal(await publish(f, files("str"), "bad-config", () => true, fingerprint(files("str")),
    [{ ...operationManifest()[0], operations: [{ ...duplicateOwner, config_dependencies: [
      { kind: "enum-mapping", name: "Color", value: false },
    ] }] }]), false);
  assert.equal(await publish(f, files("str"), "oversized", () => true, fingerprint(files("str")),
    [{ ...operationManifest()[0], operations: [{ ...duplicateOwner, source_exports: [{ relative_path: "x", symbol: "x", alias: "x" }], padding: "x".repeat(1024 * 1024) }] }]), false);
  assert.equal(f.publisher.current(f.managed).length, 0);
});

test("preflights the stored manifest and admits a compact 2,000-operation generation", async t => {
  const f = fixture(t);
  const base = operationManifest()[0].operations[0];
  const operations = Array.from({ length: 2000 }, (_, index) => ({ ...base,
    binding: `document_${index}`, operation_name: `Operation${index}`,
    owner: { ...base.owner, codepoint: { start: index * 2, end: index * 2 + 1 },
      utf16: { start: index * 2, end: index * 2 + 1 } },
    schema_dependencies: Array.from({ length: 62 }, (_, field) => ({
      coordinate: `field:Type${String(field).padStart(2, "0")}.field${String(field).padStart(3, "0")}`,
      fingerprint: "a".repeat(64),
    })),
  }));
  const manifest = [{ project: "p", generated_package: "graphql_desk_generated", operations }];
  assert.ok(Buffer.byteLength(JSON.stringify(manifest, null, 2)) > 18 * 1024 * 1024,
    "indentation alone would exceed the owned manifest budget");
  assert.equal(await publish(f, files("str"), "large-manifest", () => true, fingerprint(files("str")), manifest), true);
  assert.deepEqual(f.publisher.current(f.managed)[0].manifest.operationManifest, manifest);

  const current = f.managed.selectedSetting;
  f.managed.recordStaging = async () => assert.fail("oversized manifest must fail before staging");
  const longDirectory = Array(9).fill("a".repeat(190)).join("/");
  const excess = Array.from({ length: 3500 }, (_, index) => ({
    relative_path: `additional_package/${longDirectory}/part${index}.pyi`, text: "",
  }));
  const oversized = new Map([...files("str"), ["additional_package", excess]]);
  await assert.rejects(publish(f, oversized, "oversized-manifest", () => true, "a".repeat(64), manifest),
    /Oversized generation manifest/);
  assert.equal(f.managed.selectedSetting, current);
});

test("publishes and recovers compact provenance beyond the legacy operation budget", async t => {
  const f = fixture(t);
  const [group] = operationManifest();
  const [base] = group.operations;
  const facts = Array.from({ length: 112 }, (_, index) => ({
    coordinate: `field:Query.field${String(index).padStart(3, "0")}`,
    fingerprint: "a".repeat(64),
  }));
  const operations = Array.from({ length: 2000 }, (_, index): Manifest[number]["operations"][number] => ({
    ...base,
    owner: { ...base.owner, codepoint: { start: index * 2, end: index * 2 + 1 },
      utf16: { start: index * 2, end: index * 2 + 1 } },
    dependencies: [base.owner.module], mapping_dependencies: "unknown",
    schema_dependencies: index === 0 ? "unknown" : facts,
  }));
  const manifest = [{ ...group, operations }];
  assert.equal(validOperationManifest(manifest), false, "legacy wire requests still enforce their old byte budget");
  const packages = files("str");
  assert.equal(await publish(f, packages, "legacy"), true);
  const previous = f.managed.selectedSetting;
  assert.equal(await publish(f, packages, "compact", () => true, fingerprint(packages), manifest), true);
  const selected = f.managed.selectedSetting;
  const directory = path.resolve(f.workspace, selected);
  const { operationManifest: packed, format } = JSON.parse(fs.readFileSync(path.join(directory, "complete.json"), "utf8"));
  assert.equal(format, 3);
  assert.equal(packed[0].operations.coordinates.length, facts.length);
  assert.equal(packed[0].operations.modules.length, 1);
  assert.equal(isManagedGeneration(f.workspace, selected), true);
  assert.deepEqual(f.publisher.current(f.managed)[0].manifest.operationManifest, manifest);
  assert.equal(await publish(f, packages, "duplicate", () => true, fingerprint(packages), manifest), false);

  const restarted = createAnalysisGenerations(f.vscode, f.workspace, f.root);
  f.managed.selectedSetting = previous;
  assert.equal(await recover(restarted, f.managed, packages, () => true, manifest), true);
  assert.equal(f.managed.selectedSetting, selected);
  assert.equal(await recover(restarted, f.managed, packages), true, "a format-2 predecessor is still recoverable");
  assert.equal(f.managed.selectedSetting, previous);
});

test("accepts URI-backed project identities from the Python artifact manifest", () => {
  const manifest = operationManifest();
  const project = "file:///C:/Users/test/AppData/Local/Temp/graphql-desk/workspace/pyproject.toml";
  manifest[0].project = project;
  manifest[0].operations[0].owner.module.project = project;
  const identity = manifest[0].operations[0].schema_identity;
  assert.ok(identity);
  identity[0] = project;
  assert.equal(validOperationManifest(manifest), true);
  manifest[0].project = "";
  assert.equal(validOperationManifest(manifest), false);
});

test("manifest tampering and legacy generations cannot be recovered", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const selected = path.resolve(f.workspace, f.managed.selectedSetting);
  const complete = path.join(selected, "complete.json");
  const manifest = JSON.parse(fs.readFileSync(complete, "utf8"));
  fs.writeFileSync(complete, JSON.stringify({ ...manifest, sequence: manifest.sequence + 1 }));
  assert.throws(() => generationFiles(f.vscode, f.workspace, selected), /Invalid generation manifest/);
  manifest.operationManifest[0].operations[0].binding = "changed";
  fs.writeFileSync(complete, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.equal(f.publisher.current(f.managed).length, 0);
  f.managed.selectedSetting = ".graphql-desk/typings";
  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  const legacy = { ...manifest, format: 1 };
  fs.writeFileSync(complete, `${JSON.stringify(legacy, null, 2)}\n`);
  assert.equal(f.publisher.current(f.managed).length, 0);
  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(complete), true, "unverified generations are preserved");
});

test("superseding quarantine while recording staging cancels and cleans up before the next publication", async t => {
  const f = fixture(t);
  const record = f.managed.recordStaging.bind(f.managed);
  f.managed.recordStaging = async (...args) => {
    const recorded = await record(...args);
    f.workspaceState.isTrusted = false;
    return recorded;
  };
  assert.equal(await publish(f, files("str"), "quarantine-old", () => f.workspaceState.isTrusted), false);
  assert.deepEqual(f.managed.stagingEntries(), {});
  assert.deepEqual(fs.readdirSync(path.join(f.root, "generations")), []);
  assert.equal(f.managed.selectedSetting, ".graphql-desk/typings");
  f.managed.recordStaging = record;
  f.workspaceState.isTrusted = true;
  assert.equal(await publish(f, files("int"), "repaired"), true);
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "repaired");
});

test("serializes overlapping publication so stale output cannot win recovery ordering", async t => {
  const f = fixture(t);
  const record = f.managed.recordGeneration.bind(f.managed);
  let entered!: () => void;
  const registrationStarted = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const registrationGate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  f.managed.recordGeneration = async (...args) => {
    if (first) {
      first = false;
      entered();
      await registrationGate;
    }
    return record(...args);
  };

  let staleIsCurrent = true;
  const stale = publish(f, files("str"), "old-analysis", () => staleIsCurrent);
  await registrationStarted;
  const fresh = publish(f, files("int"), "new-analysis");
  staleIsCurrent = false;
  release();
  assert.equal(await stale, false);
  assert.equal(await fresh, true);
  const current = f.publisher.current(f.managed);
  assert.equal(current.length, 2);
  assert.equal(current[0].manifest.sequence, 2);
  assert.equal(current[0].manifest.analysisId, "new-analysis");

  f.managed.selectedSetting = ".graphql-desk/typings";
  assert.equal(await recover(f.publisher, f.managed, files("int")), true);
  assert.equal(path.resolve(f.workspace, f.managed.selectedSetting), current[0].directory);
});

test("incomplete publication leaves the active complete generation selected", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = f.managed.selectedSetting;
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    assert.ok(typeof destination === "string");
    if (destination.endsWith("complete.json")) throw new Error("injected manifest commit failure");
    return rename(source, destination);
  };
  try { await assert.rejects(publish(f, files("int"), "analysis-2"), /injected manifest/); }
  finally { fs.renameSync = rename; }
  assert.equal(f.managed.selectedSetting, active);
  const generations = fs.readdirSync(path.join(f.root, "generations"));
  assert.equal(generations.length, 1, "uncommitted staging files are removed when ownership is still provable");
  assert.ok(fs.existsSync(path.join(f.root, "generations", generations[0], "complete.json")));
});

test("a later package cannot change the artifact digest admitted for an earlier package", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = f.managed.selectedSetting;
  const packages = new Map([
    ["alpha", [{ relative_path: "alpha/value.pyi", text: "selected: str\n" }]],
    ["zeta", [{ relative_path: "zeta/value.pyi", text: "other: int\n" }]],
  ]);
  const replacement = renderOwnedAnalysisArtifact("alpha", "value.pyi", "selected: bool\n");
  let changed: string | undefined;
  const link = fs.linkSync;
  fs.linkSync = (source, destination) => {
    const result = link(source, destination);
    assert.ok(typeof destination === "string");
    if (destination.endsWith(path.join("zeta", "value.pyi"))) {
      changed = path.join(path.dirname(path.dirname(destination)), "alpha", "value.pyi");
      fs.writeFileSync(changed, replacement);
    }
    return result;
  };
  try { await assert.rejects(publish(f, packages, "changed-after-admission", () => true, fingerprint(packages), [])); }
  finally { fs.linkSync = link; }
  assert.equal(f.managed.selectedSetting, active);
  assert.ok(changed);
  assert.deepEqual(fs.readFileSync(changed), replacement);
});

test("publication rejects a self-consistent replacement of the admitted manifest and artifact", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = f.managed.selectedSetting;
  let changed: string | undefined;
  const replacement = renderOwnedAnalysisArtifact("graphql_desk_generated", "default.pyi", "selected: bool\n");
  const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    const result = rename(source, destination);
    assert.ok(typeof destination === "string");
    if (path.basename(destination) !== "complete.json") return result;
    const manifest: { files: ManifestFile[]; artifactFingerprint: string } = JSON.parse(fs.readFileSync(destination, "utf8"));
    const artifactPath = "graphql_desk_generated/default.pyi";
    changed = path.join(path.dirname(destination), artifactPath);
    fs.writeFileSync(changed, replacement);
    const artifact = manifest.files.find(item => item.path === artifactPath);
    assert.ok(artifact);
    artifact.sha256 = digest(replacement);
    manifest.artifactFingerprint = digest(JSON.stringify(manifest.files));
    fs.writeFileSync(destination, JSON.stringify(manifest) + "\n");
    return result;
  };
  try { await assert.rejects(publish(f, files("int"), "replacement", () => true), /Generation manifest changed before registration/); }
  finally { fs.renameSync = rename; }
  assert.equal(f.managed.selectedSetting, active);
  assert.ok(changed);
  assert.deepEqual(fs.readFileSync(changed), replacement);
});

test("recovery never restores an older generation when the newest is changed", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  await publish(f, files("int"), "analysis-2");
  const second = path.resolve(f.workspace, f.managed.selectedSetting);
  const artifact = path.join(second, "graphql_desk_generated", "default.pyi");
  fs.writeFileSync(artifact, "user bytes");
  const restarted = { ...f.managed, selectedSetting: path.relative(f.workspace, second).split(path.sep).join("/") };
  const recovery = createAnalysisGenerations(f.vscode, f.workspace, f.root);
  assert.equal(await recover(recovery, restarted, files("int")), false);
  assert.equal(path.resolve(f.workspace, restarted.selectedSetting), second);
  assert.ok(fs.existsSync(first), "the older generation remains available but is not selected");
  assert.equal(fs.readFileSync(artifact, "utf8"), "user bytes");
});

test("retention never deletes a generation with dirty artifacts", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  const dirtyFile = path.join(first, "graphql_desk_generated", "default.pyi");
  f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(dirtyFile), isDirty: true });
  await publish(f, files("int"), "analysis-2");
  await publish(f, files("float"), "analysis-3");
  assert.equal(fs.readFileSync(dirtyFile, "utf8").includes("selected: str"), true);
  assert.ok(fs.existsSync(path.join(first, "complete.json")));
});

for (const alias of ["junction", "hardlink"]) for (const isDirty of [false, true]) {
  test(`an open ${isDirty ? "dirty" : "clean"} ${alias} pins the whole generation until close`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const stub = path.join(first.directory, "graphql_desk_generated", "default.pyi");
    const bytes = fs.readFileSync(stub);
    const link = path.join(f.workspace, "alias");
    const open = alias === "junction" ? path.join(link, "default.pyi") : link;
    if (alias === "junction") fs.symlinkSync(path.dirname(stub), link, process.platform === "win32" ? "junction" : "dir");
    else fs.linkSync(stub, link);
    const doc = { uri: f.vscode.Uri.file(open), isDirty, isClosed: false };
    f.workspaceState.textDocuments.push(doc);
    try {
      if (isDirty) assert.throws(() => f.publisher.verification(f.managed), /user edits/);
      await publish(f, files("int"), "second");
      await publish(f, files("float"), "third");
      assert.deepEqual(fs.readFileSync(open), bytes);
      assert.deepEqual(fs.readFileSync(stub), bytes);
      assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
      doc.isClosed = true;
      doc.isDirty = false;
      await publish(f, files("bytes"), "fourth");
      assert.equal(fs.existsSync(first.directory), false);
      if (alias === "hardlink") assert.deepEqual(fs.readFileSync(link), bytes);
    } finally { fs.unlinkSync(link); }
  });
}

test("an inaccessible document defers retirement without blocking fresh typing", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  const pending = path.join(f.workspace, "unreachable.py");
  const untitled = { ...f.vscode.Uri.file(pending), fsPath: "Untitled-1", scheme: "untitled" };
  f.workspaceState.textDocuments.push({ uri: untitled, isDirty: true }, { uri: f.vscode.Uri.file(pending), isDirty: true });
  let relativeLookup = false;
  t.mock.method(fs, "statSync", new Proxy(fs.statSync, {
    apply(stat, receiver, args) {
      if (args[0] === pending) throw Object.assign(new Error("disconnected"), { code: "EACCES" });
      if (args[0] === untitled.fsPath) relativeLookup = true;
      return Reflect.apply(stat, receiver, args);
    },
  }));
  assert.ok(await publish(f, files("str"), "second", () => true, "3".repeat(64)));
  assert.ok(await publish(f, files("int"), "third"));
  assert.equal(f.publisher.verification(f.managed)?.analysisId, "third");
  assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
  f.workspaceState.textDocuments.pop();
  assert.ok(await publish(f, files("float"), "fourth"));
  assert.equal(fs.existsSync(first.directory), false);
  assert.equal(relativeLookup, false);
});

test("a receipt opened through a directory alias during staging prevents replacement", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "first");
  const first = f.publisher.current(f.managed)[0];
  const alias = path.join(f.workspace, "alias");
  fs.symlinkSync(first.directory, alias, process.platform === "win32" ? "junction" : "dir");
  const stage = f.managed.recordStaging.bind(f.managed);
  f.managed.recordStaging = async (...args) => {
    const ok = await stage(...args);
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(path.join(alias, "complete.json")), isDirty: false });
    return ok;
  };
  try {
    await assert.rejects(publish(f, files("str"), "next", () => true, "3".repeat(64)), /Receipt/);
    assert.deepEqual(fs.readFileSync(path.join(alias, "complete.json")), first.manifestBytes);
    assert.deepEqual(f.managed.stagingEntries(), {});
  } finally { fs.unlinkSync(alias); }
});

for (const contention of ["brief", "persistent", "superseded", "replaced"]) {
  test(`receipt replacement revalidates after a ${contention} lock`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const manifest = path.join(first.directory, "complete.json");
    let attempts = 0, current = true;
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (source: string, destination: string) => {
      if (destination === manifest && (++attempts === 1 || contention === "persistent")) {
        if (contention === "superseded") current = false;
        if (contention === "replaced") {
          rename(manifest, path.join(f.workspace, "old.json"));
          fs.writeFileSync(manifest, first.manifestBytes);
        }
        throw Object.assign(new Error("reader busy"), { code: "EPERM" });
      }
      rename(source, destination);
    });
    const result = publish(f, files("str"), "next", () => current, "4".repeat(64));
    if (contention === "brief") {
      assert.ok(await result);
      assert.equal(f.publisher.verification(f.managed)?.analysisId, "next");
    } else {
      if (contention === "superseded") assert.equal(await result, false);
      else await assert.rejects(result, contention === "persistent" ? /reader busy/ : /changed/);
      assert.deepEqual(fs.readFileSync(manifest), first.manifestBytes);
    }
    assert.equal(attempts, contention === "brief" ? 2 : contention === "persistent" ? 4 : 1);
    assert.deepEqual(f.managed.stagingEntries(), {});
    assert.deepEqual(fs.readdirSync(path.dirname(first.directory)), [first.manifest.id]);
  });
}

test("retention preserves a generation with an open clean document until a later publication", async t => {
  const f = fixture(t);
  assert.equal(await publish(f, files("str"), "analysis-1"), true);
  const first = f.publisher.current(f.managed)[0];
  const stub = path.join("graphql_desk_generated", "default.pyi");
  const openFile = path.join(first.directory, stub);
  const openBytes = fs.readFileSync(openFile);
  f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(openFile), isDirty: false, isClosed: false });

  assert.equal(await publish(f, files("int"), "analysis-2"), true);
  assert.equal(await publish(f, files("float"), "analysis-3"), true);
  const third = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.deepEqual(f.publisher.current(f.managed).map(item => item.manifest.sequence), [3, 2, 1]);
  assert.deepEqual(fs.readFileSync(openFile), openBytes);
  assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
  assert.match(fs.readFileSync(path.join(third, stub), "utf8"), /selected: float/);
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "keep");

  f.workspaceState.textDocuments.pop();
  assert.equal(await publish(f, files("bytes"), "analysis-4"), true);
  const fourth = path.resolve(f.workspace, f.managed.selectedSetting);
  assert.equal(fs.existsSync(first.directory), false);
  assert.equal(f.managed.ownsGeneration(first.directory, first.manifestFingerprint), false);
  assert.deepEqual(f.publisher.current(f.managed).map(item => item.manifest.sequence), [4, 3]);
  assert.equal(f.publisher.verification(f.managed)?.directory, fourth);
  assert.match(fs.readFileSync(path.join(fourth, stub), "utf8"), /selected: bytes/);
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "keep");
});

for (const change of ["reselected", "revoked", "superseded", "disowned", "manifest replaced", "adjacent manifest ID", "manifest dirty"]) {
  test(`retirement rechecks authority after an asynchronous removal: ${change}`, async t => {
    const f = fixture(t);
    await publish(f, files("str"), "first");
    const first = f.publisher.current(f.managed)[0];
    const original = f.managed.selectedSetting;
    const stub = path.join(first.directory, "graphql_desk_generated", "default.pyi");
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(stub), isDirty: false });
    await publish(f, files("int"), "second");
    await publish(f, files("float"), "third");
    f.workspaceState.textDocuments.pop();
    const manifest = path.join(first.directory, "complete.json");
    // Make the Windows replacement race deterministic on every filesystem.
    let manifestId = 2n ** 55n;
    if (change === "adjacent manifest ID") {
      const lstat = fs.lstatSync;
      t.mock.method(fs, "lstatSync", (target: string, options?: fs.StatOptions) => {
        const stat = lstat(target, options);
        if (target === manifest) stat!.ino = options?.bigint ? manifestId : Number(manifestId);
        return stat;
      });
    }
    const forget = f.managed.forgetGeneration.bind(f.managed);
    let current = true;
    f.managed.forgetGeneration = async (...args) => {
      const removed = await forget(...args);
      if (change === "reselected") f.managed.selectedSetting = original;
      if (change === "revoked") f.managed.stillOwnsSetting = () => false;
      if (change === "superseded") current = false;
      if (change === "disowned") await forget(first.directory, first.manifestFingerprint);
      if (change === "manifest replaced" || change === "adjacent manifest ID") {
        fs.renameSync(manifest, path.join(f.workspace, "original.json"));
        fs.writeFileSync(manifest, first.manifestBytes);
        manifestId += 1n;
      }
      if (change === "manifest dirty") {
        f.workspaceState.textDocuments.push({ uri: { ...f.vscode.Uri.file(manifest), scheme: "untitled" }, isDirty: true });
      }
      return removed;
    };
    assert.equal(await publish(f, files("bytes"), "fourth", () => current), true);
    if (change === "adjacent manifest ID") assert.equal(manifestId, (2n ** 55n) + 1n);
    assert.deepEqual(fs.readFileSync(path.join(first.directory, "complete.json")), first.manifestBytes);
    assert.match(fs.readFileSync(stub, "utf8"), /selected: str/);
    assert.equal(fs.readdirSync(path.dirname(first.directory)).length, 3);
  });
}

test("retention preserves a generation containing an unlisted empty directory", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  const foreignDirectory = path.join(first, "user-data");
  fs.mkdirSync(foreignDirectory);
  await publish(f, files("int"), "analysis-2");
  await publish(f, files("float"), "analysis-3");
  assert.equal(fs.existsSync(path.join(first, "complete.json")), true);
  assert.equal(fs.existsSync(foreignDirectory), true);
  assert.deepEqual(fs.readdirSync(foreignDirectory), []);
});

test("an ancestor symlink swap prevents publication outside the workspace", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = path.resolve(f.workspace, f.managed.selectedSetting);
  const artifact = path.join(active, "graphql_desk_generated", "default.pyi");
  const originalBytes = fs.readFileSync(artifact);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graphql-desk-generation-outside-"));
  const movedRoot = path.join(outside, "moved-graphql-desk");
  const managedParent = path.join(f.workspace, ".graphql-desk");
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.renameSync(managedParent, movedRoot);
  fs.symlinkSync(movedRoot, managedParent, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(publish(f, files("int"), "analysis-2"), /root changed/);
  assert.deepEqual(fs.readFileSync(artifact), originalBytes);
  assert.equal(fs.readdirSync(path.join(movedRoot, "typings", "generations")).length, 1);
});

test("generation verification rejects linked artifact directories before reading their contents", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = path.resolve(f.workspace, f.managed.selectedSetting);
  const linked = path.join(active, "graphql_desk_generated");
  const moved = path.join(f.workspace, "moved-artifacts");
  fs.renameSync(linked, moved);
  fs.symlinkSync(moved, linked, process.platform === "win32" ? "junction" : "dir");
  const read = fs.readFileSync;
  let linkedReads = 0;
  t.mock.method(fs, "readFileSync", new Proxy(read, {
    apply(target, receiver, args: unknown[]) {
      const [file] = args;
      if (typeof file === "string" && file.startsWith(linked + path.sep)) linkedReads += 1;
      return Reflect.apply(target, receiver, args);
    },
  }));
  assert.throws(() => generationFiles(f.vscode, f.workspace, active), /symbolic link/);
  assert.equal(linkedReads, 0);
});

test("generation verification rejects the first unknown entry without loading a directory listing", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const active = path.resolve(f.workspace, f.managed.selectedSetting);
  const foreign = path.join(active, "foreign.txt");
  fs.writeFileSync(foreign, "preserve");
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", new Proxy(readdir, {
    apply(target, receiver, args: unknown[]) {
      assert.notEqual(args[0], active, "a user-modified generation directory can have unbounded entries");
      return Reflect.apply(target, receiver, args);
    },
  }));
  assert.throws(() => generationFiles(f.vscode, f.workspace, active), /foreign files/);
  assert.equal(fs.readFileSync(foreign, "utf8"), "preserve");
});

test("preflight rejects a foreign generation entry before deleting any owned bytes", async t => {
  const f = fixture(t);
  await publish(f, files("str"), "analysis-1");
  const first = path.resolve(f.workspace, f.managed.selectedSetting);
  await publish(f, files("int"), "analysis-2");
  const ownedFile = path.join(first, "graphql_desk_generated", "default.pyi");
  const ownedBefore = fs.readFileSync(ownedFile);
  const foreign = path.join(first, "foreign.txt");
  const opendir = fs.opendirSync;
  const rename = fs.renameSync;
  let committed = false;
  let injected = false;
  fs.renameSync = (source, destination) => {
    const result = rename(source, destination);
    assert.ok(typeof destination === "string");
    if (destination.endsWith("complete.json")) committed = true;
    return result;
  };
  fs.opendirSync = (...args) => {
    const result = opendir(...args);
    assert.ok(typeof args[0] === "string");
    if (committed && !injected && path.resolve(args[0]) === first) {
      const read = result.readSync.bind(result);
      result.readSync = () => {
        const item = read();
        if (item === null && !injected) {
          injected = true;
          fs.writeFileSync(foreign, "keep foreign data");
        }
        return item;
      };
    }
    return result;
  };
  try { await publish(f, files("float"), "analysis-3"); }
  finally { fs.opendirSync = opendir; fs.renameSync = rename; }
  assert.equal(injected, true);
  assert.deepEqual(fs.readFileSync(ownedFile), ownedBefore);
  assert.equal(fs.readFileSync(foreign, "utf8"), "keep foreign data");
  assert.ok(fs.existsSync(path.join(first, "complete.json")));
});

test("duplicate paths and abandoned incomplete generations are never adopted or overwritten", async t => {
  const f = fixture(t);
  const partial = path.join(f.root, "generations", "g-7-00000000-0000-0000-0000-000000000000");
  fs.mkdirSync(path.join(partial, "graphql_desk_generated"), { recursive: true });
  const partialFile = path.join(partial, "graphql_desk_generated", "default.pyi");
  fs.writeFileSync(partialFile, "partial user-visible bytes");
  assert.equal(f.publisher.current(f.managed).length, 0);
  const duplicate = files("str").get("graphql_desk_generated");
  assert.ok(duplicate);
  await assert.rejects(f.publisher.publish([
    ["graphql_desk_generated", duplicate], ["graphql_desk_generated", duplicate],
  ], "analysis-1", () => true, f.managed, fingerprint(files("str")), createHash("sha256").update("saved sources").digest("hex"), operationManifest()), /Invalid or oversized generation artifact/);
  assert.equal(fs.readFileSync(partialFile, "utf8"), "partial user-visible bytes");
  assert.equal(fs.readdirSync(path.join(f.root, "generations")).length, 1);
  assert.equal(await publish(f, files("str"), "analysis-2"), true);
  assert.equal(fs.readFileSync(partialFile, "utf8"), "partial user-visible bytes");
  assert.equal(fs.readdirSync(path.join(f.root, "generations")).length, 2);
});

test("restart removes only an owned incomplete generation and its named partial staging files", async t => {
  const f = fixture(t);
  const id = "g-7-00000000-0000-0000-0000-000000000000";
  const directory = path.join(f.root, "generations", id);
  const token = "11111111-1111-4111-8111-111111111111";
  const target = "graphql_desk_generated/default.pyi";
  const expected = renderOwnedAnalysisArtifact("graphql_desk_generated", "default.pyi", "selected: str\n");
  const entries = [{ path: target, sha256: createHash("sha256").update(expected).digest("hex") }];
  const bytes = markerBytes(id, entries, token);
  const marker = markerPath(f.root, id);
  fs.writeFileSync(marker, bytes);
  await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
  const packageRoot = path.join(directory, "graphql_desk_generated");
  fs.mkdirSync(packageRoot, { recursive: true });
  const temporary = path.join(packageRoot,
    `.graphql-desk-${token}-${createHash("sha256").update(target).digest("hex").slice(0, 16)}-22222222-2222-4222-8222-222222222222.tmp`);
  fs.writeFileSync(temporary, "partial write before simulated process crash");

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(f.managed.ownsStaging(directory, createHash("sha256").update(bytes).digest("hex")), false);
});

for (const field of ["token", "sha256"]) test(`startup preserves an owned staging marker with a non-string ${field}`, async t => {
  const f = fixture(t);
  const id = "g-7-00000000-0000-0000-0000-000000000003";
  const directory = path.join(f.root, "generations", id);
  const token = "11111111-1111-4111-8111-111111111111";
  const sha256 = "a".repeat(64);
  const entries = [{ path: "graphql_desk_generated/default.pyi", sha256: field === "sha256" ? [sha256] : sha256 }];
  const bytes = markerBytes(id, entries, field === "token" ? [token] : token);
  const marker = markerPath(f.root, id);
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(marker, bytes);
  await f.managed.recordStaging(directory, fingerprint, markerTemporaryName);

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(marker), true, "malformed JSON must not authorize cleanup");
  assert.deepEqual(fs.readFileSync(marker), bytes);
  assert.equal(f.managed.ownsStaging(directory, fingerprint), true);
  assert.equal(fs.existsSync(directory), false);
});

test("staging marker ordering is deterministic for case-distinct nested paths", async t => {
  const f = fixture(t);
  const id = "g-7-00000000-0000-0000-0000-000000000002";
  const directory = path.join(f.root, "generations", id);
  const paths = ["graphql_desk_generated/a_.pyi", "graphql_desk_generated/A.pyi"];
  const entries = paths.map(relative => {
    const bytes = renderOwnedAnalysisArtifact("graphql_desk_generated", path.posix.basename(relative), "value: str\n");
    return { relative, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const markerFiles = entries.map(({ relative, sha256 }) => ({ path: relative, sha256 }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const bytes = markerBytes(id, markerFiles);
  const marker = markerPath(f.root, id);
  fs.writeFileSync(marker, bytes);
  await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
  for (const entry of entries) {
    const file = path.join(directory, ...entry.relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entry.bytes);
  }

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.existsSync(marker), false);
});

test("unowned or edited staging markers and outputs are preserved", async t => {
  const f = fixture(t);
  const id = "g-8-00000000-0000-0000-0000-000000000000";
  const directory = path.join(f.root, "generations", id);
  const target = "graphql_desk_generated/default.pyi";
  const expected = renderOwnedAnalysisArtifact("graphql_desk_generated", "default.pyi", "selected: str\n");
  const entries = [{ path: target, sha256: createHash("sha256").update(expected).digest("hex") }];
  const bytes = markerBytes(id, entries);
  const marker = markerPath(f.root, id);
  fs.writeFileSync(marker, bytes);
  const foreignFile = path.join(f.root, "generations", "foreign.txt");
  fs.writeFileSync(foreignFile, "foreign data");
  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.readFileSync(marker).toString("utf8"), bytes.toString("utf8"));
  assert.equal(fs.readFileSync(foreignFile, "utf8"), "foreign data");

  fs.unlinkSync(marker);
  fs.unlinkSync(foreignFile);
  fs.mkdirSync(path.join(directory, "graphql_desk_generated"), { recursive: true });
  const artifact = path.join(directory, ...target.split("/"));
  fs.writeFileSync(artifact, "edited by another owner");
  fs.writeFileSync(marker, bytes);
  await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.readFileSync(artifact, "utf8"), "edited by another owner");
  assert.ok(fs.existsSync(marker));
});

test("a syntactically valid foreign marker without durable ownership is preserved", async t => {
  const f = fixture(t);
  const id = "g-8-00000000-0000-0000-0000-000000000001";
  const target = "graphql_desk_generated/default.pyi";
  const expected = renderOwnedAnalysisArtifact("graphql_desk_generated", "default.pyi", "selected: str\n");
  const marker = markerPath(f.root, id);
  const bytes = markerBytes(id, [{ path: target, sha256: createHash("sha256").update(expected).digest("hex") }]);
  fs.writeFileSync(marker, bytes);

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(path.join(f.root, "generations", id)), false);
  assert.deepEqual(fs.readFileSync(marker), bytes);
  assert.equal(f.managed.ownsStaging(path.join(f.root, "generations", id), createHash("sha256").update(bytes).digest("hex")), false);
});

test("startup cleans an owned truncated marker after a crash before atomic publication", async t => {
  const f = fixture(t);
  const id = "g-8-00000000-0000-0000-0000-000000000003";
  const directory = path.join(f.root, "generations", id);
  const bytes = markerBytes(id, []);
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  await f.managed.recordStaging(directory, fingerprint, markerTemporaryName);
  fs.writeFileSync(path.join(f.root, "generations", markerTemporaryName), "{\"owner\":");

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.equal(fs.existsSync(markerPath(f.root, id)), false);
  assert.equal(fs.existsSync(path.join(f.root, "generations", markerTemporaryName)), false);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(f.managed.ownsStaging(directory, fingerprint), false);
});

test("startup preserves an owned marker temporary with an open dirty buffer", async t => {
  const f = fixture(t);
  const id = "g-8-00000000-0000-0000-0000-000000000004";
  const directory = path.join(f.root, "generations", id);
  const bytes = markerBytes(id, []);
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  const temporary = path.join(f.root, "generations", markerTemporaryName);
  const contents = Buffer.from("user-edited marker data");
  await f.managed.recordStaging(directory, fingerprint, markerTemporaryName);
  fs.writeFileSync(temporary, contents);
  f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(temporary), isDirty: true });

  assert.equal(await recover(f.publisher, f.managed, files("str")), false);
  assert.deepEqual(fs.readFileSync(temporary), contents);
  assert.equal(fs.existsSync(directory), false);
});

test("staging marker cleanup preserves dirty buffers for missing, complete and incomplete generations", async t => {
  {
    const f = fixture(t);
    const id = "g-8-00000000-0000-0000-0000-000000000005";
    const directory = path.join(f.root, "generations", id);
    const bytes = markerBytes(id, []);
    const marker = markerPath(f.root, id);
    fs.writeFileSync(marker, bytes);
    await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(marker), isDirty: true });

    await recover(f.publisher, f.managed, files("str"));
    assert.deepEqual(fs.readFileSync(marker), bytes);
    assert.equal(fs.existsSync(directory), false);
  }

  {
    const f = fixture(t);
    await publish(f, files("str"), "complete-before-cleanup");
    const directory = path.resolve(f.workspace, f.managed.selectedSetting);
    const id = path.basename(directory);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "complete.json"), "utf8"));
    const markerFiles = [...manifest.files].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const bytes = markerBytes(id, markerFiles);
    const marker = markerPath(f.root, id);
    fs.writeFileSync(marker, bytes);
    await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(marker), isDirty: true });

    await recover(f.publisher, f.managed, files("str"));
    assert.deepEqual(fs.readFileSync(marker), bytes);
    assert.equal(fs.existsSync(path.join(directory, "complete.json")), true);
  }

  {
    const f = fixture(t);
    const id = "g-8-00000000-0000-0000-0000-000000000006";
    const directory = path.join(f.root, "generations", id);
    const target = "graphql_desk_generated/default.pyi";
    const artifact = renderOwnedAnalysisArtifact("graphql_desk_generated", "default.pyi", "selected: str\n");
    const bytes = markerBytes(id, [{ path: target, sha256: createHash("sha256").update(artifact).digest("hex") }]);
    const marker = markerPath(f.root, id);
    fs.writeFileSync(marker, bytes);
    await f.managed.recordStaging(directory, createHash("sha256").update(bytes).digest("hex"), markerTemporaryName);
    const file = path.join(directory, ...target.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, artifact);
    f.workspaceState.textDocuments.push({ uri: f.vscode.Uri.file(marker), isDirty: true });

    await recover(f.publisher, f.managed, files("str"));
    assert.deepEqual(fs.readFileSync(marker), bytes);
    assert.equal(fs.existsSync(directory), false);
  }
});

test("forged complete generations without an extension ownership record are never adopted or deleted", async t => {
  const f = fixture(t);
  const id = "g-99-00000000-0000-0000-0000-000000000000";
  const directory = path.join(f.root, "generations", id);
  const artifactPath = "graphql_desk_generated/default.pyi";
  const artifact = path.join(directory, ...artifactPath.split("/"));
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  const bytes = Buffer.from(`# Generated by GraphQL Desk; analysis artifact ${"a".repeat(64)}\nselected: user\n`);
  fs.writeFileSync(artifact, bytes);
  const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const manifestFiles = [{ path: artifactPath, sha256: digest(bytes) }];
  const manifest = { owner: "graphql-desk-analysis-generation", format: 2, id, sequence: 99,
    analysisId: null, inputFingerprint: digest(Buffer.from("forged")),
    artifactFingerprint: digest(Buffer.from(JSON.stringify(manifestFiles))), files: manifestFiles, operationManifest: [] };
  fs.writeFileSync(path.join(directory, "complete.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  assert.equal(f.publisher.current(f.managed).length, 0);
  assert.equal(await f.publisher.recover(f.managed, files("str")), false);
  assert.equal(f.managed.selectedSetting, ".graphql-desk/typings");
  assert.equal(await publish(f, files("str"), "analysis-1"), true);
  assert.equal(fs.readFileSync(artifact, "utf8"), bytes.toString("utf8"));
  assert.equal(fs.existsSync(path.join(directory, "complete.json")), true);
});
