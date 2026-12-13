type GenerationHost = Pick<typeof import("vscode"), "workspace" | "Uri" | "WorkspaceEdit" | "Range" | "Position">;
type Span = { start: number; end: number };
type ModuleIdentity = { project: string; module: string; uri: string; version: number };
type DocumentIdentity = { module: ModuleIdentity; codepoint: Span; utf16: Span };
type SourceExport = { relative_path: string; symbol: string; alias: string };
type CoordinateDependency = { coordinate: string; fingerprint: string };
type ConfigDependency = { kind: "scalar-input" | "scalar-output" | "enum-mapping"; name: string; value: string | null } |
  { kind: "client-directive" | "disable-masking"; name: string; value: boolean };
type Operation = { owner: DocumentIdentity; selector: string | null; operation_name: string | null;
  operation_kind: "query" | "mutation" | "subscription" | "fragment" | null; schema_identity: [string, string] | null;
  context_token: string | null; binding: string | null; status: "precise" | "unavailable" | "rejected";
  declaration_path: string | null; declaration_symbol: string | null; source_exports: SourceExport[];
  dependencies: ModuleIdentity[]; direct_fragments: DocumentIdentity[] | null; definition_owners: DocumentIdentity[] | null;
  canonical_owner: DocumentIdentity | null; selector_known: boolean; source_dependencies_known: boolean;
  mapping_dependencies: "unknown" | ModuleIdentity[]; schema_dependencies: "unknown" | CoordinateDependency[];
  config_dependencies: "unknown" | ConfigDependency[] };
type OperationManifest = { project: string; generated_package: string; operations: Operation[] }[];
type PackedOperationManifest = { project: string; generated_package: string; operations: PackedOperationRows }[];
type StoredOperations = { format: number; value: OperationManifest | PackedOperationManifest; fingerprint: string };
type FileDigest = { path: string; sha256: string };
type StagingMarker = { owner: string; format: number; id: string; sequence: number; token: string; files: FileDigest[] };
type GenerationManifest = { owner: string; format: number; id: string; sequence: number; analysisId?: unknown;
  inputFingerprint: string; savedSourceFingerprint?: string; artifactFingerprint: string; files: FileDigest[];
  operationManifest: OperationManifest };
type ReadArtifact = { file: string; bytes: Buffer; identity: fs.BigIntStats };
type ReadGeneration = { directory: string; manifest: GenerationManifest; manifestFingerprint: string;
  operationFingerprint: string;
  files: Map<string, ReadArtifact>; directories: Map<string, fs.BigIntStats>; manifestBytes: Buffer;
  manifestIdentity: fs.BigIntStats; identity: fs.BigIntStats; verify(): ReadGeneration };
type StagingRecord = { fingerprint?: string; markerTemporary?: string; refreshOf?: string };
type ManagedRoot = { readonly ownsSetting: boolean; readonly selectedSetting: string;
  ownsGeneration(directory: string, fingerprint: string): boolean;
  recordGeneration(directory: string, fingerprint: string, receipt?: { refreshOf: string; markerTemporary: string }): boolean | PromiseLike<boolean>;
  forgetGeneration(directory: string, fingerprint: string): boolean | PromiseLike<boolean>;
  ownsStaging(directory: string, fingerprint: string): boolean;
  recordStaging(directory: string, fingerprint: string, temporary: string, refreshOf?: string, active?: Pick<SelectionProof, "directory" | "manifestFingerprint">): boolean | PromiseLike<boolean>;
  forgetStaging(directory: string, fingerprint: string): boolean | PromiseLike<boolean>;
  stagingEntries?(): Record<string, StagingRecord>;
  stillOwnsSetting?(): boolean;
  selectGeneration(directory: string, isCurrent: () => boolean, verification: ReadGeneration, expectedSetting?: string): boolean | PromiseLike<boolean> };
type ArtifactFile = { relative_path: string; text: string };
type Packages = Iterable<[string, readonly ArtifactFile[]]>;
type SnapshotKey = { allowRefresh: boolean; inputFingerprint: string; savedSourceFingerprint: string; artifactFingerprint: string; operationFingerprint: string };
type SelectionProof = Pick<ReadGeneration, "directory" | "manifestFingerprint" | "identity" | "manifestIdentity"> & { analysisId: unknown };

// The existing safe-integer guards also narrow untrusted JSON numbers.
declare const Number: Omit<NumberConstructor, "isSafeInteger"> & { (value?: unknown): number; isSafeInteger(value: unknown): value is number };

import fs = require("node:fs");
import path = require("node:path");
import { MAX_OPERATION_ROWS, operationProvenanceBudget, packOperationRows, unpackOperationRows, type PackedOperationRows } from "./operationProvenance";
const { createHash, randomUUID }: typeof import("node:crypto") = require("node:crypto");
const { createOwnedAnalysisArtifacts, renderOwnedAnalysisArtifact, replaceWithRetry }: typeof import("./ownedAnalysisArtifacts") = require("./ownedAnalysisArtifacts");

const MANIFEST = "complete.json";
const STAGING_SUFFIX = ".staging.json";
const FORMAT = 2;
const COMPACT_FORMAT = 3;
const STAGING_FORMAT = 1;
const MAX_FILES = 4096;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_OPERATION_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_GENERATION_MANIFEST_BYTES = 18 * 1024 * 1024;
const GENERATIONS_TO_KEEP = 2;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const inside = (root: string, value: string) => {
  const relative = path.relative(root, value);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};
const fileStat = (file: string) => fs.lstatSync(file, { bigint: true });
const same = (left: fs.BigIntStats, right: fs.BigIntStats) => left.dev === right.dev && left.ino === right.ino;

const exactKeys = <K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> => (value as boolean) && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value as object).sort().join(",") === [...keys].sort().join(",");
const validArtifactPath = (value: unknown): value is string => typeof value === "string" && !value.includes("\\") && !value.includes("\0") &&
  !path.posix.isAbsolute(value) &&
  (["graphql_desk-stubs/__init__.pyi", "graphql_desk-stubs/typed_document.pyi", "graphql_desk-stubs/fragment_refs.pyi",
    "graphql_desk-stubs/testing.pyi", "graphql_desk-stubs/py.typed"].includes(value) ||
    value.split("/").every((part, index) => /^[A-Za-z_]\w*$/.test(part) || index === value.split("/").length - 1 && /^[A-Za-z_]\w*\.pyi?$/.test(part)) && /\.pyi?$/.test(value));
