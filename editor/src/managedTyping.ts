import path = require("node:path");
import type { Position } from "vscode-languageserver/node";
import { createManagedImports, validateManagedImports, type Recovery } from "./managedImports";
import { startManagedPyright } from "./managedPyright";

type Host = Parameters<typeof createManagedImports>[0];
type Imports = ReturnType<typeof createManagedImports>;
type Reader = Awaited<ReturnType<typeof startManagedPyright>>;
type SourceSet = ReadonlyMap<string, string>;
type Capture = {
  python: string;
  files: readonly { relative_path: string; text: string }[];
  sources: SourceSet;
  isCurrent(): boolean;
};
type Session = {
  imports: Imports;
  inventory: string;
  reader?: Reader;
  released: boolean;
};

// A folder owns at most one checker. No reader of a Pylance generation
// participates in this protocol, so those directories are never reclaimed here.
export function createManagedTyping(vscode: Host, workspace: string, removed?: (file: string) => void, recovery?: Recovery) {
  let active: Session | undefined;
  let epoch = 0;
  let disposed = false;
  let pending: Capture | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const trusted = () => vscode.workspace.isTrusted === true &&
    vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workspace))?.uri.fsPath === workspace;

  async function retire() {
    const session = active;
    if (!session) return;
    if (session.reader && !session.released) await session.reader.close();
    if (!session.released) throw new Error("Managed Pyright has not exited");
    await session.imports.cleanup();
    active = undefined;
  }

  async function apply(ticket: number, capture: Capture) {
    const current = () => !disposed && ticket === epoch && trusted() && capture.isCurrent();
    if (!current()) return null;
    const { python, files, sources } = capture;
    const inventory = JSON.stringify([python, files.map(f => f.relative_path).sort(), [...sources.keys()].sort()]);
    try {
      if (active && (active.inventory !== inventory || !active.reader || active.released)) await retire();
      if (!current()) return null;
      if (active) validateManagedImports(files);
      if (!active) {
        let session!: Session;
        const reader = await startManagedPyright({
          python, workspace, isTrusted: trusted,
          acquireRoot() {
            if (!current()) throw new Error("Managed Pyright startup interrupted");
            const imports = createManagedImports(vscode, workspace, files, partial => {
              active = { imports: partial, inventory, released: true };
            }, removed, recovery);
            active = session = { imports, inventory, released: true };
            return imports.root;
          },
          async onSpawn(closed, pid) {
            session.released = false;
            void closed.then(() => { session.released = true; });
            if (recovery) await session.imports.checkpoint(pid ?? 0);
          },
        });
        session.reader = reader;
        active = session;
      }
      const { imports, reader } = active;
      if (!reader || !current()) return null;
      imports.verify();
      const overlays = new Map<string, string>();
      for (const file of files) {
        if (file.relative_path.endsWith(".pyi")) {
          overlays.set(path.join(imports.root, file.relative_path), file.text);
        }
      }
      const version = await reader.publish(overlays, sources);
      if (!current()) return null;
      imports.verify();
      const valid = () => current() && active?.reader === reader && !active.released;
      return {
        verify() {
          if (!valid() || !reader.isCurrent(version)) return false;
          imports.verify();
          return true;
        },
        async hover(file: string, position: Position) {
          if (!valid()) return null;
          const result = await reader.hover(file, position, version);
          return valid() ? result : null;
        },
        async diagnostics(file: string) {
          if (!valid()) return null;
          const result = await reader.diagnostics(file, version);
          return valid() ? result : null;
        },
      };
    } catch (error) {
      // Preserve the lease for a later retry if cleanup is obstructed.
      await retire();
      throw error;
    }
  }

  function serialize<T>(task: () => Promise<T>) {
    const next = queue.then(task, task);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }
  function invalidate() {
    pending = undefined;
    ++epoch;
  }
  return {
    invalidate,
    owns(file: string) { return active?.imports.owns(file) ?? false; },
    publish(capture: Capture) {
      if (disposed) return Promise.resolve(null);
      const ticket = ++epoch;
      // Superseded tasks retain only a ticket, never the full generated text.
      pending = capture;
      return serialize(async () => {
        if (ticket !== epoch || !pending) return null;
        const latest = pending;
        pending = undefined;
        return apply(ticket, latest);
      });
    },
    close() {
      disposed = true;
      invalidate();
      return serialize(retire);
    },
  };
}
