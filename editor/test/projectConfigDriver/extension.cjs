"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

exports.activate = () => {
  setImmediate(async () => {
    let verdict = "passed";
    try {
      const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
      // Match the extension host's module cache key on Windows.
      const file = path.join(extension.extensionPath, "test", "projectConfig.host.cjs").replace(/^[A-Z]:/, drive => drive.toLowerCase());
      await require(file).run();
      if (process.env.GRAPHQL_DESK_RESTART_PHASE === "before-restart") {
        // Reopening a Python editor would activate the product before the second test's hooks.
        assert.equal(vscode.workspace.textDocuments.some(document => document.isDirty), false,
          "The first process must finish with saved editors before closing them");
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      }
    } catch (error) {
      verdict = String(error.stack ?? error);
    } finally {
      await fs.writeFile(process.env.GRAPHQL_DESK_HOST_VERDICT, JSON.stringify(verdict));
      await vscode.commands.executeCommand("workbench.action.quit");
    }
  });
};
