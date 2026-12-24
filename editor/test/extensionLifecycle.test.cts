import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { pathToFileURL } from "node:url";
import type { WorkspaceFolder } from "vscode";
import extension = require("./legacyExtension.cjs");
const { analysisRequestIsCurrent, operationDependencyImpact, planQuarantine, readPublishedArtifacts, typingFingerprint } = extension;
import moduleArtifacts = require("../src/ownedAnalysisArtifacts");
import moduleStubPath = require("../src/managedStubPath");
const { renderOwnedAnalysisArtifact } = moduleArtifacts;

type Current = () => boolean;
type StubHost = Parameters<typeof moduleStubPath.createManagedStubPath>[0];
type StubFolder = Parameters<typeof moduleStubPath.createManagedStubPath>[1];
type RestartWorkspace = Parameters<typeof extension.createPylanceRestartBatch>[0];
type RestartRoots = Parameters<typeof extension.createPylanceRestartBatch>[1];
type RootOptions = Parameters<typeof extension.reconfigureWorkspaceRoots>[0];
type Manager = Awaited<ReturnType<RootOptions["create"]>>;
type FixtureManager = Partial<Omit<Manager, "releaseForRouting" | "validateGeneratedPackages">> & {
  releaseForRouting?(): unknown;
  validateGeneratedPackages?(names: string[]): unknown;
};
type FixtureRoots = Map<string, Promise<FixtureManager>>;
type FixtureFolder = { uri: { fsPath: string; scheme?: string } };
type FixtureArtifact = { relative_path: string; text: string };
type ReconfigureFixture = {
  roots: FixtureRoots;
  folders: readonly FixtureFolder[] | (() => readonly FixtureFolder[]);
  create(folder: FixtureFolder): Promise<FixtureManager>;
  retire(root: string, managed: FixtureManager, reroute?: boolean): Promise<unknown>;
  routeCurrent?(folder: FixtureFolder, current: FixtureManager): Promise<boolean>;
  abandon?(managed: FixtureManager): void;
};

// These tests implement only the VS Code and manager methods a scenario exercises.
function createManagedStubPath(
  host: { workspace: { isTrusted: boolean } },
  folder: FixtureFolder,
  state?: { get(key: string): unknown; update(key: string, value: unknown): unknown },
) {
  return moduleStubPath.createManagedStubPath(host as unknown as StubHost, folder as unknown as StubFolder,
    state as Parameters<typeof moduleStubPath.createManagedStubPath>[2]);
}
function createOwnedAnalysisArtifacts(
  host: { workspace: { isTrusted: boolean } },
  ...args: Parameters<typeof moduleArtifacts.createOwnedAnalysisArtifacts> extends [unknown, ...infer Tail] ? Tail : never
) {
  return moduleArtifacts.createOwnedAnalysisArtifacts(host as unknown as Parameters<typeof moduleArtifacts.createOwnedAnalysisArtifacts>[0], ...args);
}
function createPylanceRestartBatch(
  workspace: { getWorkspaceFolder(uri: FixtureFolder["uri"]): FixtureFolder | undefined },
  roots: RestartRoots,
  trusted: Current,
  restart: () => void,
) {
  const batch = extension.createPylanceRestartBatch(workspace as unknown as RestartWorkspace, roots, trusted, restart);
  return { cancel: batch.cancel, schedule: (folder: FixtureFolder, route: Parameters<typeof batch.schedule>[1]) =>
    batch.schedule(folder as unknown as WorkspaceFolder, route) };
}
function reconfigureWorkspaceRoots(options: ReconfigureFixture) {
  return extension.reconfigureWorkspaceRoots(options as unknown as RootOptions);
}
function acquireManagedRoot(roots: FixtureRoots, folder: FixtureFolder, root: string, names: string[], create: ReconfigureFixture["create"]) {
  return extension.acquireManagedRoot(roots as unknown as RootOptions["roots"], folder as unknown as WorkspaceFolder, root, names,
    create as unknown as RootOptions["create"]);
}
function dispatchConfigurationChange(roots: FixtureRoots, ...args: Tail<Parameters<typeof extension.dispatchConfigurationChange>>) {
  return extension.dispatchConfigurationChange(roots as unknown as RootOptions["roots"], ...args);
}
function serializeStubPathChange<T>(roots: FixtureRoots, operation: () => T | PromiseLike<T>) {
  return extension.serializeStubPathChange(roots as unknown as RootOptions["roots"], operation);
}
function waitForRootReconfigurations(roots: FixtureRoots) {
  return extension.waitForRootReconfigurations(roots as unknown as RootOptions["roots"]);
}
type Tail<T> = T extends [unknown, ...infer Rest] ? Rest : never;
type DoctorArguments = Parameters<typeof extension.verifyDoctorPublication>;
type DoctorVerification = { directory: string; manifest: { inputFingerprint: string }; analysisId?: string };
type DoctorPublisher = { verification?(): DoctorVerification };
type InPlaceArguments = Parameters<typeof extension.verifyInPlaceDoctorPublication>;
type InPlaceProof = { managed: FixtureManager; groups: Map<string, FixtureArtifact[]> };
type InPlaceRoute = { workspaceSettingsCurrent: Current };
type Manifest = NonNullable<Parameters<typeof operationDependencyImpact>[0]>;
type ManifestInput = readonly { project: string; generated_package: string; operations: unknown }[];
function dependencyImpact(before: ManifestInput, after: ManifestInput) {
  return operationDependencyImpact(before as Manifest, after as Manifest);
}

test("coalesced Pylance restarts keep active requests and discard obsolete fixed paths", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const folder = (name: string) => ({ uri: { fsPath: path.resolve(name) } });
  const remaining = folder("remaining");
  const rerouted = folder("rerouted");
  const removed = folder("removed");
  const folders = new Map([remaining, rerouted, removed].map(folder => [folder.uri, folder]));
  let trusted = true;
  let capturedRouteCurrent = true;
  let restarts = 0;
  const valid = { routingSettingsCurrent: () => true };
  const oldRoute = { routingSettingsCurrent: () => capturedRouteCurrent };
  const roots = new Map([remaining, rerouted, removed].map(folder =>
    [folder.uri.fsPath, Promise.resolve(folder === rerouted ? oldRoute : valid)]));
  const batch = createPylanceRestartBatch(
    { getWorkspaceFolder: uri => folders.get(uri) },
    roots,
    () => trusted,
    () => { restarts += 1; },
  );

  await batch.schedule(remaining, valid);
  await batch.schedule(rerouted, oldRoute);
  await batch.schedule(removed, valid);
  capturedRouteCurrent = false;
  folders.delete(removed.uri);
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "later stale requests cannot replace an active sibling");

  await batch.schedule(rerouted, oldRoute);
  await batch.schedule(removed, valid);
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "a changed path and removed folder need no restart");

  await batch.schedule(remaining, valid);
  const replacement = { routingSettingsCurrent: () => true };
  roots.set(remaining.uri.fsPath, Promise.resolve(replacement));
  await batch.schedule(remaining, valid);
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "old requests expire when their manager is replaced");

  await batch.schedule(remaining, replacement);
  trusted = false;
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "loss of trust drops pending requests");

  trusted = true;
  await batch.schedule(remaining, replacement);
  batch.cancel();
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "disposal cancels the restart batch");
});

