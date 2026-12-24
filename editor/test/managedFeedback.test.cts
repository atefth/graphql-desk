import test = require("node:test");
import assert = require("node:assert/strict");
import path = require("node:path");
import * as typing from "../src/managedTyping";
import { createManagedFeedback } from "../src/managedFeedback";
import { ManagedPyrightSetupError } from "../src/managedPyright";

type Host = typeof import("vscode");
type Request = Parameters<ReturnType<typeof typing.createManagedTyping>["publish"]>[0];
type Uri = { scheme: string; fsPath: string };
const root = path.resolve("project");
const sibling = path.resolve("project-two");
function source(file: string, version = 1) {
  return { version, uri: { scheme: "file", fsPath: file }, isClosed: false, languageId: "python", getText: () => "dirty buffer" };
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: test.TestContext) {
  const a = source(path.join(root, "first.py"));
  const b = source(path.join(root, "last.py"));
  const c = source(path.join(sibling, "outside.py"));
  const ignored = source(path.join(root, "scratch.py"));
  ignored.uri.scheme = "untitled";
  const state = {
    isTrusted: true,
    textDocuments: [a, b, c, ignored, source(path.join(root, ".graphql-desk", "reader", "stub.pyi")),
      { ...a, languageId: "graphql" }, { ...b, isClosed: true }],
    getWorkspaceFolder(uri: Uri) { return { uri: { fsPath: uri.fsPath.startsWith(sibling) ? sibling : root } }; },
  };
  const reports = new Map<string, { source: string; code: string; severity: number }[]>();
  type Report = [Uri, { source: string; code: string; severity: number }[]];
  let registered!: { provideHover(doc: typeof a, at: object, token: object): Promise<{ contents: Markdown } | undefined> };
  class Markdown {
    isTrusted = true;
    supportHtml = true;
    text = "";
    appendCodeblock(text: string) { this.text = text; }
  }
  let disposed = 0;
  const disposable = { dispose() { disposed++; } };
  const warnings: string[] = [];
  const host = {
    window: { showWarningMessage(message: string) { warnings.push(message); } },
    workspace: state,
    languages: {
      createDiagnosticCollection(name: string) {
        assert.equal(name, "GraphQL Desk Pyright");
        return { ...disposable, set(values: Report[]) { for (const [uri, rows] of values) reports.set(uri.fsPath, rows); },
          delete(uri: Uri) { reports.delete(uri.fsPath); } };
      },
      registerHoverProvider(_: unknown, provider: typeof registered) { registered = provider; return disposable; },
    },
    DiagnosticSeverity: { Error: 0 },
    Diagnostic: class { constructor(public range: unknown, public message: string, public severity: number) {} },
    Range: class {},
    MarkdownString: Markdown,
    Hover: class { constructor(public contents: Markdown) {} },
  } as unknown as Host;
  const calls: Request[] = [], logs: string[] = [];
  let readers = 0;
  const server = {
    verify: () => true,
    diagnostics: async (_file: string) => [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "Invalid assignment", severity: 2, code: "reportAssignmentType" }],
    hover: async () => ({ contents: { kind: "plaintext", value: "str\n\x60\x60\x60\n[run](command:danger)" } }),
    close: async () => {},
  };
  t.mock.method(typing, "createManagedTyping", () => {
    readers++;
    return { invalidate() {}, close: () => server.close(), async publish(request: Request) { calls.push(request); return server; } };
  });
  const ui = createManagedFeedback(host, message => logs.push(message));
  t.after(() => ui.close());
  let current = true;
  return { ui, a, b, c, reports, calls, state, server, logs, warnings, readers: () => readers, disposed: () => disposed,
    stale() { current = false; },
    publish: (workspace = root) => ui.publish(workspace, "python", [], () => current),
    hover: (doc = a, token = { isCancellationRequested: false }) => registered.provideHover(doc, { line: 0, character: 1 }, token) };
}

