import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  formatUpdateNotice,
  notifyCliUpdate,
  saveLatestVersion,
  shouldSkipUpdateCheck,
  updateCheckStatePath,
} from "../src/update/notify";

function setup(state?: Record<string, unknown>) {
  const env = { ALPHAFOX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "alphafox-update-")) };
  const path = updateCheckStatePath(env);
  if (state) writeFileSync(path, JSON.stringify({ schemaVersion: 1, ...state }));
  const notices: string[] = [];
  let checks = 0;
  return {
    env,
    notices,
    checks: () => checks,
    saved: () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
    command: (time: string, currentVersion = "0.3.5") =>
      notifyCliUpdate({
        env,
        currentVersion,
        now: new Date(time),
        startCheck: () => {
          checks += 1;
        },
        writeNotice: (line) => notices.push(line),
      }),
  };
}

describe("CLI update notice", () => {
  it("skips background checks for update, install, and the opt-out env", () => {
    assert.equal(shouldSkipUpdateCheck("update"), true);
    assert.equal(shouldSkipUpdateCheck("install"), true);
    assert.equal(shouldSkipUpdateCheck("version"), false);
    assert.equal(shouldSkipUpdateCheck("version", { ALPHAFOX_SKIP_UPDATE_CHECK: "1" }), true);
  });

  it("starts one check a day and does not wait for its answer", async () => {
    const cli = setup();
    cli.command("2026-08-16T10:00:00.000Z");
    cli.command("2026-08-16T18:00:00.000Z");
    assert.equal(cli.checks(), 1);
    assert.deepEqual(cli.notices, [], "nothing is known yet");

    await saveLatestVersion(cli.env, async () => "0.3.6");
    assert.equal(cli.saved().checkedAt, "2026-08-16T10:00:00.000Z");
    cli.command("2026-08-16T19:00:00.000Z");
    assert.deepEqual(cli.notices, [formatUpdateNotice("0.3.5", "0.3.6")]);
    assert.match(cli.notices[0]!, /alphafox update --format json --no-input/);

    cli.command("2026-08-17T10:00:00.000Z");
    assert.equal(cli.checks(), 2);
    assert.equal(cli.notices.length, 1, "one notice a day");
    cli.command("2026-08-17T19:30:00.000Z");
    assert.equal(cli.notices.length, 2);
  });

  it("is silent once the newer version is installed", () => {
    const cli = setup({ checkedAt: "2026-08-16T09:00:00.000Z", latestVersion: "0.3.6" });
    cli.command("2026-08-16T10:00:00.000Z", "0.3.6");
    assert.deepEqual([cli.notices, cli.checks()], [[], 0]);
  });

  it("asks again only the next day when npm did not answer", async () => {
    const cli = setup({ checkedAt: "2026-08-15T09:00:00.000Z", latestVersion: "0.3.5" });
    cli.command("2026-08-16T10:00:00.000Z");
    await assert.rejects(
      saveLatestVersion(cli.env, async () => {
        throw new Error("ENOTFOUND");
      })
    );
    cli.command("2026-08-16T11:00:00.000Z");
    assert.equal(cli.checks(), 1);
    assert.equal(cli.saved().latestVersion, "0.3.5");
  });
});
