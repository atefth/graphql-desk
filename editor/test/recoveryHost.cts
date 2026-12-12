import assert = require("node:assert/strict");
import fs = require("node:fs/promises");
import path = require("node:path");
import vscode = require("vscode");
import type generations = require("../src/analysisGenerations");

export type HostResult = {
  host: string;
  lifecycle: Record<string, unknown>;
  outcome?: string;
  error?: string;
};

export type PublishedManifest = ReturnType<typeof generations.generationFiles>["manifest"];

// These hosts share run-host's consumer.py. Declaration names may change across edits.
export function consumerStubPath(root: string, manifest: PublishedManifest, name: "Pick" | "Other" = "Pick") {
  // Startup can briefly select an intentionally empty generation before analysis.
  if (typeof manifest.analysisId === "string" && /^quarantine-startup-\d+$/.test(manifest.analysisId) &&
      manifest.files.length === 0 && manifest.operationManifest.length === 0) return null;
  const binding = name === "Pick" ? "doc" : "other_doc";
  const matches = manifest.operationManifest.filter(group => group.generated_package === "graphql_desk_generated")
    .flatMap(group => group.operations).filter(item => item.owner.module.module === "consumer" && item.binding === binding);
  assert.equal(matches.length, 1, "Expected exactly one consumer." + binding + " operation");
  const operation = matches[0];
  assert.equal(operation.operation_name, name);
  const relative = operation.declaration_path;
  // A failed quarantine drops every declaration while retaining the unavailable records.
  if (relative === null && operation.status === "unavailable") return null;
  assert.ok(relative);
  assert.match(relative, /^graphql_desk_generated\/_documents\/default\/\w+\.pyi$/);
  assert.equal(manifest.files.filter(item => item.path === relative).length, 1, relative);
  return path.join(root, relative);
}

export async function consumerStub(root: string, name: "Pick" | "Other" = "Pick") {
  try {
    const manifest: PublishedManifest = JSON.parse(await fs.readFile(path.join(root, "complete.json"), "utf8"));
    const file = consumerStubPath(root, manifest, name);
    return file ? await fs.readFile(file, "utf8") : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; // Publication may still be in progress.
    throw error;
  }
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  assert.ok(value, `Missing host test environment variable ${name}`);
  return value;
}

export async function until(check: () => boolean | Promise<boolean>, label: string, timeout: number) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(label);
}

export async function hoverText(uri: vscode.Uri, position: vscode.Position) {
  const items = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", uri, position);
  return (items ?? []).flatMap(item => item.contents.map(content =>
    typeof content === "string" ? content : content.value)).join("\n");
}
