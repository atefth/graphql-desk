import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");
import { CancellationToken, PrepareRenameRequest, RenameRequest } from "vscode-languageclient/node";
import languageFeatures = require("../src/languageFeatures");
import { bundle, options } from "./featureFixtures.cjs";
import { createRenameLanguageClient } from "../src/renameLanguageClient";
import { EXTRACT_REQUEST, type RenameLanguage } from "../src/renameBridge";

const { CancellationTokenSource, Position, Range, Uri } = vscode;
type HostClient = ReturnType<typeof createRenameLanguageClient>;
type Client = HostClient["client"];
type ServiceOptions = Parameters<typeof languageFeatures.createLanguageFeatures>[0];
type ExtractionOptions = Parameters<typeof bundle>[1];
type RenameEdits = NonNullable<Awaited<ReturnType<RenameLanguage["rename"]>>>;

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

function createLanguageFeatures(value: ReturnType<typeof bundle>) {
  return languageFeatures.createLanguageFeatures(options(value) as unknown as ServiceOptions);
}

function analysisResponse(value: ReturnType<typeof bundle>) {
  const response = value.response as { calls: { index?: unknown }[]; diagnostics: unknown[] };
  return response;
}

function featureService(): RenameLanguage {
  function occurrences(text: string) {
    const result = [];
    for (const match of text.matchAll(/fragment ([_A-Za-z][_0-9A-Za-z]*)|\.\.\.([_A-Za-z][_0-9A-Za-z]*)/g)) {
      const name = match[1] ?? match[2];
      if (name !== "Card") continue;
      const start = match.index + match[0].lastIndexOf(name);
      result.push({ name, start, end: start + name.length });
    }
    return result;
  }
  function at(document: vscode.TextDocument, position: vscode.Position) {
    const offset = document.offsetAt(position);
    return occurrences(document.getText()).find(item => offset >= item.start && offset <= item.end);
  }
  function positionAt(text: string, offset: number) {
    const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: lines.length - 1, character: required(lines.at(-1)).length };
  }
  return {
    extractFragment: () => assert.fail("The plaintext suite only requests fragment rename"),
    async prepareRename(document, position) {
      const item = at(document, position);
      return item ? { range: new Range(document.positionAt(item.start), document.positionAt(item.end)), placeholder: item.name } : null;
    },
    async rename(document, position, newName, token) {
      if (token?.isCancellationRequested || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(newName)) return null;
      if (!at(document, position)) return null;
      const result: RenameEdits[number][] = [];
      const folder = path.dirname(document.uri.fsPath);
      for (const file of [path.join(folder, "main.txt"), path.join(folder, "fragments.txt")]) {
        let sourceText;
        try { sourceText = await fs.readFile(file, "utf8"); } catch { return null; }
        const target = vscode.workspace.textDocuments.find(item => item.uri.fsPath === file);
        for (const item of occurrences(sourceText)) result.push({
          module: { uri: Uri.file(file).toString(), version: target?.version ?? 1 },
          sourceText, range: { start: item.start, end: item.end },
          positionRange: { start: positionAt(sourceText, item.start), end: positionAt(sourceText, item.end) },
          replacement: newName,
        });
      }
      return result.length ? result : null;
    },
  };
}

let root: string;
async function writePair(directory: string, definition = "fragment Card on User { id }\n", main = "query Read { user { ...Card } }\n",
  { openFragment = true } = {}) {
  const folder = path.join(root, directory);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "fragments.txt"), definition, { flag: "wx" });
  await fs.writeFile(path.join(folder, "main.txt"), main, { flag: "wx" });
  const uris = {
    "main.txt": Uri.file(path.join(folder, "main.txt")),
    "fragments.txt": Uri.file(path.join(folder, "fragments.txt")),
  };
  const files: { "main.txt": vscode.TextDocument; "fragments.txt"?: vscode.TextDocument } = {
    "main.txt": await vscode.workspace.openTextDocument(uris["main.txt"]),
  };
  if (openFragment) files["fragments.txt"] = await vscode.workspace.openTextDocument(uris["fragments.txt"]);
  return { folder, files, uris };
}