test("an unrelated dirty settings buffer does not suppress a valid fixed-path restart", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fixed-restart-route-"));
  t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
  const file = (fsPath: string) => ({ scheme: "file", fsPath, toString: () => fsPath });
  const folder = { uri: file(workspaceRoot) };
  const configuration = { get: () => "typings", inspect: () => ({ workspaceFolderValue: "typings" }) };
  const documents: { uri: ReturnType<typeof file>; isDirty: boolean; getText(): string }[] = [];
  const workspace = { isTrusted: true, textDocuments: documents, getConfiguration: () => configuration,
    getWorkspaceFolder: () => folder };
  const vscode = { Uri: { file }, workspace };
  const managed = await createManagedStubPath(vscode, folder);
  const filename = "generated/t.pyi";
  const artifacts = createOwnedAnalysisArtifacts(vscode, workspaceRoot, managed.root, "generated", [
    { relative_path: filename, text: "selected: str\n" },
  ]);
  let restarts = 0;
  const roots = new Map([[workspaceRoot, Promise.resolve(managed)]]);
  const batch = createPylanceRestartBatch(workspace, roots, () => true, () => { restarts += 1; });
  const settings = file(path.join(workspaceRoot, ".vscode", "settings.json"));
  const settingsText = '{"python.analysis.stubPath": "typings", "editor.wordWrap": "on"}';
  workspace.textDocuments.push({ uri: settings, isDirty: true, getText: () => settingsText });
  assert.equal(managed.customSettingCurrent(), false, "the buffer blocks configuration writes");
  assert.equal(managed.routingSettingsCurrent(), true, "the effective stub route still matches");
  assert.equal(await artifacts.publish([{ relative_path: filename, text: "selected: int\n" }], () => true), true);
  await batch.schedule(folder, managed);
  t.mock.timers.tick(250);
  assert.equal(restarts, 1, "published typing still requires reanalysis");
});

for (const workspaceScheme of [null, "file", "untitled", "becomes-untitled"]) {
  test(`owned alias events ${workspaceScheme ? `retain independent ${workspaceScheme} workspace layers` : "do not reroute a standalone folder"}`, async t => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "stub-alias-event-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const folder = { uri: { scheme: "file", fsPath: workspace } };
    let value: string | undefined;
    const events: Promise<unknown>[] = [];
    const configuration = { get: (_key?: string, fallback?: string) => value ?? fallback,
      inspect: () => ({ workspaceValue: value, workspaceFolderValue: value }),
      async update(_key: string, next?: string) {
        value = next;
        if (workspaceScheme === "becomes-untitled") vscode.workspace.workspaceFile = { scheme: "untitled", fsPath: "" };
        // Standalone views alias one file; in a .code-workspace the second
        // change represents a concurrent same-target user choice instead.
        events.push(dispatchConfigurationChange(roots, { affectsConfiguration: name => name === "python.analysis.stubPath" },
          async () => {
            assert.equal(await managed.checkSettingOwnership(), true);
            if (!managed.routingSettingsCurrent()) handoffs += 1;
            return !managed.routingSettingsCurrent();
          }, () => assert.fail("No GraphQL Desk configuration changed")));
      } };
    const stored = new Map<string, unknown>();
    const state = { get: (key: string) => stored.get(key), update: async (key: string, next: unknown) => stored.set(key, next) };
    const vscode = { workspace: { isTrusted: true, workspaceFolders: [folder], textDocuments: [], getConfiguration: () => configuration,
      ...(workspaceScheme && workspaceScheme !== "becomes-untitled" ? { workspaceFile: { scheme: workspaceScheme, fsPath: path.join(workspace, "project.code-workspace") } } : {}) },
      ConfigurationTarget: { WorkspaceFolder: 2 } };
    const managed = await createManagedStubPath(vscode, folder, state);
    const roots = new Map([[workspace, Promise.resolve(managed)]]);
    let handoffs = 0;
    const generation = path.join(managed.root, "generations", "g-1-00000000-0000-0000-0000-000000000000");
    fs.mkdirSync(generation, { recursive: true });
    const verification = { directory: generation, manifest: { owner: "graphql-desk-analysis-generation", format: 2,
      id: path.basename(generation), artifactFingerprint: "a" }, manifestFingerprint: "b".repeat(64), verify() { return this; } };
    assert.equal(await managed.recordGeneration(generation, verification.manifestFingerprint), true);
    assert.equal(await managed.selectGeneration(generation, () => true, verification), true);
    await Promise.all(events);
    assert.equal(managed.stillOwnsSetting(), true);
    assert.equal(managed.routingSettingsCurrent(), workspaceScheme === null);
    assert.equal(handoffs, workspaceScheme === null ? 0 : 1);
  });
}

