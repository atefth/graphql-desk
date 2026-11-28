import assert = require("node:assert/strict");
import Module = require("node:module");
import path = require("node:path");
import { test } from "node:test";
import type { Uri } from "vscode";
import type { DidCreateFilesFeature as CreateFiles } from "vscode-languageclient/$test/common/fileOperations";

type ModuleLoad = (this: typeof Module, request: string, parent: NodeModule | null, isMain: boolean) => unknown;
type FileUri = Pick<Uri, "fsPath" | "scheme">;
type CreateEvent = { files: { uri: FileUri }[] };
type FileOperationFixture = Pick<CreateFiles, "register"> & {
  filterSize(): number;
  filter(event: CreateEvent, uri: (item: CreateEvent["files"][number]) => FileUri): Promise<CreateEvent>;
};

const loader = Module as typeof Module & { _load: ModuleLoad };

test("patched minimatch validation preserves vscode-languageclient glob paths", async () => {
  const originalLoad = loader._load;
  const vscode = {
    workspace: {
      onDidCreateFiles() { return { dispose() {} }; },
      fs: { async stat() { return { type: 1 }; } },
    },
    Uri: { parse(value: string) { return { path: value, with({ path }: { path: string }) { return { fsPath: path }; } }; } },
    FileType: { File: 1, Directory: 2 },
  };
  loader._load = function(request, parent, isMain) {
    return request === "vscode" ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  try {
    require("../src/minimatchCompatibility");
    const clientDir = path.dirname(require.resolve("vscode-languageclient"));
    const { DidCreateFilesFeature }: typeof import("vscode-languageclient/$test/common/fileOperations") = require(path.join(clientDir, "fileOperations.js"));
    const { matchGlobPattern }: typeof import("vscode-languageclient/$test/common/utils/globPattern") = require(path.join(clientDir, "utils/globPattern.js"));
    const client = {
      code2ProtocolConverter: { asDidCreateFilesParams: (value: CreateEvent) => value },
      middleware: { workspace: {} },
    };
    const feature = new DidCreateFilesFeature(client as unknown as ConstructorParameters<typeof DidCreateFilesFeature>[0]) as unknown as FileOperationFixture;
    feature.register({ id: "valid", registerOptions: { filters: [{ pattern: { glob: "**/*.py" } }] } });
    assert.equal(feature.filterSize(), 1);
    const result = await feature.filter({ files: [{ uri: { fsPath: "/workspace/card.py", scheme: "file" } }] }, item => item.uri);
    assert.equal(result.files.length, 1);
    assert.throws(() => feature.register({ id: "comment", registerOptions: { filters: [{ pattern: { glob: "#ignored" } }] } }), /Invalid pattern/);
    assert.throws(() => feature.register({ id: "empty", registerOptions: { filters: [{ pattern: { glob: "" } }] } }), /Invalid pattern/);
    const resource = { fsPath: "/workspace/card.py" } as Uri;
    assert.equal(matchGlobPattern("**/*.py", resource), true);
    assert.equal(matchGlobPattern("#ignored", resource), false);
    assert.equal(matchGlobPattern("", resource), false);
  } finally {
    loader._load = originalLoad;
  }
});
