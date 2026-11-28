import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");

import { type HostResult, hoverText, requiredEnv, until } from "./recoveryHost.cjs";

export async function run() {
  const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
  const phase = process.env.GRAPHQL_DESK_RESTART_PHASE;
  const consumerUri = vscode.Uri.file(path.join(workspace, "consumer.py"));
  const results: HostResult & { phase?: string } = { host: vscode.version, phase, lifecycle: {} };
  try {
    assert.ok(phase && ["before-restart", "after-restart", "after-input-change"].includes(phase));
    assert.equal(vscode.version, process.env.GRAPHQL_DESK_HOST_VERSION);
    for (const [id, version] of [["ms-python.python", "2026.10.0"], ["ms-python.vscode-pylance", "2026.4.1"]]) {
      const extension = vscode.extensions.getExtension(id);
      assert.ok(extension);
      assert.equal(extension.packageJSON.version, version);
      await extension.activate();
    }
    const document = await vscode.workspace.openTextDocument(consumerUri);
    await vscode.window.showTextDocument(document, { preview: false });
    const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
    assert.ok(extension);
    await extension.activate();
    const hover = (position = new vscode.Position(8, 2)) => hoverText(consumerUri, position);
    const hasSelectedType = (text: string) => /\bselected:\s*(?:String|str)\b/.test(text);
    const generatedPath = () => path.join(workspace,
      vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath", ".graphql-desk/typings"),
      "graphql_desk_generated", "_documents", "default", "d0.pyi");
    if (phase === "after-input-change") {
      const source = await fs.readFile(consumerUri.fsPath, "utf8");
      const otherIdPosition = document.positionAt(source.indexOf("other_id = ") + 2);
      results.lifecycle.staleInputQuarantined = await until(async () => {
        const stub = await fs.readFile(generatedPath(), "utf8").catch(() => "");
        const selectedHover = await hover();
        const siblingHover = await hover(otherIdPosition);
        const diagnostic = vscode.languages.getDiagnostics(consumerUri).some(item =>
          item.source === "GraphQL Desk" && /Cannot query field.*selected/.test(item.message));
        const unavailable = /GraphqlDeskUnavailable/.test(stub);
        results.lifecycle.staleInputProbe = { diagnostic, selectedHover, siblingHover, unavailable };
        return diagnostic && unavailable && /Unknown|Never|NoReturn|object/.test(selectedHover) &&
          !/String|\bstr\b/.test(selectedHover) && /\bID\b/.test(siblingHover);
      }, "changed saved schema quarantines stale operation typing while preserving its sibling", 60000);
      assert.ok(results.lifecycle.staleInputQuarantined, JSON.stringify(results.lifecycle.staleInputProbe));
      await fs.writeFile(path.join(workspace, "schema.graphql"),
        "type User { id: ID! name: String! }\ntype Query { selected: String! count(limit: Int!): Int! user: User! }\n");
      results.lifecycle.changedInputRepair = await until(async () => {
        const selectedHover = await hover();
        const siblingHover = await hover(otherIdPosition);
        const diagnostic = vscode.languages.getDiagnostics(consumerUri).some(item =>
          item.source === "GraphQL Desk" && /Cannot query field.*selected/.test(item.message));
        results.lifecycle.repairProbe = { diagnostic, selectedHover, siblingHover };
        return hasSelectedType(selectedHover) && /\bID\b/.test(siblingHover) && !diagnostic;
      }, "restoring the saved schema republishes precise typing and clears the diagnostic", 60000);
      assert.ok(results.lifecycle.changedInputRepair, JSON.stringify(results.lifecycle.repairProbe));
    } else {
      await until(async () => {
        const stub = await fs.readFile(generatedPath(), "utf8").catch(() => "");
        return stub.includes("'selected': 'String'") && hasSelectedType(await hover());
      }, "a fresh VS Code process resolves the retained generated typing with Pylance", 45000);
      results.lifecycle.generatedStubAvailableAfterRestart = true;
      results.lifecycle.pylanceHover = await hover();
      results.lifecycle.invalidVariableDiagnostic = await until(async () => vscode.languages.getDiagnostics(consumerUri)
        .some(item => item.severity === vscode.DiagnosticSeverity.Error && item.range.start.line === 11),
      "a fresh VS Code process restores operation-variable diagnostics", 45000);
    }
    results.lifecycle.stubPath = vscode.workspace.getConfiguration("python", consumerUri).get("analysis.stubPath");
    assert.ok(typeof results.lifecycle.stubPath === "string" && results.lifecycle.stubPath.includes("generations"));
    if (phase === "after-restart") {
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      const reopened = await vscode.workspace.openTextDocument(consumerUri);
      await vscode.window.showTextDocument(reopened, { preview: false });
      await until(async () => hasSelectedType(await hover()), "reopened Python document retains generated typing", 45000);
      await until(async () => vscode.languages.getDiagnostics(consumerUri)
        .some(item => item.severity === vscode.DiagnosticSeverity.Error && item.range.start.line === 11),
      "the reopened Python document restores operation-variable diagnostics", 45000);
      results.lifecycle.savedConsumerReopenRetainsTyping = true;
    }
    results.outcome = "owned-output-restart-observed";
  } catch (error) {
    results.error = String(error instanceof Error ? error.stack || error : error);
    results.outcome = "owned-output-restart-failed";
    throw error;
  } finally {
    await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify(results, null, 2));
  }
}
