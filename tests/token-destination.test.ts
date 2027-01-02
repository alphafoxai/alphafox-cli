import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { refreshStoredTokens } from "../src/auth/refresh";
import { tokensMayGoTo } from "../src/auth/token-site";
import { resolveProfile } from "../src/config/profiles";
import { apiRequest } from "../src/http/client";
import { loadTokens, saveTokens } from "../src/keychain/store";

const OTHER_SITE = "https://alphafox.example/api/v1";

async function withExpiredSession(
  work: (env: NodeJS.ProcessEnv) => Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "alphafox-token-site-"));
  const env: NodeJS.ProcessEnv = {
    ALPHAFOX_FORCE_FILE_KEYCHAIN: "1",
    ALPHAFOX_KEYCHAIN_DIR: dir,
    ALPHAFOX_CONFIG_DIR: dir,
  };
  const profile = resolveProfile("production", env);
  saveTokens(
    "production",
    {
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() - 1_000,
      environment: "production",
      issuer: profile.issuer,
      audience: profile.audience,
      clientId: profile.clientId,
      scopes: ["openid"],
    },
    env
  );
  try {
    await work(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const neverCalled: typeof fetch = async (input) => {
  throw new Error(`nothing may be sent, got ${String(input)}`);
};

describe("where stored tokens may go", () => {
  it("sends nothing to another site, not even to renew an expired session", async () => {
    await withExpiredSession(async (env) => {
      const profile = resolveProfile("production", env, {
        unsafeCustomEndpoint: OTHER_SITE,
      });
      await assert.rejects(
        apiRequest({ method: "GET", path: "/api/v1/me", profile }, env, neverCalled),
        { subtype: "cross_origin_token" }
      );
      const outcome = await refreshStoredTokens(profile, env, neverCalled, {
        force: true,
      });
      assert.equal(outcome.status, "failed");
      assert.equal(loadTokens("production", env)?.refreshToken, "refresh");
    });
  });

  it("accepts the site of the token, with or without www", () => {
    const tokens = {
      audience: "https://alphafox.app/api/v1",
      issuer: "https://alphafox.app/api/auth",
    };
    const profile = { name: "production" as const };
    assert.ok(tokensMayGoTo(tokens, profile, "https://www.alphafox.app/api/v1/me"));
    assert.ok(!tokensMayGoTo(tokens, profile, "http://alphafox.app/api/v1/me"));
    assert.ok(!tokensMayGoTo(tokens, profile, "https://staging.alphafox.app/x"));
  });

  it("holds tokens without a site to the built-in site of the profile", () => {
    const unnamed = { audience: "", issuer: "" };
    const profile = { name: "production" as const };
    assert.ok(tokensMayGoTo(unnamed, profile, "https://alphafox.app/api/v1/me"));
    assert.ok(!tokensMayGoTo(unnamed, profile, OTHER_SITE));
  });
});

describe("endpoints need TLS", () => {
  const env = { ALPHAFOX_CONFIG_DIR: join(tmpdir(), "alphafox-no-config") };

  it("refuses plain http to another computer", () => {
    for (const endpoint of ["http://alphafox.example", "ftp://alphafox.app"]) {
      assert.throws(
        () => resolveProfile("production", env, { unsafeCustomEndpoint: endpoint }),
        { subtype: "insecure_endpoint" }
      );
    }
  });

  it("allows http on this computer", () => {
    for (const host of ["127.0.0.1:3000", "localhost:3000", "[::1]:3000"]) {
      const profile = resolveProfile("local", {
        ...env,
        ALPHAFOX_LOCAL_ORIGIN: `http://${host}`,
      });
      assert.equal(profile.apiBaseUrl, `http://${host}/api/v1`);
    }
  });
});
