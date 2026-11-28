import fs = require("node:fs");
import path = require("node:path");
import { pathToFileURL } from "node:url";
import generations = require("../src/analysisGenerations");

const { createAnalysisGenerations } = generations;

const [workspace, root, marker] = process.argv.slice(2);
if (![workspace, root, marker].every(value => typeof value === "string" && path.isAbsolute(value))) {
  throw new Error("Expected absolute workspace, managed root, and marker paths");
}

const originalLink = fs.linkSync;
Object.assign(fs, { linkSync(temporary: fs.PathLike, target: fs.PathLike) {
  const result = originalLink(temporary, target);
  if (typeof target === "string" && target.startsWith(`${path.join(root, "generations")}${path.sep}`) &&
      target.endsWith(`${path.sep}default.pyi`)) {
    fs.writeFileSync(marker, JSON.stringify({ directory: path.dirname(path.dirname(target)), file: target }));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  return result;
} });

const vscode = {
  Uri: { file: (file: string) => ({ scheme: "file", fsPath: file, toString: () => pathToFileURL(file).href }) },
  workspace: {
    isTrusted: true,
    textDocuments: [],
    getWorkspaceFolder: () => ({ uri: { fsPath: workspace } }),
  },
} as unknown as Parameters<typeof createAnalysisGenerations>[0];
const publisher = createAnalysisGenerations(vscode, workspace, root);
const unexpected = () => { throw new Error("The process must stop before the staged generation is committed"); };
const managed: Parameters<typeof publisher.publish>[3] = {
  ownsSetting: true, selectedSetting: ".graphql-desk/typings",
  ownsGeneration: () => false, ownsStaging: () => false, recordStaging: () => true,
  recordGeneration: unexpected, forgetGeneration: unexpected, forgetStaging: unexpected, selectGeneration: unexpected,
};
publisher.publish([[
  "graphql_desk_generated",
  [{ relative_path: "graphql_desk_generated/default.pyi", text: "selected: int\n" }],
]], "interrupted-publication", () => true, managed, "a".repeat(64), "b".repeat(64), []).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
