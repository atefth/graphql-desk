import assert = require("node:assert/strict");
import childProcess = require("node:child_process");
import fs = require("node:fs");
import Module = require("node:module");
import path = require("node:path");
import type Vscode = require("vscode");

type Fixture = {
  task: string; vscode: string; trusted: boolean; workspace: string;
  python: string; tmp: string; productId: string; productVersion: string; product: string;
};
type Worker =
  | { kind: "python"; executable: string; args: string[]; cwd: unknown }
  | { kind: "rename"; executable: string };
type Evidence = Record<string, unknown> & {
  vscode: string; trusted: boolean; workers: Worker[];
  decorations: string[]; writes: [string, string | null][];
};
const loader = Module as typeof Module & {
  _load(request: string, parent?: NodeModule, isMain?: boolean): unknown;
};

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const absolute = (name: string) => {
  assert.ok(path.isAbsolute(name));
  const normalized = path.normalize(name);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};
const canonical = (name: string) => absolute(fs.realpathSync(name));
const label = (item: Vscode.CompletionItem) => typeof item.label === "string" ? item.label : item.label.label;

export async function run() {
  const vscode: typeof Vscode = require("vscode");
  const fixture: Fixture = require("./expectations.json");
  const output = path.join(fixture.task, "host-evidence.json");
  const result: Evidence = { vscode: vscode.version, trusted: vscode.workspace.isTrusted, workers: [], decorations: [], writes: [] };
  const beforeLoad = loader._load;
  const beforeSpawn = childProcess.spawn;
  const beforeFork = childProcess.fork;
  let watcher: fs.FSWatcher | undefined;
  let failure: unknown;

  try {
    assert.equal(vscode.version, fixture.vscode);
    assert.equal(vscode.workspace.isTrusted, fixture.trusted);
    const folders = vscode.workspace.workspaceFolders;
    assert.ok(folders);
    assert.equal(folders.length, 1);
    const folder = folders[0];
    assert.equal(canonical(folder.uri.fsPath), canonical(fixture.workspace));
    assert.equal(absolute(vscode.workspace.getConfiguration("graphqlDesk", folder.uri).get("pythonPath", "")), absolute(fixture.python));
    const extension = vscode.extensions.getExtension(fixture.productId);
    assert.ok(extension);
    assert.equal(extension.packageJSON.version, fixture.productVersion);
    assert.equal(canonical(extension.extensionPath), canonical(fixture.product));
    assert.equal(extension.isActive, false);
    result.product = { id: extension.id, version: extension.packageJSON.version, path: extension.extensionPath };

    childProcess.spawn = new Proxy(beforeSpawn, {
      apply(target, receiver, args: unknown[]) {
        const [file, parameters, options] = args;
        if (typeof file === "string" && Array.isArray(parameters) &&
          parameters.every((item): item is string => typeof item === "string") && parameters.includes("graphql_desk.editor_worker")) {
          const cwd = options && typeof options === "object" && "cwd" in options ? options.cwd : undefined;
          result.workers.push({ kind: "python", executable: absolute(file), args: [...parameters], cwd });
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    childProcess.fork = new Proxy(beforeFork, {
      apply(target, receiver, args: unknown[]) {
        const [file] = args;
        if (typeof file === "string" && path.basename(file) === "renameServer.js") {
          result.workers.push({ kind: "rename", executable: canonical(file) });
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    if (!fixture.trusted) {
      // Observe real editor decoration calls while forwarding their exact arguments.
      watcher = fs.watch(fixture.workspace, { recursive: true }, (event, name) => result.writes.push([event, name]));
      watcher.on("error", error => result.writes.push(["watcher-error", String(error)]));
      const productMain = canonical(path.join(fixture.product, "src/extension.js"));
      const productDirectory = canonical(fixture.product) + path.sep;
      const launches = new Set(["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]);
      const processAttempts: string[] = [];
      result.processAttempts = processAttempts;
      const guardedProcesses = new Proxy(childProcess, {
        get(target, method, receiver) {
          if (typeof method !== "string" || !launches.has(method)) return Reflect.get(target, method, receiver);
          return () => {
            processAttempts.push(method);
            throw new Error("Restricted extension attempted to launch a process");
          };
        },
      });
      loader._load = function (...args) {
        const [request, parent] = args;
        const loaded = beforeLoad.apply(this, args);
        if (["child_process", "node:child_process"].includes(request) &&
          parent?.filename && absolute(parent.filename).startsWith(productDirectory)) return guardedProcesses;
        if (request !== "./highlighting" || !parent?.filename || canonical(parent.filename) !== productMain) return loaded;
        const highlighting = loaded as typeof import("../src/highlighting");
        return { ...highlighting, registerHighlighting(...options: Parameters<typeof highlighting.registerHighlighting>) {
          const registration = highlighting.registerHighlighting(...options);
          return { ...registration, refresh(editor: Vscode.TextEditor, token?: Vscode.CancellationToken) {
            const setDecorations: Vscode.TextEditor["setDecorations"] = (decoration, ranges) => {
              const value = editor.setDecorations(decoration, ranges);
              for (const range of ranges) result.decorations.push(editor.document.getText("range" in range ? range.range : range));
              return value;
            };
            // The highlighter only reads the document and forwards decorations.
            const observed = { document: editor.document, setDecorations };
            return registration.refresh(observed as Vscode.TextEditor, token);
          } };
        } };
      };
      const productRequire = Module.createRequire(productMain);
      assert.throws(() => productRequire("node:child_process").spawn(), /Restricted extension/);
      assert.deepEqual(processAttempts.splice(0), ["spawn"]);
    }

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(fixture.workspace, "main.py")));
    assert.equal(document.languageId, "python");
    const original = document.getText();
    const version = document.version;
    await vscode.window.showTextDocument(document, { preview: false });
    const position = document.positionAt(original.indexOf("deskLa") + "deskLa".length);
    const diagnostics = () => vscode.languages.getDiagnostics(document.uri).filter(item => item.source === "GraphQL Desk");
    const complete = async () => {
      const response = await vscode.commands.executeCommand<Vscode.CompletionList>("vscode.executeCompletionItemProvider", document.uri, position);
      return response?.items.find(item => label(item) === "deskLabel");
    };
    const deadline = performance.now() + 28_000;
    if (fixture.trusted) {
      do {
        const invalid = diagnostics().find(item => item.code === "graphql.validation" &&
          document.getText(item.range) === "noSuchDeskField");
        if (invalid) {
          assert.match(invalid.message, /Cannot query field "noSuchDeskField" on type "Desk"/);
          const item = await complete();
          if (item) {
            assert.equal(item.detail, "String!");
            assert.equal(item.insertText, "deskLabel");
            result.diagnostic = { code: invalid.code, message: invalid.message, text: document.getText(invalid.range) };
            result.completion = { label: label(item), detail: item.detail };
            break;
          }
        }
        await delay(150);
      } while (performance.now() < deadline);
      assert.ok(result.diagnostic && result.completion, "Expected schema diagnostic and completion");
      const workers = result.workers.filter(worker => worker.kind === "python");
      assert.ok(workers.length, "Expected isolated Python worker");
      for (const worker of workers) {
        assert.equal(worker.executable, absolute(fixture.python));
        assert.ok(typeof worker.cwd === "string");
        assert.equal(canonical(worker.cwd), canonical(fixture.tmp));
        assert.deepEqual(worker.args.slice(0, 6), ["-I", "-B", "-X", "utf8", "-m", "graphql_desk.editor_worker"]);
      }
    } else {
      do {
        if (extension.isActive && result.decorations.includes("query") && result.decorations.includes("noSuchDeskField")) break;
        await delay(100);
      } while (performance.now() < deadline);
      assert.ok(result.decorations.includes("query") && result.decorations.includes("noSuchDeskField"), "Expected actual lexical decoration ranges");
      assert.equal(await complete(), undefined);
      await vscode.commands.executeCommand("graphqlDesk.refreshSchema");
      await delay(500);
      assert.deepEqual(diagnostics(), []);
      assert.deepEqual(result.workers, []);
      assert.deepEqual(result.processAttempts, []);
      assert.deepEqual(result.writes, []);
      result.decorations = [...new Set(result.decorations)];
    }
    assert.equal(extension.isActive, true, "Python onLanguage event must activate the installed extension");
    assert.equal(vscode.workspace.isTrusted, fixture.trusted);
    assert.equal(document.getText(), original);
    assert.equal(document.version, version);
    assert.equal(document.isDirty, false);
    result.passed = true;
  } catch (error) {
    failure = error;
    result.error = String(error instanceof Error ? error.stack ?? error : error);
  } finally {
    watcher?.close();
    loader._load = beforeLoad;
    childProcess.spawn = beforeSpawn;
    childProcess.fork = beforeFork;
    fs.writeFileSync(output, JSON.stringify(result, null, 2), { flag: "wx" });
  }
  if (failure) throw failure;
}
