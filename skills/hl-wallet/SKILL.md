---
name: alphafox-hl-wallet
description: Read-only Hyperliquid wallet history for one address — PnL and fills by day and coin, USDC equity curve with net PnL and external flows, ledger movements, positions at the latest snapshot, orders and round trips, and a full per-fill export over many days — plus, on request, live account state, open orders and fills since the archive. Use when the user gives a 0x Hyperliquid address or asks how a Hyperliquid wallet / 钱包 / 交易员 traded, earned, or what it holds.
version: 0.3.26
---

# Hyperliquid wallet history

Always `--format json --no-input`. Every call is a read; there is no write and no trading in this Skill. Analyzing a wallet never implies copying it — copy trading goes through `alphafox-trading` with its own approval.

Any signed-in AlphaFox account can use these reads. A `401` means the CLI is not signed in: ask the operator to run `alphafox auth login` and stop. Do not retry with another profile unless the operator asks.

## Inputs

- `--address`: a full Hyperliquid address, lowercase `0x` + 40 hex. Lowercase what the operator pasted; ask for the full address if it is shortened (`0x0a50…956a`). Do not guess one from a name.
- `--range`: `7d | 30d | 90d | 180d | 365d` (default `30d`). The window ends at the next UTC midnight, so it includes today, which is still incomplete.
- History is the daily archive (T+1). Call the live reads, or add `--live true`, only when the operator asks for current state, open orders or activity since the archive; otherwise answer from history and give the latest snapshot time instead of calling it current.
- `--live true` on `summary`, `equity` or `ledger` adds a `live_tail` beside the unchanged archive answer. Without it the answer is archive-only and reproducible.

## Calls

```bash
alphafox hl_wallet summary get --address 0x… --range 30d --format json --no-input
alphafox hl_wallet equity get --address 0x… --range 90d --format json --no-input
alphafox hl_wallet ledger get --address 0x… --range 90d --format json --no-input
alphafox hl_wallet positions get --address 0x… --format json --no-input
alphafox hl_wallet activity get --address 0x… --end 2026-10-17 --days 7 --format json --no-input
alphafox hl_wallet live get --address 0x… --format json --no-input
alphafox hl_wallet live_orders get --address 0x… --format json --no-input
alphafox hl_wallet live_recent get --address 0x… --format json --no-input
alphafox hl_wallet fills get --address 0x… --day 2026-10-16 --format json --no-input
```

| Question | Call | Read |
|---|---|---|
| PnL, fees, volume by day or coin; win/loss fills | `summary` (`--assetClass perp\|spot` optional) | `days[]`, `coins[]` |
| Equity curve, net PnL, drawdown, deposits/withdrawals | `equity` | `points[]`, `intervals[]`, `totals` |
| Deposits, withdrawals, transfers, vault moves | `ledger` | `categories[]` (whole range), `rows[]` (newest 500) |
| What it holds | `positions` | `perp[]`, `spot[]`, `dexes[]`, `snapshot_time` |
| Orders and position round trips | `activity` (`--end` UTC day ≤ today, `--days 1\|3\|7`) | `orders[]`, `roundTrips[]` |
| Account value, leverage, positions now | `live` | `live.equity_usdc`, `live.positions[]`, `live.as_of` |
| Open orders now | `live_orders` | `orders[]`, `as_of` |
| Fills, funding and ledger since the archive | `live_recent` | `archive_through`, `live.fills[]`, `live.funding[]`, `live.fills_tail` |
| One page of one UTC day's fills (per-fill rows) | `fills` (`--day`, `--cursor`, `--limit ≤1000`) | `data[]`, `page.next_cursor`, `coverage` |
| Every fill and position over weeks or months, to files | `export` (below) | files under `--out` |
| Net PnL and equity up to now | `equity --live true` | `totals`, then `live_tail.net_pnl_to_as_of`, `live_tail.point`, `live_tail.interval` |
| Ledger rows or fills by coin since the archive, classified like history | `ledger --live true`, `summary --live true` | `live_tail.rows[]`, `live_tail.days[]`, `live_tail.coins[]` |

Start with `summary` + `equity` for "how did this wallet do". Add the others only when the question needs them.

## Full history export

For every fill or every historical position of a wallet over more than a few days, export; do not page `activity` (it reads at most 20 000 fills and returns 500 rows) and do not use Hyperliquid's `userFillsByTime`, which reaches only recent fills and drops some.

```bash
alphafox hl_wallet export --address 0x… --from 2026-06-01 --out ./hl-export --format json --no-input
alphafox hl_wallet export --addresses @wallets.txt --from 2026-06-01 --to 2026-12-07 --out ./hl-export --format json --no-input
```