for (const layer of ["workspaceValue", "globalValue"]) {
 for (const inFlight of [false, true]) {
  test(`configuration dispatch detects masked ${layer}${inFlight ? " during owned selection" : ""} even when every affects check is false`, async t => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hidden-stub-choice-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const folder = { uri: { scheme: "file", fsPath: workspace } };
    const values: Record<string, string | undefined> = {};
    const stored = new Map<string, unknown>();
    const state = { get: (key: string) => stored.get(key), update: async (key: string, value: unknown) => stored.set(key, value) };
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let holding = inFlight;
    const configuration = { get: (_key?: string, fallback?: string) => values.workspaceFolderValue ?? values.workspaceValue ?? values.globalValue ?? fallback,
      inspect: () => ({ ...values }), update: async (_key: string, value?: string) => {
        values.workspaceFolderValue = value;
        if (holding) { holding = false; entered(); await held; }
      } };
    const vscode = { workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [folder], getConfiguration: () => configuration },
      ConfigurationTarget: { WorkspaceFolder: 2 } };
    const current = await createManagedStubPath(vscode, folder, state);
    const generation = path.join(current.root, "generations", "g-1-00000000-0000-0000-0000-000000000000");
    fs.mkdirSync(generation, { recursive: true });
    const verification = { directory: generation, manifest: { owner: "graphql-desk-analysis-generation", format: 2,
      id: path.basename(generation), artifactFingerprint: "a" }, manifestFingerprint: "b".repeat(64), verify() { return this; } };
    assert.equal(await current.recordGeneration(generation, verification.manifestFingerprint), true);
    const selecting = current.selectGeneration(generation, () => true, verification);
    if (inFlight) await Promise.race([started, selecting.then(() => assert.fail("the actual owned update must be held"))]);
    else assert.equal(await selecting, true);
    const roots = new Map([[workspace, Promise.resolve(current)]]);
    const selected = configuration.get();
    values[layer] = `${layer}-user-stubs`;
    assert.equal(configuration.get(), selected, "the new layer is hidden by the unchanged owned folder override");
    let handoffs = 0;
    const dispatched = dispatchConfigurationChange(roots, { affectsConfiguration: () => false }, async () => {
      handoffs += 1;
      await reconfigureWorkspaceRoots({ roots, folders: [folder],
        create: () => createManagedStubPath(vscode, folder, state),
        retire: async (_root, managed, reroute) => { assert.equal(reroute, true); assert.ok(managed.releaseForRouting); await managed.releaseForRouting(); } });
      return true;
    }, () => assert.fail("no project settings changed"));
    if (inFlight) {
      try { await new Promise(resolve => setImmediate(resolve)); assert.equal(handoffs, 0); }
      finally { release(); }
      assert.equal(await selecting, true);
    }
    await dispatched;
    assert.equal(handoffs, 1, "a masked change still reaches the existing ownership/handoff path");
    assert.notEqual(await roots.get(workspace), current);
    assert.equal(current.ownsSetting, false);
    assert.equal(values[layer], `${layer}-user-stubs`);
    assert.equal(configuration.get(), `${layer}-user-stubs`, "handoff preserves the newly chosen lower layer");
  });
 }
}

test("configuration dispatch does no expensive work for unrelated current settings and retains project refresh", async () => {
  for (const mode of ["unrelated", "project", "owned-and-project", "rerouted-and-project"]) {
    const selected = Promise.resolve();
    const roots = new Map([["root", Promise.resolve({ waitForGenerationSelection: () => selected,
      routingSettingsCurrent: () => true, checkSettingOwnership: () => assert.fail("the cheap path cannot inspect config files") })]]);
    let stubCalls = 0;
    let projectCalls = 0;
    await dispatchConfigurationChange(roots, { affectsConfiguration: section =>
      section === "graphqlDesk" ? mode !== "unrelated" : mode.endsWith("-and-project") }, async () => {
      stubCalls += 1;
      return mode === "rerouted-and-project";
    }, () => { projectCalls += 1; });
    assert.equal(stubCalls, mode.endsWith("-and-project") ? 1 : 0);
    assert.equal(projectCalls, ["project", "owned-and-project"].includes(mode) ? 1 : 0);
  }
});

test("configuration dispatch waits for owned selection before checking the all-layer snapshot", async () => {
  let release!: () => void;
  let finished = false;
  let checks = 0;
  const selection = new Promise<void>(resolve => { release = resolve; });
  const roots = new Map([["root", Promise.resolve({ waitForGenerationSelection: () => selection,
    routingSettingsCurrent() { checks += 1; assert.equal(finished, true); return true; } })]]);
  const dispatch = dispatchConfigurationChange(roots, { affectsConfiguration: () => false },
    async () => assert.fail("an owned in-flight update cannot be mistaken for a user change"), () => assert.fail("unrelated event"));
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(checks, 0); }
  finally { finished = true; release(); }
  await dispatch;
  assert.equal(checks, 1);
});

test("doctor's final command handoff discards a report revoked after its awaited collection", async () => {
  for (const boundary of ["trust", "folder", "generation", "dispose", "none"]) {
    const folder = { uri: { fsPath: path.resolve("doctor") } };
    const vscode = { workspace: { isTrusted: true, workspaceFolders: [folder] } };
    const lines: string[] = [];
    const output = { appendLine: (line: string) => lines.push(line), show: () => lines.push("shown") };
    const report: Parameters<typeof extension.presentDoctorReport>[1] = { checks: [], runtime: null,
      versions: { vscode: null, graphql_desk: null, python: null, pylance: null }, exitCode: 0 };
    let current = true;
    let resolve!: (value: Parameters<typeof extension.presentDoctorReport>[1]) => void;
    const pending = new Promise<Parameters<typeof extension.presentDoctorReport>[1]>(done => { resolve = done; });
    const command = (async () => extension.presentDoctorReport(vscode as unknown as Parameters<typeof extension.presentDoctorReport>[0], await pending,
      folder as unknown as StubFolder, () => current, output as unknown as Parameters<typeof extension.presentDoctorReport>[4]))();
    resolve(report);
    if (boundary === "trust") vscode.workspace.isTrusted = false;
    else if (boundary === "folder") vscode.workspace.workspaceFolders = [];
    else if (["generation", "dispose"].includes(boundary)) current = false;
    const observed = await command;
    if (boundary === "none") { assert.equal(observed, report); assert.equal(lines.length, 2); }
    else { assert.equal(observed.exitCode, 1); assert.equal(observed.runtime, null); assert.equal(lines.length, 0); }
  }
});

