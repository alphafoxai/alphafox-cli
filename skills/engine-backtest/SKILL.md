---
name: alphafox-engine-backtest
description: Local Engine backtest (alphafox engine-backtest run|sweep) vs catalog experiment CRUD. After a persisted run, include https://www.alphafox.app/zh/dashboard/traders/backtest/{experimentId}.
version: 0.3.27
---

# Engine Backtest

Always `--format json --no-input` (or `--format jsonl` when you need progress). Never `--token`. Tokens live in the OS keychain via `alphafox auth login`.

Human-mentioned tickers must be resolved with `alphafox resolve-symbols` (`skills/market`) before they go into `--config`. Use `data.queries[].resolved` only when `status` is `exact`, or `close` after confirming with the human, and only when `assetClass` matches the operator (美股 → `equity_perp`). Local Engine tape is Binance-style USDT-M perps (`binance|okx|bybit|bitget|hyperliquid`), which is the same catalog that lists equity perps. Aster is in the public catalog but is **not** an Engine tape source. Do not rewrite `NVDA/USDT:USDT` into a crypto coin to force a backtest.

## Which command

| Intent | Use | Do not |
|---|---|---|
| Iterate a strategy locally (pull tape + replay + optional persist) | `alphafox engine-backtest run` (hyphen, built-in) | Do not treat this as server-side execution of `engine_backtest.experiments.byId.runs.create` |
| Local parameter search with explicit axes; persist one Sweep after completion | `alphafox engine-backtest sweep` | Never loop `runs.create` per coordinate. Do not call the retired web Chat Backtest job path |
| Local search with zero writes | `alphafox engine-backtest sweep ... --no-persist` | Do not persist a cancelled or incomplete search |
| List / get / delete persisted Sweeps | Catalog `engine_backtest.experiments.byId.sweeps.*` | Do not invent a second catalog. Delete is high-risk and needs `--yes` |
| List / get / create / rename / delete experiments and persisted runs | Catalog `engine_backtest.*` (underscore) | Do not invent a second catalog |
| Retired web Chat Backtest job | — | Removed from the catalog. Do not call `/api/v1/backtests` |

Read the create-experiment body with `alphafox schema` **before** composing JSON. Do not invent experiment fields. Large create/run/sweep payloads use `--config @file`, never a guessed `--body`.

```bash
alphafox schema engine_backtest.experiments.create --format json --no-input
alphafox engine_backtest experiments create --config @./experiment.json --format json --no-input
alphafox schema engine_backtest.experiments.byId.sweeps.create --format json --no-input
```

## Local run

The tape runner and the clients of its five exchanges ship inside the CLI. The replay runs on this computer in a native program of the current Engine release, about 9 MB, which the CLI downloads on the first run and checks against the release's SHA-256 before every start. Without a program for this computer, or when it cannot start, the CLI uses the WASM runtime: same numbers, several times slower. `data.runtime` is `native` or `wasm`; `data.notes` says why the slower one ran; pass it on when the user asks why a backtest is slow.

Without a connection, a range that ran before runs again from the candles, funding and market rules saved on this computer. `data.notes` then gives their date: tell the user, because the exchange may have changed its rules since. A range that was never loaded fails; do not shorten it to make it pass.

Closed Binance candles come from the exchange's public archive files, the rest from its API. `HTTPS_PROXY` (http or https) is used for every request on Node 24.14 and later.

For a requested backtest with supplied config, preserve and validate it against the definition; do not require the live-trader execution review. Use `alphafox-strategy` to resolve unknown fields or a requested guided configuration. Ask for unresolved required values or materially ambiguous choices. Respect the requested range, data-quality mode and persistence scope; a local-only request uses `--no-persist`. Live trader creation remains a separate requested and approved action.

Local overrides, in order:

1. `ALPHAFOX_BACKTEST_PROGRAM=<path>` runs that native program; `ALPHAFOX_BACKTEST_RUNTIME=wasm` skips the native program
2. `ALPHAFOX_BACKTEST_WASM_DIR` / `ALPHAFOX_BACKTEST_RUNNER_DIR`
3. `ALPHAFOX_ENGINE_ROOT` + `/npm/backtest-wasm` or `/npm/backtest-runner`
4. Sibling `../alphafox-engine/npm/...` only when `ALPHAFOX_USE_LOCAL_BACKTEST=1`

