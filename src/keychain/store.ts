/**
 * OS keychain token storage. Config files never receive tokens.
 * Test injection: ALPHAFOX_TEST_ACCESS_TOKEN / ALPHAFOX_TEST_REFRESH_TOKEN
 * (local unit tests only; not a production automation path).
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  linuxSecretServiceAvailable,
  linuxSecretServiceDelete,
  linuxSecretServiceRead,
  linuxSecretServiceWrite,
} from "./linux-secret-service";
import {
  macosKeychainDelete,
  macosKeychainProblem,
  macosKeychainRead,
  macosKeychainWrite,
} from "./macos-security";
import {
  windowsCredentialAvailable,
  windowsCredentialDelete,
  windowsCredentialRead,
  windowsCredentialWrite,
} from "./windows-credential";

export interface StoredTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly environment: string;
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
}

export type TokenStorageBackend = "keychain" | "file" | "test-injection";

export type OsKeychainKind =
  | "macos-security"
  | "linux-secret-service"
  | "windows-credential-manager"
  | "none";

export interface TokenStorageResult {
  readonly backend: TokenStorageBackend;
  readonly kind?: OsKeychainKind;
  /** Absolute path when backend is file. */
  readonly path?: string;
  /** True when OS keychain failed/unavailable and file fallback was used. */
  readonly degraded: boolean;
}

/** Last save outcome — callers/tests can observe silent-fallback without stderr parsing. */
let lastSaveResult: TokenStorageResult | null = null;

export function getLastTokenSaveResult(): TokenStorageResult | null {
  return lastSaveResult;
}

export function keychainServiceName(profile: string): string {
  return `alphafox-cli.${profile}`;
}

export function keychainAccountName(): string {
  return "oauth-tokens";
}

function serviceName(profile: string): string {
  return keychainServiceName(profile);
}

function accountName(): string {
  return keychainAccountName();
}

