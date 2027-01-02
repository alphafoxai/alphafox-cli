import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { defaultConfigDir } from "../config/profiles";
import { createDefaultInstallRunner } from "../install/exec";
import { semverLessThan } from "../install/wizard";
import { CLI_PACKAGE, CLI_VERSION } from "../version";

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const NPM_VIEW_TIMEOUT_MS = 30_000;

interface UpdateCheckState {
  readonly schemaVersion: 1;
  /** When npm was last asked, also when it did not answer. */
  readonly checkedAt: string;
  readonly latestVersion: string | null;
  readonly notifiedAt?: string;
}

export interface UpdateNoticeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly currentVersion?: string;
  readonly now?: Date;
  /** Asks npm without holding up the command. */
  readonly startCheck?: (env: NodeJS.ProcessEnv) => void;
  readonly writeNotice?: (line: string) => void;
}

export function updateCheckStatePath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(defaultConfigDir(env), "update-check.json");
}

export function formatUpdateNotice(
  currentVersion: string,
  latestVersion: string
): string {
  return `[alphafox] update available: ${currentVersion} -> ${latestVersion}. After the user confirms, run: alphafox update --format json --no-input`;
}

export function shouldSkipUpdateCheck(
  command: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.ALPHAFOX_SKIP_UPDATE_CHECK === "1") return true;
  return command === "update" || command === "install";
}

/**
 * Says once a day that there is a newer version, from what an earlier check
 * found. The check itself runs in another process, because the command that
 * happens to be the first of the day should not wait for npm.
 */
export function notifyCliUpdate(deps: UpdateNoticeDeps = {}): void {
  const env = deps.env ?? process.env;
  const currentVersion = deps.currentVersion ?? CLI_VERSION;
  const now = deps.now ?? new Date();
  const path = updateCheckStatePath(env);
  const state = loadUpdateCheckState(path);
  const isDue = (last: string | undefined) =>
    !last || !(now.getTime() - Date.parse(last) < UPDATE_CHECK_INTERVAL_MS);

  const latestVersion = state?.latestVersion ?? null;
  const notify =
    latestVersion !== null &&
    semverLessThan(currentVersion, latestVersion) &&
    isDue(state?.notifiedAt);
  const check = isDue(state?.checkedAt);
  if (!notify && !check) return;

  const notifiedAt = notify ? now.toISOString() : state?.notifiedAt;
  saveUpdateCheckState(path, {
    schemaVersion: 1,
    checkedAt: check ? now.toISOString() : state!.checkedAt,
    latestVersion,
    ...(notifiedAt ? { notifiedAt } : {}),
  });
  if (notify) {
    const write =
      deps.writeNotice ??
      ((line: string) => {
        process.stderr.write(`${line}\n`);
      });
    write(formatUpdateNotice(currentVersion, latestVersion));
  }
  if (check) (deps.startCheck ?? startCheck)(env);
}

/** Runs in the process that `startCheck` starts. */
export async function saveLatestVersion(
  env: NodeJS.ProcessEnv = process.env,
  fetchLatest: (env: NodeJS.ProcessEnv) => Promise<string> = npmLatestVersion
): Promise<void> {
  const latestVersion = await fetchLatest(env);
  const path = updateCheckStatePath(env);
  const state = loadUpdateCheckState(path);
  saveUpdateCheckState(path, {
    schemaVersion: 1,
    checkedAt: state?.checkedAt ?? new Date().toISOString(),
    latestVersion,
    ...(state?.notifiedAt ? { notifiedAt: state.notifiedAt } : {}),
  });
}

function startCheck(env: NodeJS.ProcessEnv): void {
  const child = spawn(process.execPath, [join(__dirname, "check.js")], {
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  // Without a listener a failed start would end the command.
  child.on("error", () => undefined);
  child.unref();
}

function loadUpdateCheckState(path: string): UpdateCheckState | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as UpdateCheckState;
    return parsed.schemaVersion === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function saveUpdateCheckState(path: string, state: UpdateCheckState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

async function npmLatestVersion(env: NodeJS.ProcessEnv): Promise<string> {
  const runner = createDefaultInstallRunner(env, []);
  const { stdout } = await runner.exec("npm", ["view", CLI_PACKAGE, "version"], {
    timeoutMs: NPM_VIEW_TIMEOUT_MS,
  });
  const version = stdout.trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid npm version: ${version}`);
  }
  return version;
}