- It writes `<out>/<address>/fills/<day>.csv.gz` (one UTC day each), `manifest.json` (each day's coverage status and row count) and `round_trips.csv` (perp round trips, same rules as the wallet page). Progress lines go to stderr; stdout is one envelope.
- Rows within a day keep the archive's venue sequence. Replay positions in file order; re-sorting by time and trade id breaks the `start_position` chain inside a millisecond.
- After the walk it checks each applied day's rows against `summary`. `incomplete_export` (exit 1) names the days that differ; rerun the same command, which skips applied days and fetches the rest again.
- Days the manifest lists as `missing`, `waiting`, `partial` or `provisional` are not final; report them by date. A `carried_in` round trip started before `--from`, so its entry is unknown.
- A large wallet can take tens of minutes (one page per 0.35 s). Export only the wallets and days the question needs.

## Coverage first

Every response carries `status` (`ok | partial`) and `coverage` (one day list per status; `equity` and `positions` have one per source). Read them before any number.

- Days listed under `missing`, `waiting` or `error` are not available; days under `partial` or `provisional` are not final. Report the result as partial and name those dates. Never treat a missing day as zero activity or zero PnL.
- `status` is `partial` whenever the source is incomplete anywhere, including days outside the window that are still being backfilled, or when `coverage.stale` is `true`. If every day of the window is in `applied` and the other lists are empty, the window's figures are final: say the window is fully covered, and add that the data may lag when `stale` is `true`.
- In `summary`, a day absent from `days[]` had no fills **only** if `coverage.applied` lists it. Otherwise its activity is unknown.
- In `equity`, points are snapshots, not days. A day without a snapshot is a gap; the next interval spans it and its net PnL is still computed from the snapshots on either side. `intervals[].complete: false` means a component (fills or ledger) may be missing for that interval; count them from `totals.incomplete_intervals`.
- Some upstream days were never published and stay missing. Say "no data for these dates", not "the wallet was inactive".

## Live reads

`live`, `live_orders` and `live_recent` read Hyperliquid now, not the archive. Label every live figure "live, as of `as_of` UTC" and keep it apart from archive figures.

- Do not add live figures into archive totals. `live_recent` covers the time after `archive_through`, so report it as a separate "since the archive" section: realized PnL and fees from `live.fills[]` (fees in another token are not USDC), funding from `live.funding[]`.
- `live.equity_usdc` follows the archive's equity rule for the account mode (`equity_basis`), so it continues the equity curve. It excludes spot tokens, staking and vaults, so it is lower than Hyperliquid's own account value. `best_effort: true` means the rule is not exact for this mode; say so.
- In `unified` and `portfolio_margin` mode, report one account value. `dexes[]` values do not add up to it.
- `fills_tail.truncated` or `events_tail.truncated` means rows after `through` were not read yet: say the tail is partial. `unavailable[]` names parts that were not read; never report them as zero.
- A position's `funding_since_open` is funding paid since it opened: positive means paid.
- `live_tail` is either `{status: "unavailable", reason}` (answer from the archive and give the reason) or `ok`/`partial`, with `notes[]` naming what is missing. Report each note; `partial` live figures are not final.
- `equity --live true`: `live_tail.net_pnl_to_as_of` is `totals.net_pnl` plus the live interval from the last archived snapshot to `as_of`. Each fill is counted once, so report it as "net PnL to `as_of` (live)" next to the archive's `totals.net_pnl`, never added to it again.
- `as_of` can be about 30 seconds old (up to about two minutes for `live_recent` and a `live_tail`), because both the web service and analytics cache it. Do not poll; one call answers the question.

## Metric definitions

Use these definitions; do not compute PnL any other way.

- **Net PnL** = `equity_change − external_flow − spot_cash_flow` (per interval; `totals.net_pnl` for the range). Deposits, withdrawals and transfers are flows, not profit.
- **Attribution**: `realized_pnl − fees_usdc + funding + ledger_pnl + unrealized_change`. Report `unexplained` as its own number; never fold it into a component.
- **Equity** is USDC equity. Spot tokens other than USDC are not priced (their `entry_value` is cost). In `portfolio_margin` mode `equity_usdc` can be negative; `pm_total_account_value` is the venue total.
- **Drawdown**: compute it from cumulative net PnL (the running sum of `intervals[].net_pnl`), not from raw equity, which deposits and withdrawals move. Say that this is the method.
- **Volume**: `notional` sums this account's fills in each market's quote units, so it is one side of each trade. Summed across wallets it double-counts trades between them; do not present it as market volume.
- `profitable_closes` / `losing_closes` count fills with a positive or negative realized PnL, not round trips. For win rate by trade, use `activity.roundTrips[]` with `status: closed`, and say how many were `open` or `carried_in`.
- Decimals are strings. Keep their precision; round only for display. Snapshot values may use exponent form (`1e-8`).

A wallet is an account, not a person: similar behavior does not prove the same owner, and the data excludes positions held elsewhere.

## Errors

A failed call prints `ok: false` with `error.status` and `error.message`. Act on the status:

| `status` | Meaning | Action |
|---|---|---|
| `400` | Bad address, range, `end` or `days` | Fix the input; do not loop |
| `401` | Not signed in | Ask the operator to sign in, then stop |
| `403` | The account cannot use wallet history | Stop and say so |
| `409` | History was republished during the query | Retry once |
| `422` | The wallet is too active for this window | Use a shorter `--range` or fewer `--days` |
| `429`, or `503` with "busy" | Too many requests, or the live weight budget is spent | Wait about a minute, then retry once |
| `503` with "Live Hyperliquid data is not enabled" | Live reads are off | Say live data is unavailable and answer from history |
| `502`, `503`, `504` | Service unavailable or timed out | Report it with `requestId`. A `504` may succeed on a shorter range. Do not substitute other data |

`truncated` flags (`coins_truncated`, ledger `truncated`, activity `truncated` / `ordersTruncated` / `roundTripsTruncated`) mean a list was capped. Say so; range totals in `categories` and `totals` still cover the whole range.

## Report

Lead with the window, `status`, and any missing or partial dates. Then net PnL with its attribution, external flows, fees and funding, and the top coins. Give exact figures from the response, and say which call each one came from. End with the web view:

`https://www.alphafox.app/zh/dashboard/tools/hl-wallet?address={address}&range={range}`

`--profile staging` → host `https://staging.alphafox.app`.

## operationIds

- `hl_wallet.summary.get`
- `hl_wallet.equity.get`
- `hl_wallet.ledger.get`
- `hl_wallet.positions.get`
- `hl_wallet.activity.get`
- `hl_wallet.live.get`
- `hl_wallet.live_orders.get`
- `hl_wallet.live_recent.get`
- `hl_wallet.fills.get`
