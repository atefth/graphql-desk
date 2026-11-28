import assert = require("node:assert/strict");
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs = require("node:fs");
import { createRequire } from "node:module";
import path = require("node:path");

type Document = { loc?: { start: number; end: number }; definitions: readonly unknown[] };
type PersistedDocument = Document & { documentId: string };
type Graphql = {
  (source: string, fragments?: readonly Document[]): Document;
  persisted(id: string, document?: Document): PersistedDocument;
  scalar(name: string, value: unknown): unknown;
};
type Sdk = {
  parse(source: string): Document;
  graphql: Graphql;
  initGraphQLTada(): Graphql;
  readFragment(fragment: Document, value: unknown): unknown;
  maskFragments(fragments: readonly Document[], value: unknown): unknown;
};
type Testing = Pick<Sdk, "maskFragments"> & {
  readResult(document: Document, value: unknown, fragments: readonly Document[]): unknown;
  unsafe_readResult(document: Document, value: unknown): unknown;
};
type RuntimeInput = { source: string; base: string; card: string; persistedId: string; payload: unknown };

const repository = fs.realpathSync(path.join(__dirname, ".."));
const fixture = path.join(repository, "tests", "fixtures", "upstream_runtime");
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const pins = [
  {
    name: "gql.tada",
    version: "1.11.4",
    archive: "gql.tada-1.11.4.tgz",
    sha256: "daf61fcf419905a9057c7f2d7e308673682c163b962aa642fd73f2c007919583",
    members: ["package/package.json", "package/dist/gql-tada.js", "package/dist/gql-tada-testing.js"],
  },
  {
    name: "@0no-co/graphql.web",
    version: "1.3.4",
    archive: "0no-co-graphql.web-1.3.4.tgz",
    sha256: "36d35942baceb6842fac14295c18af66dba397c5bde0d446384d74bcc5bd0748",
    members: ["package/package.json", "package/dist/graphql.web.js"],
  },
];

function measure(reference: NodeJS.Require, input: RuntimeInput) {
  const sdk = reference("gql.tada") as Sdk;
  const testing = reference("gql.tada/testing") as Testing;
  const { print } = reference("@0no-co/graphql.web") as { print(document: Document): string };
  const parsed = sdk.parse(input.source);
  const base = sdk.graphql(input.base);
  const card = sdk.graphql(input.card, [base]);
  const fragments = [card, base, card];
  const document = sdk.graphql(input.source, fragments);
  const printed = print(document);
  const bound = sdk.initGraphQLTada();
  const retained = sdk.graphql.persisted(input.persistedId, document);
  const omitted = sdk.graphql.persisted(input.persistedId);
  const value = input.payload;
  const sequence = [value, null];
  return {
    published: {
      sourceCommit: "cfe64f433bd29ff6f79e462596389b81c6e01aec",
      packages: pins.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
      rootExports: Object.keys(sdk).sort(),
      testingExports: Object.keys(testing).sort(),
      omittedDefinitions: omitted.definitions,
    },
    shared: {
      parsedBase: print(sdk.parse(input.base)),
      parsedOperation: print(parsed),
      location: parsed.loc ? [parsed.loc.start, parsed.loc.end] : null,
      composedOperation: printed,
      boundAstMatches: print(bound(input.source, fragments)) === printed,
      retained: { id: retained.documentId, astMatches: print(retained) === printed },
      omittedId: omitted.documentId,
      identity: {
        readFragment: sdk.readFragment(card, value) === value,
        readFragmentList: sdk.readFragment(card, sequence) === sequence,
        maskFragments: sdk.maskFragments([card], sequence) === sequence,
        testingMaskFragments: testing.maskFragments([card], sequence) === sequence,
        readResult: testing.readResult(document, value, [card]) === value,
        unsafeReadResult: testing.unsafe_readResult(document, value) === value,
        scalar: bound.scalar("Custom", value) === value,
        nullableScalar: bound.scalar("Custom", null) === null,
      },
    },
  };
}

const [archiveDirectory, option, ...extra] = process.argv.slice(2);
assert.ok(archiveDirectory && !extra.length && (option === undefined || option === "--print"),
  "Usage: node scripts/replay_upstream_runtime.cjs <archive-directory> [--print]");
const archives = fs.realpathSync(path.resolve(archiveDirectory));
assert.ok(archives.startsWith(repository + path.sep), "Store the reference archives inside the repository");
const parent = path.join(repository, ".tmp");
fs.mkdirSync(parent, { recursive: true });
assert.equal(fs.realpathSync(parent), parent, "Reference temp root must be a physical repository directory");
const task = fs.mkdtempSync(path.join(parent, "upstream-runtime-"));
const ownedTask = fs.lstatSync(task, { bigint: true });
try {
  for (const { name, version, archive, sha256, members } of pins) {
    const file = path.join(archives, archive);
    assert.equal(fs.realpathSync(file), file, "Use a regular reference archive path");
    const bytes = fs.readFileSync(file);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, archive);
    const packageRoot = path.join(task, "node_modules", ...name.split("/"));
    fs.mkdirSync(packageRoot, { recursive: true });
    // The digest identifies the published tarball. Extract only runtime inputs.
    execFileSync("tar", ["-xzf", "-", "-C", packageRoot, "--strip-components", "1", ...members], { input: bytes });
    const manifest = readJson(path.join(packageRoot, "package.json")) as { name: string; version: string };
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
  }
  const reference = createRequire(path.join(task, "package.json"));
  const observed = measure(reference, readJson(path.join(fixture, "input.json")) as RuntimeInput);
  if (option === "--print") process.stdout.write(JSON.stringify(observed, null, 2) + "\n");
  else {
    assert.deepEqual(observed, readJson(path.join(fixture, "reference.json")));
    process.stdout.write("Verified the pinned upstream runtime observations.\n");
  }
} finally {
  assert.equal(fs.realpathSync(task), task);
  assert.equal(path.dirname(task), parent);
  const currentTask = fs.lstatSync(task, { bigint: true });
  assert.equal(currentTask.dev, ownedTask.dev);
  assert.equal(currentTask.ino, ownedTask.ino);
  fs.rmSync(task, { recursive: true });
}