test("doctor ownership needs the live publisher's exact selected proof and current inputs", async () => {
  const workspace = path.resolve("doctor-project");
  const publication = { inputFingerprint: "current-input", analysisId: "current-analysis" };
  const managed = { selectedSetting: ".graphql-desk/typings/stable",
    checkSettingOwnership: async (check: Current) => check(), stillOwnsSetting: () => true };
  const publisher = { verification: () => ({ directory: path.join(workspace, managed.selectedSetting),
    manifest: { inputFingerprint: "current-input" }, analysisId: "current-analysis" }) };
  const verify = (owner: typeof managed = managed, source: DoctorPublisher = publisher, current = () => true) =>
    extension.verifyDoctorPublication(owner as unknown as DoctorArguments[0], source as unknown as DoctorArguments[1],
      publication as DoctorArguments[2], workspace, current);
  assert.deepEqual(await verify(), { ownership: true, current: true });
  assert.deepEqual(await verify(managed, { verification: () => ({ ...publisher.verification(),
    manifest: { inputFingerprint: "old-input" } }) }), { ownership: true, current: false });
  assert.deepEqual(await verify(managed, { verification: () => ({ directory: path.join(workspace, managed.selectedSetting),
    manifest: { inputFingerprint: "current-input" }, analysisId: "quarantine-1" }) }), { ownership: true, current: false });
  assert.deepEqual(await verify(managed, { verification: () => ({ ...publisher.verification(),
    analysisId: undefined }) }), { ownership: true, current: false });
  for (const [owner, source, current] of [
    [managed, {}, () => true],
    [{ ...managed, checkSettingOwnership: async () => false }, publisher, () => true],
    [managed, { verification: () => ({ ...publisher.verification(), directory: workspace }) }, () => true],
    [managed, publisher, () => false],
  ] as const) assert.deepEqual(await verify(owner, source, current), { ownership: false, current: false });
  let live = true;
  assert.deepEqual(await verify(managed, { verification: () => { live = false; return publisher.verification(); } }, () => live),
    { ownership: false, current: false });
  const moved = { ...managed, async checkSettingOwnership(check: Current) {
    const verified = check();
    this.selectedSetting = "other-generation";
    return verified;
  } };
  assert.deepEqual(await verify(moved), { ownership: false, current: false });
  await assert.rejects(verify(managed, { verification() { throw new Error("foreign file changed"); } }), /foreign file changed/);
});

