type OperationRow = Record<string, unknown>;
type ModuleIdentity = { project: string; module: string; uri: string; version: number };
type CoordinateFact = { coordinate: string; fingerprint: string };
type ReferenceBudget = { remainingReferences: number };
type ReferenceRow = OperationRow & {
  direct_fragments: unknown[] | null;
  definition_owners: unknown[] | null;
  dependencies: unknown[];
  mapping_dependencies: unknown[] | "unknown";
  schema_dependencies: unknown[] | "unknown";
};

export type PackedOperationRows = {
  format: 1;
  coordinates: CoordinateFact[];
  modules: ModuleIdentity[];
  rows: OperationRow[];
};

const MAX_ROWS = 8192;
const MAX_TABLE_ENTRIES = 65_536;
const MAX_DEPENDENCIES = 16_384;
export const MAX_PROVENANCE_REFERENCES = 1_048_576;

function record(value: unknown): value is OperationRow {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const moduleIdentity = (value: unknown): value is ModuleIdentity => exactKeys(value, ["project", "module", "uri", "version"]) &&
  text(value.project, 4096) && text(value.module, 4096) && text(value.uri, 4096) && integer(value.version);
const coordinateFact = (value: unknown): value is CoordinateFact => exactKeys(value, ["coordinate", "fingerprint"]) &&
  text(value.coordinate, 2048) && typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint);
const moduleKey = ({ project, module, uri, version }: ModuleIdentity) => JSON.stringify([project, module, uri, version]);
const coordinateKey = ({ coordinate, fingerprint }: CoordinateFact) => JSON.stringify([coordinate, fingerprint]);

function invalid(): never {
  throw new Error("Invalid compact operation provenance");
}

function referenceCount(rows: readonly unknown[], budget?: ReferenceBudget): number {
  if (rows.length > MAX_ROWS || budget && !integer(budget.remainingReferences)) invalid();
  const maximum = Math.min(MAX_PROVENANCE_REFERENCES, budget?.remainingReferences ?? MAX_PROVENANCE_REFERENCES);
  let count = 0;
  const length = (value: unknown, max: number) => {
    if (!Array.isArray(value) || value.length > max) invalid();
    return value.length;
  };
  for (const row of rows) {
    if (!record(row)) invalid();
    count += row.canonical_owner === null ? 1 : 2;
    count += length(row.dependencies, MAX_DEPENDENCIES);
    if (row.direct_fragments !== null) count += length(row.direct_fragments, MAX_ROWS);
    if (row.definition_owners !== null) count += length(row.definition_owners, MAX_ROWS);
    if (row.mapping_dependencies !== "unknown") count += length(row.mapping_dependencies, MAX_DEPENDENCIES);
    if (row.schema_dependencies !== "unknown") count += length(row.schema_dependencies, MAX_DEPENDENCIES);
    if (count > maximum) invalid();
  }
  return count;
}

function mapRows(rows: readonly ReferenceRow[], module: (value: unknown) => unknown, coordinate: (value: unknown) => unknown): OperationRow[] {
  function identity(value: unknown) {
    if (!exactKeys(value, ["module", "codepoint", "utf16"]) ||
        !exactKeys(value.codepoint, ["start", "end"]) || !exactKeys(value.utf16, ["start", "end"])) invalid();
    return { ...value, module: module(value.module) };
  }
  return Array.from(rows, row => ({
    ...row,
    owner: identity(row.owner),
    canonical_owner: row.canonical_owner === null ? null : identity(row.canonical_owner),
    direct_fragments: row.direct_fragments === null ? null : Array.from(row.direct_fragments, identity),
    definition_owners: row.definition_owners === null ? null : Array.from(row.definition_owners, identity),
    dependencies: Array.from(row.dependencies, module),
    mapping_dependencies: row.mapping_dependencies === "unknown" ? "unknown" : Array.from(row.mapping_dependencies, module),
    schema_dependencies: row.schema_dependencies === "unknown" ? "unknown" : Array.from(row.schema_dependencies, coordinate),
  }));
}

function intern<T extends object>(entries: T[], valid: (value: unknown) => value is T, key: (value: T) => string) {
  const indices = new Map<string, number>();
  const shared = new WeakMap<object, number>();
  return (value: unknown) => {
    // Rows decoded from a compact envelope normally share each table entry.
    const cached = typeof value === "object" && value !== null ? shared.get(value) : undefined;
    if (cached !== undefined) return cached;
    if (!valid(value)) invalid();
    const name = key(value);
    const found = indices.get(name);
    if (found !== undefined) return found;
    if (entries.length === MAX_TABLE_ENTRIES) invalid();
    const index = entries.length;
    entries.push(value);
    indices.set(name, index);
    shared.set(value, index);
    return index;
  };
}

function tableReader<T>(entries: unknown[], valid: (value: unknown) => value is T, key: (value: T) => string) {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!valid(entry)) invalid();
    const name = key(entry);
    if (keys.has(name)) invalid();
    keys.add(name);
  }
  const used = new Uint8Array(entries.length);
  let referenced = 0;
  return {
    read(value: unknown) {
      if (!integer(value) || value >= entries.length) invalid();
      if (!used[value]) {
        used[value] = 1;
        referenced += 1;
      }
      return entries[value] as T;
    },
    allUsed: () => referenced === entries.length,
  };
}

export function packOperationRows(rows: readonly unknown[], budget?: ReferenceBudget): PackedOperationRows {
  if (!Array.isArray(rows)) invalid();
  const references = referenceCount(rows, budget);
  const coordinates: CoordinateFact[] = [];
  const modules: ModuleIdentity[] = [];
  const packed = mapRows(rows as readonly ReferenceRow[], intern(modules, moduleIdentity, moduleKey), intern(coordinates, coordinateFact, coordinateKey));
  if (budget) budget.remainingReferences -= references;
  return { format: 1, coordinates, modules, rows: packed };
}

export function unpackOperationRows(value: unknown, budget?: ReferenceBudget): OperationRow[] | null {
  try {
    if (!exactKeys(value, ["format", "coordinates", "modules", "rows"]) || value.format !== 1 ||
        !Array.isArray(value.coordinates) || !Array.isArray(value.modules) || !Array.isArray(value.rows) ||
        value.coordinates.length > MAX_TABLE_ENTRIES || value.modules.length > MAX_TABLE_ENTRIES) return null;
    const references = referenceCount(value.rows, budget);
    if (value.coordinates.length + value.modules.length > references) return null;
    const modules = tableReader(value.modules, moduleIdentity, moduleKey);
    const coordinates = tableReader(value.coordinates, coordinateFact, coordinateKey);
    const rows = mapRows(value.rows as ReferenceRow[], modules.read, coordinates.read);
    if (!modules.allUsed() || !coordinates.allUsed()) return null;
    if (budget) budget.remainingReferences -= references;
    return rows;
  } catch {
    return null;
  }
}