function readStagingMarker(markerPath: string, id: string): { marker: StagingMarker; bytes: Buffer; identity: fs.BigIntStats; fingerprint: string } {
  const stat = fileStat(markerPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Invalid staging marker");
  const bytes = fs.readFileSync(markerPath);
  const marker: unknown = JSON.parse(bytes.toString("utf8"));
  const sequence = Number(/^g-(\d+)-/.exec(id)?.[1]);
  if (!exactKeys(marker, ["owner", "format", "id", "sequence", "token", "files"]) ||
      marker.owner !== "graphql-desk-analysis-staging" || marker.format !== STAGING_FORMAT || marker.id !== id ||
      !Number.isSafeInteger(sequence) || marker.sequence !== sequence ||
      typeof marker.token !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(marker.token) ||
      !Array.isArray(marker.files) || marker.files.length > MAX_FILES ||
      marker.files.some(item => !exactKeys(item, ["path", "sha256"]) || !validArtifactPath(item.path) || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(marker.files.map(item => item.path)).size !== marker.files.length ||
      marker.files.some((item, index) => index > 0 && (marker.files as FileDigest[])[index - 1].path >= item.path)) throw new Error("Invalid staging marker");
  return { marker: marker as StagingMarker, bytes, identity: stat, fingerprint: digest(bytes) };
}
const validSpan = (value: unknown): value is Span => exactKeys(value, ["start", "end"]) && Number.isSafeInteger(value.start) && value.start >= 0 &&
  Number.isSafeInteger(value.end) && value.end >= value.start;
const validModule = (value: unknown): value is ModuleIdentity => exactKeys(value, ["project", "module", "uri", "version"]) &&
  [value.project, value.module, value.uri].every(item => typeof item === "string" && item.length > 0 && item.length <= 4096) &&
  Number.isSafeInteger(value.version) && value.version >= 0;
const validIdentity = (value: unknown): value is DocumentIdentity => exactKeys(value, ["module", "codepoint", "utf16"]) &&
  validModule(value.module) && validSpan(value.codepoint) && validSpan(value.utf16);
const validIdentifier = (value: unknown): value is string => typeof value === "string" && /^[\p{ID_Start}_][\p{ID_Continue}_]*$/u.test(value);
const coordinateDependencies = (facts: unknown): facts is "unknown" | CoordinateDependency[] => facts === "unknown" || Array.isArray(facts) && facts.length <= 16384 &&
  facts.every(item => exactKeys(item, ["coordinate", "fingerprint"]) && typeof item.coordinate === "string" &&
    item.coordinate.length > 0 && item.coordinate.length <= 2048 && typeof item.fingerprint === "string" && /^[a-f0-9]{64}$/.test(item.fingerprint)) &&
  facts.every((item, index) => index === 0 || facts[index - 1].coordinate < item.coordinate);
const configDependencies = (facts: unknown): facts is "unknown" | ConfigDependency[] => facts === "unknown" || Array.isArray(facts) && facts.length <= 4096 &&
  facts.every(item => exactKeys(item, ["kind", "name", "value"]) && ["scalar-input", "scalar-output", "enum-mapping", "client-directive", "disable-masking"].includes(item.kind as string) &&
    typeof item.name === "string" && item.name.length > 0 && item.name.length <= 512 &&
    (item.value === null && ["scalar-input", "scalar-output", "enum-mapping"].includes(item.kind as string) ||
      typeof item.value === "boolean" && ["client-directive", "disable-masking"].includes(item.kind as string) ||
      typeof item.value === "string" && ["scalar-input", "scalar-output", "enum-mapping"].includes(item.kind as string) && item.value.length <= 4096)) &&
  facts.every((item, index) => index === 0 || facts[index - 1].kind < item.kind ||
    facts[index - 1].kind === item.kind && facts[index - 1].name < item.name);
const validExports = (items: unknown): items is SourceExport[] => Array.isArray(items) && items.length <= 4096 && items.every(item => exactKeys(item, ["relative_path", "symbol", "alias"]) &&
  typeof item.relative_path === "string" && !item.relative_path.includes("\\") && !path.posix.isAbsolute(item.relative_path) &&
  item.relative_path.split("/").every(part => part && part !== "." && part !== "..") && validIdentifier(item.symbol) && validIdentifier(item.alias));
const validIdentities = (items: unknown): items is DocumentIdentity[] | null => items === null || Array.isArray(items) && items.length <= 8192 && items.every(validIdentity);

function validOperationManifestShape(value: unknown): value is OperationManifest {
  if (!Array.isArray(value) || value.length > MAX_FILES) return false;
  const owners = new Set<string>();
  const projects = new Set<string>();
  let operations = 0;
  for (const group of value as Record<string, unknown>[]) {
    if (!group || Object.getPrototypeOf(group) !== Object.prototype ||
        Object.keys(group).sort().join(",") !== "generated_package,operations,project" ||
        typeof group.project !== "string" || !group.project.length || group.project.length > 4096 ||
        typeof group.generated_package !== "string" || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(group.generated_package) ||
        projects.has(group.project) || !Array.isArray(group.operations)) return false;
    projects.add(group.project);
    for (const operation of group.operations as Record<string, unknown>[]) {
      operations += 1;
      const expected = ["owner", "selector", "operation_name", "operation_kind", "schema_identity", "context_token", "binding", "status",
        "declaration_path", "declaration_symbol", "source_exports", "dependencies", "direct_fragments", "definition_owners",
        "canonical_owner", "selector_known", "source_dependencies_known", "mapping_dependencies", "schema_dependencies", "config_dependencies"];
      const owner = operation?.owner;
      if (operations > MAX_OPERATION_ROWS || !exactKeys(operation, expected) || !validIdentity(owner) || owner.module.project !== group.project ||
          !(operation.selector === null || typeof operation.selector === "string" && operation.selector.length <= 512) ||
          !(operation.operation_name === null || typeof operation.operation_name === "string" && operation.operation_name.length <= 512) ||
          !(operation.operation_kind === null || ["query", "mutation", "subscription", "fragment"].includes(operation.operation_kind as string)) ||
          !(operation.schema_identity === null || Array.isArray(operation.schema_identity) && operation.schema_identity.length === 2 && operation.schema_identity.every(item => typeof item === "string" && item.length <= 512)) ||
          !(operation.context_token === null || typeof operation.context_token === "string" && operation.context_token.length <= 4096) ||
          !(operation.binding === null || typeof operation.binding === "string" && operation.binding.length <= 512) ||
          !["precise", "unavailable", "rejected"].includes(operation.status as string) ||
          !(operation.declaration_path === null || typeof operation.declaration_path === "string" && !operation.declaration_path.includes("\\") &&
            !path.posix.isAbsolute(operation.declaration_path) && operation.declaration_path.split("/").every(part => part && part !== "." && part !== "..") &&
            operation.declaration_path.startsWith(`${group.generated_package.replaceAll(".", "/")}/`) && operation.declaration_path.endsWith(".pyi")) ||
          !(operation.declaration_symbol === null || validIdentifier(operation.declaration_symbol)) ||
          ((operation.declaration_path === null) !== (operation.declaration_symbol === null)) ||
          !validExports(operation.source_exports) || !Array.isArray(operation.dependencies) || operation.dependencies.length > 16384 || !operation.dependencies.every(validModule) ||
          !validIdentities(operation.direct_fragments) || !validIdentities(operation.definition_owners) ||
          !(operation.canonical_owner === null || validIdentity(operation.canonical_owner)) ||
          typeof operation.selector_known !== "boolean" || typeof operation.source_dependencies_known !== "boolean" ||
          !(operation.mapping_dependencies === "unknown" || Array.isArray(operation.mapping_dependencies) && operation.mapping_dependencies.length <= 16384 && operation.mapping_dependencies.every(item => validModule(item) && item.project === group.project)) ||
          !coordinateDependencies(operation.schema_dependencies) || !configDependencies(operation.config_dependencies)) return false;
      const ownerKey = JSON.stringify(owner);
      if (owners.has(ownerKey)) return false;
      owners.add(ownerKey);
    }
  }
  return true;
}

// Bound the legacy spelling without serializing repeated, potentially large shared identity objects.
function legacyOperationsFit(value: OperationManifest) {
  const measured = new WeakMap<object, number>();
  const bytes = (item: unknown): number => {
    if (item === null || typeof item !== "object") {
      const encoded = JSON.stringify(item);
      return encoded === undefined ? Infinity : Buffer.byteLength(encoded, "utf8");
    }
    const previous = measured.get(item);
    if (previous !== undefined) return previous;
    let size = 2;
    if (Array.isArray(item)) {
      size += Math.max(0, item.length - 1);
      for (const child of item) {
        size += bytes(child);
        if (size > MAX_OPERATION_MANIFEST_BYTES) break;
      }
    } else {
      const entries = Object.entries(item);
      size += Math.max(0, entries.length - 1);
      for (const [key, child] of entries) {
        size += bytes(key) + 1 + bytes(child);
        if (size > MAX_OPERATION_MANIFEST_BYTES) break;
      }
    }
    measured.set(item, size);
    return size;
  };
  return bytes(value) <= MAX_OPERATION_MANIFEST_BYTES;
}

function validOperationManifest(value: unknown): value is OperationManifest {
  return validOperationManifestShape(value) && legacyOperationsFit(value);
}

const operationsBytes = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
const isGenerationManifestFormat = (format: unknown) => format === FORMAT || format === COMPACT_FORMAT;

function storeOperations(value: unknown): StoredOperations | null {
  if (!validOperationManifestShape(value)) return null;
  if (legacyOperationsFit(value)) return { format: FORMAT, value, fingerprint: digest(operationsBytes(value)) };
  const budget = operationProvenanceBudget();
  try {
    const compact = value.map(group => ({ ...group, operations: packOperationRows(group.operations, budget) }));
    const bytes = operationsBytes(compact);
    return bytes.length <= MAX_OPERATION_MANIFEST_BYTES
      ? { format: COMPACT_FORMAT, value: compact, fingerprint: digest(bytes) } : null;
  } catch { return null; }
}

function readOperations(format: number, value: unknown, bytes: Buffer): OperationManifest | null {
  if (bytes.length > MAX_OPERATION_MANIFEST_BYTES) return null;
  if (format === FORMAT) return validOperationManifestShape(value) ? value : null;
  if (format !== COMPACT_FORMAT || !Array.isArray(value) || value.length > MAX_FILES) return null;
  const budget = operationProvenanceBudget();
  const groups = [];
  for (const group of value) {
    if (!exactKeys(group, ["project", "generated_package", "operations"])) return null;
    const rows = unpackOperationRows(group.operations, budget);
    if (!rows) return null;
    groups.push({ ...group, operations: rows });
  }
  return validOperationManifestShape(groups) ? groups : null;
}

// VS Code can open a stub through a parent junction or a hard link. Resolve
// the open documents once per synchronous check, never once per generated file.
const nativeKey = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;
function openIdentities(vscode: GenerationHost, dirtyOnly = false) {
  const identities = new Set<string>();
  let unresolved = false;
  for (const document of vscode.workspace.textDocuments) {
    if (document.isClosed || dirtyOnly && !document.isDirty || !document.uri.fsPath ||
        !["file", "untitled"].includes(document.uri.scheme)) continue;
    if (!path.isAbsolute(document.uri.fsPath)) continue;
    try {
      const stat = fs.statSync(document.uri.fsPath, { bigint: true, throwIfNoEntry: false });
      if (stat?.isFile()) identities.add(nativeKey(stat));
    } catch {
      // A disconnected document must not prevent a new publication. Defer
      // replacing receipts and removing old trees until aliases can be checked.
      unresolved = true;
    }
  }
  return { identities, unresolved };
}

function generationFiles(vscode: GenerationHost, workspace: string, directory: string, expectedKey: SnapshotKey | undefined): ReadGeneration | null;
function generationFiles(vscode: GenerationHost, workspace: string, directory: string): ReadGeneration;
function generationFiles(vscode: GenerationHost, workspace: string, directory: string, expectedKey?: SnapshotKey): ReadGeneration | null {
  const directoryIdentity = fileStat(directory);
  if (directoryIdentity.isSymbolicLink() || !directoryIdentity.isDirectory()) throw new Error("Invalid generation directory");
  const manifestPath = path.join(directory, MANIFEST);
  const stat = fileStat(manifestPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GENERATION_MANIFEST_BYTES) throw new Error("Invalid generation manifest");
  const manifestBytes = fs.readFileSync(manifestPath);
  const raw: (Omit<GenerationManifest, "operationManifest"> & { operationManifest: unknown }) | null = JSON.parse(manifestBytes.toString("utf8"));
  if (raw?.owner !== "graphql-desk-analysis-generation" || !isGenerationManifestFormat(raw.format) ||
      raw.id !== path.basename(directory) || !Number.isSafeInteger(raw.sequence) || raw.sequence < 1 ||
      raw.sequence !== Number(/^g-(\d+)-/.exec(raw.id)?.[1]) ||
      !Array.isArray(raw.files) || raw.files.length > MAX_FILES ||
      typeof raw.inputFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.inputFingerprint) ||
      (raw.savedSourceFingerprint !== undefined && (typeof raw.savedSourceFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.savedSourceFingerprint))) ||
      typeof raw.artifactFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.artifactFingerprint) ||
      !Array.isArray(raw.operationManifest)) throw new Error("Invalid generation manifest");
  // A mismatch can rule out reuse before walking thousands of files. A match
  // still needs the complete on-disk verification below.
  if (expectedKey && (raw.artifactFingerprint !== expectedKey.artifactFingerprint ||
      !expectedKey.allowRefresh && (raw.inputFingerprint !== expectedKey.inputFingerprint ||
        raw.savedSourceFingerprint !== expectedKey.savedSourceFingerprint))) return null;
  const storedOperations = operationsBytes(raw.operationManifest);
  const operationFingerprint = digest(storedOperations);
  if (expectedKey && !expectedKey.allowRefresh && operationFingerprint !== expectedKey.operationFingerprint) return null;
  const operationManifest = readOperations(raw.format, raw.operationManifest, storedOperations);
  if (!operationManifest) throw new Error("Invalid generation manifest");
  const manifest: GenerationManifest = { ...raw, operationManifest };
  const expected = new Map<string, string | ReadArtifact>();
  const expectedDirectories = new Set<string>();
  for (const item of manifest.files) {
    if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256) ||
        item.path.includes("\\") || item.path.includes("\0") || path.posix.isAbsolute(item.path) ||
        !(["graphql_desk-stubs/__init__.pyi", "graphql_desk-stubs/typed_document.pyi", "graphql_desk-stubs/fragment_refs.pyi",
          "graphql_desk-stubs/testing.pyi", "graphql_desk-stubs/py.typed"].includes(item.path) ||
          item.path.split("/").every((part, index, parts) => /^[A-Za-z_]\w*$/.test(part) || index === parts.length - 1 && /^[A-Za-z_]\w*\.pyi?$/.test(part)) && /\.pyi?$/.test(item.path)) ||
        expected.has(item.path)) throw new Error("Invalid generation manifest");
    if (!inside(directory, path.join(directory, ...item.path.split("/")))) throw new Error("Invalid generation path");
    let parent = path.posix.dirname(item.path);
    while (parent !== ".") {
      expectedDirectories.add(parent);
      parent = path.posix.dirname(parent);
    }
    expected.set(item.path, item.sha256);
  }
  for (const item of expected.keys()) {
    if (item.endsWith(".py") && !expected.has(`${item}i`)) throw new Error("Generation runtime artifact is missing its paired stub");
  }
  for (const group of manifest.operationManifest) for (const operation of group.operations) {
    if (operation.declaration_path && !expected.has(operation.declaration_path)) throw new Error("Generation operation declaration is missing");
  }
  const directories = new Map<string, fs.BigIntStats>();
  let totalBytes = 0;
  let filesRead = 0;
  const dirty = openIdentities(vscode, true).identities;
  function visit(folder: string, relative = "") {
    const entries = fs.opendirSync(folder);
    try {
      for (let entry; (entry = entries.readSync()); ) {
        const file = path.join(folder, entry.name);
        const child = fileStat(file);
        if (child.isSymbolicLink()) throw new Error("Generation contains a symbolic link; preserved");
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (child.isDirectory()) {
          if (!expectedDirectories.has(childRelative)) throw new Error("Generation contains a foreign directory; preserved");
          directories.set(childRelative, child);
          visit(file, childRelative);
          continue;
        }
        if (dirty.has(nativeKey(child)) || vscode.workspace.textDocuments.some(document => document.isDirty && ["file", "untitled"].includes(document.uri.scheme) &&
            (document.uri.fsPath && normalized(document.uri.fsPath) === normalized(file) || document.uri.toString() === vscode.Uri.file(file).toString()))) {
          throw new Error("Generation contains user edits; preserved");
        }
        if (file === manifestPath) {
          if (!child.isFile() || !same(child, stat)) throw new Error("Invalid generation manifest");
          continue;
        }
        const sha256 = expected.get(childRelative);
        if (typeof sha256 !== "string") throw new Error("Generation contains foreign files; preserved");
        if (!child.isFile() || child.size > MAX_FILE_BYTES + 160 || child.size > MAX_TOTAL_BYTES - totalBytes) {
          throw new Error("Invalid generated file");
        }
        const bytes = fs.readFileSync(file);
        totalBytes += bytes.length;
        const marker = childRelative === "graphql_desk-stubs/py.typed";
        if (BigInt(bytes.length) !== child.size || digest(bytes) !== sha256 || (marker ? bytes.toString("utf8") !== "partial\n" :
          !bytes.subarray(0, 36).toString("utf8").startsWith("# Generated by GraphQL Desk;"))) throw new Error("Generation artifact changed");
        expected.set(childRelative, { file, bytes, identity: child });
        filesRead += 1;
      }
    } finally { entries.closeSync(); }
  }
  visit(directory);
  if (filesRead !== expected.size || !same(directoryIdentity, fileStat(directory))) throw new Error("Generation inventory changed; preserved");
  const currentManifest = fileStat(manifestPath);
  if (!currentManifest.isFile() || !same(stat, currentManifest) || stat.size !== currentManifest.size ||
      stat.mtimeNs !== currentManifest.mtimeNs || stat.ctimeNs !== currentManifest.ctimeNs) {
    throw new Error("Generation manifest changed; preserved");
  }
  const fingerprint = digest(Buffer.from(JSON.stringify(manifest.files.map(({ path, sha256 }) => ({ path, sha256 }))
    .sort((left, right) => left.path.localeCompare(right.path)))));
  if (fingerprint !== manifest.artifactFingerprint) throw new Error("Generation fingerprint mismatch");
  // Every expected file was visited once and replaced with its verified bytes and identity.
  return { directory, manifest, manifestFingerprint: digest(manifestBytes), operationFingerprint,
    files: expected as Map<string, ReadArtifact>, directories, manifestBytes, manifestIdentity: stat, identity: directoryIdentity,
    verify: () => generationFiles(vscode, workspace, directory) };
}

