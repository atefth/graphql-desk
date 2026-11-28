import assert = require("node:assert/strict");
import vscode = require("vscode");

export type HostResult = {
  host: string;
  lifecycle: Record<string, unknown>;
  outcome?: string;
  error?: string;
};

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