/** Test-only override. Production code uses process.platform. */
export function keychainPlatform(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.Platform {
  const raw = env.ALPHAFOX_KEYCHAIN_PLATFORM?.trim();
  if (raw === "darwin" || raw === "linux" || raw === "win32") {
    return raw;
  }
  return process.platform;
}

export function probeOsKeychain(
  env: NodeJS.ProcessEnv = process.env
): { readonly kind: OsKeychainKind; readonly available: boolean } {
  const platform = keychainPlatform(env);
  if (platform === "darwin") {
    return { kind: "macos-security", available: true };
  }
  if (platform === "linux") {
    return {
      kind: "linux-secret-service",
      available: linuxSecretServiceAvailable(env),
    };
  }
  if (platform === "win32") {
    return {
      kind: "windows-credential-manager",
      available: windowsCredentialAvailable(env),
    };
  }
  return { kind: "none", available: false };
}

/** File fallback under secure mode 0600 when OS keychain is unavailable (CI/Linux headless). */
function fileFallbackPath(profile: string, env: NodeJS.ProcessEnv): string {
  const base =
    env.ALPHAFOX_KEYCHAIN_DIR?.trim() ||
    join(homedir(), ".config", "alphafox", "keychain");
  return join(base, `${profile}.tokens.json`);
}

export function saveTokens(
  profile: string,
  tokens: StoredTokens,
  env: NodeJS.ProcessEnv = process.env
): TokenStorageResult {
  const payload = JSON.stringify(tokens);
  const path = fileFallbackPath(profile, env);
  if (tryKeychainWrite(profile, payload, env)) {
    // An older copy in the file would outlive a later logout of the keychain.
    removeIfPresent(path);
    lastSaveResult = {
      backend: "keychain",
      kind: probeOsKeychain(env).kind,
      degraded: false,
    };
    return lastSaveResult;
  }
  // The refresh token rotates: an older copy left behind is no longer valid.
  tryKeychainDelete(profile, env);
  writePrivateFile(path, payload);
  const intentionalFile = env.ALPHAFOX_FORCE_FILE_KEYCHAIN === "1";
  lastSaveResult = {
    backend: "file",
    path,
    // Intentional file mode is not a silent degrade.
    degraded: !intentionalFile,
  };
  // Observable signal when OS keychain failed unexpectedly (not force-file).
  if (!intentionalFile) {
    process.emitWarning(
      `OS keychain unavailable for profile "${profile}"; tokens stored in file ${path} (mode 0600). Set ALPHAFOX_FORCE_FILE_KEYCHAIN=1 when file storage is intentional.`,
      {
        code: "ALPHAFOX_KEYCHAIN_FILE_FALLBACK",
        detail: path,
      }
    );
  }
  return lastSaveResult;
}

export function loadTokens(
  profile: string,
  env: NodeJS.ProcessEnv = process.env
): StoredTokens | null {
  // Controlled test injection — never document as prod automation.
  if (env.ALPHAFOX_TEST_ACCESS_TOKEN?.trim()) {
    const expiresAtRaw = env.ALPHAFOX_TEST_EXPIRES_AT?.trim();
    const expiresAt = expiresAtRaw
      ? Number(expiresAtRaw)
      : Date.now() + 3600_000;
    return {
      accessToken: env.ALPHAFOX_TEST_ACCESS_TOKEN.trim(),
      refreshToken: env.ALPHAFOX_TEST_REFRESH_TOKEN?.trim() ?? "",
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 3600_000,
      environment: profile,
      issuer: env.ALPHAFOX_TEST_ISSUER ?? "",
      audience: env.ALPHAFOX_TEST_AUDIENCE ?? "",
      clientId: env.ALPHAFOX_TEST_CLIENT_ID ?? "",
      scopes: (env.ALPHAFOX_TEST_SCOPES ?? "openid profile").split(/\s+/),
    };
  }

  const fromKeychain = parseTokens(tryKeychainRead(profile, env));
  const fromFile = parseTokens(readPrivateFile(fileFallbackPath(profile, env)));
  if (fromKeychain && fromFile) {
    return fromFile.expiresAt > fromKeychain.expiresAt
      ? fromFile
      : fromKeychain;
  }
  return fromKeychain ?? fromFile;
}

function parseTokens(payload: string | null): StoredTokens | null {
  return payload ? (JSON.parse(payload) as StoredTokens) : null;
}

/** The file appears complete and with mode 0600, never half-written or open. */
function writePrivateFile(path: string, payload: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  removeIfPresent(temporary);
  writeFileSync(temporary, payload, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

/** Older versions kept the mode of a file that already existed. */
function readPrivateFile(path: string): string | null {
  if (!existsSync(path)) return null;
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    chmodSync(path, 0o600);
  }
  return readFileSync(path, "utf8");
}

function removeIfPresent(path: string): void {
  if (existsSync(path)) {
    unlinkSync(path);
  }
}

export function deleteTokens(
  profile: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  tryKeychainDelete(profile, env);
  removeIfPresent(fileFallbackPath(profile, env));
}

/** Why the stored session cannot be read; null when there is simply none. */
export function tokenStorageProblem(
  profile: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  return env.ALPHAFOX_FORCE_FILE_KEYCHAIN !== "1" &&
    keychainPlatform(env) === "darwin"
    ? macosKeychainProblem(serviceName(profile), accountName())
    : null;
}

export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

function tryKeychainWrite(
  profile: string,
  payload: string,
  env: NodeJS.ProcessEnv
): boolean {
  if (env.ALPHAFOX_FORCE_FILE_KEYCHAIN === "1") {
    return false;
  }
  const platform = keychainPlatform(env);
  if (platform === "linux") {
    return linuxSecretServiceWrite(
      serviceName(profile),
      accountName(),
      payload,
      env
    );
  }
  if (platform === "win32") {
    return windowsCredentialWrite(profile, payload, env);
  }
  if (platform === "darwin") {
    return macosKeychainWrite(serviceName(profile), accountName(), payload);
  }
  return false;
}

function tryKeychainRead(
  profile: string,
  env: NodeJS.ProcessEnv
): string | null {
  if (env.ALPHAFOX_FORCE_FILE_KEYCHAIN === "1") {
    return null;
  }
  const platform = keychainPlatform(env);
  if (platform === "linux") {
    return linuxSecretServiceRead(serviceName(profile), accountName(), env);
  }
  if (platform === "win32") {
    return windowsCredentialRead(profile, env);
  }
  if (platform === "darwin") {
    return macosKeychainRead(serviceName(profile), accountName());
  }
  return null;
}

function tryKeychainDelete(profile: string, env: NodeJS.ProcessEnv): void {
  if (env.ALPHAFOX_FORCE_FILE_KEYCHAIN === "1") {
    return;
  }
  const platform = keychainPlatform(env);
  if (platform === "linux") {
    linuxSecretServiceDelete(serviceName(profile), accountName(), env);
    return;
  }
  if (platform === "win32") {
    windowsCredentialDelete(profile, env);
    return;
  }
  if (platform === "darwin") {
    macosKeychainDelete(serviceName(profile), accountName());
  }
}
