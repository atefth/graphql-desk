import fs = require("node:fs");
import path = require("node:path");
import type { ConfigurationTarget, WorkspaceFolder } from "vscode";
const { MAX_GENERATION_MANIFEST_BYTES, isGenerationManifestFormat }: typeof import("./analysisGenerations") = require("./analysisGenerations");

type StubPathHost = Pick<typeof import("vscode"), "workspace" | "ConfigurationTarget">;
type StubLayers = { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown };
type StubConfiguration = {
  inspect?(key: string): StubLayers | undefined;
  get(key: string, fallback: string): string;
  update(key: string, value: string | undefined, target: ConfigurationTarget, check?: () => boolean): PromiseLike<void> | void;
};
type WorkspaceState = {
  get?<T>(key: string): T | undefined;
  update?(key: string, value: unknown): PromiseLike<void> | void;
};
type OwnerRecord = {
  base?: string;
  current?: string;
  currentPresent?: boolean;
  pending?: boolean;
  previous?: string;
  previousPresent?: boolean;
};
type GenerationRecords = Record<string, string>;
type StagingRecords = Record<string, { fingerprint?: string; markerTemporary?: string; refreshOf?: string }>;
type GenerationVerification = {
  directory: string;
  manifest: { owner: string; format: number; id: string; artifactFingerprint: string };
  manifestFingerprint: string;
  verify(): GenerationVerification;
};
type StubPathOptions = {
  config?: StubConfiguration;
  baseSetting?: string;
  stateSuffix?: string;
  forceOwned?: boolean;
  isDirty?: () => boolean;
  restoreOnRelease?: boolean;
  restoreSetting?: string;
};

const { createHash }: typeof import("node:crypto") = require("node:crypto");

const markerName = /^\.graphql-desk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-marker-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/i;
const receiptName = /^\.graphql-desk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-receipt-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/;
const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const inside = (root: string, value: string) => {
  const relative = path.relative(root, value);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};
const stateUpdateQueues = new WeakMap<WorkspaceState, Map<string, Promise<unknown>>>();

function serializeStateUpdate<T>(workspaceState: WorkspaceState | undefined, key: string, update: () => T | PromiseLike<T>) {
  if (!workspaceState || (typeof workspaceState !== "object" && typeof workspaceState !== "function")) return Promise.resolve().then(update);
  let queues = stateUpdateQueues.get(workspaceState);
  if (!queues) stateUpdateQueues.set(workspaceState, queues = new Map());
  const pending = (queues.get(key) ?? Promise.resolve()).then(update, update);
  queues.set(key, pending.catch(() => {}));
  return pending;
}

function updateManagedState(workspaceState: WorkspaceState | undefined, key: string, value: unknown, check = () => true) {
  return serializeStateUpdate(workspaceState, key, () => {
    if (check() !== true) throw new Error("Managed state changed; preserved");
    return workspaceState?.update?.(key, value);
  });
}

