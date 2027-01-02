---
name: alphafox-shared
description: Shared AlphaFox CLI rules for Agents — auth, profiles, envelopes, risk gates, public operationIds, and dashboard links after 回测 / 运行策略 / 排行榜.
version: 0.3.27
---

# AlphaFox shared Agent contract

User-facing entry is skill `alphafox` (router). This file is the shared CLI contract every domain skill assumes.

Co-versioned with `@alphafox/cli`. Query compatibility with `alphafox version --format json` (`version`, `contractVersion`, `catalogVersion`) and `alphafox catalog`.

## Install / identity

Prefer the wizard (CLI + Agent Skills) or the Agent install guide. Do not treat
`npm install -g @alphafox/cli` as enough for Agents — Skills must be registered
with `alphafox skills sync` (canonical store plus `~/.claude/skills` links).

```bash
npx @alphafox/cli@latest install
# Agent playbook:
# https://github.com/alphafoxai/alphafox-cli/blob/main/docs/alphafox-cli-installation-guide.md
npx @alphafox/cli version --format json --no-input
npx @alphafox/cli doctor --format json --no-input
```

Uninstall is **not** `alphafox uninstall`. After an explicit user request:

```bash
curl -fsSL https://raw.githubusercontent.com/alphafoxai/alphafox-cli/main/scripts/uninstall.cjs | node -- --dry-run
curl -fsSL https://raw.githubusercontent.com/alphafoxai/alphafox-cli/main/scripts/uninstall.cjs | node -- --yes
```

After install, `auth status --verify` shows `session: active`, and the AI tool has restarted, follow skill `alphafox` **After install** (Lite square 带单员 + classic strategies). Do not skip that welcome.

The CLI checks npm at most once every 24 hours and only prints a notice on
**stderr**. It never auto-upgrades. If you see
`[alphafox] update available` (or `updateAvailable: true`), ask the user:

**检测到新的版本，是否需要我帮你升级？**

Finish the current task before offering an unrelated upgrade. An explicit upgrade request or approval in this task is sufficient; otherwise wait for it. Then keep CLI and Skills co-versioned:

```bash
alphafox update --check --format json --no-input
alphafox update --format json --no-input
alphafox skills status --format json --no-input
```

After a successful `alphafox update`, tell the user to restart the AI tool.

Never update AlphaFox Skills independently from GitHub. If `skills status`
reports local modifications, stop and ask before using
`alphafox skills sync --force --yes`; the CLI backs up replaced files.

- Default profile: `production`. Use `--profile staging|local` explicitly.
- Tokens: OS keychain only (macOS Keychain, Linux Secret Service, Windows Credential Manager). Never pass `--token`. Never read tokens from config JSON.
- Automation tokens are **not supported in v1** (interactive Device Flow / PKCE only).

## Output

Always use:

```bash
alphafox … --format json --no-input
```

Optional: `--jq '<filter>'` requires the `jq` binary; missing jq fails closed (does not print the unfiltered envelope).

Parse the JSON envelope: `ok === true` for success. Errors land on **stderr** with `ok: false` and may include HTTP `status` + `requestId`. Stream watch uses JSONL. Do not parse human tables: without `--format json` a terminal gets text, and a command with risk waits for an answer unless `--no-input` is set.

## Auth

```bash
alphafox auth login --no-wait --format json --no-input
# show verification_uri / user_code to the human, then:
alphafox auth login --device-code <device_code> --format json --no-input
alphafox auth status --verify --format json --no-input
```

Access tokens last ~10 minutes; the CLI refreshes them. After idle, run **one** `auth status --verify` — not `whoami` in parallel. `session: active` means logged in. A past `expiresAt` is not logout. Re-login only when `session` is `none` or `refresh_failed`.

Local browser: `alphafox auth login --browser --format json --no-input` (loopback 127.0.0.1). If the browser cannot open, copy `authorizeUrl` from the error; do not invent a Device Flow retry unless the operator is headless.

Wrong environment or missing permission blocks that operation; keep the requested profile and report the needed correction. Missing `--yes` is a confirmation gate: show the exact action and reuse an existing explicit approval only if it covers these parameters, otherwise ask once. Continue independent reads/local work where useful; do not switch profiles to evade a gate.