test("Doctor verifies all in-place output only while its publication and custom route remain current", async t => {
  const folderRoot = fs.mkdtempSync(path.join(os.tmpdir(), "graphql-desk-doctor-custom-"));
  t.after(() => fs.rmSync(folderRoot, { recursive: true, force: true }));
  const managed = { root: path.join(folderRoot, "custom-stubs"), customSettingCurrent: () => true };
  fs.mkdirSync(managed.root);
  const key = `${folderRoot}\0${managed.root}\0`;
  const project = [{ relative_path: "generated/default.pyi", text: "selected: str\n" }];
  const overlay = [{ relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" }];
  const proof = { managed, groups: new Map([["generated", project], ["graphql_desk-stubs", overlay], ["empty.schema", []]]) };
  const publication: { inPlace: InPlaceProof | null } = { inPlace: proof };
  const output = (files: FixtureArtifact[]) => ({ verifyExact: (actual: FixtureArtifact[]) => actual === files || !actual.length && !files.length });
  const outputs = new Map([[key + "generated", output(project)], [key + "graphql_desk-stubs", output(overlay)],
    [key + "retired", output([])], ["unrelated", output(project)]]);
  const route = { workspaceSettingsCurrent: () => true };
  const ready = { ownership: true, current: true };
  const unavailable = { ownership: false, current: false };
  let reportCurrent: Current = () => assert.fail("the verified publication must provide a current check");
  const verify = (inspect: () => Promise<InPlaceRoute> = async () => route) =>
    extension.verifyInPlaceDoctorPublication(managed as InPlaceArguments[0], publication as unknown as InPlaceArguments[1],
      outputs as unknown as InPlaceArguments[2], folderRoot, inspect as InPlaceArguments[4], () => true,
      current => { reportCurrent = current; });
  assert.deepEqual(await verify(), ready);
  assert.equal(reportCurrent(), true);
  const stale = path.join(managed.root, "empty", "schema", "default.pyi");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "stale");
  assert.deepEqual(await verify(), unavailable);
  assert.equal(fs.readFileSync(stale, "utf8"), "stale");
  fs.unlinkSync(stale);
  fs.rmdirSync(path.dirname(stale));
  outputs.delete(key + "graphql_desk-stubs");
  assert.deepEqual(await verify(), unavailable);
  outputs.set(key + "graphql_desk-stubs", output(overlay));
  outputs.set(key + "retired", output(project));
  assert.deepEqual(await verify(), unavailable);
  outputs.set(key + "retired", output([]));
  assert.deepEqual(await verify(async () => ({ workspaceSettingsCurrent: () => false })), unavailable);
  assert.deepEqual(await verify(async () => {
    publication.inPlace = null;
    return route;
  }), unavailable);
  assert.equal(reportCurrent(), false, "a previously successful proof cannot authorize a report after supersession");
});

test("superseded typing tickets cannot recover or publish generated types", () => {
  const result = { isCurrent: () => true };
  assert.equal(analysisRequestIsCurrent(4, 4, false, result), true);
  assert.equal(analysisRequestIsCurrent(4, 5, false, result), false, "a newer refresh supersedes the old request");
  assert.equal(analysisRequestIsCurrent(4, 4, true, result), false, "disposed extensions cannot publish");
  assert.equal(analysisRequestIsCurrent(4, 4, false, { isCurrent: () => false }), false,
    "stale worker snapshots remain rejected");
});

test("stale artifact replies retry once when the publish is still current", async () => {
  const snapshot = { uri: "file:///source.py", version: 1, text: "" };
  let calls = 0;
  const skipped: string[] = [];
  const result = await extension.artifactsWithRetry({ artifacts: async (_snapshot, _token, onFailure) => {
    calls += 1;
    if (calls === 1) { onFailure("worker-artifacts-stale"); return null; }
    return { ok: true } as unknown as NonNullable<Awaited<ReturnType<typeof extension.artifactsWithRetry>>>;
  } }, snapshot, undefined, reason => skipped.push(reason), () => true);
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(skipped, ["worker-artifacts-stale"]);

  calls = 0;
  const stillStale = await extension.artifactsWithRetry({ artifacts: async (_snapshot, _token, onFailure) => {
    calls += 1;
    onFailure("worker-artifacts-stale");
    return null;
  } }, snapshot, undefined, () => {}, () => true);
  assert.equal(stillStale, null);
  assert.equal(calls, 2, "a second stale reply does not create an unbounded retry");

  calls = 0;
  const cancelled = await extension.artifactsWithRetry({ artifacts: async (_snapshot, _token, onFailure) => {
    calls += 1;
    onFailure("worker-artifacts-stale");
    return null;
  } }, snapshot, undefined, () => {}, () => false);
  assert.equal(cancelled, null);
  assert.equal(calls, 1, "cancelled or superseded typing does not retry");
});

test("typing fingerprint follows Pylance stub inputs and ignores runtime-only changes", () => {
  const files = [
    { relative_path: "graphql_desk_generated/default.py", text: "runtime = 1" },
    { relative_path: "graphql_desk_generated/default.pyi", text: "value: str" },
    { relative_path: "graphql_desk-stubs/py.typed", text: "partial\n" },
  ];
  const baseline = typingFingerprint(new Map([["graphql_desk_generated", files.slice(0, 2)], ["graphql_desk-stubs", files.slice(2)]]));
  assert.equal(typingFingerprint(new Map([["graphql_desk-stubs", files.slice(2)], ["graphql_desk_generated", [...files.slice(0, 2)].reverse()]])), baseline,
    "group and file order do not trigger a language-server restart");
  assert.notEqual(typingFingerprint(new Map([["graphql_desk_generated", [files[0], { ...files[1], text: "value: int" }]], ["graphql_desk-stubs", files.slice(2)]])), baseline,
    "a changed typed declaration does trigger a restart");
  assert.notEqual(typingFingerprint(new Map([["graphql_desk_generated", files.slice(0, 2)], ["graphql_desk-stubs", [{ ...files[2], text: "full\n" }]]])), baseline,
    "the partial stub marker is a Pylance input");
});

test("schema and config deltas target only operations with changed provenance facts", () => {
  const operation = (binding: string, coordinate: string, fingerprint: string, config: { kind: string; name: string; value: unknown }[] = []) => ({
    owner: { module: { project: "project", module: "consumer", uri: "file:///consumer.py" }, codepoint: { start: binding.length, end: binding.length + 1 } },
    binding, selector: binding, operation_name: binding, operation_kind: "query", status: "precise" as const,
    source_dependencies_known: true, mapping_dependencies: [],
    schema_identity: ["project", "default"], context_token: "schema-context",
    schema_dependencies: [{ coordinate, fingerprint }], config_dependencies: config,
  });
  const before = [
    { project: "project", generated_package: "graphql_desk_generated.default", operations: [
      operation("selected", "field:Query.selected", "a".repeat(64), [{ kind: "scalar-output", name: "String", value: "builtins.str" }]),
      operation("id", "field:Query.id", "b".repeat(64)),
    ] },
  ];
  const after = [
    { ...before[0], operations: [
      { ...operation("selected", "field:Query.selected", "c".repeat(64), [{ kind: "scalar-output", name: "String", value: "builtins.int" }]), context_token: "next-snapshot" },
      { ...operation("id", "field:Query.id", "b".repeat(64)), context_token: "next-snapshot" },
    ] },
  ];

  assert.deepEqual(dependencyImpact(before, after), [before[0].operations[0].owner]);
  const fragment = { module: { project: "project", module: "fragments", uri: "file:///fragments.py", version: 1 },
    codepoint: { start: 0, end: 20 }, utf16: { start: 0, end: 20 } };
  const sourceBefore = [{ ...before[0], operations: [
    { ...before[0].operations[0], direct_fragments: [fragment], dependencies: [fragment.module] }, before[0].operations[1],
  ] }];
  const sourceAfter = [{ ...sourceBefore[0], operations: [
    { ...sourceBefore[0].operations[0], direct_fragments: [{ ...fragment,
      module: { ...fragment.module, version: 2 } }], dependencies: [{ ...fragment.module, version: 2 }] },
    sourceBefore[0].operations[1],
  ] }];
  assert.deepEqual(dependencyImpact(sourceBefore, sourceAfter), [sourceBefore[0].operations[0].owner],
    "a source dependency change during broad invalidation must keep its old declaration quarantined");
  assert.deepEqual(dependencyImpact(before, [{ ...after[0], operations: [
    { ...after[0].operations[0], schema_dependencies: "unknown" }, after[0].operations[1],
  ] }]), [before[0].operations[0].owner],
  "unknown facts quarantine only their operation when the sibling has complete unchanged provenance");
  assert.equal(dependencyImpact(before, [{ ...after[0], operations: "unknown" }]), null,
    "a malformed project manifest keeps the whole project fail-closed");
  assert.deepEqual(dependencyImpact(before, [{ ...after[0], operations: [after[0].operations[1]] }]),
    [before[0].operations[0].owner], "a disappeared operation does not quarantine a proven unaffected sibling");
  assert.deepEqual(dependencyImpact(before, [{ ...after[0], operations: [
    after[0].operations[0], after[0].operations[0], after[0].operations[1],
  ] }]), [before[0].operations[0].owner],
  "ambiguous matches quarantine their owner without widening to a proven sibling");
});

test("operation impact matches Windows paths that differ only by case", t => {
  if (process.platform !== "win32") return t.skip("Windows canonical path behavior");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphql-desk-path-key-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "Consumer.py");
  const project = path.join(root, "pyproject.toml");
  fs.writeFileSync(source, "");
  fs.writeFileSync(project, "");
  const differentlyCased = (value: string) => value.replace(/[a-z]/g, letter => letter.toUpperCase());
  const operation = (sourcePath: string, projectPath: string) => ({
    owner: { module: { project: pathToFileURL(projectPath).href, module: "consumer", uri: pathToFileURL(sourcePath).href } },
    binding: "doc", selector: "doc", operation_name: "Pick", operation_kind: "query", status: "precise" as const,
    source_dependencies_known: true, mapping_dependencies: [], schema_identity: [pathToFileURL(projectPath).href, "default"],
    context_token: "same", schema_dependencies: [], config_dependencies: [],
  });
  const before = [{ project: "project", generated_package: "generated", operations: [operation(source, project)] }];
  const after = [{ ...before[0], operations: [operation(differentlyCased(source), differentlyCased(project))] }];
  assert.deepEqual(dependencyImpact(before, after), [],
    "path aliases for the same source and project must not force broad quarantine");
});

