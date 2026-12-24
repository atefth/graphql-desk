import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import { setTimeout as pause } from "node:timers/promises";
import vscode = require("vscode");
import { requiredEnv } from "./recoveryHost.cjs";

export async function run() {
  const workspace = requiredEnv("GRAPHQL_DESK_TEST_WORKSPACE");
  const setting = vscode.workspace.getConfiguration("graphqlDesk").inspect<boolean>("managedPyright");
  assert.equal(setting?.defaultValue, true);
  assert.equal(setting?.workspaceValue, undefined);
  assert.equal(setting?.globalValue, undefined);
  const base = path.join(workspace, ".graphql-desk");
  await fs.mkdir(base);
  await fs.writeFile(path.join(base, "keep.txt"), "mine");
  const config = '{"stubPath":"custom","exclude":[".graphql-desk"]}';
  const configPath = path.join(workspace, "pyrightconfig.json");
  await fs.writeFile(configPath, config);
  await fs.writeFile(path.join(workspace, "pyproject.toml"),
    '[tool.graphql-desk]\nschema="schema.graphql"\nschema_output="graphql_desk_generated/default.pyi"\n');
  await fs.writeFile(path.join(workspace, "schema.graphql"), "type Query { name: String! nickname: String }");
  const query = (field: string) => "from graphql_desk_generated.default import graphql\ndoc = graphql('query Profile { label: " + field + " }')\n";
  const source = path.join(workspace, "query.py");
  const consumer = path.join(workspace, "reader.py");
  await fs.writeFile(source, query("name"));
  await fs.writeFile(consumer, "from graphql_desk_generated.sources.query import DocResult\ndef read(row: DocResult) -> str:\n    selected = row['label']\n    return selected\n");
  const reader = await vscode.workspace.openTextDocument(consumer);
  await vscode.window.showTextDocument(reader, { preview: false });
  const doc = await vscode.workspace.openTextDocument(source);
  const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  const version = reader.version;
  async function observe(nullable: boolean | null) {
    const until = Date.now() + 45000;
    let last = "";
    do {
      const hover = await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider", reader.uri, new vscode.Position(2, 6));
      const errors = vscode.languages.getDiagnostics(reader.uri).filter(d => d.source === "GraphQL Desk Pyright");
      const invalid = vscode.languages.getDiagnostics(doc.uri).some(d => d.severity === vscode.DiagnosticSeverity.Error);
      last = JSON.stringify([hover, errors, invalid]);
      const text = hover.flatMap(h => h.contents).map(item => typeof item === "string" ? item : item.value).join("\n");
      if (nullable === null && invalid && !text.includes("selected: String") &&
          !errors.some(error => error.code === "reportReturnType")) return;
      if (text.includes("selected: String") && text.includes("String | None") === nullable &&
          (nullable ? errors.length === 1 && errors[0].range.start.line === 3 : !errors.length)) return;
      await pause(150);
    } while (Date.now() < until);
    await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify({
      outcome: "managed-feedback-timeout", progress: { queryVersion: doc.version, readerVersion: reader.version, nullable },
    }));
    assert.fail("Expected current managed reader feedback, last response " + last);
  }
  await observe(false);
  const entries = (await fs.readdir(base)).sort();
  assert.equal(entries.length, 2);
  assert.equal(entries[1], "reader-managed");
  for (const field of ["nickname", "missing", "name", "nickname", "name"]) {
    assert.ok(await editor.edit(edit => edit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), query(field))));
    await observe(field === "missing" ? null : field === "nickname");
    assert.equal(reader.version, version);
    assert.equal(await fs.readFile(source, "utf8"), query("name"));
    if (field !== "missing") {
      assert.deepEqual((await fs.readdir(base)).sort(), entries);
      assert.equal((await fs.readdir(path.join(base, entries[1]))).length, 1);
    }
    assert.equal(await fs.readFile(configPath, "utf8"), config);
  }
  const doctor = await vscode.commands.executeCommand<{ checks: { name: string; status: string }[] }>("graphqlDesk.doctor");
  for (const name of ["active-checker", "live-bridge", "generated-ownership"]) {
    assert.equal(doctor.checks.find(check => check.name === name)?.status, "ready", JSON.stringify(doctor.checks));
  }
  await fs.writeFile(requiredEnv("GRAPHQL_DESK_RESULT_PATH"), JSON.stringify({ outcome: "managed-feedback-observed" }));
}
