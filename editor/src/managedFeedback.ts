import path = require("node:path");
import type { Diagnostic, TextDocument, Uri } from "vscode";
import { createManagedTyping } from "./managedTyping";
import { ManagedPyrightSetupError } from "./managedPyright";

type Reader = ReturnType<typeof createManagedTyping>;
type Snapshot = NonNullable<Awaited<ReturnType<Reader["publish"]>>>;
type Session = { reader: Reader; retiring: boolean; closing?: Promise<void>; warnedPython?: string };
type Feedback = { documents: Map<TextDocument, number>; current(): boolean; snapshot?: Snapshot };

export function createManagedFeedback(vscode: typeof import("vscode"), log: (message: string) => void, removed?: (file: string) => void, recovery?: import("./managedImports").Recovery) {
  const owner = "GraphQL Desk Pyright";
  const diagnostics = vscode.languages.createDiagnosticCollection(owner);
  const sessions = new Map<string, Session>();
  const active = new Map<string, Feedback>();
  let closed = false;

  function folder(doc: TextDocument) {
    if (doc.isClosed || doc.languageId !== "python" || doc.uri.scheme !== "file" || !path.isAbsolute(doc.uri.fsPath)) return;
    const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    if (!root) return;
    const relative = path.relative(root, doc.uri.fsPath);
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) ||
        relative.toLowerCase().split(path.sep).includes(".graphql-desk")) return;
    return root;
  }
  function clear(workspace: string, entry = active.get(workspace)) {
    if (!entry || active.get(workspace) !== entry) return;
    active.delete(workspace);
    sessions.get(workspace)?.reader.invalidate();
    for (const doc of entry.documents.keys()) diagnostics.delete(doc.uri);
  }
  function invalidate() {
    for (const workspace of active.keys()) clear(workspace);
  }

  const provider = vscode.languages.registerHoverProvider({ scheme: "file", language: "python" }, {
    async provideHover(document, position, token) {
      const workspace = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
      if (!workspace) return;
      const entry = active.get(workspace);
      if (!entry?.snapshot) return;
      if (!entry.current()) { clear(workspace, entry); return; }
      if (!entry.documents.has(document) || token.isCancellationRequested) return;
      try {
        const hover = await entry.snapshot.hover(document.uri.fsPath, { line: position.line, character: position.character });
        if (!entry.current()) { clear(workspace, entry); return; }
        if (token.isCancellationRequested || !hover) return;
        const contents = hover.contents;
        if (typeof contents !== "object" || !("kind" in contents) || contents.kind !== "plaintext" || !contents.value) return;
        const block = new vscode.MarkdownString();
        block.isTrusted = false;
        block.supportHtml = false;
        // A docstring must not be able to close the code fence and inject a link.
        block.appendCodeblock(contents.value.replace(/\x60(?=\x60)/g, "\x60\u200b"), "python");
        return new vscode.Hover(block);
      } catch {
        if (entry.current()) log("Managed Pyright hover unavailable");
        clear(workspace, entry);
      }
    },
  });

  function release(workspace: string, session: Session) {
    session.retiring = true;
    return session.closing ??= session.reader.close().then(() => { sessions.delete(workspace); }, error => {
      session.closing = undefined;
      throw error;
    });
  }
  async function remove(workspace: string) {
    clear(workspace);
    const session = sessions.get(workspace);
    if (session) await release(workspace, session);
  }

  async function publish(workspace: string, python: string, files: readonly { relative_path: string; text: string }[], isCurrent: () => boolean) {
    if (closed) return false;
    if (!vscode.workspace.isTrusted || !isCurrent()) {
      if (!active.get(workspace)?.current()) clear(workspace);
      return false;
    }
    clear(workspace);
    const documents = new Map(vscode.workspace.textDocuments.filter(doc => folder(doc) === workspace).map(doc => [doc, doc.version]));
    if (!documents.size) return false;
    const entry: Feedback = { documents, current() {
      if (closed || active.get(workspace) !== entry || !vscode.workspace.isTrusted || !isCurrent()) return false;
      const open = vscode.workspace.textDocuments.filter(doc => folder(doc) === workspace);
      return open.length === documents.size && open.every(doc => documents.get(doc) === doc.version);
    } };
    active.set(workspace, entry);
    try {
      let session = sessions.get(workspace);
      if (session?.retiring) {
        await release(workspace, session);
        if (!entry.current()) return false;
        session = undefined;
      }
      if (!session) {
        session = { reader: createManagedTyping(vscode, workspace, removed, recovery), retiring: false };
        sessions.set(workspace, session);
      }
      const sources = new Map([...documents.keys()].map(doc => [doc.uri.fsPath, doc.getText()]));
      if (sources.size !== documents.size) throw new Error("Ambiguous Python sources");
      const snapshot = await session.reader.publish({ python, files, sources, isCurrent: entry.current });
      if (!snapshot || !entry.current()) return false;
      const results: [Uri, Diagnostic[]][] = [];
      for (const doc of documents.keys()) {
        const report = await snapshot.diagnostics(doc.uri.fsPath);
        if (!report || !entry.current()) return false;
        results.push([doc.uri, report.map(({ range: { start, end }, message, severity, code }) => {
          const range = new vscode.Range(start.line, start.character, end.line, end.character);
          const diagnostic = new vscode.Diagnostic(range, typeof message === "string" ? message : message.value, severity === undefined ? vscode.DiagnosticSeverity.Error : severity - 1);
          diagnostic.source = owner;
          diagnostic.code = code;
          return diagnostic;
        })]);
      }
      diagnostics.set(results);
      entry.snapshot = snapshot;
      session.warnedPython = undefined;
      return true;
    } catch (error) {
      if (!entry.current()) return false;
      const session = sessions.get(workspace);
      if (session && error instanceof ManagedPyrightSetupError) {
        if (session.warnedPython !== python) {
          session.warnedPython = python;
          void vscode.window.showWarningMessage(error.message);
        }
        throw error;
      }
      throw new Error("Check pyright 1.1.414 in the selected Python environment and the managed import directory");
    } finally { if (!entry.snapshot) clear(workspace, entry); }
  }
  async function close() {
    if (!closed) {
      closed = true;
      invalidate();
      provider.dispose();
      diagnostics.dispose();
    }
    const results = await Promise.allSettled([...sessions.keys()].map(remove));
    if (results.some(result => result.status === "rejected")) throw new Error("Managed Pyright cleanup pending");
  }
  function isReaderOutput(filename: string) {
    for (const { reader } of sessions.values()) if (reader.owns(filename)) return true;
    return false;
  }
  function verifiedSnapshot(workspace: string) {
    const entry = active.get(workspace);
    try { return entry?.current() && entry.snapshot?.verify() ? entry.snapshot : undefined; }
    catch { return undefined; }
  }
  return { invalidate, publish, remove, close, isReaderOutput, verifiedSnapshot };
}