test("only open folder sources reach managed feedback and hover treats docstrings as untrusted code", async t => {
  const f = fixture(t);
  assert.equal(await f.publish(), true);
  assert.deepEqual([...f.calls[0].sources], [[f.a.uri.fsPath, "dirty buffer"], [f.b.uri.fsPath, "dirty buffer"]]);
  assert.equal(await f.hover(f.c), undefined);
  const hover = await f.hover();
  assert.ok(hover);
  assert.equal(hover.contents.isTrusted, false);
  assert.equal(hover.contents.supportHtml, false);
  assert.ok(!hover.contents.text.includes("\x60\x60\x60"));
  assert.equal(f.reports.size, 2);
  const issue = f.reports.get(f.a.uri.fsPath)![0];
  assert.equal(issue.source, "GraphQL Desk Pyright");
  assert.equal(issue.code, "reportAssignmentType");
  assert.equal(issue.severity, 1);
  f.server.hover = async () => ({ contents: { kind: "markdown", value: "[run](command:danger)" } });
  assert.equal(await f.hover(), undefined);
  f.ui.invalidate();
  assert.equal(f.reports.size, 0);
  assert.equal(await f.hover(), undefined);
});

test("Doctor only sees feedback with verified imports and current open buffers", async t => {
  const f = fixture(t);
  assert.equal(f.ui.verifiedSnapshot(root), undefined);
  assert.equal(await f.publish(), true);
  assert.ok(f.ui.verifiedSnapshot(root));
  f.server.verify = () => { throw new Error("file changed"); };
  assert.equal(f.ui.verifiedSnapshot(root), undefined);
  f.server.verify = () => true;
  f.a.version++;
  assert.equal(f.ui.verifiedSnapshot(root), undefined);
});

test("only a current setup failure warns once until recovery", async t => {
  const f = fixture(t);
  const original = f.server.diagnostics;
  f.server.diagnostics = async () => { throw new ManagedPyrightSetupError(); };
  await assert.rejects(f.publish(), /pyright==1.1.414/);
  await assert.rejects(f.publish(), /pyright==1.1.414/);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /selected Python environment.*reload/);
  assert.equal(f.reports.size, 0);
  f.server.diagnostics = original;
  assert.equal(await f.publish(), true);
  f.server.diagnostics = async () => { f.stale(); throw new ManagedPyrightSetupError(); };
  assert.equal(await f.publish(), false);
  assert.equal(f.warnings.length, 1);
});

test("invalidation during the final pull never publishes partial results or clears a newer response", async t => {
  const f = fixture(t);
  const start = signal(), resume = signal();
  const report = f.server.diagnostics;
  f.server.diagnostics = async file => {
    if (file === f.b.uri.fsPath) { start.resolve(); await resume.promise; }
    return report(file);
  };
  const old = f.publish();
  await start.promise;
  assert.equal(f.reports.size, 0);
  f.ui.invalidate();
  f.server.diagnostics = report;
  assert.equal(await f.publish(), true);
  resume.resolve();
  assert.equal(await old, false);
  assert.equal(await f.ui.publish(root, "python", [], () => false), false);
  assert.equal(f.reports.size, 2);
  assert.equal(f.readers(), 1);
});

for (const cause of ["version", "stale", "trust", "cancel", "closed"]) {
  test("late hover suppressed after " + cause, async t => {
    const f = fixture(t);
    const token = { isCancellationRequested: false };
    await f.publish();
    const pending = f.hover(f.a, token);
    if (cause === "version") f.b.version++;
    if (cause === "stale") f.stale();
    if (cause === "trust") f.state.isTrusted = false;
    if (cause === "cancel") token.isCancellationRequested = true;
    if (cause === "closed") f.b.isClosed = true;
    assert.equal(await pending, undefined);
    assert.equal(f.reports.size, cause === "cancel" ? 2 : 0);
  });
}

test("removal isolates folders and a retry waits for the previous checker to exit", async t => {
  const f = fixture(t);
  await f.publish();
  await f.publish(sibling);
  assert.equal(f.readers(), 2);
  f.server.close = async () => { throw new Error("locked"); };
  await assert.rejects(f.ui.remove(root), /locked/);
  assert.deepEqual([...f.reports.keys()], [f.c.uri.fsPath]);
  await assert.rejects(f.publish(), /Check pyright/);
  assert.equal(f.readers(), 2);
  const resume = signal();
  f.server.close = () => resume.promise;
  const closing = f.ui.remove(root);
  const next = f.publish();
  assert.equal(f.readers(), 2);
  resume.resolve();
  await closing;
  assert.equal(await next, true);
  assert.equal(f.readers(), 3);
  assert.ok(await f.hover(f.c));
  await f.ui.close();
  assert.equal(f.disposed(), 2);
  assert.equal(await f.publish(), false);
});