function createAnalysisGenerations(vscode: GenerationHost, workspaceRoot: string, managedRoot: string, onRemoved?: (file: string) => void) {
  if (!path.isAbsolute(workspaceRoot) || !path.isAbsolute(managedRoot)) throw new Error("Invalid analysis generation location");
  const workspace = path.resolve(workspaceRoot);
  const root = path.resolve(managedRoot);
  if (!inside(workspace, root) || root === workspace) throw new Error("Analysis generation root must be inside its workspace");
  const generationsRoot = path.join(root, "generations");
  let publicationQueue: Promise<unknown> = Promise.resolve();
  let selectedProof: SelectionProof | undefined;
  const initialRoot = fileStat(root);
  if (initialRoot.isSymbolicLink() || !initialRoot.isDirectory()) throw new Error("Analysis generation root is not safe");
  const workspaceStat = fileStat(workspace);
  if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) throw new Error("Workspace path is not safe");
  const rootAncestors: [string, fs.BigIntStats][] = [[workspace, workspaceStat]];
  let ancestor = workspace;
  for (const part of path.relative(workspace, root).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, part);
    const stat = fileStat(ancestor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Analysis generation ancestor is not safe");
    rootAncestors.push([ancestor, stat]);
  }
  try { fs.mkdirSync(generationsRoot); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const parentIdentity = fileStat(generationsRoot);
  if (parentIdentity.isSymbolicLink() || !parentIdentity.isDirectory()) throw new Error("Analysis generations directory is not safe");
  rootAncestors.push([generationsRoot, parentIdentity]);

  function currentGenerations(managed: ManagedRoot, filter?: { directory?: string; key?: SnapshotKey }) {
    return fs.readdirSync(generationsRoot).flatMap(name => {
      if (!/^g-[0-9]+-[0-9a-f-]{36}$/.test(name)) return [];
      const directory = path.join(generationsRoot, name);
      if (filter?.directory !== undefined && directory !== filter.directory) return [];
      try {
        const generation = generationFiles(vscode, workspace, directory, filter?.key);
        return generation && managed?.ownsGeneration(directory, generation.manifestFingerprint) ? [generation] : [];
      } catch { return []; }
    }).sort((left, right) => right.manifest.sequence - left.manifest.sequence);
  }

  function verifyRoot() {
    const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    if (vscode.workspace.isTrusted !== true || !owner || normalized(owner.uri.fsPath) !== normalized(workspace) ||
        rootAncestors.some(([directory, original]) => {
          const current = fileStat(directory);
          return current.isSymbolicLink() || !current.isDirectory() || !same(original, current);
        }) || !same(workspaceStat, fileStat(workspace)) || !same(initialRoot, fileStat(root)) ||
        !same(parentIdentity, fileStat(generationsRoot))) throw new Error("Analysis generation root changed; preserved");
  }

  function rememberSelection({ directory, manifestFingerprint, identity, manifestIdentity }: Pick<ReadGeneration, "directory" | "manifestFingerprint" | "identity" | "manifestIdentity">, analysisId: unknown) {
    selectedProof = { directory, manifestFingerprint, identity, manifestIdentity, analysisId: analysisId ?? null };
  }

  function verification(managed: ManagedRoot) {
    const proof = selectedProof;
    if (!proof || !managed.ownsSetting || typeof managed.selectedSetting !== "string" ||
        path.resolve(workspace, managed.selectedSetting) !== proof.directory ||
        !managed.ownsGeneration(proof.directory, proof.manifestFingerprint)) return null;
    verifyRoot();
    const directory = fileStat(proof.directory);
    if (directory.isSymbolicLink() || !directory.isDirectory() || !same(directory, proof.identity)) return null;
    const checked = generationFiles(vscode, workspace, proof.directory);
    if (checked.manifestFingerprint !== proof.manifestFingerprint || !same(checked.identity, proof.identity) ||
        !same(checked.manifestIdentity, proof.manifestIdentity)) return null;
    return { directory: proof.directory, manifest: { inputFingerprint: checked.manifest.inputFingerprint },
      analysisId: proof.analysisId };
  }

  function hasDirtyDocument(file: string) {
    return vscode.workspace.textDocuments.some(document => document.isDirty &&
      ["file", "untitled"].includes(document.uri.scheme) &&
      (document.uri.fsPath && normalized(document.uri.fsPath) === normalized(file) ||
        document.uri.toString() === vscode.Uri.file(file).toString()));
  }

  function cleanupStagingTemporary(managed: ManagedRoot, id: string, fingerprint: string) {
    const entry = managed.stagingEntries?.()?.[id];
    const name = entry?.fingerprint === fingerprint ? entry.markerTemporary : null;
    if (typeof name !== "string" || !/^\.graphql-desk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-marker-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/i.test(name)) return false;
    const temporary = path.join(generationsRoot, name);
    if (path.dirname(temporary) !== generationsRoot) return false;
    let identity;
    let bytes;
    try {
      identity = fileStat(temporary);
      if (identity.isSymbolicLink() || !identity.isFile() || identity.size > 8 * 1024 * 1024) return false;
      bytes = fs.readFileSync(temporary);
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    if (hasDirtyDocument(temporary)) return false;
    verifyRoot();
    const current = fileStat(temporary);
    if (!same(identity, current) || current.isSymbolicLink() || !bytes.equals(fs.readFileSync(temporary))) return false;
    fs.unlinkSync(temporary);
    return true;
  }

  async function cleanupStagedGeneration(managed: ManagedRoot, markerName: string) {
    if (!/^g-[0-9]+-[0-9a-f-]{36}\.staging\.json$/i.test(markerName)) return false;
    verifyRoot();
    const id = markerName.slice(0, -STAGING_SUFFIX.length);
    const directory = path.join(generationsRoot, id);
    const markerPath = path.join(generationsRoot, markerName);
    let marker;
    try { marker = readStagingMarker(markerPath, id); } catch { return false; }
    const markerOwned = managed.ownsStaging?.(directory, marker.fingerprint) === true;
    let directoryStat;
    try {
      directoryStat = fileStat(directory);
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) return false;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    if (!cleanupStagingTemporary(managed, id, marker.fingerprint)) return false;
    if (!directoryStat) {
      if (!markerOwned) return false;
      verifyRoot();
      const current = fileStat(markerPath);
      if (!same(marker.identity, current) || !marker.bytes.equals(fs.readFileSync(markerPath)) || hasDirtyDocument(markerPath)) return false;
      fs.unlinkSync(markerPath);
      await managed.forgetStaging?.(directory, marker.fingerprint);
      return true;
    }
    if (!markerOwned) return false;
    const manifestPath = path.join(directory, MANIFEST);
    if (fs.existsSync(manifestPath)) {
      let completed;
      try { completed = generationFiles(vscode, workspace, directory); } catch { return false; }
      const stagedFiles = new Map(marker.marker.files.map(item => [item.path, item.sha256]));
      if (stagedFiles.size !== completed.manifest.files.length ||
          completed.manifest.files.some(item => stagedFiles.get(item.path) !== item.sha256)) return false;
      if (!managed.ownsGeneration(directory, completed.manifestFingerprint) &&
          !await managed.recordGeneration(directory, completed.manifestFingerprint)) return false;
      verifyRoot();
      const current = fileStat(markerPath);
      if (!same(marker.identity, current) || !marker.bytes.equals(fs.readFileSync(markerPath)) || hasDirtyDocument(markerPath)) return false;
      fs.unlinkSync(markerPath);
      await managed.forgetStaging?.(directory, marker.fingerprint);
      return true;
    }

    const expected = new Map(marker.marker.files.map(item => [item.path, item.sha256]));
    const expectedDirectories = new Set<string>();
    for (const relative of expected.keys()) {
      let parent = path.posix.dirname(relative);
      while (parent !== ".") { expectedDirectories.add(parent); parent = path.posix.dirname(parent); }
    }
    const files: { file: string; bytes: Buffer; stat: fs.BigIntStats }[] = [];
    const directories: { file: string; stat: fs.BigIntStats }[] = [];
    let safe = true;
    const uuidPattern = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
    const stagingPattern = new RegExp(`^\\.graphql-desk-${marker.marker.token}-([0-9a-f]{16})-${uuidPattern}\\.tmp$`, "i");
    const manifestPattern = new RegExp(`^\\.graphql-desk-${marker.marker.token}-manifest-${uuidPattern}\\.tmp$`, "i");
    function visit(folder: string, relative = "") {
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name);
        const stat = fileStat(file);
        if (stat.isSymbolicLink()) { safe = false; return; }
        const childRelative = relative ? `${relative}/${name}` : name;
        if (stat.isDirectory()) {
          if (!expectedDirectories.has(childRelative)) { safe = false; return; }
          directories.push({ file, stat });
          visit(file, childRelative);
          if (!safe) return;
          continue;
        }
        if (!stat.isFile()) { safe = false; return; }
        let staging = false;
        if (childRelative === MANIFEST) { safe = false; return; }
        if (name.match(manifestPattern) && relative === "") {
          if (stat.size > MAX_GENERATION_MANIFEST_BYTES) { safe = false; return; }
          staging = true;
        }
        else {
          const match = stagingPattern.exec(name);
          if (match) {
            staging = [...expected.keys()].some(target =>
              path.posix.dirname(target) === (relative || ".") &&
              createHash("sha256").update(target).digest("hex").slice(0, 16) === match[1].toLowerCase());
            if (stat.size > MAX_FILE_BYTES + 160) { safe = false; return; }
          }
        }
        const expectedDigest = expected.get(childRelative);
        if (!staging && expectedDigest === undefined) { safe = false; return; }
        if (!staging) {
          const bytes = fs.readFileSync(file);
          if (bytes.length > MAX_FILE_BYTES + 160 || digest(bytes) !== expectedDigest) { safe = false; return; }
        }
        if (vscode.workspace.textDocuments.some(document => document.isDirty &&
            document.uri.fsPath && normalized(document.uri.fsPath) === normalized(file))) { safe = false; return; }
        files.push({ file, bytes: fs.readFileSync(file), stat });
      }
    }
    try { visit(directory); } catch { return false; }
    if (!safe) return false;
    for (const item of files) {
      verifyRoot();
      const current = fileStat(item.file);
      if (!same(item.stat, current) || current.isSymbolicLink() || !item.bytes.equals(fs.readFileSync(item.file))) return false;
      fs.unlinkSync(item.file);
    }
    for (const item of directories.reverse()) {
      verifyRoot();
      const current = fileStat(item.file);
      if (!same(item.stat, current) || current.isSymbolicLink() || fs.readdirSync(item.file).length) return false;
      fs.rmdirSync(item.file);
    }
    verifyRoot();
    const currentDirectory = fileStat(directory);
    if (!same(directoryStat, currentDirectory) || fs.readdirSync(directory).length) return false;
    fs.rmdirSync(directory);
    verifyRoot();
    const currentMarker = fileStat(markerPath);
    if (!same(marker.identity, currentMarker) || !marker.bytes.equals(fs.readFileSync(markerPath)) || hasDirtyDocument(markerPath)) return false;
    fs.unlinkSync(markerPath);
    await managed.forgetStaging?.(directory, marker.fingerprint);
    return true;
  }

  function openFile(file: string) {
    if (vscode.workspace.textDocuments.some(document => !document.isClosed &&
        ["file", "untitled"].includes(document.uri.scheme) && document.uri.fsPath && normalized(document.uri.fsPath) === normalized(file))) return true;
    const identity = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!identity) return false;
    const open = openIdentities(vscode);
    return open.unresolved || open.identities.has(nativeKey(identity));
  }

  function receiptPending(managed: ManagedRoot, id: string, entry: StagingRecord) {
    const saved = managed.stagingEntries?.()[id];
    return saved && saved.fingerprint === entry.fingerprint && saved.refreshOf === entry.refreshOf &&
      saved.markerTemporary === entry.markerTemporary;
  }

  function selectedAndOwned(managed: ManagedRoot, directory: string, fingerprint: string) {
    return managed.ownsSetting && managed.stillOwnsSetting?.() !== false &&
      normalized(path.resolve(workspace, managed.selectedSetting)) === normalized(directory) &&
      managed.ownsGeneration(directory, fingerprint);
  }

  function checkTemporary(file: string, fingerprint: string, created?: fs.BigIntStats) {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_GENERATION_MANIFEST_BYTES ||
        created && !same(created, stat) || openFile(file) || hasDirtyDocument(file) ||
        digest(fs.readFileSync(file)) !== fingerprint || !same(stat, fileStat(file))) {
      throw new Error("Receipt temporary changed; preserved");
    }
    return true;
  }

  // The pending digest pair survives a restart on either side of the atomic rename.
  async function settleReceipt(managed: ManagedRoot, id: string, entry: StagingRecord) {
    const { refreshOf, fingerprint, markerTemporary } = entry;
    if (!/^g-[0-9]+-[0-9a-f-]{36}$/.test(id) || typeof refreshOf !== "string" || !/^[a-f0-9]{64}$/.test(refreshOf) ||
        typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) || typeof markerTemporary !== "string" ||
        !/^\.graphql-desk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-receipt-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/.test(markerTemporary)) {
      throw new Error("Invalid receipt record");
    }
    verifyRoot();
    const directory = path.join(generationsRoot, id);
    const temporary = path.join(generationsRoot, markerTemporary);
    const generation = generationFiles(vscode, workspace, directory);
    const actual = generation.manifestFingerprint;
    if (!receiptPending(managed, id, entry) || generation.manifestIdentity.nlink !== 1n ||
        actual !== refreshOf && actual !== fingerprint) throw new Error("Receipt changed; preserved");
    // A previous attempt can still have an open temporary when selection moves on.
    // Reconcile only the recorded hashes, without selecting the old generation.
    if (managed.stillOwnsSetting?.() === false) throw new Error("Receipt ownership changed");
    if (!managed.ownsGeneration(directory, actual)) {
      if (actual !== fingerprint || !managed.ownsGeneration(directory, refreshOf) ||
          !await managed.recordGeneration(directory, fingerprint, { refreshOf, markerTemporary })) throw new Error("Could not register refreshed receipt");
      verifyRoot();
      if (!sameInventory(generation, generation.verify())) throw new Error("Refreshed generation changed; preserved");
    }
    if (!receiptPending(managed, id, entry) || managed.stillOwnsSetting?.() === false ||
        !managed.ownsGeneration(directory, actual)) throw new Error("Receipt ownership changed");
    if (checkTemporary(temporary, fingerprint)) fs.unlinkSync(temporary);
    if (!await managed.forgetStaging(directory, fingerprint)) throw new Error("Could not clear refreshed receipt");
    return generation;
  }

  // Keep the entire package tree in place when only source provenance changed.
  async function refreshReceipt(managed: ManagedRoot, target: ReadGeneration, bytes: Buffer, isCurrent: () => boolean, active?: SelectionProof) {
    const { directory, manifest: { id }, manifestFingerprint: refreshOf } = target;
    const authorized = (hash: string) => active
      ? !generationOpen(target) && managed.ownsGeneration(directory, hash) && selectedAndOwned(managed, active.directory, active.manifestFingerprint) &&
        verification(managed)?.directory === active.directory
      : selectedAndOwned(managed, directory, hash);
    const manifest = path.join(directory, MANIFEST);
    const markerTemporary = `.graphql-desk-${randomUUID()}-receipt-${randomUUID()}.tmp`;
    const temporary = path.join(generationsRoot, markerTemporary);
    const fingerprint = digest(bytes);
    const entry = { fingerprint, markerTemporary, refreshOf };
    if (!isCurrent()) return null;
    if (!await managed.recordStaging(directory, fingerprint, markerTemporary, refreshOf, active)) throw new Error("Could not stage receipt");
    let committed = false;
    let created: fs.BigIntStats | undefined;
    try {
      if (!isCurrent()) return null;
      verifyRoot();
      if (!receiptPending(managed, id, entry) || !authorized(refreshOf) ||
          openFile(manifest) || openFile(temporary)) throw new Error("Receipt no longer writable");
      const fd = fs.openSync(temporary, "wx");
      try {
        created = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      committed = await replaceWithRetry(temporary, manifest, () => {
        if (!isCurrent()) return false;
        verifyRoot();
        const before = target.verify();
        if (!sameInventory(target, before) || before.manifestIdentity.nlink !== 1n || openFile(manifest) ||
            !receiptPending(managed, id, entry) || !authorized(refreshOf) ||
            !checkTemporary(temporary, fingerprint, created)) throw new Error("Receipt changed during staging; preserved");
      });
      if (!committed) return null;
    } finally {
      if (!committed && receiptPending(managed, id, entry)) {
        verifyRoot();
        if (created && checkTemporary(temporary, fingerprint, created)) fs.unlinkSync(temporary);
        await managed.forgetStaging(directory, fingerprint);
      }
    }
    const result = await settleReceipt(managed, id, entry);
    verifyRoot();
    if (result.manifestFingerprint !== fingerprint || !authorized(fingerprint) ||
        !sameInventory(result, result.verify())) throw new Error("Receipt changed after registration; preserved");
    return result;
  }

  async function cleanupStagedGenerations(managed: ManagedRoot) {
    if (!managed?.ownsSetting) return;
    verifyRoot();
    const names = fs.readdirSync(generationsRoot);
    for (const name of names) {
      if (name.endsWith(STAGING_SUFFIX)) await cleanupStagedGeneration(managed, name);
    }
    for (const [id, entry] of Object.entries(managed.stagingEntries?.() ?? {})) {
      if (entry?.refreshOf !== undefined) {
        try { await settleReceipt(managed, id, entry); } catch { /* Preserve unverified receipts and foreign bytes. */ }
        continue;
      }
      const fingerprint = entry?.fingerprint;
      if (!/^g-[0-9]+-[0-9a-f-]{36}$/i.test(id) || !/^[a-f0-9]{64}$/.test(fingerprint ?? "")) continue;
      if (!cleanupStagingTemporary(managed, id, fingerprint!)) continue;
      if (names.includes(`${id}${STAGING_SUFFIX}`)) continue;
      const directory = path.join(generationsRoot, id);
      let exists = true;
      try {
        const stat = fileStat(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
        exists = false;
      }
      if (!exists) {
        await managed.forgetStaging(directory, fingerprint!);
        continue;
      }
      try {
        const generation = generationFiles(vscode, workspace, directory);
        if (managed.ownsGeneration(directory, generation.manifestFingerprint)) {
          await managed.forgetStaging(directory, fingerprint!);
        }
      } catch { /* Preserve unverified staging state and its directory. */ }
    }
  }

  function sameInventory(generation: ReadGeneration, preflight: ReadGeneration) {
    if (!same(preflight.manifestIdentity, generation.manifestIdentity) || !preflight.manifestBytes.equals(generation.manifestBytes) ||
        !same(preflight.identity, generation.identity) || preflight.files.size !== generation.files.size || preflight.directories.size !== generation.directories.size) return false;
    for (const [relative, record] of generation.files) {
      const current = preflight.files.get(relative);
      if (!current || !same(current.identity, record.identity) || !current.bytes.equals(record.bytes)) return false;
    }
    for (const [relative, identity] of generation.directories) {
      const current = preflight.directories.get(relative);
      if (!current || !same(current, identity)) return false;
    }
    return true;
  }

  function generationOpen(generation: ReadGeneration) {
    const generationRoot = normalized(generation.directory);
    // An open document can still resolve imports from anywhere in its generation.
    if (vscode.workspace.textDocuments.some(document => !document.isClosed && document.uri.scheme === "file" &&
        inside(generationRoot, normalized(document.uri.fsPath)))) return true;
    const { identities: open, unresolved } = openIdentities(vscode);
    if (unresolved) return true;
    if (!open.size) return false;
    if (open.has(nativeKey(generation.manifestIdentity))) return true;
    for (const record of generation.files.values()) if (open.has(nativeKey(record.identity))) return true;
    return false;
  }

  function removeGeneration(generation: ReadGeneration) {
    verifyRoot();
    if (generationOpen(generation)) return false;
    if (!sameInventory(generation, generation.verify())) return false;
    const generationNow = fileStat(generation.directory);
    if (generationNow.isSymbolicLink() || !same(generation.identity, generationNow)) throw new Error("Generation directory changed; preserved");
    for (const [relative, record] of generation.files) {
      verifyRoot();
      if (!same(generation.identity, fileStat(generation.directory))) throw new Error("Generation directory changed; preserved");
      const file = path.join(generation.directory, ...relative.split("/"));
      const now = fileStat(file);
      if (now.isSymbolicLink() || !same(record.identity, now) || !record.bytes.equals(fs.readFileSync(file))) throw new Error("Generation artifact changed; preserved");
      if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.fsPath && normalized(document.uri.fsPath) === normalized(file))) throw new Error("Generation contains user edits; preserved");
      fs.unlinkSync(file);
      onRemoved?.(file);
    }
    verifyRoot();
    const manifest = path.join(generation.directory, MANIFEST);
    const manifestStat = fileStat(manifest);
    if (manifestStat.isSymbolicLink() || !same(generation.manifestIdentity, manifestStat) || !generation.manifestBytes.equals(fs.readFileSync(manifest))) throw new Error("Generation manifest changed; preserved");
    fs.unlinkSync(manifest);
    onRemoved?.(manifest);
    // The verified inventory visits parents first, so remove it in reverse.
    for (const [relative, identity] of [...generation.directories].reverse()) {
      const directory = path.join(generation.directory, ...relative.split("/"));
      const now = fileStat(directory);
      if (now.isSymbolicLink() || !same(identity, now) || fs.readdirSync(directory).length) throw new Error("Generation directory changed; preserved");
      fs.rmdirSync(directory);
      onRemoved?.(directory);
    }
    const current = fileStat(generation.directory);
    if (!same(generation.identity, current) || fs.readdirSync(generation.directory).length) throw new Error("Generation directory changed; preserved");
    fs.rmdirSync(generation.directory);
    onRemoved?.(generation.directory);
    return true;
  }

  async function publishNow(packages: Packages, analysisId: unknown, isCurrent: (() => boolean) | undefined, managed: ManagedRoot, inputFingerprint?: string, savedSourceFingerprint?: string, operationManifest?: unknown, recoverOnly = false) {
    if (!managed.ownsSetting || typeof isCurrent !== "function" || isCurrent() !== true ||
        typeof inputFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(inputFingerprint) ||
        typeof savedSourceFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(savedSourceFingerprint)) return false;
    const stored = storeOperations(operationManifest);
    if (!stored) return false;
    await cleanupStagedGenerations(managed);
    verifyRoot();
    const groups = [...packages].filter(([, files]) => files.length).sort(([a], [b]) => a.localeCompare(b));
    if (groups.reduce((count, [, files]) => count + files.length, 0) > MAX_FILES) throw new Error("Too many generation artifacts");
    let totalStoredBytes = 0;
    const paths = new Set<string>();
    const outputFiles: FileDigest[] = [];
    for (const [packageName, files] of groups) {
      if (packageName !== "graphql_desk-stubs" && !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(packageName)) throw new Error("Invalid generated package name");
      const prefix = `${packageName.replaceAll(".", "/")}/`;
      for (const file of files) {
        const parts = file.relative_path.split("/");
        const textBytes = Buffer.byteLength(file.text, "utf8");
        const parserOverlayFile = packageName === "graphql_desk-stubs" && ["graphql_desk-stubs/__init__.pyi", "graphql_desk-stubs/typed_document.pyi",
          "graphql_desk-stubs/fragment_refs.pyi", "graphql_desk-stubs/testing.pyi", "graphql_desk-stubs/py.typed"].includes(file.relative_path);
        if (paths.has(file.relative_path) || !file.relative_path.startsWith(prefix) || !parserOverlayFile &&
        (parts.some((part, index) => !/^[A-Za-z_]\w*$/.test(part) && !(index === parts.length - 1 && /^[A-Za-z_]\w*\.pyi?$/.test(part))) || !/\.pyi?$/.test(file.relative_path)) ||
        textBytes > MAX_FILE_BYTES) throw new Error("Invalid or oversized generation artifact");
        const stored = renderOwnedAnalysisArtifact(packageName, file.relative_path.slice(prefix.length), file.text);
        totalStoredBytes += stored.length;
        if (totalStoredBytes > MAX_TOTAL_BYTES) throw new Error("Invalid or oversized generation artifact");
        paths.add(file.relative_path);
        outputFiles.push({ path: file.relative_path, sha256: digest(stored) });
      }
    }
    for (const file of paths) {
      if (file.endsWith(".py") && !paths.has(`${file}i`)) throw new Error("Runtime generation artifact is missing its paired stub");
    }
    outputFiles.sort((a, b) => a.path.localeCompare(b.path));
    const outputFingerprint = digest(Buffer.from(JSON.stringify(outputFiles)));
    const previous = normalized(path.resolve(workspace, managed.selectedSetting));
    verifyRoot();
    const encodeManifest = (id: string, sequence: number) => {
      const manifest = { owner: "graphql-desk-analysis-generation", format: stored.format, id, sequence,
        analysisId: typeof analysisId === "string" && analysisId.length <= 256 ? analysisId : null, operationManifest: stored.value,
        inputFingerprint, savedSourceFingerprint, artifactFingerprint: outputFingerprint, files: outputFiles };
      const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8");
      if (manifestBytes.length > MAX_GENERATION_MANIFEST_BYTES) throw new Error("Oversized generation manifest");
      return manifestBytes;
    };
    const select = async (target: ReadGeneration, expectedSetting?: string) => {
      const accepted = await managed.selectGeneration(target.directory, isCurrent, target, expectedSetting);
      // Live callers treat false as an unchanged selection and publish diagnostics.
      if (!accepted && !recoverOnly && isCurrent()) throw new Error("Generation selection rejected");
      return accepted;
    };
    const allowRefresh = !recoverOnly && !!managed.stagingEntries;
    const candidates = currentGenerations(managed, { key: { inputFingerprint, savedSourceFingerprint,
      artifactFingerprint: outputFingerprint, operationFingerprint: stored.fingerprint,
      allowRefresh } });
    const selected = candidates.find(item => normalized(item.directory) === previous);
    const exact = (item: ReadGeneration) => item.manifest.inputFingerprint === inputFingerprint &&
      item.manifest.savedSourceFingerprint === savedSourceFingerprint && item.operationFingerprint === stored.fingerprint;
    const reusable = selected && exact(selected) ? selected : candidates.find(exact);
    // An undo can restore the same package at a newer source version. Refresh
    // only its receipt, leaving both file trees readable throughout the switch.
    const inactive = allowRefresh && !selected && !reusable
      ? candidates.find(item => !generationOpen(item) && item.manifest.format === stored.format) : undefined;
    const active = inactive && selectedProof && selectedAndOwned(managed, selectedProof.directory, selectedProof.manifestFingerprint)
      ? selectedProof : undefined;
    const target = active ? inactive : selected;
    if (allowRefresh && target && target.manifest.format === stored.format && !exact(target) && target.manifestIdentity.nlink === 1n &&
        !openFile(path.join(target.directory, MANIFEST)) && !managed.stagingEntries?.()[target.manifest.id]) {
      const bytes = operationsBytes(stored.value);
      const operations = readOperations(stored.format, stored.value, bytes);
      if (!operations || digest(bytes) !== stored.fingerprint) throw new Error("Operation manifest changed before refresh");
      for (const group of operations) for (const operation of group.operations) {
        if (operation.declaration_path && !paths.has(operation.declaration_path)) throw new Error("Generation operation declaration is missing");
      }
      const expectedSetting = managed.selectedSetting;
      const updated = await refreshReceipt(managed, target, encodeManifest(target.manifest.id, target.manifest.sequence),
        isCurrent, selected ? undefined : active);
      if (!updated || !isCurrent()) return false;
      if (!selected && !await select(updated, expectedSetting)) return false;
      if (isCurrent()) rememberSelection(updated, analysisId);
      return true;
    }
    if (reusable) {
      if (isCurrent() !== true) return false;
      const changed = normalized(reusable.directory) !== previous;
      if (changed && !await select(reusable)) return false;
      if (!recoverOnly && isCurrent() === true) rememberSelection(reusable, analysisId);
      return changed;
    }
    if (recoverOnly) return false;
    // Leftover directories are never adopted, but their names still reserve their sequence.
    const diskSequences = fs.readdirSync(generationsRoot).map(name => {
      const match = /^g-(\d+)-[0-9a-f-]{36}$/.exec(name);
      const value = match ? Number(match[1]) : NaN;
      return Number.isSafeInteger(value) ? value : 0;
    });
    const sequence = Math.max(0, ...diskSequences) + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("Analysis generation sequence is exhausted");
    const id = `g-${sequence}-${randomUUID()}`;
    const directory = path.join(generationsRoot, id);
    // The final reader must verify exactly the artifacts admitted before staging.
    const manifestBytes = encodeManifest(id, sequence);
    const stagingToken = randomUUID();
    const markerPath = path.join(generationsRoot, `${id}${STAGING_SUFFIX}`);
    const markerTemporaryName = `.graphql-desk-${stagingToken}-marker-${randomUUID()}.tmp`;
    const markerTemporary = path.join(generationsRoot, markerTemporaryName);
    const stagingFiles = [...outputFiles].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const markerBytes = Buffer.from(`${JSON.stringify({
      owner: "graphql-desk-analysis-staging",
      format: STAGING_FORMAT,
      id,
      sequence,
      token: stagingToken,
      files: stagingFiles,
    }, null, 2)}\n`, "utf8");
    const markerFingerprint = digest(markerBytes);
    let markerIdentity;
    if (isCurrent() !== true) return false;
    verifyRoot();
    const handles: ReturnType<typeof createOwnedAnalysisArtifacts>[] = [];
    let completed = false;
    let manifestTemporary: string | undefined;
    let temporaryIdentity: fs.BigIntStats | undefined;
    let stagingRecorded = false;
    try {
      if (!await managed.recordStaging(directory, markerFingerprint, markerTemporaryName)) {
        const retained = managed.stagingEntries?.()?.[id]?.fingerprint === markerFingerprint;
        throw new Error(`Could not record staging ownership (stubPathOwned=${managed.stillOwnsSetting?.() === true}; markerRetained=${retained})`);
      }
      stagingRecorded = true;
      if (isCurrent() !== true) return false;
      verifyRoot();
      const markerDescriptor = fs.openSync(markerTemporary, "wx");
      try { fs.writeFileSync(markerDescriptor, markerBytes); fs.fsyncSync(markerDescriptor); }
      finally { fs.closeSync(markerDescriptor); }
      fs.linkSync(markerTemporary, markerPath);
      markerIdentity = fileStat(markerPath);
      fs.unlinkSync(markerTemporary);
      if (isCurrent() !== true) return false;
      verifyRoot();
      fs.mkdirSync(directory);
      const directoryIdentity = fileStat(directory);
      for (const [packageName, files] of groups) {
        if (isCurrent() !== true) return false;
        handles.push(createOwnedAnalysisArtifacts(vscode, workspace, directory, packageName, files, stagingToken,
          { generationByteLimit: MAX_TOTAL_BYTES }));
      }
      if (isCurrent() !== true) return false;
      verifyRoot();
      manifestTemporary = path.join(directory, `.graphql-desk-${stagingToken}-manifest-${randomUUID()}.tmp`);
      const descriptor = fs.openSync(manifestTemporary, "wx");
      temporaryIdentity = fs.fstatSync(descriptor, { bigint: true });
      try { fs.writeFileSync(descriptor, manifestBytes); fs.fsyncSync(descriptor); }
      finally { fs.closeSync(descriptor); }
      if (isCurrent() !== true) return false;
      fs.renameSync(manifestTemporary, path.join(directory, MANIFEST));
      const verified = generationFiles(vscode, workspace, directory);
      if (!verified.manifestBytes.equals(manifestBytes)) throw new Error("Generation manifest changed before registration");
      completed = true;
      if (isCurrent() !== true) return false;
      verifyRoot();
      if (!await managed.recordGeneration(directory, verified.manifestFingerprint)) return false;
      verifyRoot();
      const currentMarker = fileStat(markerPath);
      if (!markerIdentity || !same(markerIdentity, currentMarker) || !markerBytes.equals(fs.readFileSync(markerPath)) || hasDirtyDocument(markerPath)) throw new Error("Analysis staging marker changed or is open with unsaved edits; preserved");
      fs.unlinkSync(markerPath);
      await managed.forgetStaging(directory, digest(markerBytes));
      if (isCurrent() !== true) return false;
      const priorSelection = normalized(path.resolve(workspace, managed.selectedSetting));
      if (!await select(verified)) return false;
      if (isCurrent() === true) rememberSelection(verified, analysisId);
      // Recovery can select an older generation. Keep the actual predecessor across this switch.
      const retained = currentGenerations(managed);
      if (!retained.some(item => item.directory === directory && item.manifestFingerprint === verified.manifestFingerprint)) return true;
      const others = retained.filter(item => item.directory !== directory);
      const predecessor = others.find(item => normalized(item.directory) === priorSelection) ?? others[0];
      for (const old of others) {
        if (old === predecessor) continue;
        try {
          // Persisting each removal yields to setting changes and newer analysis requests.
          if (isCurrent() !== true || !managed.ownsSetting || managed.stillOwnsSetting?.() === false ||
              path.resolve(workspace, managed.selectedSetting) !== directory ||
              !managed.ownsGeneration(directory, verified.manifestFingerprint)) break;
          if (!managed.ownsGeneration(old.directory, old.manifestFingerprint) ||
              managed.stagingEntries?.()[old.manifest.id]?.refreshOf !== undefined) continue;
          if (removeGeneration(old)) await managed.forgetGeneration(old.directory, old.manifestFingerprint);
        } catch { /* Keep any generation whose ownership is no longer exact. */ }
      }
      return true;
    } finally {
      // Cancellation during staging needs the same ownership checks as a failed write.
      if (!completed) {
        if (manifestTemporary) try {
          const stat = fileStat(manifestTemporary);
          const bytes = fs.readFileSync(manifestTemporary);
          if (!stat.isSymbolicLink() && stat.isFile() && temporaryIdentity && same(temporaryIdentity, stat) &&
              bytes.length <= manifestBytes.length && manifestBytes.subarray(0, bytes.length).equals(bytes) &&
              !vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.fsPath && normalized(document.uri.fsPath) === normalized(manifestTemporary!))) fs.unlinkSync(manifestTemporary);
        } catch { /* Preserve unverified staging data. */ }
        for (const handle of handles.reverse()) try { await handle.cleanup(); } catch { /* Preserve any changed artifact. */ }
        try { await cleanupStagedGeneration(managed, `${id}${STAGING_SUFFIX}`); } catch { /* Preserve incomplete or changed staging data for manual inspection. */ }
        if (markerIdentity && !fs.existsSync(directory)) try {
          verifyRoot();
          const current = fileStat(markerPath);
          const bytes = fs.readFileSync(markerPath);
          if (same(markerIdentity, current) && bytes.length <= markerBytes.length && markerBytes.subarray(0, bytes.length).equals(bytes) && !hasDirtyDocument(markerPath)) fs.unlinkSync(markerPath);
        } catch { /* Preserve unverified marker bytes. */ }
        if (stagingRecorded && !fs.existsSync(markerPath) && !fs.existsSync(directory)) {
          if (cleanupStagingTemporary(managed, id, digest(markerBytes))) {
            await managed.forgetStaging(directory, digest(markerBytes));
          }
        } else if (stagingRecorded && fs.existsSync(markerPath)) {
          try {
            const existing = readStagingMarker(markerPath, id);
            if (existing.fingerprint !== digest(markerBytes) && cleanupStagingTemporary(managed, id, digest(markerBytes))) {
              await managed.forgetStaging(directory, digest(markerBytes));
            }
          } catch {
            if (cleanupStagingTemporary(managed, id, digest(markerBytes))) {
              await managed.forgetStaging(directory, digest(markerBytes));
            }
          }
        }
      }
    }
  }

  function serialize<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    const pending = publicationQueue.then(operation, operation);
    publicationQueue = pending.catch(() => {});
    return pending;
  }

  return {
    publish: (...args: Parameters<typeof publishNow>) => serialize(() => publishNow(...args)),
    recover: (managed: ManagedRoot, packages: Packages, isCurrent?: () => boolean, input?: string, saved?: string, operations?: unknown) =>
      serialize(() => publishNow(packages, null, isCurrent, managed, input, saved, operations, true)),
    current: currentGenerations,
    verification,
  };
}

export = { createAnalysisGenerations, generationFiles, validOperationManifest, isGenerationManifestFormat, GENERATIONS_TO_KEEP,
  MAX_GENERATION_MANIFEST_BYTES, MAX_OPERATION_MANIFEST_BYTES, openIdentities, nativeKey };
