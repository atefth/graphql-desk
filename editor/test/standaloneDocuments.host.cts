import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");
import { setTimeout as wait } from "node:timers/promises";

async function observe<T>(read: () => T | Promise<T>, matches: (value: T) => boolean, message: string): Promise<T> {
  const deadline = Date.now() + 20000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < deadline, message);
    await wait(100);
  }
}

export async function run() {
  const workspace = process.env.GRAPHQL_DESK_TEST_WORKSPACE;
  const result = process.env.GRAPHQL_DESK_RESULT_PATH;
  assert.ok(workspace && path.isAbsolute(workspace));
  assert.ok(result && path.isAbsolute(result));
  const settings = path.join(workspace, ".vscode", "settings.json");
  const originalSettings = await fs.readFile(settings, "utf8");
  const raw = '# Café\r\nquery Viewer { user(id: "🐍") { selected: titl ...Card } }\r\n';
  const plainNestedConfig = '[tool.example]\nsetting = true\n';
  const files = {
    // Pylance must stop config discovery inside the isolated workspace.
    "pyrightconfig.json": '{ "typeCheckingMode": "strict" }\n',
    "pyproject.toml": '[tool.graphql-desk]\nschema = "schema.graphql"\nschema_output = "graphql_desk_generated/default.pyi"\ndocuments = ["viewer.graphql", "nested/card.graphql", "sibling.graphql"]\n',
    "schema.graphql": "type Query { user(id: ID!): User! }\ntype User { id: ID! title: String }\n",
    "viewer.graphql": raw,
    "nested/card.graphql": "fragment Card on User { id }\n",
    "nested/pyproject.toml": plainNestedConfig,
    "nested/child-schema.graphql": "type Query { child: Boolean }\n",
    "fresh/pyproject.toml": '[tool.graphql-desk]\nschema = "schema.graphql"\ngenerated_package = "fresh_types"\nschema_output = "fresh_types/default.pyi"\ndocuments = ["fresh.graphql"]\n',
    "fresh/schema.graphql": "type Query { freshField: Boolean! }\n",
    "fresh/fresh.graphql": "query Fresh { freshField }\n",
    "sibling.graphql": 'query Sibling { user(id: "2") { selected: id } }\n',
    "unlisted.graphql": "query Hidden { madeUp }\n",
  };
  await fs.mkdir(path.join(workspace, "nested"));
  await fs.mkdir(path.join(workspace, "fresh"));
  await Promise.all(Object.entries(files).map(([name, text]) =>
    fs.writeFile(path.join(workspace, name), text, { encoding: "utf8", flag: "wx" })));
  const uri = (name: keyof typeof files) => vscode.Uri.file(path.join(workspace, name));
  const extension = vscode.extensions.getExtension("graphql-desk.graphql-desk-editor");
  assert.ok(extension);
  const document = await vscode.workspace.openTextDocument(uri("viewer.graphql"));
  const editor = await vscode.window.showTextDocument(document);
  assert.equal(document.languageId, "graphql");
  await observe(() => extension.isActive, Boolean, "The standalone document activates GraphQL Desk");
  const diagnostics = (input: vscode.Uri) => vscode.languages.getDiagnostics(input).filter(item => item.source === "GraphQL Desk");
  const selected = await observe(() => diagnostics(document.uri).find(item => item.code === "graphql.validation" && /titl/.test(item.message)),
    Boolean, "The real worker and provider should diagnose the unknown field");
  assert.ok(selected);
  const start = document.positionAt(raw.indexOf("titl"));
  assert.deepEqual(selected.range.start, start);
  assert.equal(document.getText(selected.range), "titl");
  const completion = await observe(async () =>
    await vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", document.uri, start.translate(0, 3)),
  value => value?.items?.some(item => item.label === "title") === true, "GraphQL completion suggests title inside raw GraphQL");
  assert.ok(completion.items.some(item => item.label === "title"));
  const card = uri("nested/card.graphql");
  const findCard = async () => {
    const position = document.positionAt(document.getText().indexOf("...Card") + 4);
    const values = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDefinitionProvider", document.uri, position);
    return values?.find(value => ("uri" in value ? value.uri : value.targetUri).toString() === card.toString());
  };
  const definition = await observe(findCard, Boolean, "Fragment definition should target the other declared .graphql file");
  assert.ok(definition);
  const range = "range" in definition ? definition.range : definition.targetSelectionRange;
  assert.deepEqual(range, new vscode.Range(0, 9, 0, 13));

  assert.equal(await editor.edit(edit => edit.replace(selected.range, "title")), true);
  const hover = await observe(async () =>
    (await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", document.uri, start.translate(0, 2)) ?? [])
      .flatMap(item => item.contents)
      .map(item => typeof item === "string" ? item : item.value)
      .join("\n"),
  value => /User\.title: String/.test(value), "Unsaved repair must refresh the real schema hover");
  assert.match(hover, /User\.title: String/);
  await observe(() => diagnostics(document.uri), list => list.length === 0, "The corrected field should have no GraphQL diagnostics");
  assert.equal(document.isDirty, true);
  assert.equal(await fs.readFile(document.uri.fsPath, "utf8"), raw);

  const nestedConfig = await vscode.workspace.openTextDocument(uri("nested/pyproject.toml"));
  const configEditor = await vscode.window.showTextDocument(nestedConfig);
  const wholeConfig = () => new vscode.Range(nestedConfig.positionAt(0), nestedConfig.positionAt(nestedConfig.getText().length));
  assert.equal(await configEditor.edit(edit => edit.replace(wholeConfig(),
    '[tool.graphql-desk]\nschema = "child-schema.graphql"\nschema_output = "graphql_desk_generated/default.pyi"\n')), true);
  assert.equal(nestedConfig.isDirty, true);
  await vscode.window.showTextDocument(document);
  await observe(() => diagnostics(document.uri), list => list.some(item => /unknown fragment.*Card/i.test(item.message)),
    "Dirty nested ownership must remove the previously indexed closed fragment");
  assert.equal(await findCard(), undefined);
  assert.equal(vscode.workspace.textDocuments.some(item => item.uri.toString() === card.toString()), false);
  assert.equal(await fs.readFile(nestedConfig.uri.fsPath, "utf8"), plainNestedConfig);
  const restoredConfigEditor = await vscode.window.showTextDocument(nestedConfig);
  assert.equal(await restoredConfigEditor.edit(edit => edit.replace(wholeConfig(), plainNestedConfig)), true);
  await vscode.window.showTextDocument(document);
  await observe(findCard, Boolean, "Restoring the unsaved config must restore the fragment’s root ownership");

  const unlisted = await vscode.workspace.openTextDocument(uri("unlisted.graphql"));
  await vscode.window.showTextDocument(unlisted);
  await vscode.commands.executeCommand("vscode.executeHoverProvider", unlisted.uri, new vscode.Position(0, 16));
  assert.deepEqual(diagnostics(unlisted.uri), []);
  assert.deepEqual(diagnostics(uri("schema.graphql")), []);

  assert.equal(vscode.workspace.textDocuments.some(item => item.languageId === "python"), false);
  const fresh = await vscode.workspace.openTextDocument(uri("fresh/fresh.graphql"));
  await vscode.window.showTextDocument(fresh);
  const freshPosition = fresh.positionAt(fresh.getText().indexOf("freshField") + 2);
  await observe(async () =>
    (await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", fresh.uri, freshPosition) ?? [])
      .flatMap(item => item.contents)
      .map(item => typeof item === "string" ? item : item.value)
      .join("\n"),
  value => /Query\.freshField: Boolean!/.test(value), "Opening raw GraphQL must discover its nested project without a Python source");
  assert.deepEqual(diagnostics(fresh.uri), []);

  const managedPyright = await verifyTyping(workspace, document, raw);
  assert.equal(await fs.readFile(settings, "utf8"), originalSettings);
  assert.equal(await fs.readFile(uri("pyrightconfig.json").fsPath, "utf8"), files["pyrightconfig.json"]);
  const observations = { outcome: "read-only-standaloneDocuments-observed", vscode: vscode.version, activatedFromGraphql: true,
    unknownField: true, exactRawRange: true, completion: true, crossFileDefinition: true, unsavedHover: true,
    dirtyNestedOwnership: true, unlistedIgnored: true, nestedGraphqlFirst: true, managedPyright };
  await fs.writeFile(result, JSON.stringify(observations), "utf8");
  console.log(JSON.stringify(observations));
}

async function verifyTyping(workspace: string, document: vscode.TextDocument, saved: string) {
  for (const [id, version] of [["ms-python.python", "2026.10.0"], ["ms-python.vscode-pylance", "2026.4.1"]]) {
    const extension = vscode.extensions.getExtension(id);
    assert.ok(extension);
    assert.equal(extension.packageJSON.version, version);
    await extension.activate();
  }
  const consumerSource = [
    "from typing import TypeVar",
    "from graphql_desk import TypedDocument",
    "from graphql_desk_generated.documents.default import operation_Viewer",
    "R = TypeVar('R')",
    "V = TypeVar('V')",
    "def execute(document: TypedDocument[R, V], variables: V) -> R:",
    "    raise NotImplementedError",
    "result = execute(operation_Viewer, {})",
    "selected = result['user']['selected']",
    "required: str = selected",
    "from graphql_desk_generated.documents.default import Operation_ViewerResult",
    "from graphql_desk_generated.documents.default import Operation_ViewerVariables",
    "from graphql_desk_generated.documents.default import operation_Sibling",
    "def use_aliases(value: Operation_ViewerResult, variables: Operation_ViewerVariables) -> Operation_ViewerResult:",
    "    return value",
    "sibling = execute(operation_Sibling, {})['user']['selected']",
    "sibling_error: int = sibling",
    "",
  ].join("\n");
  const consumer = path.join(workspace, "consumer.py");
  await fs.writeFile(consumer, consumerSource, { flag: "wx" });
  const python = await vscode.workspace.openTextDocument(vscode.Uri.file(consumer));
  await vscode.window.showTextDocument(python, { preview: false });
  const version = python.version;
  const hoverText = async (line: number) =>
    (await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", python.uri, new vscode.Position(line, 2)) ?? [])
      .flatMap(item => item.contents)
      .map(item => typeof item === "string" ? item : item.value)
      .join("\n");
  // Pylance may also return an Unknown hover for these private in-memory types.
  const selectedType = async () => (await hoverText(8)).match(/selected:\s*(String \| None|None \| String|ID)\s*$/m)?.[1];
  const siblingType = async () => (await hoverText(15)).match(/sibling:\s*(ID)\s*$/m)?.[1];
  const errors = () => vscode.languages.getDiagnostics(python.uri).filter(item =>
    item.source === "GraphQL Desk Pyright" && item.severity === vscode.DiagnosticSeverity.Error);
  const errorsOn = (line: number) => errors().filter(item => item.range.start.line === line);
  const diagnosticCode = ({ code }: vscode.Diagnostic) => typeof code === "object" ? code.value : code;
  const oneAssignmentError = (items: vscode.Diagnostic[]) => items.length === 1 && diagnosticCode(items[0]) === "reportAssignmentType";
  async function reportTypingState() {
    console.error(`Standalone managed Pyright evidence: ${JSON.stringify({ hover: await hoverText(8),
      diagnostics: vscode.languages.getDiagnostics(python.uri).map(({ source, code, message }) => ({ source, code, message })),
    })}`);
  }
  const before = await observe(selectedType, value => value === "String | None" || value === "None | String",
    "Managed Pyright must infer the nullable standalone operation result").catch(async error => {
    await reportTypingState();
    throw error;
  });
  const [assignment] = await observe(() => errorsOn(9), oneAssignmentError, "Managed Pyright must reject nullable result assignment to str");
  const code = diagnosticCode(assignment);
  assert.equal(code, "reportAssignmentType");
  assert.equal(await observe(siblingType, value => value === "ID", "Managed Pyright must infer the independently declared sibling"), "ID");
  const [siblingError] = await observe(() => errorsOn(16), oneAssignmentError, "Managed Pyright must reject sibling str as int");
  assert.equal(diagnosticCode(siblingError), "reportAssignmentType");

  const editor = await vscode.window.showTextDocument(document);
  const title = document.getText().indexOf("selected: title") + "selected: ".length;
  assert.ok(title >= "selected: ".length);
  assert.equal(await editor.edit(edit => edit.replace(new vscode.Range(document.positionAt(title), document.positionAt(title + 5)), "id")), true);
  const after = await observe(selectedType, value => value === "ID", "An unsaved standalone operation edit must update the managed Python result");
  await observe(() => errorsOn(9), value => value.length === 0, "The precise non-null assignment must clear the old managed error");
  assert.deepEqual([...errorsOn(10), ...errorsOn(11)], [], "The precise Result and Variables aliases must both import");

  const brace = document.getText().lastIndexOf("}");
  assert.ok(brace > 0);
  assert.equal(await editor.edit(edit => edit.delete(new vscode.Range(document.positionAt(brace), document.positionAt(brace + 1)))), true);
  const absent = (line: number, name: string) => errorsOn(line).some(item =>
    item.message.includes(name) && /unknown import symbol|not exported/i.test(item.message));
  await observe(() => absent(10, "Operation_ViewerResult") && absent(11, "Operation_ViewerVariables"), Boolean,
    "A completed malformed edit must withdraw both named precision aliases");
  assert.equal(await siblingType(), "ID");
  assert.equal(diagnosticCode(errorsOn(16)[0]), "reportAssignmentType");
  assert.equal(await editor.edit(edit => edit.insert(document.positionAt(brace), "}")), true);
  await observe(selectedType, value => value === "ID", "Repaired standalone source must restore its named operation type");
  await observe(() => [...errorsOn(10), ...errorsOn(11)], value => value.length === 0,
    "Repair must restore both named result and variable aliases");
  assert.equal(await fs.readFile(document.uri.fsPath, "utf8"), saved);
  assert.equal(python.version, version);
  assert.equal(await fs.readFile(consumer, "utf8"), consumerSource);
  return { before, after, assignmentError: code, assignmentErrorCleared: true,
    invalidAliasesWithdrawn: true, siblingStaysPrecise: true, invalidAliasesRepaired: true };
}
