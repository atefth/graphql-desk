import assert = require("node:assert/strict");
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs = require("node:fs");
import path = require("node:path");
import { stripVTControlCharacters } from "node:util";

type SchemaInput = {
  configured: string;
  schema: string;
  invalid: string;
  introspection: unknown;
  cases: { name: string; args: string[]; github?: boolean }[];
};

type ArchiveManifest = { name: string; version: string; bin?: Record<string, string> };
type PersistedInput = {
  schema: string; base: string; card: string; cost: string; composed: string; inline: string;
  cases: { name: string; args: string[]; entries: [string | null, string][] }[];
};

const repository = fs.realpathSync(path.join(__dirname, ".."));
const fixture = path.join(repository, "tests", "fixtures", "upstream_schema_cli");
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const pins = [
  ["gql.tada", "1.11.4", "gql.tada-1.11.4.tgz", "daf61fcf419905a9057c7f2d7e308673682c163b962aa642fd73f2c007919583"],
  ["@gql.tada/cli-utils", "1.9.4", "gql.tada-cli-utils-1.9.4.tgz", "b792297500a1ee66fd5b319d5120c791e424a5aa0b946a795763dcff485c2ce3"],
  ["@gql.tada/internal", "1.2.2", "gql.tada-internal-1.2.2.tgz", "f41055fae3513574d4438a64e4e99565253446c7226729a624ac76d5ae6a781b"],
  ["@0no-co/graphql.web", "1.3.4", "0no-co-graphql.web-1.3.4.tgz", "36d35942baceb6842fac14295c18af66dba397c5bde0d446384d74bcc5bd0748"],
  ["@0no-co/graphqlsp", "1.18.0", "0no-co-graphqlsp-1.18.0.tgz", "095d3463bc0bf666eb224939735a3a700ad566dae4d57e157ba884ad00ef6c45"],
  ["graphql", "16.12.0", "graphql-16.12.0.tgz", "773eaea8a59184a68b2017a5c651835f484f5a40f993adc6cbc885058cc69ad2"],
  ["typescript", "5.9.3", "typescript-5.9.3.tgz", "10e108c9cf7d5f2879053dff18515fb405abf2ccef63eaaf017d9c571687a1d3"],
] as const;

function install(archives: string, task: string) {
  for (const [name, version, archive, sha256] of pins) {
    const filename = path.join(archives, archive);
    assert.equal(fs.realpathSync(filename), filename, "Use regular reference archives");
    const bytes = fs.readFileSync(filename);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, archive);
    const target = path.join(task, "node_modules", ...name.split("/"));
    fs.mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", "-", "-C", target, "--strip-components", "1"], {
      input: bytes,
    });
    const manifest = readJson(path.join(target, "package.json")) as ArchiveManifest;
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
  }
}

function streamKind(output: string) {
  const text = stripVTControlCharacters(output).trim();
  if (!text) return "empty";
  if (text.includes("Schema was generated successfully")) return "status";
  assert.ok(text.includes("Failed to load schema."), "Unexpected schema CLI output");
  return "diagnostic";
}

function cliEnvironment(scratch: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch, NO_COLOR: "1", TERM: "dumb" };
  for (const variable of ["GITHUB_ACTIONS", "CI", "FORCE_COLOR", "NODE_OPTIONS", "NODE_PATH"]) delete env[variable];
  return env;
}

function measurePersisted(task: string, scratch: string, input: PersistedInput, entry: string) {
  return Object.fromEntries(input.cases.map(({ name, args, entries }) => {
    const project = path.join(task, name);
    assert.equal(path.dirname(project), task);
    fs.mkdirSync(project);
    const manifest = path.join(project, "manifest.json");
    const previous = '{"stale":"previous"}\n';
    fs.writeFileSync(manifest, previous);
    fs.writeFileSync(path.join(project, "schema.graphql"), input.schema);
    fs.writeFileSync(path.join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: {
      moduleResolution: "node", types: [], strict: true,
      plugins: [{ name: "gql.tada/ts-plugin", schema: "./schema.graphql" }],
    } }));
    fs.writeFileSync(path.join(project, "fields.ts"), [
      'import { graphql } from "gql.tada";',
      `const base = graphql(\`${input.base}\`);`,
      `export const card = graphql(\`${input.card}\`, [base]);`,
      `export const cost = graphql(\`${input.cost}\`, [base]);`,
    ].join("\n"));
    fs.writeFileSync(path.join(project, "operations.ts"), [
      'import { graphql } from "gql.tada";',
      'import { card, cost } from "./fields";',
      `const composed = graphql(\`${input.composed}\`, [card, cost]);`,
      `const inline = graphql(\`${input.inline}\`);`,
      'declare const dynamicId: string;',
      ...entries.map(([id, document]) => {
        const key = id === null ? "dynamicId" : JSON.stringify(id);
        return document === "inline"
          ? `graphql.persisted<typeof inline>(${key});`
          : `graphql.persisted(${key}, ${document});`;
      }),
    ].join("\n"));
    const result = spawnSync(process.execPath, [entry, "generate-persisted", "--output", "manifest.json", ...args], {
      cwd: project, env: cliEnvironment(scratch), encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    const output = stripVTControlCharacters(result.stdout + result.stderr);
    if (entries.some(([id]) => id === null)) assert.match(output, /string literal as the first argument/);
    else if (!entries.length) assert.match(output, /No persisted documents were found/);
    else assert.match(output, /Persisted manifest was generated successfully/);
    const contents = fs.readFileSync(manifest, "utf8");
    return [name, { code: result.status, unchanged: contents === previous, manifest: JSON.parse(contents) as unknown }];
  }));
}