async function pythonDocuments(directory: string) {
  const folder = path.join(root, directory);
  await fs.mkdir(folder, { recursive: true });
  const sources = {
    "fragments.py": "from graphql_desk import gql\ncard = gql('fragment Card on User { id }')\n",
    "main.py": "from graphql_desk import gql\nfrom fragments import card\nquery = gql('query Read { user { ...Card } }', [card])\n",
  };
  async function open(name: keyof typeof sources) {
    const file = path.join(folder, name);
    await fs.writeFile(file, sources[name], { flag: "wx" });
    const document = await vscode.workspace.openTextDocument(Uri.file(file));
    return document.languageId === "python" ? document : vscode.languages.setTextDocumentLanguage(document, "python");
  }
  const documents = { "fragments.py": await open("fragments.py"), "main.py": await open("main.py") };
  const value = bundle(sources["main.py"], {
    uri: documents["main.py"].uri.toString(), version: documents["main.py"].version,
    modules: [{ project: "p", module: "fragments", uri: documents["fragments.py"].uri.toString(),
      version: documents["fragments.py"].version, source: sources["fragments.py"], is_package: false }],
  });
  return { documents, service: createLanguageFeatures(value) };
}

async function pythonExtractionDocument(directory: string,
  source = "from graphql_desk import gql\nquery = gql('query Read { user { id name } }')\n", extra: ExtractionOptions = {}) {
  const folder = path.join(root, directory);
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, "main.py");
  await fs.writeFile(file, source, { flag: "wx" });
  let document = await vscode.workspace.openTextDocument(Uri.file(file));
  if (document.languageId !== "python") document = await vscode.languages.setTextDocumentLanguage(document, "python");
  const value = bundle(source, { ...extra, uri: document.uri.toString(), version: document.version });
  const service = createLanguageFeatures(value);
  const language: RenameLanguage = {
    prepareRename: () => assert.fail("The extraction fixture only requests fragment extraction"),
    rename: () => assert.fail("The extraction fixture only requests fragment extraction"),
    extractFragment: (item, selection, token) => service.extractFragment(
      { uri: item.uri.toString(), version: item.version, text: item.getText() }, selection, token),
  };
  return { document, source, language };
}

async function requestExtract(client: Client, document: vscode.TextDocument, token?: CancellationToken, selectionText = "id name") {
  const start = document.getText().indexOf(selectionText);
  assert.notEqual(start, -1);
  return client.sendRequest(EXTRACT_REQUEST, {
    textDocument: { uri: document.uri.toString() }, version: document.version,
    selection: { start, end: start + selectionText.length },
  }, token);
}

function positionOf(document: vscode.TextDocument, text: string) {
  const offset = document.getText().indexOf(text);
  assert.notEqual(offset, -1);
  return document.positionAt(offset);
}

async function requestRename(client: Client, document: vscode.TextDocument, name: string, token?: CancellationToken) {
  return client.sendRequest(RenameRequest.type, {
    textDocument: { uri: document.uri.toString() },
    position: { line: positionOf(document, "Card").line, character: positionOf(document, "Card").character },
    newName: name,
  }, token);
}