test("quarantine sends only the affected canonical declarations from a large generation", () => {
  const operation = (project: string, binding: string, declaration = binding) => ({
    owner: { module: { project, module: binding, uri: `file:///${binding}.py`, version: 1 },
      codepoint: { start: 0, end: 1 }, utf16: { start: 0, end: 1 } },
    binding, status: "precise" as const, declaration_path: `${project}/${declaration}.pyi`,
    canonical_owner: null, source_exports: [{ relative_path: `${project}/sources/${binding}.pyi` }],
  });
  const canonical = operation("generated", "pick");
  const coalesced = { ...operation("generated", "alias"), canonical_owner: {
    utf16: { start: 2, end: 3 }, codepoint: canonical.owner.codepoint, module: canonical.owner.module,
  } };
  const alternateOffsets = { ...operation("generated", "alternate"),
    owner: { ...coalesced.owner, utf16: { start: 3, end: 4 } } };
  const unavailable = { ...operation("generated", "unknown"), declaration_path: null, status: "unavailable" as const };
  const unrelated = operation("generated", "other");
  const external = { ...operation("another", "unrelated"), canonical_owner: canonical.owner };
  const manifest = [
    { project: "generated", generated_package: "generated", operations: [canonical, coalesced, alternateOffsets, unavailable, unrelated] },
    { project: "another", generated_package: "another", operations: [external] },
  ];
  const target = { relative_path: canonical.declaration_path, text: "selected: int\n" };
  const companion = { relative_path: "generated/sources/pick.pyi", text: "PickResult = int\n" };
  const aliasTarget = { relative_path: coalesced.declaration_path, text: "selected: int\n" };
  const alternateTarget = { relative_path: alternateOffsets.declaration_path, text: "selected: int\n" };
  const large = "#".repeat(900 * 1024);
  const projects = [
    { project: "generated", generated_package: "generated", provenance: [], files: [
      target, companion, aliasTarget, alternateTarget, { relative_path: "generated/pick.py", text: "selected = 1" },
      ...Array.from({ length: 5 }, (_, index) => ({ relative_path: `generated/other${index}.pyi`, text: large })),
    ] },
    { project: "another", generated_package: "another", provenance: [], files: [
      { relative_path: external.declaration_path, text: large },
    ] },
  ];
  assert.ok(projects[0].files.reduce((bytes, file) => bytes + Buffer.byteLength(file.text), 0) > 4 * 1024 * 1024);
  assert.deepEqual(planQuarantine(projects, manifest as unknown as Manifest, [coalesced, unavailable]), {
    owners: [canonical, coalesced, alternateOffsets, unavailable],
    projects: [{ project: "generated", generated_package: "generated",
      provenance: [canonical, coalesced, alternateOffsets, unavailable], files: [target, companion, aliasTarget, alternateTarget] }],
  });
  assert.equal(projects[0].files.length, 10, "unaffected files remain available to the publisher");
});

test("a rehydrated generation can preserve the exact owned bytes of its unchanged files", () => {
  const files = [["generated", "sibling.pyi", "value: str\n"], ["graphql_desk-stubs", "py.typed", "partial\n"]];
  const owned = new Map(files.map(([packageName, relative, text]) =>
    [`${packageName}/${relative}`, { bytes: renderOwnedAnalysisArtifact(packageName, relative, text) }]));
  const hydrated = readPublishedArtifacts(owned);
  assert.deepEqual(hydrated, files.map(([packageName, relative, text]) =>
    ({ relative_path: `${packageName}/${relative}`, text })));
  hydrated.forEach((file, index) => {
    const artifact = owned.get(file.relative_path);
    assert.ok(artifact);
    assert.deepEqual(renderOwnedAnalysisArtifact(files[index][0], files[index][1], file.text), artifact.bytes);
  });
});

test("a stubPath conflict retires only its workspace and reconfigures the remaining roots", async () => {
  const firstPath = path.resolve("workspace-one");
  const secondPath = path.resolve("workspace-two");
  const firstFolder = { uri: { fsPath: firstPath } };
  const secondFolder = { uri: { fsPath: secondPath } };
  const firstManaged = { root: path.join(firstPath, "typings"), checkSettingOwnership: async () => false, cleanup() {} };
  const secondManaged = { root: path.join(secondPath, "typings"), checkSettingOwnership: async () => false, cleanup() {} };
  const nextSecond = { root: path.join(secondPath, "custom"), cleanup() {} };
  const roots = new Map([[firstPath, Promise.resolve(firstManaged)], [secondPath, Promise.resolve(secondManaged)]]);
  const retired: [string, FixtureManager][] = [];
  await assert.rejects(reconfigureWorkspaceRoots({
    roots,
    folders: [firstFolder, secondFolder],
    create: async folder => {
      if (folder === firstFolder) throw new Error("external stubPath conflict");
      return nextSecond;
    },
    retire: async (root, managed) => retired.push([root, managed]),
  }), AggregateError);
  assert.deepEqual(retired, [[firstPath, firstManaged], [secondPath, secondManaged]]);
  assert.equal(roots.has(firstPath), false, "conflicting workspace is disabled");
  assert.equal(await roots.get(secondPath), nextSecond, "other workspace still receives its new root");
});

test("reconfiguration reuses a root that still owns its setting", async () => {
  const root = path.resolve("active-workspace");
  const folder = { uri: { fsPath: root } };
  let created = false;
  let retired = false;
  const managed = { root: path.join(root, "typings"), checkSettingOwnership: async () => true, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(managed)]]);

  await reconfigureWorkspaceRoots({
    roots,
    folders: [folder],
    create: async () => { created = true; return { ...managed }; },
    retire: async () => { retired = true; },
  });

  assert.equal(created, false);
  assert.equal(retired, false);
  assert.equal(await roots.get(root), managed);
});

test("an effective config route change releases the cached owned root before creating its replacement", async () => {
  const root = path.resolve("late-config-workspace");
  const folder = { uri: { fsPath: root } };
  const order: string[] = [];
  const current = { root: path.join(root, "old"), ownsSetting: true,
    checkSettingOwnership: async () => true, releaseForRouting() {}, cleanup() {} };
  const replacement = { root: path.join(root, "new"), ownsSetting: true,
    checkSettingOwnership: async () => true, releaseForRouting() {}, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const reconfiguration = reconfigureWorkspaceRoots({ roots, folders: [folder], routeCurrent: async (_folder, managed) => managed === replacement,
    retire: async (_root, managed, reroute) => { assert.equal(reroute, true); assert.equal(managed, current);
      order.push("release"); started(); await gate; order.push("released"); },
    create: async () => { order.push("create"); return replacement; } });
  await Promise.race([entered, reconfiguration.then(() => assert.fail("an owned root still needs rerouting"))]);
  const acquisition = acquireManagedRoot(roots, folder, root, [], async () => assert.fail("use the replacement"));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ["release"]);
    assert.equal(roots.has(root), false, "no publication may obtain a retiring root");
  } finally { release(); }
  assert.equal(await acquisition, replacement);
  await reconfiguration;
  assert.deepEqual(order, ["release", "released", "create"]);
});

