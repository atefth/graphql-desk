import assert = require("node:assert/strict");
import test = require("node:test");
import { MAX_PROVENANCE_REFERENCES, packOperationRows, unpackOperationRows, type PackedOperationRows } from "../src/operationProvenance";

type ModuleIdentity = PackedOperationRows["modules"][number];
type PackedOwner = { module: number };
type PackedRow = { owner: PackedOwner; direct_fragments: PackedOwner[]; dependencies: number[] };
type RestoredRow = { owner: { module: ModuleIdentity }; dependencies: ModuleIdentity[];
  schema_dependencies: PackedOperationRows["coordinates"] };

const moduleAt = (name: string, version = 0): ModuleIdentity => ({ project: "project", module: name, uri: `file:///work/${name}.py`, version });
const identity = (module: ModuleIdentity, start = 2) => ({
  module, codepoint: { start, end: start + 10 }, utf16: { start: start + 1, end: start + 11 },
});
const fact = (coordinate: string, hash = "a") => ({ coordinate, fingerprint: hash.repeat(64) });
const row = (overrides: Record<string, unknown> = {}) => ({
  owner: identity(moduleAt("source")),
  selector: "example",
  schema_identity: ["project", "default"],
  dependencies: [],
  direct_fragments: null,
  definition_owners: null,
  canonical_owner: null,
  mapping_dependencies: "unknown",
  schema_dependencies: "unknown",
  config_dependencies: [{ kind: "disable-masking", name: "default", value: false }],
  ...overrides,
});

test("compact provenance restores exact facts, source positions, and canonical traversal order", () => {
  const source = moduleAt("source");
  const fragment = moduleAt("fragment");
  const direct = moduleAt("direct");
  const definition = moduleAt("definition");
  const dependency = moduleAt("dependency");
  const mapping = moduleAt("mapping");
  const edited = moduleAt("source", 2);
  const title = fact("Query.title");
  const other = fact("Query.other");
  const changed = fact("Query.title", "b");
  const original = [
    row({
      owner: identity(source),
      canonical_owner: identity(fragment),
      direct_fragments: [identity(direct, 23), identity(fragment)],
      definition_owners: [identity(definition, 40)],
      dependencies: [dependency, source],
      mapping_dependencies: [mapping, dependency],
      schema_dependencies: [other, title],
    }),
    row({ owner: identity(edited), definition_owners: [], schema_dependencies: [other, changed] }),
    row({ owner: identity(source, 50), schema_dependencies: [title] }),
  ];
  const packed = packOperationRows(original);
  const rows = packed.rows as PackedRow[];
  assert.equal(packed.format, 1);
  assert.deepEqual(packed.modules, [source, fragment, direct, definition, dependency, mapping, edited]);
  assert.deepEqual(packed.coordinates, [other, title, changed]);
  assert.deepEqual(rows.map(item => item.owner.module), [0, 6, 0]);
  assert.deepEqual(rows[0].direct_fragments.map(item => item.module), [2, 1]);
  assert.deepEqual(packed.rows[0].dependencies, [4, 0]);
  assert.deepEqual(packed.rows[0].mapping_dependencies, [5, 4]);
  assert.deepEqual(packed.rows.map(item => item.schema_dependencies), [[0, 1], [0, 2], [1]]);
  const restored = unpackOperationRows(JSON.parse(JSON.stringify(packed)));
  assert.ok(restored);
  const exact = restored as RestoredRow[];
  assert.deepEqual(restored, original);
  assert.equal(JSON.stringify(restored), JSON.stringify(original));
  assert.equal(exact[0].owner.module, exact[0].dependencies[1]);
  assert.equal(exact[0].owner.module, exact[2].owner.module);
  assert.equal(exact[0].schema_dependencies[1], exact[2].schema_dependencies[0]);
  assert.notEqual(exact[0].schema_dependencies[1], exact[1].schema_dependencies[1]);
  assert.deepEqual(unpackOperationRows(packOperationRows([])), []);
});

