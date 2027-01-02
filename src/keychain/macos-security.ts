/**
 * macOS login keychain through `/usr/bin/security`. Every local process can read
 * the arguments of another one, so the secret only travels on standard input.
 */

import { execFileSync, spawnSync } from "node:child_process";

/** `security -i` cuts a longer line in two and reports an unknown command. */
const MAX_COMMAND_BYTES = 4_000;

const ITEM_NOT_FOUND = 44;

/** One command line for `security -i`. */
export function macosAddPasswordCommand(
  service: string,
  account: string,
  payload: string
): string | null {
  if (/[\r\n\0]/.test(payload)) return null;
  const command = [
    "add-generic-password",
    "-U",
    "-s",
    quote(service),
    "-a",
    quote(account),
    "-w",
    quote(payload),
  ].join(" ");
  return Buffer.byteLength(command) <= MAX_COMMAND_BYTES
    ? `${command}\n`
    : null;
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** Replaces an existing entry in one step; on failure the old one stays. */
export function macosKeychainWrite(
  service: string,
  account: string,
  payload: string
): boolean {
  const command = macosAddPasswordCommand(service, account, payload);
  if (!command) return false;
  const result = spawnSync("security", ["-i"], {
    input: command,
    stdio: ["pipe", "ignore", "ignore"],
  });
  return result.status === 0;
}

export function macosKeychainRead(
  service: string,
  account: string
): string | null {
  const result = findPassword(service, account);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

/** Null when the keychain answered, also when it has no such entry. */
export function macosKeychainProblem(
  service: string,
  account: string
): string | null {
  const { status } = findPassword(service, account);
  return status === 0 || status === ITEM_NOT_FOUND
    ? null
    : `the macOS keychain did not answer (security exit ${status ?? "none"}); unlock it and try again`;
}

function findPassword(service: string, account: string) {
  // stderr is not shown: a missing entry is an ordinary answer here.
  return spawnSync(
    "security",
    ["find-generic-password", "-s", service, "-a", account, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
  );
}

export function macosKeychainDelete(service: string, account: string): void {
  try {
    execFileSync(
      "security",
      ["delete-generic-password", "-s", service, "-a", account],
      { stdio: "ignore" }
    );
  } catch {
    // none
  }
}