## Commands

User-mentioned tickers (including typos) must be resolved with `alphafox resolve-symbols` before they are written into config. See `skills/market`. 美股 are `equity_perp` on `binance_perp_usdt`; do not swap them for a crypto coin.

1. Prefer typed catalog: `alphafox schema <operationId>` then invoke domain commands.
2. Raw escape hatch only for allowlisted facade:

```bash
alphafox api GET /api/v1/me --format json --no-input
```

Forbidden: `/backend`, `/control-plane`, `/signal-center`, internal secrets, non-`/api/v1` product routes, `--token`.

## Writes — schema first, never invent fields

Before composing a write body (`POST` / `PUT` / `PATCH` / `DELETE`), obtain its operation schema. In this task, reuse a schema for the same CLI/contract/catalog version, profile and operationId. Refresh on version/profile changes or schema-validation errors. “Read schema first” in domain Skills uses this same rule:

1. On first use or invalidation, run `alphafox schema <operationId> --format json --no-input`.
2. Build the body **only** from `request.body` (property names, types, enums, required). Do not guess fields from memory, from another operationId, or from training data.
3. Small object: typed command + `--body '<json>'`.
4. Nested / large object: write a JSON file, then `--config @./payload.json`. Do not paste 20+ fields onto argv.
5. Preview high-risk writes and new/changed mutation payloads with `--dry-run`. A previously verified low-risk payload shape does not require repeating discovery and dry-run on every batch item; per-request CLI validation still applies. Verify that the command actually supports dry-run.

CLI validates `--body` / `--config` against the catalog **before** HTTP. `body_schema` / `body_schema_missing` (exit `64`) means the payload is wrong — re-read `schema`, do not add extra keys to “make it work”. `--body` and `--config` cannot be combined. `--body @file` is also a file (same as `--config @file`).

Uncataloged writes cannot carry a non-empty body. Find the `operationId` first.

## Risk

- `high-risk-write` and uncataloged mutations (`unknown`) require `--yes` (exit code `10` if missing).
- Operations that start a strategy are always `high-risk-write` here, and report `startsTrading` and `notice` in the dry run, in the confirmation error (`error.details`) and in `meta` after success. Relay the notice to the operator before and after.
- A flag that a command does not know stops it with exit code `64` (`unknown_flag`); nothing is sent. Fix the spelling instead of removing the flag. Reads pass unknown flags on as query parameters unless they look like a typing error.
- Prefer `--dry-run` first for trader create/start/stop and withdrawals.
- Never auto-retry unknown write outcomes. `type: "network"` (exit `69`) on a write means that the request may have been carried out: read the current state first, then decide with the operator. The CLI repeats failed reads itself.
- CLI `--yes` is a client-side confirmation. The server enforces role, ownership, plan, and wallet-security checks, not per-operation scopes.
- Catalog `scopes` are informational (Web ADR 0002). The default login (`openid profile offline_access`) covers every user operation; requesting any other scope fails with `invalid_scope`.

## Dashboard links

After a persisted backtest, after creating or starting a trader, or when the operator asks 排行榜, include the matching web URL in the reply. Do not stop at CLI ids or `experimentUrl` alone.

Production (default profile):

| Surface | URL |
|---|---|
| Trader | `https://www.alphafox.app/zh/dashboard/traders/{traderId}` |
| Backtest | `https://www.alphafox.app/zh/dashboard/traders/backtest/{experimentId}` |
| Leaderboard | `https://www.alphafox.app/zh/dashboard/leaderboard` |

`--profile staging` → host `https://staging.alphafox.app`. `--profile local` → `http://127.0.0.1:3000`. Keep `/zh/dashboard/...`.

`traderId` is `data.trader.id` from create (or the id just started). `experimentId` is the persisted Experiment id (`data.experimentId`, or the `--experiment` / create-experiment id). Skip the backtest link only when persist was skipped and there is no Experiment id.

## Public operationIds only

Skills must reference registry `operationId`s (see `alphafox schema` / `alphafox catalog`). Shortcuts may only compose those operationIds. Do not hardcode internal service URLs or invent a second catalog.