test("compact provenance rejects malformed, duplicate, and unused table entries without altering the budget", () => {
  const subject = row({ schema_dependencies: [fact("Query.title")] });
  const packed = packOperationRows([subject]);
  const owner = packed.rows[0].owner as PackedOwner;
  const budget = { remainingReferences: 4, remainingReferenceBytes: 1000 };
  for (const invalid of [
    { ...packed, format: "1" },
    { ...packed, extra: true },
    { ...packed, coordinates: [{ ...packed.coordinates[0], extra: true }] },
    { ...packed, coordinates: [fact("a".repeat(2049))] },
    { ...packed, coordinates: [{ coordinate: "Query.title", fingerprint: ["a".repeat(64)] }] },
    { ...packed, coordinates: [fact("Query.title", "A")] },
    { ...packed, modules: [{ ...packed.modules[0], version: 1.5 }] },
    { ...packed, modules: [{ ...packed.modules[0], uri: "a".repeat(4097) }] },
    { ...packed, modules: [{ ...packed.modules[0], extra: true }] },
    ...[1, -1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1].map(module => ({
      ...packed, rows: [{ ...packed.rows[0], owner: { ...owner, module } }],
    })),
    { ...packed, rows: [{ ...packed.rows[0], owner: { ...owner, extra: true } }] },
    { ...packed, rows: [{ ...packed.rows[0], owner: { ...owner, utf16: { ...subject.owner.utf16, extra: true } } }] },
    { ...packed, rows: [{ ...packed.rows[0], mapping_dependencies: Array(1) }] },
    { ...packed, rows: [{ ...packed.rows[0], schema_dependencies: [1] }] },
    { ...packed, coordinates: Array(65_537) },
    { ...packed, rows: Array(8193) },
  ]) {
    assert.equal(unpackOperationRows(invalid, budget), null);
    assert.equal(budget.remainingReferences, 4);
    assert.equal(budget.remainingReferenceBytes, 1000);
  }
  const { project, module, uri, version } = packed.modules[0];
  const repeated = { version, uri, module, project };
  assert.equal(unpackOperationRows({ ...packed,
    modules: [...packed.modules, repeated], rows: [{ ...packed.rows[0], dependencies: [1] }],
  }), null);
  assert.equal(unpackOperationRows({ ...packed,
    coordinates: [...packed.coordinates, fact("Query.title")], rows: [{ ...packed.rows[0], schema_dependencies: [0, 1] }],
  }), null);
  assert.equal(unpackOperationRows({ ...packed,
    modules: [...packed.modules, moduleAt("unused")], rows: [{ ...packed.rows[0], dependencies: [0] }],
  }), null);
  assert.equal(unpackOperationRows({ ...packed,
    coordinates: [...packed.coordinates, fact("Query.unused")], rows: [{ ...packed.rows[0], schema_dependencies: [0, 0] }],
  }), null);
  assert.equal(unpackOperationRows({ ...packed,
    coordinates: [fact("Query.other"), ...packed.coordinates], rows: [{ ...packed.rows[0], schema_dependencies: [1, 0] }],
  }), null, "first-use order keeps disk fingerprints canonical");
  assert.throws(() => packOperationRows([row({ canonical_owner: { ...subject.owner, extra: true } })]), /Invalid compact operation provenance/);
  assert.throws(() => packOperationRows([row({ owner: { ...subject.owner, module: { ...subject.owner.module, extra: true } } })]),
    /Invalid compact operation provenance/);
});

test("compact provenance budgets reject excess references before expanding any row", () => {
  const original = [row({ schema_dependencies: [fact("Query.title")] })];
  const packed = packOperationRows(original);
  const shared = { remainingReferences: 2, remainingReferenceBytes: 1000 };
  assert.deepEqual(unpackOperationRows(packed, shared), original);
  assert.equal(shared.remainingReferences, 0);
  assert.equal(unpackOperationRows(packed, shared), null);
  assert.throws(() => packOperationRows(original, shared), /Invalid compact operation provenance/);
  assert.equal(shared.remainingReferences, 0);

  let expanded = false;
  const tooMany = {
    ...packed.rows[0],
    dependencies: Array(16_384).fill(0),
    get owner() { expanded = true; return packed.rows[0].owner; },
  };
  const rows = Array(Math.ceil(MAX_PROVENANCE_REFERENCES / tooMany.dependencies.length)).fill(tooMany);
  assert.equal(unpackOperationRows({ ...packed, rows }), null);
  assert.equal(expanded, false);
});

test("repeated long identities cannot multiply validation past the shared byte budget", () => {
  const entry = moduleAt("unicode");
  entry.uri = "é".repeat(4096);
  const source = row({ owner: identity(entry), dependencies: [] });
  const packed = packOperationRows([source]);
  const forged = { ...packed, rows: [{ ...packed.rows[0], dependencies: Array(16_384).fill(0) }] };
  assert.ok(Buffer.byteLength(JSON.stringify(forged), "utf8") < 64 * 1024);
  assert.equal(unpackOperationRows(forged), null);
  assert.throws(() => packOperationRows([{ ...source, dependencies: Array(16_384).fill(entry) }]),
    /Invalid compact operation provenance/);
});
