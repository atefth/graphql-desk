import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
import languageFeatures = require("../src/languageFeatures");
import { bundle, document, options } from "./featureFixtures.cjs";

const { createLanguageFeatures } = languageFeatures;

type Fix = { code: number; token: string; edits: { title: string; replacement: string }[] };
type Reference = {
  completions: { query: string; entries: string[] }[];
  sourceCommit: string; schema: string; queries: string[]; quickFixes: Fix[];
  fragments: { name: string; schema: string; modules: string[][]; targets: number[][] };
};
const fixture: Reference = JSON.parse(fs.readFileSync(
  path.join(__dirname, "../../tests/fixtures/upstream_editor/reference.json"), "utf8"));
const header = "from graphql_desk import gql\n";

function features(value: ReturnType<typeof bundle>) {
  return createLanguageFeatures(options(value) as Parameters<typeof createLanguageFeatures>[0]);
}

test("pinned GraphQLSP field, argument and spread completions replace exactly the Python token", async () => {
  for (const { query, entries } of fixture.completions) {
    const marked = header + 'q = gql("' + query + '")\n';
    const offset = marked.indexOf("|");
    const text = marked.replace("|", "");
    const start = offset - text.slice(0, offset).match(/\w*$/)![0].length;
    const end = offset + text.slice(offset).match(/^\w*/)![0].length;
    const value = bundle(text, { schema: fixture.schema });
    const suggestions = await features(value).complete(document(value), offset);
    for (const item of suggestions) assert.deepEqual(item.range, { start, end }, query);
    // Upstream sometimes offers both Card and ...Card after an existing ellipsis.
    // Python inserts a single name there, and keeps any existing argument colon.
    const expected = entries.map(entry => {
      if (text.slice(0, start).endsWith("...")) return entry.replace(/^\.\.\./, "");
      if (text[end] === ":") return entry.replace(/: $/, "");
      return entry;
    });
    assert.deepEqual(suggestions.map(item => item.insertText), [...new Set(expected)], query);
  }
});

test("pinned GraphQLSP validation and deprecation fixes preserve the target token", async () => {
  assert.equal(fixture.sourceCommit, "5f277f3fd444af4e7175c3e9afefd73cad465b5d");
  const actual: Fix[] = [];
  for (const query of fixture.queries) {
    const source = header + "q = gql(" + JSON.stringify(query) + ")\n";
    const value = bundle(source, { schema: fixture.schema });
    const service = features(value), snapshot = document(value);
    const diagnostics = await service.diagnostics(snapshot);
    for (const diagnostic of diagnostics) {
      assert.ok(diagnostic.code === "graphql.validation" || diagnostic.code === "graphql.deprecation");
      const { start, end } = diagnostic.range;
      const actions = await service.codeActions(snapshot, [diagnostic]);
      actual.push({
        code: diagnostic.code === "graphql.validation" ? 52001 : 52004,
        token: source.slice(start, end),
        edits: actions.map(({ title, replacement, range }) => {
          assert.deepEqual(range, diagnostic.range);
          return { title, replacement };
        }),
      });
    }
  }
  assert.deepEqual(actual, fixture.quickFixes);
});

test("pinned GraphQLSP references and rename keep same-named fragment sets separate", async () => {
  const { name, schema, modules, targets } = fixture.fragments;
  function declaration(module: string, [fragment, query]: string[]) {
    const source = header + "card = gql(" + JSON.stringify(fragment) + ")\n" +
      "q = gql(" + JSON.stringify(query) + ", (card,))\n";
    return { project: "p", module, uri: "file:///workspace/" + module + ".py", version: 3, source, is_package: false };
  }
  const owner = declaration("owner", modules[0]);
  const imported = header + "from owner import card\nq = gql(" + JSON.stringify(modules[1][0]) + ", (card,))\n";
  const other = declaration("other", modules[2]);
  const value = bundle(imported, { schema, modules: [owner, other] });
  const service = features(value);
  const tokens = [owner, value.request.modules[0], other].flatMap(({ source, uri, version }) =>
    [...source.matchAll(new RegExp(name, "g"))].map(({ index }) => ({
      snapshot: { uri, version, text: source }, range: { start: index, end: index + name.length },
    })));
  assert.equal(tokens.length, targets.length);
  type Location = { module: { uri: string; version: number }; range: { start: number; end: number } };
  function positions(items: Location[]) {
    return items.map(({ module, range }) => tokens.findIndex(token =>
      token.snapshot.uri === module.uri && token.snapshot.version === module.version &&
      token.range.start === range.start && token.range.end === range.end)).sort();
  }
  for (const [index, { snapshot, range }] of tokens.entries()) {
    const cursor = range.start + 2;
    const info = await service.prepareRename(snapshot, cursor);
    assert.equal(info?.placeholder, name);
    assert.deepEqual(info?.range, range);
    assert.deepEqual(positions(await service.references(snapshot, cursor, true)), targets[index]);
    const edits = await service.rename(snapshot, cursor, "RenamedFields");
    assert.ok(edits && edits.every(edit => edit.replacement === "RenamedFields"));
    assert.deepEqual(positions(edits), targets[index]);
  }
});
