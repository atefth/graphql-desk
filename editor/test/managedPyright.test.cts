import test = require("node:test");
import assert = require("node:assert/strict");
import childProcess = require("node:child_process");
import fs = require("node:fs/promises");
import os = require("node:os");
import path = require("node:path");
import workerModule = require("../src/analysisWorker");
import { startManagedPyright } from "../src/managedPyright";

const python = process.env.GRAPHQL_DESK_PYTHON ??
  path.resolve(__dirname, "../../.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

test("managed Pyright requires trust before interpreter discovery", async () => {
  await assert.rejects(startManagedPyright({
    python: path.resolve("absent"), workspace: __dirname, stubRoot: __dirname, isTrusted: () => false,
  }), /trusted workspace/);
});

test("one owned Pyright reader follows unsaved types, rejects stale feedback and closes before cleanup", async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "desk-reader-"));
  let started: Awaited<ReturnType<typeof startManagedPyright>> | undefined;
  t.after(async () => {
    await started?.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const stubRoot = path.join(workspace, ".graphql-desk", "reader");
  const source = path.join(workspace, "reader.py");
  const stub = path.join(stubRoot, "generated", "__init__.pyi");
  await fs.mkdir(path.dirname(stub), { recursive: true });
  await fs.writeFile(stub, "");
  const config = path.join(workspace, "pyrightconfig.json");
  const original = JSON.stringify({ stubPath: "custom", extraPaths: ["other"] });
  await fs.writeFile(config, original);
  const sources = new Map([[source, "from generated import result\nselected = result\nconfirmed: str = selected\n"]]);
  let trusted = true;
  const session = await startManagedPyright({ python, workspace, stubRoot, isTrusted: () => trusted });
  started = session;
  const publish = (type: string) => session.publish(new Map([[stub, "result: " + type + "\n"]]), sources);
  const position = { line: 1, character: 2 };
  const hover = async (version: number) => JSON.stringify((await session.hover(source, position, version))?.contents);
  const errors = async (version: number) => (await session.diagnostics(source, version))
    ?.filter(d => d.severity === 1).map(d => d.code);
  const initial = await publish("str");
  assert.match(await hover(initial), /selected: str\b/);
  assert.deepEqual(await errors(initial), []);
  const stale = session.hover(source, position, initial);
  const nullable = await publish("str | None");
  assert.equal(await stale, null);
  assert.equal(await session.diagnostics(source, initial), null);
  assert.match(await hover(nullable), /selected: str \| None/);
  assert.deepEqual(await errors(nullable), ["reportAssignmentType"]);
  for (const type of ["int", "bool", "float", "bytes"]) await publish(type);
  const repaired = await publish("str");
  assert.deepEqual(await errors(repaired), []);
  assert.doesNotMatch(await hover(repaired), /None|Unknown/);
  assert.equal(await fs.readFile(stub, "utf8"), "");
  await assert.rejects(session.publish(new Map(), sources), /fixed document set/);
  await assert.rejects(session.publish(new Map([[source, ""]]), sources), /fixed document set/);
  trusted = false;
  assert.equal(await session.hover(source, position, repaired), null);
  await assert.rejects(publish("bool"), /unavailable/);
  await Promise.all([session.close(), session.close()]);
  trusted = true;
  await assert.rejects(publish("str"), /unavailable/);
  assert.equal(await fs.readFile(config, "utf8"), original);
  assert.deepEqual((await fs.readdir(workspace)).sort(), [".graphql-desk", "pyrightconfig.json"]);
});

test("real worker overlays reflect an unsaved GraphQL edit without changing the consumer", async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "desk-query-"));
  const stubRoot = path.join(workspace, ".graphql-desk", "reader");
  const source = path.join(workspace, "query.py");
  const reader = path.join(workspace, "reader.py");
  const worker = workerModule.createAnalysisWorker({ python, workspace, isTrusted: () => true });
  let session: Awaited<ReturnType<typeof startManagedPyright>> | undefined;
  t.after(async () => {
    worker.dispose();
    await session?.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(workspace, "pyproject.toml"),
    '[tool.graphql-desk]\nschema="schema.graphql"\nschema_output="graphql_desk_generated/default.pyi"\n');
  await fs.writeFile(path.join(workspace, "schema.graphql"), "type Query { name: String! nickname: String }");
  const query = (field: string) => "from graphql_desk_generated.default import graphql\ndoc = graphql('query Profile { label: " + field + " }')\n";
  await fs.writeFile(source, query("name"));
  const consumer = "from graphql_desk_generated.sources.query import DocResult\ndef read(row: DocResult) -> str:\n    selected = row['label']\n    return selected\n";
  await fs.writeFile(reader, consumer);
  for (const [i, field] of ["name", "nickname", "name"].entries()) {
    const open = { path: source, version: i + 1, is_dirty: true };
    const capture = { op: "prepare" as const, workspace, candidates: [source], editor_fallback: null,
      buffers: [{ ...open, text: query(field) }], documents: [{ ...open, id: "editing" }] };
    const { id } = await worker.request(capture) as { id: string };
    const job = { ...capture, id, schema_buffers: [] };
    await worker.request({ ...job, op: "analyze" });
    const { projects } = await worker.request({ ...job, op: "artifacts" }) as {
      projects: { diagnostics: unknown[]; files: { relative_path: string; text: string }[] }[];
    };
    assert.deepEqual(projects[0].diagnostics, []);
    const stubs = new Map<string, string>();
    for (const { relative_path, text } of projects[0].files) {
      const file = path.join(stubRoot, relative_path);
      if (!session) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "", { flag: "wx" });
      }
      if (file.endsWith(".pyi")) stubs.set(file, text);
    }
    session ??= await startManagedPyright({ python, workspace, stubRoot, isTrusted: () => true });
    const version = await session.publish(stubs, new Map([[reader, consumer]]));
    const diagnostics = await session.diagnostics(reader, version);
    assert.deepEqual(diagnostics?.map(d => d.code), field === "name" ? [] : ["reportReturnType"]);
    const hover = await session.hover(reader, { line: 2, character: 6 }, version);
    assert.deepEqual(hover?.contents, { kind: "plaintext", value: "(variable) selected: String" + (field === "name" ? "" : " | None") });
  }
  assert.equal(await fs.readFile(source, "utf8"), query("name"));
  assert.equal(await fs.readFile(reader, "utf8"), consumer);
});

test("a stalled write retires its checker and waits for process close", async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "desk-stalled-"));
  let reader: Awaited<ReturnType<typeof startManagedPyright>> | undefined;
  t.after(async () => {
    await reader?.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const stubRoot = path.join(workspace, ".graphql-desk", "reader");
  await fs.mkdir(stubRoot, { recursive: true });
  const launched = t.mock.method(childProcess, "spawn");
  const session = await startManagedPyright({ python, workspace, stubRoot, isTrusted: () => true });
  reader = session;
  const child = launched.mock.calls.at(-1)?.result;
  assert.ok(child?.stdin);
  let closed = false;
  child.once("close", () => { closed = true; });
  t.mock.method(child.stdin, "write", () => false);
  const documents = new Map([[path.join(workspace, "reader.py"), "a = 1"]]);
  await assert.rejects(session.publish(new Map(), documents), /timed out/);
  assert.equal(closed, true);
  await assert.rejects(session.publish(new Map(), documents), /unavailable/);
});
