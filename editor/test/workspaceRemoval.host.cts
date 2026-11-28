import assert = require("node:assert/strict");
import path = require("node:path");
import fs = require("node:fs/promises");
import vscode = require("vscode");

import { type HostResult, hoverText, requiredEnv, until } from "./recoveryHost.cjs";

async function updateFolders(start: number, deleteCount: number) {
  let changed = false;
  const listener = vscode.workspace.onDidChangeWorkspaceFolders(() => { changed = true; });
  try {
    assert.equal(vscode.workspace.updateWorkspaceFolders(start, deleteCount), true);
    await until(() => changed, "workspace folder change event arrives before the next update", 30000);
  } finally { listener.dispose(); }
}

export async function run() {
  const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
  const stubRoot = requiredEnv("GRAPHQL_DESK_STUB_ROOT");
  const results: HostResult & { extensions: Record<string, string> } = { host: vscode.version, extensions: {}, lifecycle: {
    activeStubRoot: stubRoot,
  } };
  const exists = (file: string) => fs.access(file).then(() => true, () => false);
  try {
    for (const [id, version] of [["ms-python.python", "2026.10.0"], ["ms-python.vscode-pylance", "2026.4.1"]]) {
      const extension = vscode.extensions.getExtension(id);
      assert.ok(extension);
      assert.equal(extension.packageJSON.version, version);
      await extension.activate();
      results.extensions[id] = version;
    }
    const consumerUri = vscode.Uri.file(path.join(workspace, "consumer.py"));
    const consumer = await vscode.workspace.openTextDocument(consumerUri);
    await vscode.window.showTextDocument(consumer, { preview: false });
    const graph = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
    assert.ok(graph);
    await graph.activate();
    const hover = () => hoverText(consumerUri, new vscode.Position(8, 2));
    const remainingGeneration = async () => {
      const project: { stubPath?: string } = JSON.parse(await fs.readFile(path.join(workspace, "pyrightconfig.json"), "utf8"));
      const setting = vscode.workspace.getConfiguration("python", consumerUri).get<string>("analysis.stubPath");
      if (!project.stubPath || setting !== project.stubPath) return null;
      const selected = path.resolve(workspace, project.stubPath);
      const complete = path.dirname(selected) === path.join(stubRoot, "generations") &&
        await exists(path.join(selected, "complete.json")) &&
        await exists(path.join(selected, "graphql_desk_generated", "default.pyi"));
      return complete ? selected : null;
    };
    let generation: string | null = null;
    let unchangedSince = 0;
    await until(async () => {
      const selected = await remainingGeneration();
      if (selected !== generation) {
        generation = selected;
        unchangedSince = Date.now();
      }
      return selected !== null && Date.now() - unchangedSince >= 2000 && /String/.test(await hover());
    }, "first workspace keeps a complete generation stable and Pylance observes String", 30000);

    const removedWorkspace = path.join(path.dirname(workspace), "removed-workspace");
    const removedUri = vscode.Uri.file(removedWorkspace);
    const removedSourceUri = vscode.Uri.file(path.join(removedWorkspace, "consumer.py"));
    const removedSetting = vscode.workspace.getConfiguration("python", removedUri).get<string>("analysis.stubPath");
    assert.equal(removedSetting, ".graphql-desk/live-typings", "second folder inherits the explicit workspace stub path");
    const originalStubRoot = path.resolve(removedWorkspace, removedSetting);
    await fs.mkdir(originalStubRoot, { recursive: true });
    await fs.writeFile(path.join(originalStubRoot, "keep.txt"), "preserve neighboring user file");
    for (const name of ["pyproject.toml", "schema.graphql", "consumer.py", "fragments.py"]) {
      await fs.copyFile(path.join(workspace, name), path.join(removedWorkspace, name));
    }
    await fs.cp(path.join(workspace, "graphql_desk_generated"), path.join(removedWorkspace, "graphql_desk_generated"), { recursive: true });
    assert.ok(vscode.workspace.getWorkspaceFolder(removedUri));
    const removedDocument = await vscode.workspace.openTextDocument(removedSourceUri);
    const removedEditor = await vscode.window.showTextDocument(removedDocument, { preview: false });
    await until(() => exists(path.join(originalStubRoot, "graphql_desk_generated", "default.pyi")), "second workspace publishes managed stubs", 30000);
    const newSetting = ".graphql-desk/changed-stubs";
    const removedStubRoot = path.join(removedWorkspace, newSetting);
    await fs.mkdir(removedStubRoot, { recursive: true });
    await fs.writeFile(path.join(removedStubRoot, "keep.txt"), "preserve neighboring user file");
    await vscode.workspace.getConfiguration("python", removedUri).update("analysis.stubPath", newSetting, vscode.ConfigurationTarget.WorkspaceFolder);
    await until(async () => await exists(path.join(removedStubRoot, "graphql_desk_generated", "default.pyi")) &&
      !await exists(path.join(originalStubRoot, "graphql_desk_generated")), "a user change moves the second folder's generated stubs", 30000);
    assert.equal(await fs.readFile(path.join(originalStubRoot, "keep.txt"), "utf8"), "preserve neighboring user file");
    assert.equal(await removedEditor.edit(edit => edit.insert(new vscode.Position(0, 0), "# unsaved user edit\n")), true);
    const removedBuffer = { text: removedDocument.getText(), version: removedDocument.version };
    const removedDisk = await fs.readFile(removedSourceUri.fsPath, "utf8");
    const removedFolder = vscode.workspace.getWorkspaceFolder(removedSourceUri);
    assert.ok(removedFolder);
    await updateFolders(removedFolder.index, 1);
    await until(async () => !vscode.workspace.getWorkspaceFolder(removedSourceUri) &&
      !await exists(path.join(removedStubRoot, "graphql_desk_generated")), "removed workspace retires verified owned stubs", 30000);
    assert.equal(removedDocument.getText(), removedBuffer.text);
    assert.equal(removedDocument.version, removedBuffer.version);
    assert.equal(removedDocument.isDirty, true);
    assert.equal(await fs.readFile(removedSourceUri.fsPath, "utf8"), removedDisk);
    assert.equal(await fs.readFile(path.join(removedStubRoot, "keep.txt"), "utf8"), "preserve neighboring user file");
    await vscode.window.showTextDocument(consumer, { preview: false });
    await until(async () => {
      const remainingHover = await hover();
      const selected = await remainingGeneration();
      const declaration = selected && await fs.readFile(path.join(selected, "graphql_desk_generated", "_documents", "default", "d0.pyi"), "utf8").catch(() => "");
      results.lifecycle.remainingWorkspaceProbe = { generation: selected && path.basename(selected),
        preciseDeclaration: Boolean(declaration?.includes("'selected': 'String'")), diagnostics: vscode.languages.getDiagnostics(consumerUri).map(d => d.message) };
      results.lifecycle.remainingWorkspaceHover = remainingHover;
      return /String/.test(remainingHover) && selected !== null;
    }, "remaining workspace retains live typing", 30000);
    results.lifecycle.removedWorkspaceCleanupPreservesDirtySource = true;
    results.outcome = "managed-workspace-removal-observed";
  } catch (error) {
    results.error = String(error instanceof Error ? error.stack || error : error);
    results.outcome = "managed-workspace-removal-failed";
    throw error;
  } finally {
    await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify(results, null, 2));
    console.log(`GRAPHQL_DESK_WORKSPACE_REMOVAL ${JSON.stringify(results)}`);
  }
}
