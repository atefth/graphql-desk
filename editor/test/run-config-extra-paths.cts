import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import { runTests, runVSCodeCommand } from "@vscode/test-electron";

async function main() {
  const version = "1.141.0";
  const editor = await fs.realpath(path.resolve(__dirname, ".."));
  const cache = path.join(editor, ".cache");
  const cachePath = path.join(cache, "vscode-test");
  const temporaryRoot = path.join(cache, "issue-329-extra-paths");
  const python = process.env.GRAPHQL_DESK_PYTHON || path.resolve(editor, "..", ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  assert.ok(path.isAbsolute(python), "The host must use an absolute Python interpreter");
  for (const directory of [cache, cachePath, temporaryRoot]) {
    await fs.mkdir(directory, { recursive: true });
    assert.equal(await fs.realpath(directory), directory, "Host cache must stay inside the editor directory");
  }
  const temporary = await fs.mkdtemp(path.join(temporaryRoot, "host-"));
  const workspace = path.join(temporary, "workspace");
  const profile = path.join(temporary, "profile");
  const shared = path.join(temporary, "shared");
  const osTemp = path.join(temporary, "os-temp");
  const extensions = path.join(temporary, "extensions");
  const result = path.join(temporary, "result.json");
  const isolation = [`--user-data-dir=${profile}`, `--extensions-dir=${extensions}`, `--shared-data-dir=${shared}`];
  try {
    await fs.mkdir(workspace);
    await fs.mkdir(extensions);
    await fs.mkdir(shared);
    await fs.mkdir(osTemp);
    await fs.mkdir(path.join(workspace, "custom_stubs", "custom_pkg"), { recursive: true });
    const generated = path.join(workspace, ".graphql-desk", "generations", "g-1", "graphql_desk_generated");
    await fs.mkdir(generated, { recursive: true });
    await fs.writeFile(path.join(generated, "__init__.pyi"), "", { flag: "wx" });
    await fs.writeFile(path.join(generated, "default.pyi"), "from typing import TypedDict\nclass QueryResult(TypedDict):\n    value: str\n", { flag: "wx" });
    await fs.writeFile(path.join(workspace, "custom_stubs", "custom_pkg", "__init__.pyi"), "answer: int\n", { flag: "wx" });
    await fs.writeFile(path.join(workspace, "consumer.py"),
      "from custom_pkg import answer\nfrom graphql_desk_generated.default import QueryResult\nresult: QueryResult = {\"value\": \"ok\"}\nvalue = result[\"value\"]\nneeds_text: str = value\n");
    const projectConfig = `// Project configuration and execution environments take precedence over workspace Python settings.\n{\n  "stubPath": "custom_stubs",\n  "extraPaths": [".graphql-desk/generations/g-1"],\n  "executionEnvironments": [{ "root": ".", "extraPaths": [".graphql-desk/generations/g-1"] }],\n  "typeCheckingMode": "strict"\n}\n`;
    await fs.writeFile(path.join(workspace, "pyrightconfig.json"), projectConfig, { flag: "wx" });
    await fs.mkdir(path.join(workspace, ".vscode"));
    await fs.writeFile(path.join(workspace, ".vscode", "settings.json"), JSON.stringify({
      "python.defaultInterpreterPath": python,
      "python.analysis.stubPath": "workspace-shadow",
      "python.analysis.typeCheckingMode": "off",
    }, null, 2));
    // VS Code reads extension update controls from the application profile.
    const userSettings = path.join(profile, "User");
    await fs.mkdir(userSettings, { recursive: true });
    await fs.writeFile(path.join(userSettings, "settings.json"), JSON.stringify({
      "graphqlDesk.managedPyright": false,
      "extensions.autoUpdate": "off",
      "extensions.autoCheckUpdates": false,
      "telemetry.telemetryLevel": "off",
    }, null, 2), { flag: "wx" });
    Object.assign(process.env, { TEMP: osTemp, TMP: osTemp, TMPDIR: osTemp });
    for (const identifier of ["ms-python.python@2026.10.0", "ms-python.vscode-pylance@2026.4.1"]) {
      await runVSCodeCommand([...isolation, "--install-extension", identifier, "--force"], { version, cachePath });
    }
    const code = await runTests({
      version,
      cachePath,
      extensionDevelopmentPath: editor,
      extensionTestsPath: path.join(__dirname, "configExtraPaths.host.cjs"),
      extensionTestsEnv: { GRAPHQL_DESK_TEST_WORKSPACE: workspace, GRAPHQL_DESK_RESULT_PATH: result },
      launchArgs: [workspace, ...isolation, "--disable-updates", "--disable-telemetry", "--skip-welcome", "--skip-release-notes"],
    });
    assert.equal(code, 0);
    const parsed: unknown = JSON.parse(await fs.readFile(result, "utf8"));
    assert.ok(parsed && typeof parsed === "object");
    const evidence = parsed as Record<string, unknown>;
    assert.ok(typeof evidence.before === "string");
    assert.ok(typeof evidence.after === "string");
    assert.ok(typeof evidence.persistedGeneration === "string");
    assert.match(evidence.before, /value:\s*str\b/);
    assert.match(evidence.after, /value:\s*(?:str\s*\|\s*None|Optional\[str\])/i);
    assert.equal(evidence.configuredProjectStubPath, "custom_stubs");
    assert.equal(evidence.stableExtraPath, true);
    assert.equal(evidence.generatedDocumentClean, true);
    assert.match(evidence.persistedGeneration, /value: str \| None/);
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    assert.equal(await fs.realpath(temporary), temporary, "Host temporary directory moved");
    await fs.rm(temporary, { recursive: true, maxRetries: 8, retryDelay: 250 });
    await assert.rejects(fs.access(temporary), { code: "ENOENT" });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