Do not install `@alphafoxai/backtest-wasm` or `@alphafoxai/backtest-runner` from GitHub Packages.

```bash
alphafox engine-backtest run \
  --experiment <uuid> \
  --definition grid \
  --config @./grid.json \
  --exchange binance \
  --range 30d \
  --format jsonl --no-input
```

`--range` takes two UTC dates (`2026-08-01..2026-08-08`, both included) or a length that ends yesterday: `30d`, `8w`, `6mo`, `1y`. The result repeats the dates as `rangeStart` and `rangeEnd`; name them when you report. `--initial-equity` defaults to 10000. With `--no-persist` leave out `--experiment`; no account is needed.

`--config` is `{ common, strategy }` (the source file from skill `alphafox-strategy`). It is not the `validate_config` HTTP body `{ configSchemaVersion, config }`. Missing `common.execution.leverage` is filled to **10** before plan/run (same as the website form) when the strategy has that field; grid strategies do not have it and run without it. An explicit leverage is kept. Engine runtime still treats a raw omitted field as 1x — do not skip this key in the source file when the schema has it.

Funding is settled in every run, as on the website: `metrics.fundingPnl` is negative when the strategy paid. `fundingIncomplete: true` means that part of the history was missing; the affected symbols are in `warnings`. Say so when you report the result.

Also valid: `--from` / `--to` instead of `--range`. `--create-experiment --name "..."` when there is no `--experiment` (needs `strategyDefinitionId` + `strategyDefinitionDisplay` `{zh,en}`; pass `--definition-label-zh` / `--definition-label-en` or the CLI falls back to the definition id). Persisted runs use the account tier from `subscriptions.me.get`; if `--tier` is supplied, it must match. With `--no-persist`, `runs.create` is skipped and `--tier` may simulate `free|lite|pro|pro_max` (default `pro`). `--data-quality` defaults to `basic` (soft gaps finish the run and appear as `coverageNotice`; `prefix_gap` is less severe than `internal_gap`). `--data-quality strict` still fails on any gap. `--replay-timeframe` defaults to `1m` (allowed `1m|3m|5m|15m|30m|1h|4h`); this is the replay/download bar and is merged with plan indicator timeframes so a 4h RSI grid still replays on 1m. `runs.create` is `write`, not `high-risk-write` — do not add `--yes`. Do not update or delete experiments through this command.

`--format jsonl` writes compact progress milestones (`{event:"progress",stage,fraction}`; first update, each 10%, and completion per stage), then a final `{ok:true,data:{...}}` envelope. Use `--format json` when only the final envelope is needed.

`data.hold` of a run is what the same capital made by buying the markets on the first day and keeping them, without leverage, fees or funding. Report it next to the return; it is stored with the run and the website draws it.

## Local sweep

`alphafox engine-backtest sweep` reuses the same Experiment / definition / config / exchange / range / initial equity / replay timeframe / data quality / execution model / tier flags as `run`. Axes are explicit JSON (`--axes @file`); each axis must name a config path and `min`/`max`/`step` or `values`. The command does not guess parameter paths.

```bash
alphafox engine-backtest sweep \
  --experiment <uuid> \
  --definition grid \
  --config @./grid.json \
  --axes @./axes.json \
  --exchange binance \
  --range 2026-08-01..2026-08-08 \
  --initial-equity 10000 \
  --mode neighborhood \
  --search-mode standard \
  --format jsonl --no-input
```

`--mode` is `neighborhood|range`. `--search-mode` is `standard|fast`. `--concurrency` is 1–8; without it a Pro account uses what the computer can take. Free and Lite run one combination at a time; `data.concurrency` is what was used. After every local coordinate finishes, the command POSTs **one** `engine_backtest.experiments.byId.sweeps.create` summary (4 MiB / point-error caps). It never calls `runs.create` per coordinate and never writes Tape, curves, or full configs. `--no-persist` stays zero-write. A cancelled or incomplete search is not persisted. The same `clientSweepId` is reused if you rebuild the create body for retry; unknown write results (no Sweep id) fail instead of reporting `persisted: true`.