test("dirty or changed routing inputs cannot authorize a replacement, while another workspace can progress", async () => {
  const root = path.resolve("dirty-routing-workspace");
  const other = path.resolve("clean-routing-workspace");
  const current = { root, checkSettingOwnership: async () => true, cleanup() {} };
  const replacement = { root: other, checkSettingOwnership: async () => true, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)], [other, Promise.resolve(replacement)]]);
  await assert.rejects(reconfigureWorkspaceRoots({ roots, folders: [root, other].map(fsPath => ({ uri: { fsPath } })),
    routeCurrent: async folder => { if (folder.uri.fsPath === root) throw new Error("dirty config"); return true; },
    create: async () => assert.fail("no replacement can be authorized"), retire: async () => assert.fail("preserve the existing root") }), AggregateError);
  assert.equal(await roots.get(root), current);
  assert.equal(await roots.get(other), replacement);
});

test("same-root reconfiguration retains the fresh manager without releasing shared settings", async () => {
  const root = path.resolve("same-root-workspace");
  const folder = { uri: { fsPath: root } };
  const directory = path.join(root, ".graphql-desk", "live-typings");
  const abandoned: FixtureManager[] = [];
  const current = { root: directory, checkSettingOwnership: async () => false, release: () => assert.fail("stale manager must not release shared settings"), cleanup() {} };
  const replacement = { root: directory, checkSettingOwnership: async () => true, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);

  await reconfigureWorkspaceRoots({ roots, folders: [folder], create: async () => replacement,
    retire: async () => assert.fail("same-root replacement must not release settings"),
    abandon: managed => abandoned.push(managed) });

  assert.equal(await roots.get(root), replacement);
  assert.deepEqual(abandoned, [current], "stale cleanup is deferred until active outputs are retired");
});