function measure(task: string, scratch: string, input: SchemaInput, entry: string) {
  const env = cliEnvironment(scratch);
  return Object.fromEntries(input.cases.map(({ name, args, github = false }) => {
    const project = path.join(task, name);
    assert.equal(path.dirname(project), task);
    fs.mkdirSync(project);
    for (const [file, text] of Object.entries({
      "configured.graphql": input.configured,
      "source.graphql": input.schema,
      "invalid.graphql": input.invalid,
      "raw.json": JSON.stringify(input.introspection),
      "wrapped.json": JSON.stringify({ data: input.introspection }),
      "tsconfig.json": JSON.stringify({ compilerOptions: {
        plugins: [{ name: "gql.tada/ts-plugin", schema: "./configured.graphql" }],
      } }),
    })) fs.writeFileSync(path.join(project, file), text);
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: project, env: github ? { ...env, GITHUB_ACTIONS: "true", CI: "true" } : env,
      encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    const configured = fs.readFileSync(path.join(project, "configured.graphql"), "utf8");
    const explicit = path.join(project, "explicit.graphql");
    return [name, {
      code: result.status,
      stdout: streamKind(result.stdout),
      stderr: streamKind(result.stderr),
      configured,
      explicit: fs.existsSync(explicit) ? fs.readFileSync(explicit, "utf8") : null,
    }];
  }));
}

const [directory, ...flags] = process.argv.slice(2);
const persisted = flags[0] === "--persisted";
const [option, ...extra] = persisted ? flags.slice(1) : flags;
assert.ok(directory && !extra.length && (option === undefined || option === "--print"),
  "Usage: node scripts/replay_upstream_schema_cli.cjs <archive-directory> [--persisted] [--print]");
const archives = fs.realpathSync(path.resolve(directory));
assert.ok(archives.startsWith(repository + path.sep), "Store the reference archives inside the repository");
const parent = path.join(repository, ".tmp");
fs.mkdirSync(parent, { recursive: true });
assert.equal(fs.realpathSync(parent), parent, "Reference temp root must be a physical repository directory");
const task = fs.mkdtempSync(path.join(parent, "upstream-schema-cli-"));
const owned = fs.lstatSync(task, { bigint: true });
try {
  const scratch = path.join(task, "temp");
  fs.mkdirSync(scratch);
  install(archives, task);
  const binaryPackage = path.join(task, "node_modules", "gql.tada");
  const manifest = readJson(path.join(binaryPackage, "package.json")) as ArchiveManifest;
  const entry = manifest.bin?.["gql.tada"];
  assert.equal(entry, "./bin/cli.js");
  const observation = {
    sourceCommit: "cfe64f433bd29ff6f79e462596389b81c6e01aec",
    packages: pins.map(([name, version, , sha256]) => ({ name, version, sha256 })),
    cases: persisted
      ? measurePersisted(task, scratch, readJson(path.join(fixture, "persisted.json")) as PersistedInput, path.resolve(binaryPackage, entry))
      : measure(task, scratch, readJson(path.join(fixture, "input.json")) as SchemaInput, path.resolve(binaryPackage, entry)),
  };
  if (option === "--print") process.stdout.write(JSON.stringify(observation, null, 2) + "\n");
  else {
    assert.deepEqual(observation, readJson(path.join(fixture, persisted ? "persisted-reference.json" : "reference.json")));
    process.stdout.write(`Verified the pinned upstream ${persisted ? "persisted" : "schema"} CLI observations.\n`);
  }
} finally {
  assert.equal(fs.realpathSync(task), task);
  assert.equal(path.dirname(task), parent);
  const current = fs.lstatSync(task, { bigint: true });
  assert.equal(current.dev, owned.dev);
  assert.equal(current.ino, owned.ino);
  fs.rmSync(task, { recursive: true });
}