async function run() {
  const workspace = process.env.GRAPHQL_DESK_TEST_WORKSPACE;
  const resultPath = process.env.GRAPHQL_DESK_RESULT_PATH;
  assert.ok(workspace && path.isAbsolute(workspace));
  root = workspace;
  assert.ok(resultPath && path.isAbsolute(resultPath));
  const optional: {
    extractCapturedLocalFragmentRoundtripUndo?: boolean;
    extractDeepCapturedLocalFragmentRoundtripUndo?: boolean;
    extractCapturedLocalWithUnrelatedDeclarationRoundtripUndo?: boolean;
    extractNestedFunctionRoundtripUndo?: boolean;
    extractLocalClassMethodRoundtripUndo?: boolean;
    error?: string;
  } = {};
  const observed = { ...optional, outcome: "fragment-rename-lsp-unverified", step: "setup", twoFileSuccess: false,
    closedTargetOpened: false, staleTargetRejectedWithoutPartialEdit: false, cancellation: false,
    extractRoundtripUndo: false, extractModuleConditionalRoundtripUndo: false,
    extractFunctionRoundtripUndo: false,
    extractClassMethodRoundtripUndo: false,
    extractQualifiedRoundtripUndo: false, extractStaleRejected: false,
    extractMultipleInlineDependenciesRoundtripUndo: false,
    extractNestedFragmentRoundtripUndo: false,
    extractCancellation: false, shutdown: false };
  const clients: HostClient[] = [];
  try {
    const basic = await writePair("success");
    observed.step = "two-file-success";
    const service = featureService();
    const client = createRenameLanguageClient(vscode, service, {
      documentSelector: [{ language: "plaintext", scheme: "file" }],
      isRenameDocument: document => document.uri.scheme === "file" && document.languageId === "plaintext",
      isTrusted: () => true,
    });
    clients.push(client);
    await client.start();

    await requestRename(client.client, basic.files["main.txt"], "UserCard");
    assert.equal(basic.files["main.txt"].getText(), "query Read { user { ...UserCard } }\n");
    assert.equal(required(basic.files["fragments.txt"]).getText(), "fragment UserCard on User { id }\n");
    observed.twoFileSuccess = true;
    await client.stop();

    observed.step = "real-python-analysis";
    const actual = await pythonDocuments("actual-python");
    const snapshot = (document: vscode.TextDocument) => ({ uri: document.uri.toString(), version: document.version, text: document.getText() });
    const traced: RenameLanguage = {
      extractFragment: () => assert.fail("The traced Python fixture only requests fragment rename"),
      prepareRename: (document, position, token) => actual.service.prepareRename(snapshot(document), document.offsetAt(position), token),
      rename: (document, position, name, token) => actual.service.rename(snapshot(document), document.offsetAt(position), name, token),
    };
    const actualClient = createRenameLanguageClient(vscode, traced, { isTrusted: () => true });
    clients.push(actualClient);
    await actualClient.start();
    const mainDocument = actual.documents["main.py"];
    const { line, character } = positionOf(mainDocument, "Card");
    const actualPrepared = await actualClient.client.sendRequest(PrepareRenameRequest.type, {
      textDocument: { uri: mainDocument.uri.toString() }, position: { line, character },
    });
    assert.deepEqual(actualPrepared, {
      range: { start: { line, character }, end: { line, character: character + "Card".length } },
      placeholder: "Card",
    });
    await requestRename(actualClient.client, mainDocument, "UserCard");
    assert.match(mainDocument.getText(), /\.\.\.UserCard/);
    assert.match(actual.documents["fragments.py"].getText(), /fragment UserCard/);
    await actualClient.stop();

    const definitionPair = await writePair("definition");
    observed.step = "definition-origin";
    const definitionClient = createRenameLanguageClient(vscode, service, {
      documentSelector: [{ language: "plaintext", scheme: "file" }],
      isRenameDocument: document => document.uri.scheme === "file" && document.languageId === "plaintext",
      isTrusted: () => true,
    });
    clients.push(definitionClient);
    await definitionClient.start();
    const definitionPosition = positionOf(required(definitionPair.files["fragments.txt"]), "Card");
    const prepared = await definitionClient.client.sendRequest(PrepareRenameRequest.type, {
      textDocument: { uri: required(definitionPair.files["fragments.txt"]).uri.toString() },
      position: { line: definitionPosition.line, character: definitionPosition.character },
    });
    assert.ok(prepared && "placeholder" in prepared);
    assert.equal(prepared.placeholder, "Card");
    await requestRename(definitionClient.client, required(definitionPair.files["fragments.txt"]), "AccountCard");
    assert.equal(definitionPair.files["main.txt"].getText(), "query Read { user { ...AccountCard } }\n");
    assert.equal(required(definitionPair.files["fragments.txt"]).getText(), "fragment AccountCard on User { id }\n");
    await definitionClient.stop();

    // Closing the target forces the extension-side bridge to open it and wait
    // for the LSP document synchronization before planning the versioned edit.
    const closed = await writePair("closed", undefined, undefined, { openFragment: false });
    observed.step = "closed-target";
    const closedClient = createRenameLanguageClient(vscode, service, {
      documentSelector: [{ language: "plaintext", scheme: "file" }],
      isRenameDocument: document => document.uri.scheme === "file" && document.languageId === "plaintext",
      isTrusted: () => true,
    });
    clients.push(closedClient);
    await closedClient.start();
    assert.ok(!vscode.workspace.textDocuments.some(item => item.uri.toString() === closed.uris["fragments.txt"].toString()));
    await requestRename(closedClient.client, closed.files["main.txt"], "UserCard");
    assert.equal(closed.files["main.txt"].getText(), "query Read { user { ...UserCard } }\n");
    const reopened = await vscode.workspace.openTextDocument(closed.uris["fragments.txt"]);
    assert.equal(reopened.getText(), "fragment UserCard on User { id }\n");
    observed.closedTargetOpened = true;
    await closedClient.stop();

    let rejectedStaleEdit = false;
    const stale = await writePair("stale");
    observed.step = "stale-version";
    const staleClient = createRenameLanguageClient(vscode, service, {
      documentSelector: [{ language: "plaintext", scheme: "file" }],
      isRenameDocument: document => document.uri.scheme === "file" && document.languageId === "plaintext",
      isTrusted: () => true,
      middleware: { workspace: { async handleApplyEdit(params, next) {
        const targetUri = required(stale.files["fragments.txt"]).uri.toString();
        if (!params.edit.documentChanges?.some(change => "textDocument" in change && change.textDocument.uri === targetUri)) {
          return next(params, CancellationToken.None);
        }
        const external = new vscode.WorkspaceEdit();
        external.replace(required(stale.files["fragments.txt"]).uri, new Range(new Position(0, 9), new Position(0, 13)), "Other");
        assert.ok(await vscode.workspace.applyEdit(external));
        const result = await next(params, CancellationToken.None);
        rejectedStaleEdit = !!result && "applied" in result && result.applied === false;
        return result;
      } } },
    });
    clients.push(staleClient);
    await staleClient.start();
    await requestRename(staleClient.client, stale.files["main.txt"], "UserCard");
    assert.equal(rejectedStaleEdit, true, "VS Code's language client must reject the versioned apply after a post-plan edit");
    assert.equal(stale.files["main.txt"].getText(), "query Read { user { ...Card } }\n");
    assert.equal(required(stale.files["fragments.txt"]).getText(), "fragment Other on User { id }\n");
    observed.staleTargetRejectedWithoutPartialEdit = true;
    await staleClient.stop();

    let cancelledCapturedResolve!: () => void;
    let cancelledGateResolve!: () => void;
    const cancelledCaptured = new Promise<void>(resolve => { cancelledCapturedResolve = resolve; });
    const cancelledGate = new Promise<void>(resolve => { cancelledGateResolve = resolve; });
    const cancelClient = createRenameLanguageClient(vscode, service, {
      documentSelector: [{ language: "plaintext", scheme: "file" }],
      isRenameDocument: document => document.uri.scheme === "file" && document.languageId === "plaintext",
      isTrusted: () => true,
      beforeReturn: async () => { cancelledCapturedResolve(); await cancelledGate; },
    });
    clients.push(cancelClient);
    await cancelClient.start();
    const cancellation = await writePair("cancel");
    observed.step = "cancellation";
    const sourceBeforeCancel = cancellation.files["main.txt"].getText();
    const targetBeforeCancel = required(cancellation.files["fragments.txt"]).getText();
    const cancellationSource = new CancellationTokenSource();
    const cancelledRequest = requestRename(cancelClient.client, cancellation.files["main.txt"], "UserCard", cancellationSource.token);
    await cancelledCaptured;
    cancellationSource.cancel();
    cancelledGateResolve();
    await cancelledRequest;
    assert.equal(cancellation.files["main.txt"].getText(), sourceBeforeCancel);
    assert.equal(required(cancellation.files["fragments.txt"]).getText(), targetBeforeCancel);
    observed.cancellation = true;
    await cancelClient.stop();

    observed.step = "extract-roundtrip-undo";
    const extraction = await pythonExtractionDocument("extract");
    const extractClient = createRenameLanguageClient(vscode, extraction.language, { isTrusted: () => true });
    clients.push(extractClient);
    await extractClient.start();
    await vscode.window.showTextDocument(extraction.document);
    assert.equal(await requestExtract(extractClient.client, extraction.document), true);
    assert.match(extraction.document.getText(), /user_fields = gql\(source="fragment UserFields on User/);
    assert.match(extraction.document.getText(), /\.\.\.UserFields/);
    await vscode.commands.executeCommand("undo");
    assert.equal(extraction.document.getText(), extraction.source);
    observed.extractRoundtripUndo = true;
    await extractClient.stop();

    observed.step = "extract-multiple-inline-dependencies-roundtrip-undo";
    const multipleInlineSource = "from graphql_desk import gql\nquery = gql('query Read { user { friend { ...Card ...Name } name } }', [gql('fragment Card on User { id }'), gql('fragment Name on User { name }')])\n";
    const multipleInlineSchema = "type User { id: ID! name: String! friend: User } type Query { user: User }";
    const multipleInline = await pythonExtractionDocument("extract-multiple-inline", multipleInlineSource, {
      schema: multipleInlineSchema,
    });
    const multipleInlineClient = createRenameLanguageClient(vscode, multipleInline.language, { isTrusted: () => true });
    clients.push(multipleInlineClient);
    await multipleInlineClient.start();
    await vscode.window.showTextDocument(multipleInline.document);
    assert.equal(await requestExtract(multipleInlineClient.client, multipleInline.document, undefined,
      "friend { ...Card ...Name }"), true);
    const multipleInlineUpdated = multipleInline.document.getText();
    assert.ok(multipleInlineUpdated.includes("fragment_card = gql('fragment Card on User { id }')\nfragment_name = gql('fragment Name on User { name }')"));
    assert.match(multipleInlineUpdated, /fragments=\[fragment_card, fragment_name\]/);
    assert.match(multipleInlineUpdated, /\[user_fields, fragment_card, fragment_name\]/);
    await vscode.commands.executeCommand("undo");
    assert.equal(multipleInline.document.getText(), multipleInlineSource);
    observed.extractMultipleInlineDependenciesRoundtripUndo = true;
    await multipleInlineClient.stop();

    observed.step = "extract-nested-fragment-roundtrip-undo";
    const nestedFragmentSource = "from graphql_desk import gql\nname = gql('fragment Name on User { name }')\nquery = gql('query Read { user { friend { ...Name } } }', fragments=[gql('fragment Card on User { ...Name }', fragments=[name])])\n";
    const nestedFragmentSchema = "type User { id: ID! name: String! friend: User } type Query { user: User }";
    const nestedFragment = await pythonExtractionDocument("extract-nested-fragment", nestedFragmentSource, {
      schema: nestedFragmentSchema,
    });
    const nestedFragmentClient = createRenameLanguageClient(vscode, nestedFragment.language, { isTrusted: () => true });
    clients.push(nestedFragmentClient);
    await nestedFragmentClient.start();
    await vscode.window.showTextDocument(nestedFragment.document);
    assert.equal(await requestExtract(nestedFragmentClient.client, nestedFragment.document, undefined, "friend { ...Name }"), true);
    assert.match(nestedFragment.document.getText(), /fragment UserFields on User .*fragments=\[fragment_card\]/);
    assert.match(nestedFragment.document.getText(), /fragments=\[user_fields, fragment_card\]/);
    const nestedFragmentUpdated = bundle(nestedFragment.document.getText(), {
      uri: nestedFragment.document.uri.toString(), version: nestedFragment.document.version,
      schema: nestedFragmentSchema,
    });
    assert.deepEqual(analysisResponse(nestedFragmentUpdated).diagnostics, []);
    assert.equal(analysisResponse(nestedFragmentUpdated).calls.length, 4);
    await vscode.commands.executeCommand("undo");
    assert.equal(nestedFragment.document.getText(), nestedFragmentSource);
    observed.extractNestedFragmentRoundtripUndo = true;
    await nestedFragmentClient.stop();

    observed.step = "extract-captured-local-fragment-roundtrip-undo";
    const capturedLocalSource = "from graphql_desk import gql\ndef build():\n    card = gql('fragment Card on User { id }')\n    def read():\n        query = gql('query Read { user { friend { ...Card } name } }', fragments=[card])\n        return query\n    def other():\n        query = gql('query Other { user { friend { ...Card } id } }', fragments=[card])\n        return query\n    return read, other\n";
    const capturedLocalSchema = "type User { id: ID! name: String! friend: User } type Query { user: User }";
    const capturedLocal = await pythonExtractionDocument("extract-captured-local", capturedLocalSource, {
      schema: capturedLocalSchema,
    });
    const capturedLocalClient = createRenameLanguageClient(vscode, capturedLocal.language, { isTrusted: () => true });
    clients.push(capturedLocalClient);
    await capturedLocalClient.start();
    await vscode.window.showTextDocument(capturedLocal.document);
    assert.equal(await requestExtract(capturedLocalClient.client, capturedLocal.document, undefined, "friend { ...Card }"), true);
    assert.match(capturedLocal.document.getText(), /fragment UserFields on User .*fragments=\[card\]/);
    const capturedLocalUpdated = bundle(capturedLocal.document.getText(), {
      uri: capturedLocal.document.uri.toString(), version: capturedLocal.document.version,
      schema: capturedLocalSchema,
    });
    assert.deepEqual(analysisResponse(capturedLocalUpdated).diagnostics, []);
    assert.equal(analysisResponse(capturedLocalUpdated).calls.length, 4);
    await vscode.commands.executeCommand("undo");
    assert.equal(capturedLocal.document.getText(), capturedLocalSource);
    observed.extractCapturedLocalFragmentRoundtripUndo = true;
    await capturedLocalClient.stop();

    observed.step = "extract-three-level-mixed-async-captured-local-fragment-roundtrip-undo";
    const deepCapturedSource = "from graphql_desk import gql\ndef build():\n    card = gql('fragment Card on User { id }')\n    async def outer():\n        def middle():\n            async def read():\n                query = gql('query Read { user { friend { ...Card } name } }', fragments=[card])\n                return query\n            return read\n        return middle\n    return outer\n";
    const deepCapturedSchema = "type User { id: ID! name: String! friend: User } type Query { user: User }";
    const deepCaptured = await pythonExtractionDocument("extract-deep-captured-local", deepCapturedSource, {
      schema: deepCapturedSchema,
    });
    const deepCapturedClient = createRenameLanguageClient(vscode, deepCaptured.language, { isTrusted: () => true });
    clients.push(deepCapturedClient);
    await deepCapturedClient.start();
    await vscode.window.showTextDocument(deepCaptured.document);
    assert.equal(await requestExtract(deepCapturedClient.client, deepCaptured.document, undefined,
      "friend { ...Card }"), true);
    assert.match(deepCaptured.document.getText(), /fragment UserFields on User .*fragments=\[card\]/);
    const deepCapturedUpdated = bundle(deepCaptured.document.getText(), {
      uri: deepCaptured.document.uri.toString(), version: deepCaptured.document.version,
      schema: deepCapturedSchema,
    });
    assert.deepEqual(analysisResponse(deepCapturedUpdated).diagnostics, []);
    assert.equal(analysisResponse(deepCapturedUpdated).calls.length, 3);
    await vscode.commands.executeCommand("undo");
    assert.equal(deepCaptured.document.getText(), deepCapturedSource);
    observed.extractDeepCapturedLocalFragmentRoundtripUndo = true;
    await deepCapturedClient.stop();

    observed.step = "extract-deep-capture-with-unrelated-inner-declaration-roundtrip-undo";
    const unrelatedDeclarationSource = "from graphql_desk import gql\ndef build():\n    card = gql('fragment Card on User { id }')\n    def scope():\n        def unrelated():\n            global cache\n        def read():\n            query = gql('query Read { user { friend { ...Card } name } }', fragments=[card])\n            return query\n        return read\n    return scope\n";
    const unrelatedDeclaration = await pythonExtractionDocument("extract-unrelated-inner-declaration", unrelatedDeclarationSource, {
      schema: deepCapturedSchema,
    });
    const unrelatedDeclarationClient = createRenameLanguageClient(vscode, unrelatedDeclaration.language, { isTrusted: () => true });
    clients.push(unrelatedDeclarationClient);
    await unrelatedDeclarationClient.start();
    await vscode.window.showTextDocument(unrelatedDeclaration.document);
    assert.equal(await requestExtract(unrelatedDeclarationClient.client, unrelatedDeclaration.document, undefined,
      "friend { ...Card }"), true);
    assert.match(unrelatedDeclaration.document.getText(), /fragment UserFields on User .*fragments=\[card\]/);
    const unrelatedDeclarationUpdated = bundle(unrelatedDeclaration.document.getText(), {
      uri: unrelatedDeclaration.document.uri.toString(), version: unrelatedDeclaration.document.version,
      schema: deepCapturedSchema,
    });
    assert.deepEqual(analysisResponse(unrelatedDeclarationUpdated).diagnostics, []);
    assert.equal(analysisResponse(unrelatedDeclarationUpdated).calls.length, 3);
    await vscode.commands.executeCommand("undo");
    assert.equal(unrelatedDeclaration.document.getText(), unrelatedDeclarationSource);
    observed.extractCapturedLocalWithUnrelatedDeclarationRoundtripUndo = true;
    await unrelatedDeclarationClient.stop();

    observed.step = "extract-module-conditional-roundtrip-undo";
    const conditionalSource = "# 😀\r\nfrom graphql_desk import gql\r\nif ENABLED:\r\n    # conditional query\r\n    query = gql('query Read { user { id name } }')\r\n";
    const conditionalExtraction = await pythonExtractionDocument("extract-module-conditional", conditionalSource);
    const conditionalClient = createRenameLanguageClient(vscode, conditionalExtraction.language, { isTrusted: () => true });
    clients.push(conditionalClient);
    await conditionalClient.start();
    await vscode.window.showTextDocument(conditionalExtraction.document);
    assert.equal(await requestExtract(conditionalClient.client, conditionalExtraction.document), true);
    assert.match(conditionalExtraction.document.getText(), /if ENABLED:\r\n    # conditional query\r\n    query = gql\('query Read .*fragments=\[gql\(source="fragment UserFields on User/);
    await vscode.commands.executeCommand("undo");
    assert.equal(conditionalExtraction.document.getText(), conditionalSource);
    observed.extractModuleConditionalRoundtripUndo = true;
    await conditionalClient.stop();

    observed.step = "extract-function-roundtrip-undo";
    const localSource = "# 😀\r\nfrom graphql_desk import gql\r\ndef read():\r\n    # local query\r\n    query: object = gql('query Read { user { id name } }')\r\n";
    const localExtraction = await pythonExtractionDocument("extract-function", localSource);
    const localClient = createRenameLanguageClient(vscode, localExtraction.language, { isTrusted: () => true });
    clients.push(localClient);
    await localClient.start();
    await vscode.window.showTextDocument(localExtraction.document);
    assert.equal(await requestExtract(localClient.client, localExtraction.document), true);
    assert.match(localExtraction.document.getText(), /fragments=\[gql\(source="fragment UserFields on User/);
    assert.match(localExtraction.document.getText(), /\r\n    # local query\r\n    query: object = gql\(.*fragments=\[gql\(source=/);
    await vscode.commands.executeCommand("undo");
    assert.equal(localExtraction.document.getText(), localSource);
    observed.extractFunctionRoundtripUndo = true;
    await localClient.stop();

    observed.step = "extract-nested-function-roundtrip-undo";
    const nestedSource = "# 😀\r\nfrom graphql_desk import gql\r\ndef outer():\r\n    def read():\r\n        # nested query\r\n        query = gql('query Read { user { id name } }')\r\n";
    const nestedExtraction = await pythonExtractionDocument("extract-nested-function", nestedSource);
    const nestedClient = createRenameLanguageClient(vscode, nestedExtraction.language, { isTrusted: () => true });
    clients.push(nestedClient);
    await nestedClient.start();
    await vscode.window.showTextDocument(nestedExtraction.document);
    assert.equal(await requestExtract(nestedClient.client, nestedExtraction.document), true);
    assert.match(nestedExtraction.document.getText(), /fragments=\[gql\(source="fragment UserFields on User/);
    assert.match(nestedExtraction.document.getText(), /\r\n        # nested query\r\n        query = gql\(.*fragments=\[gql\(source=/);
    await vscode.commands.executeCommand("undo");
    assert.equal(nestedExtraction.document.getText(), nestedSource);
    observed.extractNestedFunctionRoundtripUndo = true;
    await nestedClient.stop();

    observed.step = "extract-class-method-roundtrip-undo";
    const classMethodSource = "# 😀\r\nfrom graphql_desk import gql\r\nclass Service:\r\n    def read(self):\r\n        # method query\r\n        query = gql('query Read { user { id name } }')\r\n";
    const classMethodExtraction = await pythonExtractionDocument("extract-class-method", classMethodSource);
    const classMethodClient = createRenameLanguageClient(vscode, classMethodExtraction.language, { isTrusted: () => true });
    clients.push(classMethodClient);
    await classMethodClient.start();
    await vscode.window.showTextDocument(classMethodExtraction.document);
    assert.equal(await requestExtract(classMethodClient.client, classMethodExtraction.document), true);
    assert.match(classMethodExtraction.document.getText(), /fragments=\[gql\(source="fragment UserFields on User/);
    assert.match(classMethodExtraction.document.getText(), /\r\n        # method query\r\n        query = gql\(.*fragments=\[gql\(source=/);
    await vscode.commands.executeCommand("undo");
    assert.equal(classMethodExtraction.document.getText(), classMethodSource);
    observed.extractClassMethodRoundtripUndo = true;
    await classMethodClient.stop();

    observed.step = "extract-local-class-method-roundtrip-undo";
    const localClassMethodSource = "# 😀\r\nfrom graphql_desk import gql\r\ndef build_service():\r\n    class LocalService:\r\n        async def read(self):\r\n            # local class method query\r\n            query = gql('query Read { user { id name } }')\r\n";
    const localClassMethodExtraction = await pythonExtractionDocument("extract-local-class-method", localClassMethodSource);
    const localClassMethodClient = createRenameLanguageClient(vscode, localClassMethodExtraction.language, { isTrusted: () => true });
    clients.push(localClassMethodClient);
    await localClassMethodClient.start();
    await vscode.window.showTextDocument(localClassMethodExtraction.document);
    assert.equal(await requestExtract(localClassMethodClient.client, localClassMethodExtraction.document), true);
    assert.match(localClassMethodExtraction.document.getText(), /fragments=\[gql\(source="fragment UserFields on User/);
    assert.match(localClassMethodExtraction.document.getText(), /\r\n            # local class method query\r\n            query = gql\(.*fragments=\[gql\(source=/);
    await vscode.commands.executeCommand("undo");
    assert.equal(localClassMethodExtraction.document.getText(), localClassMethodSource);
    observed.extractLocalClassMethodRoundtripUndo = true;
    await localClassMethodClient.stop();

    observed.step = "extract-module-qualified-roundtrip-undo";
    const qualifiedSource = "# 😀\r\nimport graphql_desk as desk\r\nquery = desk.gql('query Read { user { id name } }')\r\n";
    const qualifiedExtraction = await pythonExtractionDocument("extract-module-qualified", qualifiedSource);
    const qualifiedClient = createRenameLanguageClient(vscode, qualifiedExtraction.language, { isTrusted: () => true });
    clients.push(qualifiedClient);
    await qualifiedClient.start();
    await vscode.window.showTextDocument(qualifiedExtraction.document);
    assert.equal(await requestExtract(qualifiedClient.client, qualifiedExtraction.document), true);
    assert.match(qualifiedExtraction.document.getText(), /user_fields = desk\.gql\(source="fragment UserFields on User/);
    assert.match(qualifiedExtraction.document.getText(), /\.\.\.UserFields/);
    const transformedSource = qualifiedExtraction.document.getText();
    const reparsed = bundle(transformedSource, {
      uri: qualifiedExtraction.document.uri.toString(),
      version: qualifiedExtraction.document.version,
    });
    assert.equal(analysisResponse(reparsed).calls.length, 2);
    assert.ok(analysisResponse(reparsed).calls.every(item => item.index));
    assert.deepEqual(analysisResponse(reparsed).diagnostics, []);
    await vscode.commands.executeCommand("undo");
    assert.equal(qualifiedExtraction.document.getText(), qualifiedSource);
    observed.extractQualifiedRoundtripUndo = true;
    await qualifiedClient.stop();

    observed.step = "extract-stale";
    const staleExtract = await pythonExtractionDocument("extract-stale");
    let rejectedExtraction = false;
    const staleExtractClient = createRenameLanguageClient(vscode, staleExtract.language, {
      isTrusted: () => true,
      middleware: { workspace: { async handleApplyEdit(params, next) {
        const external = new vscode.WorkspaceEdit();
        const start = staleExtract.document.getText().indexOf("name");
        external.replace(staleExtract.document.uri,
          new Range(staleExtract.document.positionAt(start), staleExtract.document.positionAt(start + 4)), "id");
        assert.ok(await vscode.workspace.applyEdit(external));
        const result = await next(params, CancellationToken.None);
        rejectedExtraction = !!result && "applied" in result && result.applied === false;
        return result;
      } } },
    });
    clients.push(staleExtractClient);
    await staleExtractClient.start();
    assert.equal(await requestExtract(staleExtractClient.client, staleExtract.document), false);
    assert.equal(rejectedExtraction, true);
    assert.equal(staleExtract.document.getText(), staleExtract.source.replace("id name", "id id"));
    observed.extractStaleRejected = true;
    await staleExtractClient.stop();

    observed.step = "extract-cancellation";
    const cancelledExtract = await pythonExtractionDocument("extract-cancel");
    let capturedExtract!: () => void, releaseExtract!: () => void;
    const capturedExtractPromise = new Promise<void>(resolve => { capturedExtract = resolve; });
    const extractGate = new Promise<void>(resolve => { releaseExtract = resolve; });
    const cancelledExtractClient = createRenameLanguageClient(vscode, cancelledExtract.language, {
      isTrusted: () => true, beforeReturn: async () => { capturedExtract(); await extractGate; },
    });
    clients.push(cancelledExtractClient);
    await cancelledExtractClient.start();
    const extractToken = new CancellationTokenSource();
    const pendingExtract = requestExtract(cancelledExtractClient.client, cancelledExtract.document, extractToken.token);
    await capturedExtractPromise;
    extractToken.cancel();
    releaseExtract();
    await pendingExtract.catch(() => false);
    assert.equal(cancelledExtract.document.getText(), cancelledExtract.source);
    observed.extractCancellation = true;
    await cancelledExtractClient.stop();

    assert.ok(clients.every(item => !item.client.needsStop()));
    observed.step = "shutdown";
    observed.shutdown = true;
    observed.outcome = "fragment-rename-lsp-observed";
    await fs.writeFile(resultPath, JSON.stringify(observed), "utf8");
    console.log(`Fragment rename LSP evidence: ${resultPath}`);
  } catch (error) {
    observed.error = error instanceof Error ? error.stack ?? String(error) : String(error);
    console.error(`Fragment rename test failed at ${observed.step}: ${observed.error}`);
    throw error;
  } finally {
    for (const item of clients) if (item.client.needsStop()) await item.stop();
    await fs.writeFile(resultPath, JSON.stringify(observed), "utf8").catch(() => {});
  }
}

export = { run };
