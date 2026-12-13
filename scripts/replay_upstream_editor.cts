import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import ts = require("../editor/node_modules/typescript");
import { buildSchema, stripIgnoredCharacters } from "../editor/node_modules/graphql";

const root = fs.realpathSync(path.join(__dirname, ".."));
const pin = "5f277f3fd444af4e7175c3e9afefd73cad465b5d";
const [directory, flag, ...rest] = process.argv.slice(2);
assert.ok(directory && (flag === undefined || flag === "--print") && !rest.length,
  "Usage: node scripts/replay_upstream_editor.cjs <archive-directory> [--print]");
const archives = fs.realpathSync(path.resolve(directory));
assert.ok(archives.startsWith(root + path.sep));

function unpack(file: string, digest: string, target: string) {
  const name = path.join(archives, file);
  assert.equal(fs.realpathSync(name), name);
  const bytes = fs.readFileSync(name);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, file);
  fs.mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", target, "--strip-components", "1"], { input: bytes });
}

function replay(task: string) {
  assert.equal(ts.version, "5.9.3");
  unpack("graphqlsp.tar.gz", "4eee76753ac4d59966a6db0c6becdc219507cec679dc36f14c55056f6d809c38", task);
  for (const [name, version, digest] of [
    ["@gql.tada/internal", "1.2.2", "f41055fae3513574d4438a64e4e99565253446c7226729a624ac76d5ae6a781b"],
    ["gql.tada", "1.11.4", "daf61fcf419905a9057c7f2d7e308673682c163b962aa642fd73f2c007919583"],
    ["@0no-co/graphql.web", "1.3.4", "36d35942baceb6842fac14295c18af66dba397c5bde0d446384d74bcc5bd0748"],
    ["@sindresorhus/fnv1a", "3.1.0", "11dd98608bd2295757327110fee4b5c393a9c38c9b0b5724c07abf8ef8fc7f45"],
    ["lru-cache", "11.5.1", "305fc63289b98a4a33ac2f1807ea7ddc25c366bb416dfa822832f879217b29e5"],
  ]) {
    const file = name.replace("@", "").replace("/", "-") + "-" + version + ".tgz";
    unpack(file, digest, path.join(task, "node_modules", name));
  }
  const src = path.join(task, "packages/graphqlsp/src");
  for (const file of ["ts/index.js", "ast/checks.ts", "ast/index.ts", "ast/resolve.ts",
    "ast/declaration.ts", "ast/templates.ts", "codeFixes.ts", "references.ts",
    "persisted.ts", "diagnostics.ts", "fieldUsage.ts", "checkImports.ts",
    "autoComplete.ts", "ast/cursor.ts", "ast/token.ts",
    "graphql/getFragmentSpreadSuggestions.ts", "graphql/getSchema.ts"]) {
    const js = ts.transpileModule(fs.readFileSync(path.join(src, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(src, file.replace(/\.ts$/, ".js")), js.outputText);
  }
  require(path.join(src, "ts")).init({ typescript: ts });
  const fixtures = path.join(task, "test/e2e");
  function project(folder: string, names: string[]) {
    const dir = path.join(fixtures, "fixture-project-" + folder);
    // Upstream opens the fixture text at the project root so relative imports resolve there.
    const files = names.map(name => {
      const file = path.join(dir, name + ".ts");
      fs.copyFileSync(path.join(dir, "fixtures", name + ".ts"), file);
      return file;
    });
    const config = JSON.parse(fs.readFileSync(path.join(dir, "tsconfig.json"), "utf8"));
    const { options, fileNames, errors } = ts.parseJsonConfigFileContent(config, ts.sys, dir);
    assert.deepEqual(errors, []);
    const program = ts.createProgram(fileNames, { ...options, types: [] });
    const info = { languageService: { getProgram: () => program }, config: config.compilerOptions.plugins[0] };
    const schema = fs.readFileSync(path.join(dir, "schema.graphql"), "utf8");
    return { files, info, schema };
  }
  const codes = project("code-fixes", ["did-you-mean", "deprecated"]);
  const schema = { current: { schema: buildSchema(codes.schema) }, multi: {}, version: 1, outputLocations: new Map() };
  const diagnostics = require(path.join(src, "diagnostics"));
  const fixes = require(path.join(src, "codeFixes"));
  function documents(file: string) {
    return [...fs.readFileSync(file, "utf8").matchAll(/graphql\(\x60([^\x60]+)\x60/g)]
      .map(match => stripIgnoredCharacters(match[1]));
  }
  const quickFixes = codes.files.flatMap(file => {
    const source = fs.readFileSync(file, "utf8");
    const items: ts.Diagnostic[] = diagnostics.getGraphQLDiagnostics(file, schema, codes.info);
    return items.map(item => {
      assert.ok(item.start !== undefined && item.length !== undefined);
      const start = item.start;
      const token = source.slice(start, start + item.length).trim();
      const actions: ts.CodeFixAction[] = fixes.getGraphQLCodeFixesAtPosition(
        file, start, start + token.length, [item.code], schema, codes.info);
      return {
        code: item.code, token,
        edits: actions.map(action => {
          assert.equal(action.changes.length, 1);
          const change = action.changes[0];
          assert.equal(path.normalize(change.fileName), file);
          assert.equal(change.textChanges.length, 1);
          const edit = change.textChanges[0];
          assert.deepEqual(edit.span, { start, length: token.length });
          return { title: action.description, replacement: edit.newText };
        }),
      };
    });
  });
  const refs = project("tada", ["references-fragment", "references-usage", "references-other-fragment"]);
  const plugin = require(path.join(src, "references"));
  const name = "referencedFields";
  const locations = [
    [0, "fragment "], [0, "..."], [1, "..."], [2, "fragment "], [2, "..."],
  ] as const;
  const tokens = locations.map(([index, prefix]) => {
    const file = refs.files[index];
    const start = fs.readFileSync(file, "utf8").indexOf(prefix + name);
    assert.ok(start >= 0);
    return { file, start: start + prefix.length };
  });
  function positions(items: readonly ts.DocumentSpan[]) {
    return items.map(({ fileName, textSpan }) => {
      assert.equal(textSpan.length, name.length);
      const index = tokens.findIndex(token =>
        token.file === path.normalize(fileName) && token.start === textSpan.start);
      assert.notEqual(index, -1);
      return index;
    }).sort();
  }
  const targets = tokens.map(({ file, start }) => {
    const args = [file, start + 2, refs.info];
    const info: ts.RenameInfoSuccess = plugin.getGraphQLFragmentRenameInfo(...args);
    assert.equal(info.canRename, true);
    assert.equal(info.displayName, name);
    assert.deepEqual(info.triggerSpan, { start, length: name.length });
    const found = positions(plugin.getGraphQLFragmentReferenceEntries(...args));
    assert.deepEqual(positions(plugin.getGraphQLFragmentRenameLocations(...args)), found);
    return found;
  });
  // Exercise the plugin entry point so cursor normalization is part of the comparison.
  const prompts = [
    "{ pokemons { id n|am } }",
    "{ pokemons { id |nam } }",
    "{ pokemons(l|im: 1) { id } }",
    "{ pokemons(l|im) { id } }",
    "{ pokemons(limit: 1 l|im: 2) { id } }",
    "{ pokemons(limit: 1 l|im) { id } }",
    "{ pokemons { ...C|a } } fragment Card on Pokemon { id }",
    "{ pokemons { ...Card ...C|a } } fragment Card on Pokemon { id } fragment Cost on Pokemon { power }",
    "{ pokemons { |nam } } fragment Card on Pokemon { id }",
    "{ pokemons { ...Card |nam } } fragment Card on Pokemon { id } fragment Cost on Pokemon { power }"
  ];
  let source = "import { graphql } from './graphql';\n";
  const positionsInFile = prompts.map(query => {
    source += "graphql(`";
    const position = source.length + query.indexOf("|");
    source += query.replace("|", "") + "`);\n";
    return position;
  });
  fs.writeFileSync(path.join(fixtures, "fixture-project-code-fixes/fixtures/completions.ts"), source);
  const completionProject = project("code-fixes", ["completions"]);
  const complete = require(path.join(src, "autoComplete")).getGraphQLCompletions;
  const completions = prompts.map((query, i) => {
    const items: ts.CompletionInfo | undefined = complete(
      completionProject.files[0], positionsInFile[i], schema, completionProject.info);
    assert.ok(items, query);
    return { query, entries: items.entries.map(item => item.insertText ?? item.name) };
  });
  return {
    sourceCommit: pin, completions,
    schema: stripIgnoredCharacters(codes.schema),
    queries: codes.files.flatMap(documents), quickFixes,
    fragments: { name, schema: stripIgnoredCharacters(refs.schema), modules: refs.files.map(documents), targets },
  };
}

const editor = path.join(root, "editor");
assert.equal(fs.realpathSync(editor), editor);
const parent = path.join(editor, ".tmp");
fs.mkdirSync(parent, { recursive: true });
assert.equal(fs.realpathSync(parent), parent);
const task = fs.mkdtempSync(path.join(parent, "upstream-editor-"));
const owned = fs.lstatSync(task, { bigint: true });
try {
  const result = replay(task);
  if (flag === "--print") process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    const file = path.join(root, "tests/fixtures/upstream_editor/reference.json");
    assert.deepEqual(result, JSON.parse(fs.readFileSync(file, "utf8")));
    console.log("Verified pinned GraphQLSP source observations.");
  }
} finally {
  assert.equal(fs.realpathSync(task), task);
  const current = fs.lstatSync(task, { bigint: true });
  assert.equal(current.dev, owned.dev);
  assert.equal(current.ino, owned.ino);
  fs.rmSync(task, { recursive: true });
}