function isManagedGeneration(workspace: string, setting: string, baseSetting = ".graphql-desk/typings") {
  const relative = setting.replaceAll("\\", "/");
  const prefix = baseSetting.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${prefix}/generations/(g-\\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`).exec(relative);
  if (!match) return false;
  const directory = path.resolve(workspace, ...relative.split("/"));
  if (!inside(path.join(workspace, ...baseSetting.split("/").concat("generations")), directory)) return false;
  let current = workspace;
  try {
    for (const part of path.relative(workspace, directory).split(path.sep)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    const manifestPath = path.join(directory, "complete.json");
    const stat = fs.lstatSync(manifestPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GENERATION_MANIFEST_BYTES) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return manifest?.owner === "graphql-desk-analysis-generation" && isGenerationManifestFormat(manifest.format) &&
      manifest.id === match[1] && Number.isSafeInteger(manifest.sequence) && Array.isArray(manifest.files) &&
      Array.isArray(manifest.operationManifest) && /^[a-f0-9]{64}$/.test(manifest.inputFingerprint) &&
      /^[a-f0-9]{64}$/.test(manifest.artifactFingerprint);
  } catch { return false; }
}

async function createManagedStubPath(
  vscode: StubPathHost, folder: WorkspaceFolder | undefined, workspaceState?: WorkspaceState, options: StubPathOptions = {},
) {
  if (!folder || folder.uri.scheme !== "file" || !path.isAbsolute(folder.uri.fsPath) || !vscode.workspace.isTrusted) throw new Error("Trusted file workspace required");
  const workspace = path.resolve(folder.uri.fsPath);
  const config = (options.config ?? vscode.workspace.getConfiguration("python", folder.uri)) as StubConfiguration;
  const managedBase = options.baseSetting ?? ".graphql-desk/typings";
  const suffix = options.stateSuffix ?? "";
  const inspection = config.inspect?.("analysis.stubPath");
  let expectedSettings = JSON.stringify([inspection?.globalValue, inspection?.workspaceValue, inspection?.workspaceFolderValue]);
  const explicitlyConfigured = inspection && [inspection.globalValue, inspection.workspaceValue, inspection.workspaceFolderValue].some(value => value !== undefined);
  const configured = explicitlyConfigured
    ? config.get("analysis.stubPath", "") : "";
  let setting = typeof configured === "string" ? configured.trim() : "";
  const keys = managedStateKeys(workspace, suffix);
  const { stateKey, generationStateKey, stagingStateKey } = keys;
  const previousOwner = workspaceState?.get?.<OwnerRecord>(stateKey);
  const inspectedSettings = [inspection?.globalValue, inspection?.workspaceValue, inspection?.workspaceFolderValue]
    .filter(value => value !== undefined);
  const selectedWorkspaceSetting = (inspection?.workspaceValue === setting || inspection?.workspaceFolderValue === setting) &&
    inspectedSettings.every(value => value === setting);
  const owned = Boolean(previousOwner?.base === managedBase &&
    (previousOwner.current === setting || (previousOwner.pending === true && previousOwner.previous === setting)) ||
    !previousOwner && selectedWorkspaceSetting && isManagedGeneration(workspace, setting, managedBase));
  let settingPresent = ownedSettingPresent(previousOwner, setting, explicitlyConfigured);
  if (options.forceOwned === true && previousOwner && !owned) throw new Error("Pyright stubPath ownership changed; preserved");
  let ownsSetting = options.forceOwned === true || owned;
  let baseSetting = owned ? previousOwner?.base ?? managedBase : ownsSetting ? managedBase : setting;
  const ownsCurrentValue = (expected: string) => {
    const current = config.inspect?.("analysis.stubPath");
    if (current) {
      // VS Code may serialize a WorkspaceFolder target as workspaceValue for a
      // single-folder workspace. Compare the effective explicit layer so an owned
      // empty override remains distinct from an inherited nonempty setting.
      const value = current.workspaceFolderValue !== undefined ? current.workspaceFolderValue :
        current.workspaceValue !== undefined ? current.workspaceValue : current.globalValue ?? "";
      return value === expected;
    }
    return config.get("analysis.stubPath", "") === expected;
  };
  const ownershipError = () => `Pylance stubPath ownership changed; preserved (expected ${JSON.stringify(setting)}, actual ${JSON.stringify(config.inspect?.("analysis.stubPath"))})`;
  const dirtySettings = () => {
    const target = path.join(workspace, ".vscode", "settings.json");
    const workspaceFile = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : null;
    return vscode.workspace.textDocuments?.some(document => document.isDirty &&
      document.uri.scheme === "file" && document.uri.fsPath &&
      (normalized(document.uri.fsPath) === normalized(target) || (workspaceFile && normalized(document.uri.fsPath) === normalized(workspaceFile))));
  };
  if (!setting && explicitlyConfigured && options.forceOwned !== true) {
    setting = "typings";
  } else if (!setting && options.forceOwned !== true) {
    if (dirtySettings()) throw new Error("Dirty workspace settings; preserved");
    setting = "";
    ownsSetting = true;
    baseSetting = ".graphql-desk/typings";
    settingPresent = false;
    await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting, currentPresent: false });
  }
  if (options.forceOwned === true && !previousOwner) {
    const dirty = options.isDirty?.();
    if (dirty) throw new Error("Dirty Pyright config buffer; preserved");
    await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting, currentPresent: settingPresent });
  }
  if (ownsSetting && !inside(workspace, path.resolve(workspace, baseSetting))) throw new Error("Owned Pylance stubPath is outside the workspace; preserved");
  let userSettingActive = !ownsSetting && Boolean(explicitlyConfigured);
  const root = path.resolve(workspace, ownsSetting ? baseSetting : setting);
  if (!inside(workspace, root)) throw new Error("Configured Pylance stubPath is outside the workspace; preserved");
  const created: [string, fs.Stats][] = [];
  let selectionQueue: Promise<unknown> = Promise.resolve();
  const settingsSnapshot = () => {
    const value = config.inspect?.("analysis.stubPath") ?? {};
    return JSON.stringify([value.globalValue, value.workspaceValue, value.workspaceFolderValue]);
  };
  const serializeSelection = <T>(operation: () => T | PromiseLike<T>) => {
    const pending = selectionQueue.then(operation, operation);
    selectionQueue = pending.catch(() => {});
    return pending;
  };
  const revokeForRouting = async () => {
    ownsSetting = false;
    userSettingActive = false;
    await serializeStateUpdate(workspaceState, generationStateKey, () => {});
    await serializeStateUpdate(workspaceState, stagingStateKey, () => {});
  };
  try {
    const relative = path.relative(workspace, root);
    let current = workspace;
    const workspaceStat = fs.lstatSync(current);
    if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) throw new Error("Workspace path is not a directory");
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Pylance stubPath is not a safe directory");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        fs.mkdirSync(current);
        created.push([current, fs.lstatSync(current)]);
      }
    }
    return {
      root,
      get ownsSetting() { return ownsSetting; },
      get selectedSetting() { return setting; },
      routingSettingsCurrent() { return settingsSnapshot() === expectedSettings; },
      customSettingCurrent() {
        return userSettingActive && settingsSnapshot() === expectedSettings && !dirtySettings();
      },
      revokeForRouting,
      waitForGenerationSelection() { return selectionQueue; },
      checkSettingOwnership(check: () => boolean | PromiseLike<boolean> = () => true) {
        return serializeSelection(() => ownsSetting && ownsCurrentValue(setting) && check());
      },
      stillOwnsSetting() { return ownsSetting && ownsCurrentValue(setting); },
      ownsGeneration(directory: string, manifestFingerprint: string) {
        const target = path.resolve(directory);
        const generations = path.join(root, "generations");
        if (!ownsSetting || !inside(generations, target) || target === generations || !/^[a-f0-9]{64}$/.test(manifestFingerprint ?? "")) return false;
        const records = workspaceState?.get?.<GenerationRecords>(generationStateKey);
        return records?.[path.basename(target)] === manifestFingerprint;
      },
      recordGeneration(directory: string, manifestFingerprint: string, receipt?: { refreshOf: string; markerTemporary: string }) {
        const target = path.resolve(directory);
        const generations = path.join(root, "generations");
        if (!ownsSetting || !ownsCurrentValue(setting) || !inside(generations, target) || target === generations ||
            !/^g-[0-9]+-[0-9a-f-]{36}$/i.test(path.basename(target)) || !/^[a-f0-9]{64}$/.test(manifestFingerprint ?? "")) return Promise.resolve(false);
        const record = async () => {
          if (!ownsSetting || !ownsCurrentValue(setting)) return false;
          const current = workspaceState?.get?.<GenerationRecords>(generationStateKey);
          const records = current && typeof current === "object" && !Array.isArray(current) ? current : {};
          const id = path.basename(target);
          const pending = workspaceState?.get?.<StagingRecords>(stagingStateKey)?.[id];
          if (receipt && (!vscode.workspace.isTrusted || records[id] !== receipt.refreshOf ||
              pending?.refreshOf !== receipt.refreshOf || pending.markerTemporary !== receipt.markerTemporary ||
              pending.fingerprint !== manifestFingerprint || settingsSnapshot() !== expectedSettings ||
              dirtySettings() || options.isDirty?.())) return false;
          if (!receipt && pending?.refreshOf !== undefined) return false;
          await workspaceState?.update?.(generationStateKey, { ...records, [id]: manifestFingerprint });
          return this.ownsGeneration(target, manifestFingerprint);
        };
        return serializeStateUpdate(workspaceState, generationStateKey, () => receipt
          ? serializeStateUpdate(workspaceState, stagingStateKey, record) : record());
      },
      forgetGeneration(directory: string, manifestFingerprint: string) {
        const target = path.resolve(directory);
        const current = workspaceState?.get?.<GenerationRecords>(generationStateKey);
        if (!ownsSetting || !inside(path.join(root, "generations"), target) || current?.[path.basename(target)] !== manifestFingerprint) return Promise.resolve(false);
        const forget = async () => {
          if (!ownsSetting) return false;
          const records = workspaceState?.get?.<GenerationRecords>(generationStateKey);
          if (records?.[path.basename(target)] !== manifestFingerprint) return false;
          const next = { ...records };
          delete next[path.basename(target)];
          await workspaceState?.update?.(generationStateKey, next);
          return true;
        };
        return serializeStateUpdate(workspaceState, generationStateKey, forget);
      },
      ownsStaging(directory: string, markerFingerprint: string) {
        const target = path.resolve(directory);
        const generations = path.join(root, "generations");
        if (!ownsSetting || !inside(generations, target) || target === generations || !/^[a-f0-9]{64}$/.test(markerFingerprint ?? "")) return false;
        const records = workspaceState?.get?.<StagingRecords>(stagingStateKey);
        const entry = records?.[path.basename(target)];
        return entry?.fingerprint === markerFingerprint && entry.refreshOf === undefined &&
          (entry.markerTemporary === undefined || markerName.test(entry.markerTemporary));
      },
      stagingEntries(): StagingRecords {
        if (!ownsSetting) return {};
        const records = workspaceState?.get?.<StagingRecords>(stagingStateKey);
        return records && typeof records === "object" && !Array.isArray(records)
          ? Object.fromEntries(Object.entries(records).map(([id, entry]) => [id, entry && typeof entry === "object" ? { ...entry } : entry]))
          : {};
      },
      recordStaging(directory: string, markerFingerprint: string, markerTemporary: string, refreshOf?: string,
        active?: Pick<GenerationVerification, "directory" | "manifestFingerprint">) {
        const target = path.resolve(directory);
        const generations = path.join(root, "generations");
        const id = path.basename(target);
        if (path.dirname(target) !== generations || !/^g-[0-9]+-[0-9a-f-]{36}$/i.test(id) ||
            typeof markerFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(markerFingerprint) ||
            refreshOf !== undefined && (typeof refreshOf !== "string" || !/^[a-f0-9]{64}$/.test(refreshOf)) ||
            typeof markerTemporary !== "string" || !(refreshOf === undefined ? markerName : receiptName).test(markerTemporary)) return Promise.resolve(false);
        const current = () => vscode.workspace.isTrusted && (refreshOf === undefined ||
          path.resolve(workspace, setting) === (active?.directory ?? target) && this.ownsGeneration(target, refreshOf) &&
          (!active || this.ownsGeneration(active.directory, active.manifestFingerprint)) &&
          settingsSnapshot() === expectedSettings && !dirtySettings() && !options.isDirty?.());
        const record = async () => {
          if (!ownsSetting) throw new Error("Managed stubPath is not owned; preserved");
          if (!ownsCurrentValue(setting)) throw new Error(ownershipError());
          const records = workspaceState?.get?.<StagingRecords>(stagingStateKey) ?? {};
          if (!current() || typeof records !== "object" || Array.isArray(records) || Object.hasOwn(records, id)) return false;
          const entry = { fingerprint: markerFingerprint, markerTemporary };
          await workspaceState?.update?.(stagingStateKey, { ...records, [id]: refreshOf === undefined ? entry : { ...entry, refreshOf } });
          const saved = workspaceState?.get?.<StagingRecords>(stagingStateKey)?.[id];
          if (!ownsSetting || !ownsCurrentValue(setting) || !current() || saved?.fingerprint !== markerFingerprint ||
              saved.markerTemporary !== markerTemporary || saved.refreshOf !== refreshOf) throw new Error("Staging ownership record did not persist; preserved");
          return true;
        };
        const stage = () => serializeStateUpdate(workspaceState, stagingStateKey, record);
        // Receipt staging depends on the target and current selection remaining owned.
        return serializeSelection(() => refreshOf === undefined ? stage() : serializeStateUpdate(workspaceState, generationStateKey, stage));
      },
      forgetStaging(directory: string, markerFingerprint: string) {
        const target = path.resolve(directory);
        const current = workspaceState?.get?.<StagingRecords>(stagingStateKey);
        if (!ownsSetting || !inside(path.join(root, "generations"), target) || current?.[path.basename(target)]?.fingerprint !== markerFingerprint) return Promise.resolve(false);
        const forget = async () => {
          if (!ownsSetting) return false;
          const records = workspaceState?.get?.<StagingRecords>(stagingStateKey);
          if (records?.[path.basename(target)]?.fingerprint !== markerFingerprint) return false;
          const next = { ...records };
          delete next[path.basename(target)];
          await workspaceState?.update?.(stagingStateKey, next);
          return true;
        };
        return serializeStateUpdate(workspaceState, stagingStateKey, forget);
      },
      selectGeneration(generationRoot: string, isCurrent = () => true, verification?: GenerationVerification, expectedSetting?: string) {
        const select = async () => {
          if (!ownsSetting || typeof isCurrent !== "function" || isCurrent() !== true) return false;
          if (expectedSetting !== undefined && setting !== expectedSetting) return false;
          const target = path.resolve(generationRoot);
          const generations = path.join(root, "generations");
          if (!inside(generations, target) || target === generations) throw new Error("Invalid managed generation path");
          if (verification?.directory !== target || verification.manifest?.owner !== "graphql-desk-analysis-generation" ||
              !isGenerationManifestFormat(verification.manifest.format) || verification.manifest.id !== path.basename(target) ||
              !this.ownsGeneration(target, verification.manifestFingerprint) || typeof verification.verify !== "function") throw new Error("Managed generation is not fully verified");
          const verifyGeneration = () => {
            const current = verification.verify();
            if (current.directory !== target || current.manifest.id !== verification.manifest.id ||
                current.manifest.artifactFingerprint !== verification.manifest.artifactFingerprint ||
                current.manifestFingerprint !== verification.manifestFingerprint || !this.ownsGeneration(target, current.manifestFingerprint)) throw new Error("Managed generation changed; preserved");
          };
          verifyGeneration();
          let current = workspace;
          for (const part of path.relative(workspace, target).split(path.sep).filter(Boolean)) {
            current = path.join(current, part);
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Managed generation is not a safe directory");
          }
          if (!ownsCurrentValue(setting)) throw new Error(ownershipError());
          const targetSetting = path.relative(workspace, target).split(path.sep).join("/");
          const settingsPath = path.join(workspace, ".vscode", "settings.json");
          const workspaceFile = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : null;
          const dirty = vscode.workspace.textDocuments?.some(document => document.isDirty && document.uri.scheme === "file" && document.uri.fsPath &&
            (normalized(document.uri.fsPath) === normalized(settingsPath) || (workspaceFile && normalized(document.uri.fsPath) === normalized(workspaceFile)))) ||
            options.isDirty?.();
          if (dirty) throw new Error("Dirty workspace settings; preserved");
          const oldSetting = setting;
          const oldSettingPresent = settingPresent;
          try {
            setting = targetSetting;
            settingPresent = true;
            await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting,
              previous: oldSetting, previousPresent: oldSettingPresent, pending: true });
            verifyGeneration();
            if (!ownsCurrentValue(oldSetting)) throw new Error(ownershipError());
            verifyGeneration();
            if (options.config) {
              await config.update("analysis.stubPath", targetSetting, vscode.ConfigurationTarget.WorkspaceFolder,
                () => { verifyGeneration(); return isCurrent() === true; });
            } else {
              await config.update("analysis.stubPath", targetSetting, vscode.ConfigurationTarget.WorkspaceFolder);
            }
            verifyGeneration();
            await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting, currentPresent: true });
            settingPresent = true;
            if (isCurrent() !== true && ownsCurrentValue(targetSetting)) {
              setting = oldSetting;
              await config.update("analysis.stubPath", oldSettingPresent ? oldSetting : undefined, vscode.ConfigurationTarget.WorkspaceFolder);
              settingPresent = oldSettingPresent;
              await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting, currentPresent: settingPresent });
              return false;
            }
            if (!ownsCurrentValue(targetSetting)) throw new Error(ownershipError());
            const current = config.inspect?.("analysis.stubPath") ?? {};
            const expected: unknown[] = JSON.parse(expectedSettings);
            const layer = current.workspaceFolderValue === targetSetting ? 2 : current.workspaceValue === targetSetting ? 1 : null;
            if (layer === null) throw new Error(ownershipError());
            // An owned write cannot adopt concurrent changes to hidden user layers.
            expected[layer] = targetSetting;
            if (vscode.workspace.workspaceFolders?.length === 1 && !vscode.workspace.workspaceFile &&
                current.workspaceValue === targetSetting && current.workspaceFolderValue === targetSetting) {
              // A standalone folder exposes one physical setting through both views.
              expected[1] = expected[2] = targetSetting;
            }
            expectedSettings = JSON.stringify(expected);
            return true;
          } catch (error) {
            if (ownsCurrentValue(targetSetting)) {
              await config.update("analysis.stubPath", oldSettingPresent ? oldSetting : undefined, vscode.ConfigurationTarget.WorkspaceFolder);
            }
            if (ownsCurrentValue(oldSetting)) {
              setting = oldSetting;
              settingPresent = oldSettingPresent;
              try { await workspaceState?.update?.(stateKey, { base: baseSetting, current: setting, currentPresent: settingPresent }); }
              catch { /* A failed state write before the setting change leaves the prior record authoritative. */ }
            } else if (!ownsCurrentValue(targetSetting)) {
              // A third value belongs to the user; stop managing it and leave it intact.
              ownsSetting = false;
              setting = config.get("analysis.stubPath", "");
              await workspaceState?.update?.(stateKey, undefined);
            }
            throw error;
          }
        };
        return serializeSelection(select);
      },
      cleanup() {
        userSettingActive = false;
        for (const [directory, stat] of [...created].reverse()) {
          try {
            const currentStat = fs.lstatSync(directory);
            if (currentStat.isSymbolicLink() || currentStat.dev !== stat.dev || currentStat.ino !== stat.ino || fs.readdirSync(directory).length) continue;
            fs.rmdirSync(directory);
          } catch { /* Preserve paths that are no longer verified as ours. */ }
        }
      },
      async release() {
        if (options.restoreOnRelease !== true || !ownsSetting) return;
        if (!ownsCurrentValue(setting)) throw new Error(ownershipError());
        const restored = options.restoreSetting;
        await config.update("analysis.stubPath", restored, vscode.ConfigurationTarget.WorkspaceFolder);
        if (!ownsCurrentValue(restored ?? "")) throw new Error("Original Pyright stubPath restoration could not be verified; preserved");
        setting = restored ?? "";
        ownsSetting = false;
        await workspaceState?.update?.(stateKey, undefined);
      },
      releaseForRouting(isCurrent = () => true) {
        return serializeSelection(async () => {
          userSettingActive = false;
          if (!ownsSetting) return;
          if (options.config) throw new Error("Project config routing requires its owned release adapter");
          const captured = settingsSnapshot();
          const check = () => {
            const settingsPath = path.join(workspace, ".vscode", "settings.json");
            const workspaceFile = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : null;
            if (!vscode.workspace.isTrusted || !isCurrent() || settingsSnapshot() !== captured ||
                vscode.workspace.textDocuments?.some(document => document.isDirty && document.uri.scheme === "file" &&
                  (normalized(document.uri.fsPath) === normalized(settingsPath) || workspaceFile && normalized(document.uri.fsPath) === normalized(workspaceFile)))) {
              throw new Error("Pylance routing settings changed or dirty; preserved");
            }
          };
          check();
          const before = config.inspect?.("analysis.stubPath") ?? {};
          const layer = before.workspaceFolderValue === setting ? "workspaceFolderValue" : before.workspaceValue === setting ? "workspaceValue" : null;
          if (settingPresent && ownsCurrentValue(setting) && layer !== null) {
            await config.update("analysis.stubPath", undefined, vscode.ConfigurationTarget.WorkspaceFolder);
            const after = config.inspect?.("analysis.stubPath") ?? {};
            if (!vscode.workspace.isTrusted || !isCurrent() || after[layer] !== undefined ||
                (["globalValue", "workspaceValue", "workspaceFolderValue"] as const).some(name => name !== layer && after[name] !== before[name])) {
              throw new Error("Pylance routing settings changed; preserved");
            }
          }
          // A third value is already the user's choice and is never restored over.
          await revokeForRouting();
          setting = config.get("analysis.stubPath", "");
          await workspaceState?.update?.(stateKey, undefined);
        });
      },
    };
  } catch (error) {
    for (const [directory, stat] of created.reverse()) {
      try {
        const currentStat = fs.lstatSync(directory);
        if (!currentStat.isSymbolicLink() && currentStat.dev === stat.dev && currentStat.ino === stat.ino && fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
      } catch { /* Preserve paths that are no longer verified as ours. */ }
    }
    throw error;
  }
}

function ownedSettingPresent(previousOwner: OwnerRecord | undefined, setting: string, explicitlyConfigured: boolean | undefined) {
  if (!previousOwner || (previousOwner.current !== setting &&
      !(previousOwner.pending === true && previousOwner.previous === setting))) return explicitlyConfigured;
  if (previousOwner.pending === true && previousOwner.previous === setting) {
    return previousOwner.previousPresent ?? (setting !== "");
  }
  return previousOwner.currentPresent ?? (setting !== "");
}

function managedStateKeys(workspace: string, suffix = "") {
  const digest = createHash("sha256").update(normalized(workspace)).digest("hex");
  return {
    stateKey: `managed-analysis-stub:${digest}${suffix}`,
    generationStateKey: `managed-analysis-generations:${digest}${suffix}`,
    stagingStateKey: `managed-analysis-staging:${digest}${suffix}`,
  };
}

export = { createManagedStubPath, managedStateKeys, isManagedGeneration, updateManagedState };
