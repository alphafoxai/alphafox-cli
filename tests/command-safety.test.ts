import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  findCatalogOperation,
  findCatalogOperationByRoute,
  getOperationSchemaDocument,
  resolveOperationPath,
} from "../src/catalog/operations";
import { closestFlag, parseCommandFlags } from "../src/commands/flags";
import { parseGlobalFlags } from "../src/commands/run";

const cliPath = join(__dirname, "..", "..", "dist", "cli.js");
const home = mkdtempSync(join(tmpdir(), "alphafox-command-safety-"));

/** Port 9 refuses the connection: a request that gets out shows as an error. */
function run(...args: string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ALPHAFOX_FORCE_FILE_KEYCHAIN: "1",
      ALPHAFOX_KEYCHAIN_DIR: home,
      ALPHAFOX_CONFIG_DIR: home,
      ALPHAFOX_SKIP_UPDATE_CHECK: "1",
      ALPHAFOX_PROFILE: "local",
      ALPHAFOX_LOCAL_ORIGIN: "http://127.0.0.1:9",
    },
  });
  return {
    status: result.status,
    json: JSON.parse(result.stdout || result.stderr),
  };
}

const CREATE = {
  name: "grid",
  strategyDefinitionId: "grid",
  exchangeConnectorId: "connector",
  configSchemaVersion: 1,
  config: {},
};

describe("starting a strategy", () => {
  const starting = [
    "lite.xyz_strategies.create",
    "trading.hl_copy_traders.create",
    "trading.rebate_copy_traders.create",
    "trading.traders.byId.start",
    "trading.traders.byId.update_and_start.create",
  ];

  it("needs confirmation for every operation that starts one", () => {
    for (const id of starting) {
      const operation = findCatalogOperation(id);
      assert.equal(operation?.risk, "high-risk-write", id);
      assert.equal(getOperationSchemaDocument(id)?.risk, "high-risk-write", id);
      assert.equal(
        findCatalogOperationByRoute("POST", operation!.path)?.risk,
        "high-risk-write",
        id
      );
    }
    assert.equal(
      findCatalogOperation("engine_backtest.experiments.create")?.risk,
      "write"
    );
  });

  it("says before the start that it trades at once", () => {
    const refused = run("trading", "hl_copy_traders", "create", "--body", "{}");
    assert.equal(refused.status, 10);
    assert.equal(refused.json.error.details.startsTrading, true);
    assert.match(refused.json.error.details.notice, /立即开始交易/);

    const preview = run(
      "api",
      "POST",
      "/api/v1/trading/hl-copy-traders",
      "--dry-run"
    );
    assert.equal(preview.status, 0);
    assert.equal(preview.json.data.startsTrading, true);
  });

  it("tells a create with autoStart from one without", () => {
    const create = (body: object) =>
      run(
        "trading",
        "traders",
        "create",
        "--dry-run",
        "--body",
        JSON.stringify(body)
      ).json.data;
    assert.equal(create({ ...CREATE, autoStart: true }).startsTrading, true);
    const created = create(CREATE);
    assert.equal(created.startsTrading, false);
    assert.match(created.notice, /不启动/);
  });
});

describe("flags that a command does not know", () => {
  it("stops a write with a misspelled --dry-run", () => {
    for (const command of [
      ["trading", "traders", "byId", "stop", "--traderId", "t1"],
      ["api", "POST", "/api/v1/trading/traders/t1/stop"],
    ]) {
      const body = ["--body", '{"closePositions":true}', "--yes"];
      const result = run(...command, ...body, "--dryrun");
      assert.equal(result.status, 64, command.join(" "));
      assert.equal(result.json.error.subtype, "unknown_flag");
      assert.match(result.json.error.hint, /--dry-run/);
    }
  });

  it("stops built-in commands too", () => {
    assert.equal(run("doctor", "--formt", "text").status, 64);
    assert.equal(run("auth", "logout", "--dry-run").status, 64);
    assert.equal(run("profile", "use", "staging", "--dry-run").status, 64);
    assert.equal(run("profile").json.data.activeProfile, "production");
  });

  it("passes query parameters of a read on and catches typing errors", () => {
    const query = (...args: string[]) =>
      parseCommandFlags(args, { values: ["--traderId"], openQuery: true });
    assert.deepEqual(
      [...query("--limit", "5", "--coin=BTC", "--traderId", "t1").query],
      [
        ["limit", "5"],
        ["coin", "BTC"],
      ]
    );
    assert.throws(() => query("--trader-id", "t1"), { hint: /--traderId/ });
    assert.throws(() => query("--limit"), { subtype: "missing_flag_value" });
    assert.throws(() => query("--limit", "--coin"), {
      subtype: "missing_flag_value",
    });
  });

  it("does not take short words for typing errors", () => {
    const known = ["--yes", "--jq", "--format", "--profile", "--dry-run"];
    assert.equal(closestFlag("--q", known), undefined);
    assert.equal(closestFlag("--key", known), undefined);
    assert.equal(closestFlag("--from", known), undefined);
    assert.equal(closestFlag("--dryRun", known), "--dry-run");
    assert.equal(closestFlag("--fromat", known), "--format");
  });
});

describe("global flags", () => {
  it("reads true and false", () => {
    assert.equal(parseGlobalFlags(["x", "--dry-run=true"]).flags.dryRun, true);
    assert.equal(parseGlobalFlags(["x", "--yes=false"]).flags.yes, false);
    assert.throws(() => parseGlobalFlags(["x", "--dry-run=maybe"]), {
      subtype: "invalid_flag_value",
    });
  });

  it("refuses an unknown format and a missing value", () => {
    assert.equal(run("version", "--format", "yaml").status, 64);
    assert.throws(() => parseGlobalFlags(["x", "--profile"]), {
      subtype: "missing_flag_value",
    });
    assert.throws(() => parseGlobalFlags(["x", "--profile", "--yes"]), {
      subtype: "missing_flag_value",
    });
  });
});

describe("path parameters", () => {
  it("cannot name another operation", () => {
    const path = "/api/v1/trading/traders/{traderId}";
    assert.equal(
      resolveOperationPath(path, { traderId: "t 1" }),
      "/api/v1/trading/traders/t%201"
    );
    for (const traderId of ["", "..", "t1/stop", "t1?x=1", "%2e%2e"]) {
      assert.throws(() => resolveOperationPath(path, { traderId }), {
        subtype: "path_parameter",
      });
    }
  });
});