**Read the result as a check, not as a promise.** Combinations are ranked by return ÷ max drawdown, not by return. From 6 days on, the first two thirds of the days set the ranking and the last third only checks it:

| Field | Meaning |
| --- | --- |
| `split` | The days of both parts; `null` when the range was too short to check anything |
| `points[]` | In the order of their places. `rank` is shared by equal outcomes and `null` when the first part ended in liquidation. `metrics.selection` and `metrics.validation` are the two parts, the other figures cover the whole range |
| `best` | The first place that was not liquidated in the whole range, with its config |
| `check` | How many of the first places also made money in the days they were not chosen on |
| `fragileAxis` | Moving this parameter to its next value changes the result a lot |
| `inertAxes` | These parameters changed nothing; leave them out next time |
| `hold` | What buying the same markets and keeping them made |

Tell the user the check result together with the best combination. When few places passed, when the best one lost money in `validation`, or when it made less than `hold`, say so before offering to use its parameters. Use at least a few weeks; a range under 6 days has no check.

`--format jsonl` includes compact 10% milestones for `planning`, `tape`, `sweep`, and `persist` stages. The final envelope also includes counts, `elapsedMs`, `sweepId`, `persisted`, and an Experiment URL with `?tab=sweep`. After persist, include that dashboard URL in the reply (`https://www.alphafox.app/zh/dashboard/traders/backtest/{experimentId}?tab=sweep`).

Read / delete history through typed catalog commands. Delete is high-risk-write:

```bash
alphafox engine_backtest experiments sweeps list --experimentId <uuid> --format json --no-input
alphafox engine_backtest experiments sweeps get --experimentId <uuid> --sweepId <uuid> --format json --no-input
alphafox engine_backtest experiments sweeps delete --experimentId <uuid> --sweepId <uuid> --yes --format json --no-input
```

Owner isolation and 7-day expiry are enforced by the server. Applying a coordinate to a formal Run is a separate `engine-backtest run`.

## Iterate

1. Edit config JSON.
2. `engine-backtest run` (reuse `--experiment` after the first create).
3. Read `data.metrics` / `data.engineVersion` / `data.runId` / `data.experimentId` / `data.experimentUrl`. After the run, also read `data.coverageNotice` (`warning` = mid-range candle gaps; `notice` = start / other soft gaps). When an Experiment id exists, include the backtest dashboard URL from `alphafox-shared` (`https://www.alphafox.app/zh/dashboard/traders/backtest/{experimentId}`) in the reply — do not stop at metrics or the raw CLI `experimentUrl`.
4. Adjust parameters and run again. Do not invent a token flag if persist returns 401 — `alphafox auth login`.
5. After a long-range or 1m run, follow `alphafox-cache`: `alphafox cache status`. If `data.tape.large` is true, finish the result first, then follow `alphafox-cache` for the optional cleanup offer; reuse any explicit cleanup approval.

## Safety

- Unauthenticated persist/create fails like `whoami` (HTTP 401, exit 77).
- Default `basic` data quality: missing market / empty / corrupted tape **stops**; soft gaps complete the run and surface as `coverageNotice`. Do not silently switch to `strict` or hide those notices.
- `strict` data quality: missing/gapped tape **stops**. Do not retry as `basic` unless the operator asks.
- `planBacktest` unsupported → fail with the plan reason. Do not degrade to a guessed universe.
- Catalog `engine_backtest.experiments.byId.update` / `.delete` / `.sweeps.byId.delete` are high-risk-write and are **not** this command's run/sweep path.

## operationIds (catalog only)

- `engine_backtest.experiments.create` / `.list` / `.byId.get`
- `engine_backtest.experiments.byId.runs.create` / `.list`
- `engine_backtest.experiments.byId.sweeps.create` / `.list`
- `engine_backtest.experiments.byId.sweeps.byId.get`
- High-risk (not this skill's run/sweep path): `engine_backtest.experiments.byId.update` / `.byId.delete` / `.byId.runs.byId.delete` / `.byId.sweeps.byId.delete`

The retired web Chat Backtest job path is not an Engine Sweep or Engine Run surface. Do not call `/api/v1/backtests` from this skill.
