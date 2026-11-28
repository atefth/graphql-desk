"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const vscode = require("vscode");
const fixture = require("./expectations.json");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const canonical = file => {
  const value = fs.realpathSync.native(file);
  return process.platform === "win32" ? value.toLowerCase() : value;
};
const within = (root, file) => {
  const relative = path.relative(canonical(root), canonical(file));
  return relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
};
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
function inventory(root) {
  const result = {};
  function visit(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file, { bigint: true });
      assert.equal(stat.isSymbolicLink(), false);
      result[path.relative(root, file)] = stat.isDirectory() ? "directory" : [
        createHash("sha256").update(fs.readFileSync(file)).digest("hex"), String(stat.ino), String(stat.mtimeNs),
      ];
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return result;
}
async function until(check, label) {
  const deadline = performance.now() + 30000;
  do {
    const result = await check();
    if (result) return result;
    await delay(140);
  } while (performance.now() < deadline);
  throw new Error("Did not observe " + label);
}

exports.run = async () => {
  const result = { vscode: vscode.version, extensions: {} };
  const workspace = fixture.workspace;
  const configFile = path.join(workspace, "pyrightconfig.json");
  const settingsFile = path.join(workspace, ".vscode/settings.json");
  const sourceFile = path.join(workspace, "main.py");
  const effectiveRoute = () => json(configFile).stubPath;
  const tools = { ...fixture.pylanceTools, [fixture.productId]: { version: fixture.productVersion, directory: fixture.product } };
  let watcher;
  let failure;
  const verifyVersions = () => {
    for (const [id, expected] of Object.entries(tools)) {
      const extension = vscode.extensions.getExtension(id);
      assert.ok(extension, id);
      assert.equal(extension.packageJSON.version, expected.version);
      assert.equal(canonical(extension.extensionPath), canonical(expected.directory));
      assert.equal(json(path.join(expected.directory, "package.json")).version, expected.version);
      result.extensions[id] = expected.version;
    }
  };
  try {
    assert.equal(vscode.version, fixture.vscode);
    assert.equal(vscode.workspace.isTrusted, true);
    assert.equal(vscode.workspace.workspaceFolders.length, 1);
    assert.equal(canonical(vscode.workspace.workspaceFolders[0].uri.fsPath), canonical(workspace));
    const pristine = inventory(workspace);
    const originalConfig = json(configFile);
    const originalSettings = json(settingsFile);
    verifyVersions();
    const product = vscode.extensions.getExtension(fixture.productId);
    assert.equal(product.isActive, false, "Observe the CLI-installed product before ordinary Python activation");
    for (const id of ["ms-python.python", "ms-python.vscode-pylance"]) await vscode.extensions.getExtension(id).activate();
    const uri = vscode.Uri.file(sourceFile);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
    await until(() => product.isActive, "ordinary Python activation of the installed product");
    const text = document.getText();
    const version = document.version;
    const badLine = document.positionAt(text.indexOf("wrong =")).line;
    const hover = async () => (await vscode.commands.executeCommand("vscode.executeHoverProvider", uri,
      document.positionAt(text.indexOf("selected ="))) ?? []).flatMap(item => item.contents)
      .map(item => typeof item === "string" ? item : item.value).join("\n");
    const errors = () => vscode.languages.getDiagnostics(uri).filter(item => item.severity === vscode.DiagnosticSeverity.Error)
      .map(item => ({ line: item.range.start.line, source: item.source, code: item.code?.value ?? item.code, message: item.message }));
    const configured = () => vscode.workspace.getConfiguration("python", uri).get("analysis.stubPath");
    result.precision = await until(async () => {
      const route = effectiveRoute();
      if (typeof route !== "string" || !/^\.graphql-desk\/live-typings\/generations\/g-/.test(route) || configured() !== route) return false;
      const root = path.resolve(workspace, route);
      if (!fs.existsSync(root) || !within(workspace, root) || !fs.existsSync(path.join(root, "complete.json"))) return false;
      const selected = await hover();
      const diagnostics = errors();
      result.lastTyping = { selected, diagnostics, route };
      if (!/\bselected:\s*(?:String|str)\b(?!\s*\|)/.test(selected) || diagnostics.length !== 1 ||
          !diagnostics.every(item => item.line === badLine && item.source === "Pylance" && item.code === "reportArgumentType" && /int/.test(item.message))) return false;
      const definitions = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", uri,
        document.positionAt(text.indexOf("graphql('query")));
      const definition = (definitions ?? []).map(item => (item.targetUri || item.uri)?.fsPath)
        .find(file => file && fs.existsSync(file) && within(root, file));
      if (!definition) return false;
      return { selected, diagnostics, route, definition: path.relative(workspace, definition) };
    }, "precise installed Pylance result, rejected variable and selected-generation definition");
    assert.equal(product.isActive, true);
    assert.equal(document.getText(), text);
    assert.equal(document.version, version);
    assert.equal(document.isDirty, false);
    await delay(450);
    const beforeDoctor = inventory(workspace);
    const events = [];
    // This interval proves filesystem non-mutation, not a Pylance restart/process claim.
    watcher = fs.watch(workspace, { recursive: true }, (event, file) => events.push([event, file]));
    result.doctor = await vscode.commands.executeCommand("graphqlDesk.doctor");
    assert.equal(result.doctor.exitCode, 0, JSON.stringify(result.doctor));
    assert.equal(canonical(result.doctor.runtime.executable), canonical(fixture.python));
    for (const name of ["generated-ownership", "live-bridge", "active-checker"]) {
      assert.ok(result.doctor.checks.some(item => item.name === name && item.status === "ready"));
    }
    await delay(300);
    watcher.close(); watcher = null;
    assert.deepEqual(inventory(workspace), beforeDoctor, "Doctor changed workspace contents or identities");
    assert.deepEqual(events, [], "Doctor caused a workspace write");
    // A differently cased Windows require can load a second, inactive module.
    const entry = canonical(path.join(fixture.product, "src/extension.js"));
    const loaded = Object.values(require.cache).filter(mod =>
      path.basename(mod.filename) === "extension.js" && canonical(mod.filename) === entry);
    assert.equal(loaded.length, 1, "Expected one active installed GraphQL Desk entry point");
    await loaded[0].exports.deactivate();
    assert.deepEqual(json(configFile), originalConfig);
    assert.deepEqual(json(settingsFile), originalSettings);
    assert.equal(configured(), originalSettings["python.analysis.stubPath"]);
    const after = inventory(workspace);
    for (const [name, value] of Object.entries(pristine)) {
      if (["pyrightconfig.json", path.join(".vscode", "settings.json")].includes(name)) continue;
      assert.deepEqual(after[name], value, "Deactivation changed original " + name);
    }
    const retained = Object.keys(after).filter(name => !(name in pristine));
    const managed = path.join(".graphql-desk", "live-typings");
    const generations = path.join(managed, "generations");
    const allowed = new Set([".graphql-desk", managed, generations, path.join(managed, "project-config-owner.json")]);
    const { generationFiles } = require(path.join(fixture.product, "src/analysisGenerations.js"));
    let verifiedGenerations = 0;
    if (fs.existsSync(path.join(workspace, generations))) {
      for (const name of fs.readdirSync(path.join(workspace, generations))) {
        assert.match(name, /^g-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
        const relative = path.join(generations, name);
        const proof = generationFiles(vscode, workspace, path.join(workspace, relative));
        allowed.add(relative);
        allowed.add(path.join(relative, "complete.json"));
        for (const file of proof.files.keys()) allowed.add(path.join(relative, ...file.split("/")));
        for (const directory of proof.directories.keys()) allowed.add(path.join(relative, ...directory.split("/")));
        verifiedGenerations += 1;
      }
    }
    assert.deepEqual(retained.filter(name => !allowed.has(name)), [], "Retained foreign paths after deactivation");
    result.restoration = { originalSourceAndNeighborIdentities: true, projectConfig: true,
      workspaceSettings: true, retainedOwnedPaths: retained.length, verifiedGenerations, foreignPaths: 0 };
    verifyVersions();
    result.passed = true;
  } catch (error) {
    failure = error;
    result.error = String(error.stack ?? error);
  } finally {
    watcher?.close();
    fs.writeFileSync(path.join(fixture.task, "host-evidence.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  }
  if (failure) throw failure;
};
