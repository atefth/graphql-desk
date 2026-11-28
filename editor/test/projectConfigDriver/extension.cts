import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");

export function activate() {
  const verdictPath = process.env.GRAPHQL_DESK_HOST_VERDICT;
  assert.ok(verdictPath);
  setImmediate(async () => {
    let verdict = "passed";
    try {
      const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
      assert.ok(extension);
      // Match the extension host's module cache key on Windows.
      const file = path.join(extension.extensionPath, "test", "projectConfig.host.cjs").replace(/^[A-Z]:/, drive => drive.toLowerCase());
      const fixture: { run(): Promise<void> } = require(file);
      await fixture.run();
      if (process.env.GRAPHQL_DESK_RESTART_PHASE === "before-restart") {
        // Reopening a Python editor would activate the product before the second test's hooks.
        assert.equal(vscode.workspace.textDocuments.some(document => document.isDirty), false,
          "The first process must finish with saved editors before closing them");
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      }
    } catch (error) {
      verdict = String(error instanceof Error ? error.stack ?? error : error);
    } finally {
      await fs.writeFile(verdictPath, JSON.stringify(verdict));
      await vscode.commands.executeCommand("workbench.action.quit");
    }
  });
}
