import { execFile, spawn } from "node:child_process";
import path = require("node:path");
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  ConfigurationRequest, DidChangeTextDocumentNotification, DidOpenTextDocumentNotification,
  ExitNotification, HoverRequest, InitializeRequest, InitializedNotification,
  DiagnosticRefreshRequest, DocumentDiagnosticRequest, RegistrationRequest, UnregistrationRequest,
  ShutdownRequest, createProtocolConnection, type Position,
} from "vscode-languageserver/node";

type Options = {
  python: string;
  workspace: string;
  acquireRoot(): string;
  isTrusted(): boolean;
  onSpawn?(closed: Promise<void>, pid?: number): Promise<void> | void;
};

const key = (file: string) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Managed Pyright timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// The caller owns a private, fixed inventory of empty import placeholders.
// Replace the session before changing the inventory. Only a confirmed process exit
// releases those paths, never a diagnostics event or a shutdown response.
export class ManagedPyrightSetupError extends Error {
  constructor() {
    super("GraphQL Desk could not verify Pyright. Install pyright==1.1.414 alongside GraphQL Desk in the selected Python environment, then reload the VS Code window.");
  }
}

export async function startManagedPyright({ python, workspace, acquireRoot, isTrusted, onSpawn }: Options) {
  function trusted() {
    try { return isTrusted() === true; } catch { return false; }
  }
  if (![python, workspace].every(path.isAbsolute) || !trusted()) {
    throw new Error("Managed Pyright requires a trusted workspace and absolute paths");
  }
  let result: { version: string; server: string; sdk: string };
  try {
    const { stdout } = await promisify(execFile)(python, ["-I", "-B", "-X", "utf8", "-m", "graphql_desk.managed_pyright"], {
      cwd: path.dirname(python), windowsHide: true, timeout: 10000, maxBuffer: 65536,
    });
    result = JSON.parse(stdout);
  } catch { throw new ManagedPyrightSetupError(); }
  if (result?.version !== "1.1.414" || typeof result.server !== "string" ||
      typeof result.sdk !== "string" || !path.isAbsolute(result.sdk) || path.basename(result.sdk) !== "graphql_desk" ||
      !path.isAbsolute(result.server) || path.basename(result.server) !== "langserver.index.js") {
    throw new ManagedPyrightSetupError();
  }
  if (!trusted()) throw new Error("Managed Pyright startup interrupted");
  // A missing checker must not create files or recover an older reader's slot.
  const stubRoot = acquireRoot();
  if (!path.isAbsolute(stubRoot)) throw new Error("Invalid managed import directory");
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i.test(name)) delete env[name];
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  const child = spawn(process.execPath, [result.server, "--stdio"], {
    cwd: path.dirname(result.server), windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.stderr.resume();
  const connection = createProtocolConnection(child.stdout, child.stdin);
  let closing: Promise<void> | undefined;
  let initialized = false;
  let failed = false;
  let updating = false;
  let version = 0;
  let snapshot = new Map<string, { file: string; text: string; stub: boolean }>();
  function fail() {
    if (failed) return;
    failed = true;
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
    connection.dispose();
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  connection.onError(fail);
  connection.onClose(() => { if (!closing) fail(); });
  const current = () => !failed && !closing && trusted();
  connection.onRequest(ConfigurationRequest.type, ({ items }) => items.map(({ section }) =>
    section === "python" && current() ? { pythonPath: python, analysis: {
      stubPath: stubRoot, extraPaths: [stubRoot, workspace, path.dirname(result.sdk)], diagnosticMode: "openFilesOnly", typeCheckingMode: "basic",
    } } : {}));
  // Push diagnostics can describe the previous stub even with a current source
  // version. Pull only after all overlays in the snapshot have reached the server.
  connection.onRequest(DiagnosticRefreshRequest.type, () => undefined);
  connection.onRequest(RegistrationRequest.type, () => undefined);
  connection.onRequest(UnregistrationRequest.type, () => undefined);
  async function stop() {
    try {
      if (initialized && !failed) {
        await bounded(connection.sendRequest(ShutdownRequest.type), 2000);
        await bounded(connection.sendNotification(ExitNotification.type), 2000);
        await bounded(closed, 2000);
      } else fail();
    } catch { fail(); }
    finally { connection.dispose(); }
    await bounded(closed, 3000);
  }
  function close() { return closing ??= stop(); }
  async function exchange<T>(work: Promise<T>) {
    try { return await bounded(work, 5000); }
    catch (error) {
      // A hung transport can retain requests and a partially delivered batch.
      fail();
      await close();
      throw error;
    }
  }
  try {
    // Record the child before sending any request that reveals the private path.
    await onSpawn?.(closed, child.pid);
    if (!current()) throw new Error("Managed Pyright startup interrupted");
    connection.listen();
    // Keep workspace stubPath overrides out of this private checker.
    const uri = pathToFileURL(stubRoot).href;
    await bounded(connection.sendRequest(InitializeRequest.type, {
      processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: path.basename(workspace) }],
      capabilities: { workspace: { configuration: true, diagnostics: { refreshSupport: true } }, textDocument: { diagnostic: { dynamicRegistration: true, relatedDocumentSupport: false } } },
    }), 10000);
    if (!current()) throw new Error("Managed Pyright startup interrupted");
    await bounded(connection.sendNotification(InitializedNotification.type, {}), 2000);
    if (!current()) throw new Error("Managed Pyright startup interrupted");
    initialized = true;
  } catch (error) { await close(); throw error; }

  async function publish(stubs: ReadonlyMap<string, string>, sources: ReadonlyMap<string, string>) {
    if (!current() || updating) throw new Error("Managed Pyright is unavailable");
    const next: typeof snapshot = new Map();
    for (const [entries, stub] of [[stubs, true], [sources, false]] as const) {
      for (const [file, text] of entries) {
        const name = key(file);
        if (!path.isAbsolute(file) || !name.startsWith(key(stub ? stubRoot : workspace) + path.sep) ||
            !stub && name.startsWith(key(stubRoot) + path.sep) ||
            next.has(name) || version && snapshot.get(name)?.stub !== stub) {
          throw new Error("Managed Pyright requires a fixed document set");
        }
        // Pyright maps partial stub packages onto the installed package.
        // Match that URI for didOpen/didChange without writing to site-packages.
        const relative = path.relative(stubRoot, file).split(path.sep).join("/");
        const overlay = stub && /^graphql_desk-stubs\/(?:__init__|typed_document|fragment_refs|testing)\.pyi$/.test(relative)
          ? path.join(result.sdk, path.basename(file)) : file;
        next.set(name, { file: overlay, text, stub });
      }
    }
    if (new Set([...next.values()].map(item => key(item.file))).size !== next.size) {
      throw new Error("Overlapping Pyright document URIs");
    }
    if (version && next.size !== snapshot.size) throw new Error("Managed Pyright requires a fixed document set");
    updating = true;
    const previous = snapshot;
    snapshot = next;
    ++version;
    async function sendBatch() {
      // Update consumers only after the new declarations.
      for (const [name, { file, text, stub }] of next) {
        if (!current()) throw new Error("Managed Pyright update interrupted");
        const old = previous.get(name);
        if (stub && old?.text === text) continue;
        const uri = pathToFileURL(file).href;
        if (old) await connection.sendNotification(DidChangeTextDocumentNotification.type, {
          textDocument: { uri, version }, contentChanges: [{ text }],
        });
        else await connection.sendNotification(DidOpenTextDocumentNotification.type, {
          textDocument: { uri, version, languageId: "python", text },
        });
      }
      if (!current()) throw new Error("Managed Pyright update interrupted");
      return version;
    }
    try { return await exchange(sendBatch()); }
    finally { updating = false; }
  }
  async function diagnostics(file: string, expected: number) {
    const doc = snapshot.get(key(file));
    if (!current() || updating || version !== expected || !doc || doc.stub) return null;
    const reply = await exchange(connection.sendRequest(DocumentDiagnosticRequest.type, {
      textDocument: { uri: pathToFileURL(doc.file).href },
    }));
    return current() && version === expected && reply.kind === "full" ? reply.items : null;
  }
  async function hover(file: string, position: Position, expected: number) {
    const doc = snapshot.get(key(file));
    if (!current() || updating || version !== expected || !doc || doc.stub) return null;
    const reply = await exchange(connection.sendRequest(HoverRequest.type, {
      textDocument: { uri: pathToFileURL(doc.file).href }, position,
    }));
    return current() && version === expected ? reply : null;
  }
  return { publish, diagnostics, hover, close, isCurrent: (expected: number) => current() && !updating && version === expected };
}
