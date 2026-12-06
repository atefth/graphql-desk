import assert = require("node:assert/strict");
import path = require("node:path");
import { spawnSync } from "node:child_process";

type FixtureModule = { project: string; module: string; uri: string; version: number; source: string; is_package: boolean };
type FixtureSchema = { project: string; schema_name: string; uri: string; version: number; token: string; format: string; text: string };
type FixtureOptions = {
  uri?: string; version?: number; modules?: FixtureModule[];
  schemaNames?: string[]; defaultSchema?: string | null;
  factories?: { module: string; export: string; schema_name: string; fragment_composition?: boolean }[];
  includeDefaultSchema?: boolean; schemaUri?: string; schemaVersion?: number; schemaToken?: string;
  schemaFormat?: string; schema?: string; schemas?: FixtureSchema[];
};

const root = path.resolve(__dirname, "../..");
const python = process.env.GRAPHQL_DESK_PYTHON ?? path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
export const schema = `
"Available colors" enum Color { RED BLUE }
"User filter" input Filter { "Filter color" color: Color = RED }
"Tag a query" directive @tag("Tag argument" value: String) on QUERY
"A user" type User { id: ID! "Display name" name: String! old: String @deprecated(reason:"Use name") }
type Query { "Current user" user(id: ID = "1", color: Color, filter: Filter): User }
`;

export function bundle(source: string, extra: FixtureOptions = {}) {
  const request = {
    request_id: "features-1",
    modules: [{ project: "p", module: "main", uri: extra.uri ?? "file:///workspace/main.py", version: extra.version ?? 1, source, is_package: false }, ...(extra.modules ?? [])],
    bindings: [{ project: "p", schemas: extra.schemaNames ?? ["default"], default_schema: extra.defaultSchema === undefined ? "default" : extra.defaultSchema,
      factories: (extra.factories ?? []).map(factory => ({ fragment_composition: false, ...factory })), type_mappings: [] }],
    schemas: [...(extra.includeDefaultSchema === false ? [] : [{ project: "p", schema_name: "default", uri: extra.schemaUri ?? "file:///workspace/schema.graphql", version: extra.schemaVersion ?? 2,
      token: extra.schemaToken ?? "schema-2", format: extra.schemaFormat ?? "sdl", text: extra.schema ?? schema }]), ...(extra.schemas ?? [])],
  };
  const result = spawnSync(python, ["-I", "-X", "utf8", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from graphql_desk.editor_analysis import analyze_editor_json; sys.stdout.write(analyze_editor_json(sys.stdin.read()))",
    path.join(root, "src")],
    { input: JSON.stringify(request), encoding: "utf8", cwd: root });
  assert.equal(result.status, 0, result.stderr);
  const response: unknown = JSON.parse(result.stdout);
  return { request, response };
}

export function document(value: ReturnType<typeof bundle>) {
  const item = value.request.modules[0];
  return { uri: item.uri, version: item.version, text: item.source };
}

export function options(value: ReturnType<typeof bundle>, extra: Record<string, unknown> = {}) {
  return { analyze: async () => value, isCurrent: async () => true, isTrusted: () => true, ...extra };
}
