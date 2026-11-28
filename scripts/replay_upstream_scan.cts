import assert = require("node:assert/strict");
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs = require("node:fs");
import path = require("node:path");
import type { GraphQLSchema } from "../editor/node_modules/graphql";

type GraphQL = typeof import("../editor/node_modules/graphql");
type Compiler = typeof import("../editor/node_modules/typescript");
type SourceMap = { sources: string[]; sourcesContent: string[] };
type Document = { filePath: string; document: string; schemaName: null; line: number; col: number };
type ScanInput = { schema: string; files: Record<string, { imports?: string[]; documents?: { source: string }[] }> };
type ScanOptions = {
  documents: Document[];
  schemas: Map<null, GraphQLSchema>;
  imports: Map<string, string[]>;
  warnings: unknown[];
};
type ScanExports = {
  analyze(options: ScanOptions): { context: unknown; rules: unknown };
  renderJson(context: unknown, rules: unknown): string;
  renderGraph(context: unknown, rules: unknown): string;
};
type UpstreamModule = { exports: Record<string, unknown> };

const repository = path.resolve(__dirname, "..");
const fixture = path.join(repository, "tests", "fixtures", "upstream_scan");
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const cliPin = {
  version: "1.9.4",
  sha256: "b792297500a1ee66fd5b319d5120c791e424a5aa0b946a795763dcff485c2ce3",
};
const tsPin = {
  version: "5.9.3",
  sha256: "10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3",
};
const graphqlVersion = "16.12.0";

function archivedMember(file: string, digest: string, member: string) {
  const archive = fs.readFileSync(file);
  assert.equal(createHash("sha256").update(archive).digest("hex"), digest, file);
  return execFileSync("tar", ["-xzOf", "-", member], {
    input: archive, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
}

function loadScan(cliArchive: string, tsArchive: string, graphql: GraphQL): ScanExports {
  const map = JSON.parse(archivedMember(cliArchive, cliPin.sha256, "package/dist/chunks/index-chunk.js.map")) as SourceMap;
  const prefix = "../../src/commands/scan/";
  const sources = new Map<string, string>(map.sources.flatMap((name, index) => name.startsWith(prefix)
    ? [[name.slice(prefix.length), map.sourcesContent[index]]]
    : []));
  const compiler = archivedMember(tsArchive, tsPin.sha256, "package/lib/typescript.js");
  const tsModule: { exports: unknown } = { exports: {} };
  new Function("require", "module", "exports", "__filename", "__dirname", compiler)(
    require, tsModule, tsModule.exports, "typescript.js", repository,
  );
  const ts = tsModule.exports as Compiler;
  assert.equal(ts.version, tsPin.version);
  const loaded = new Map<string, UpstreamModule>();

  function read(name: string): UpstreamModule["exports"] {
    const cached = loaded.get(name);
    if (cached) return cached.exports;
    const file = [name + ".ts", name + "/index.ts"].find(candidate => sources.has(candidate));
    assert.ok(file, name);
    const module = { exports: {} };
    loaded.set(name, module);
    const { outputText } = ts.transpileModule(sources.get(file)!, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    });
    const scopedRequire = (specifier: string): unknown => {
      if (specifier === "graphql") return graphql;
      if (specifier.startsWith(".")) return read(path.posix.join(path.posix.dirname(file), specifier));
      assert.ok(specifier.startsWith("node:"), specifier);
      return require(specifier);
    };
    new Function("require", "module", "exports", outputText)(scopedRequire, module, module.exports);
    return module.exports;
  }

  return { ...read("analyze"), ...read("output/json"), ...read("output/graph") } as ScanExports;
}

const [cliArgument, tsArgument, option, ...extra] = process.argv.slice(2);
assert.ok(cliArgument && tsArgument && !extra.length && (option === undefined || option === "--print"),
  "Usage: node scripts/replay_upstream_scan.cjs <cli-utils-archive> <typescript-archive> [--print]");
const cliArchive = path.resolve(cliArgument);
const tsArchive = path.resolve(tsArgument);
const graphql = require(path.join(repository, "editor", "node_modules", "graphql")) as GraphQL;
assert.equal(graphql.version, graphqlVersion);
process.chdir(repository);

const input = readJson(path.join(fixture, "input.json")) as ScanInput;
const documents: Document[] = [];
const imports = new Map<string, string[]>();
for (const [file, { imports: dependencies = [], documents: items = [] }] of Object.entries(input.files)) {
  const filename = path.resolve(file);
  imports.set(filename, dependencies.map(dependency => path.resolve(dependency)));
  for (const [index, { source }] of items.entries()) {
    documents.push({ filePath: filename, document: source, schemaName: null, line: index + 1, col: 1 });
  }
}
const { analyze, renderJson, renderGraph } = loadScan(cliArchive, tsArchive, graphql);
const schemas = new Map([[null, graphql.buildSchema(input.schema)]]);
const { context, rules } = analyze({ documents, schemas, imports, warnings: [] });
const observation = {
  sourceCommit: "cfe64f433bd29ff6f79e462596389b81c6e01aec",
  cliUtils: cliPin,
  typescript: tsPin,
  graphqlVersion,
  report: JSON.parse(renderJson(context, rules)),
  graph: JSON.parse(renderGraph(context, rules)),
};

const prefix = repository + path.sep;
const safe = JSON.stringify(observation, (_key, value) => typeof value === "string" &&
  (value.includes(prefix) || value.endsWith(".py"))
  ? value.replaceAll(prefix, "").split(path.sep).join("/")
  : value, 2) + "\n";
if (option === "--print") process.stdout.write(safe);
else {
  assert.deepEqual(JSON.parse(safe), readJson(path.join(fixture, "reference.json")));
  process.stdout.write("Verified the pinned upstream scan observations.\n");
}