test("root reconfiguration waits for in-flight generation selection before replacing its manager", async () => {
  const root = path.resolve("rotating-workspace");
  const folder = { uri: { fsPath: root } };
  let finishSelection!: () => void;
  let selectionStarted!: () => void;
  const selection = new Promise<void>(resolve => { finishSelection = resolve; });
  const started = new Promise<void>(resolve => { selectionStarted = resolve; });
  let created = false;
  const current = { root: path.join(root, ".graphql-desk", "live-typings"),
    async checkSettingOwnership() { selectionStarted(); await selection; assert.equal(selectionFinished, true); return false; }, cleanup() {} };
  const replacement = { root: path.join(root, "custom"), cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  let selectionFinished = false;
  const reconfiguration = reconfigureWorkspaceRoots({ roots, folders: [folder],
    create: async () => { created = true; return replacement; }, retire: async () => {} });

  await started;
  assert.equal(created, false, "a manager cannot be replaced during its setting rotation");
  selectionFinished = true;
  finishSelection();
  await reconfiguration;
  assert.equal(created, true);
  assert.equal(await roots.get(root), replacement);
});

test("overlapping stubPath changes reconcile in order", async () => {
  const roots = new Map();
  const order: string[] = [];
  let finishFirst!: () => void;
  let firstStarted!: () => void;
  const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const first = serializeStubPathChange(roots, async () => {
    order.push("first-start");
    firstStarted();
    await firstGate;
    order.push("first-end");
  });
  await started;
  const second = serializeStubPathChange(roots, async () => { order.push("second"); });
  assert.deepEqual(order, ["first-start"], "the later event cannot inspect a stale root during the earlier reconciliation");
  finishFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

test("new typing acquisition waits for an in-flight root replacement", async () => {
  const root = path.resolve("acquire-during-reconfiguration");
  const folder = { uri: { fsPath: root } };
  const validated: (string | string[])[] = [];
  const current = { root: path.join(root, "old"), checkSettingOwnership: async () => false,
    validateGeneratedPackages: async () => validated.push("old"), cleanup() {} };
  const replacement = { root: path.join(root, "new"),
    validateGeneratedPackages: async (packages: string[]) => validated.push(packages), cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  let releaseCreate!: () => void;
  let startedCreate!: () => void;
  const creating = new Promise<void>(resolve => { releaseCreate = resolve; });
  const started = new Promise<void>(resolve => { startedCreate = resolve; });
  const reconfiguration = reconfigureWorkspaceRoots({ roots, folders: [folder], create: async () => {
    startedCreate(); await creating; return replacement;
  }, retire: async () => {} });
  await started;
  let acquired = false;
  const acquisition = acquireManagedRoot(roots, folder, root, ["generated"], async () => assert.fail("use the replacement"))
    .then(managed => { acquired = true; return managed; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, false, "a new typing ticket cannot obtain the retiring manager");
    assert.deepEqual(validated, [], "the old manager cannot authorize another publication");
  } finally { releaseCreate(); }
  assert.equal(await acquisition, replacement);
  await reconfiguration;
  assert.deepEqual(validated, [["generated"]]);
});

test("typing acquisition drains root replacements queued while it is waiting", async () => {
  const root = path.resolve("acquire-during-queued-reconfiguration");
  const folder = { uri: { fsPath: root } };
  const validated: string[] = [];
  const current = { root: path.join(root, "old"), checkSettingOwnership: async () => false, cleanup() {} };
  const firstReplacement = { root: path.join(root, "first"), checkSettingOwnership: async () => false,
    validateGeneratedPackages: async () => validated.push("first"), cleanup() {} };
  const finalReplacement = { root: path.join(root, "final"),
    validateGeneratedPackages: async () => validated.push("final"), cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  let releaseFirst!: () => void, releaseSecond!: () => void, startedFirst!: () => void, startedSecond!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const firstStarted = new Promise<void>(resolve => { startedFirst = resolve; });
  const secondStarted = new Promise<void>(resolve => { startedSecond = resolve; });
  const first = reconfigureWorkspaceRoots({ roots, folders: [folder], create: async () => {
    startedFirst(); await firstGate; return firstReplacement;
  }, retire: async () => {} });
  await firstStarted;
  let acquired = false;
  const acquisition = acquireManagedRoot(roots, folder, root, [], async () => assert.fail("use the final replacement"))
    .then(managed => { acquired = true; return managed; });
  const second = reconfigureWorkspaceRoots({ roots, folders: [folder], create: async () => {
    startedSecond(); await secondGate; return finalReplacement;
  }, retire: async () => {} });
  releaseFirst();
  await secondStarted;
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, false, "a subsequently queued replacement must finish too");
    assert.deepEqual(validated, []);
  } finally { releaseSecond(); }
  assert.equal(await acquisition, finalReplacement);
  await Promise.all([first, second]);
  assert.deepEqual(validated, ["final"]);
});

test("typing acquisition rejects a removed folder after waiting for retirement", async () => {
  const root = path.resolve("acquire-after-folder-removal");
  const folder = { uri: { fsPath: root } };
  const current = { root: path.join(root, "old"), checkSettingOwnership: async () => true, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  let releaseRetire!: () => void, startedRetire!: () => void;
  const retiring = new Promise<void>(resolve => { releaseRetire = resolve; });
  const started = new Promise<void>(resolve => { startedRetire = resolve; });
  const reconfiguration = reconfigureWorkspaceRoots({ roots, folders: [],
    create: async () => assert.fail("removed folders are not reconfigured"),
    retire: async () => { startedRetire(); await retiring; } });
  await started;
  let checkedCurrentFolder = false;
  const acquisition = acquireManagedRoot(roots, folder, root, [], async () => {
    checkedCurrentFolder = true;
    throw new Error("Trusted current workspace folder required");
  });
  const rejection = assert.rejects(acquisition, /Trusted current workspace folder required/);
  assert.equal(checkedCurrentFolder, false, "creation waits until retirement has finished");
  releaseRetire();
  await Promise.all([reconfiguration, rejection]);
  assert.equal(checkedCurrentFolder, true, "a cache miss still requires the creator's current-folder check");
  assert.equal(roots.has(root), false, "a rejected stale folder does not leave a cached manager");
});

test("concurrent root reconfigurations create and retire a replacement only once", async () => {
  const root = path.resolve("concurrent-workspace");
  const folder = { uri: { fsPath: root } };
  const current = { root: path.join(root, "old"), checkSettingOwnership: async () => false, cleanup() {} };
  const replacement = { root: path.join(root, "new"), checkSettingOwnership: async () => true, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  const retired: FixtureManager[] = [];
  let releaseCreate!: () => void;
  let startedCreate!: () => void;
  const createStarted = new Promise<void>(resolve => { startedCreate = resolve; });
  const creating = new Promise<void>(resolve => { releaseCreate = resolve; });
  let creates = 0;
  const create = async () => { creates += 1; startedCreate(); await creating; return replacement; };
  const retire: ReconfigureFixture["retire"] = async (_root, managed) => retired.push(managed);
  const first = reconfigureWorkspaceRoots({ roots, folders: () => [folder], create, retire });
  await createStarted;
  const second = reconfigureWorkspaceRoots({ roots, folders: () => [folder], create, retire });
  releaseCreate();
  await Promise.all([first, second]);
  assert.equal(creates, 1);
  assert.deepEqual(retired, [current]);
  assert.equal(await roots.get(root), replacement);
});

test("queued root reconfiguration uses the latest workspace list and shutdown can drain it", async () => {
  const root = path.resolve("removed-during-reconfiguration");
  const folder = { uri: { fsPath: root } };
  const current = { root: path.join(root, "old"), checkSettingOwnership: async () => false, cleanup() {} };
  const replacement = { root: path.join(root, "new"), checkSettingOwnership: async () => false, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(current)]]);
  const folders = [folder];
  const retired: FixtureManager[] = [];
  let releaseCreate!: () => void;
  let startedCreate!: () => void;
  const createStarted = new Promise<void>(resolve => { startedCreate = resolve; });
  const creating = new Promise<void>(resolve => { releaseCreate = resolve; });
  const first = reconfigureWorkspaceRoots({ roots, folders: () => folders, create: async () => {
    startedCreate(); await creating; return replacement;
  }, retire: async (_root, managed) => retired.push(managed) });
  await createStarted;
  folders.length = 0;
  const second = reconfigureWorkspaceRoots({ roots, folders: () => folders, create: async () => assert.fail("removed workspaces are not recreated"),
    retire: async (_root, managed) => retired.push(managed) });
  let drained = false;
  const drain = waitForRootReconfigurations(roots).then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  releaseCreate();
  await Promise.all([first, second, drain]);
  assert.deepEqual(retired, [current, replacement]);
  assert.equal(roots.has(root), false);
  assert.equal(drained, true);
});

test("removing a workspace retires its managed root and leaves other roots active", async () => {
  const removedPath = path.resolve("removed-workspace");
  const activePath = path.resolve("active-workspace");
  const removed = { root: path.join(removedPath, "typings"), checkSettingOwnership: async () => false, cleanup() {} };
  const active = { root: path.join(activePath, "typings"), checkSettingOwnership: async () => false, cleanup() {} };
  const replacement = { root: path.join(activePath, "custom"), cleanup() {} };
  const roots = new Map([[removedPath, Promise.resolve(removed)], [activePath, Promise.resolve(active)]]);
  const retired: [string, FixtureManager][] = [];

  await reconfigureWorkspaceRoots({
    roots,
    folders: [{ uri: { fsPath: activePath } }],
    create: async () => replacement,
    retire: async (root, managed) => retired.push([root, managed]),
  });

  assert.deepEqual(retired, [[removedPath, removed], [activePath, active]]);
  assert.equal(roots.has(removedPath), false);
  assert.equal(await roots.get(activePath), replacement);
});

test("workspace removal waits for an in-flight generation selection before retiring its root", async () => {
  const root = path.resolve("removed-during-generation-selection");
  let finishSelection!: () => void;
  let selectionStarted!: () => void;
  const selection = new Promise<void>(resolve => { finishSelection = resolve; });
  const started = new Promise<void>(resolve => { selectionStarted = resolve; });
  let retired = false;
  const managed = { root: path.join(root, "typings"), async checkSettingOwnership() {
    selectionStarted();
    await selection;
    return false;
  }, cleanup() {} };
  const roots = new Map([[root, Promise.resolve(managed)]]);
  const reconfiguration = reconfigureWorkspaceRoots({ roots, folders: [], create: async () => assert.fail("removed workspace is not recreated"),
    retire: async () => { retired = true; } });

  const first = await Promise.race([started.then(() => "selection"), reconfiguration.then(() => "retired")]);
  assert.equal(first, "selection", "ownership check must drain selection before removed-root cleanup");
  assert.equal(retired, false);
  finishSelection();
  await reconfiguration;
  assert.equal(retired, true);
});
