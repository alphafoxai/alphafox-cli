# Agent Note: a small install that also works offline

Status: implemented

## Problem

- An installation took 94 MB. 88 MB of it was ccxt with more than a hundred exchanges, of
  which backtests read five. `zod` was installed and never used.
- The version overrides in `package.json` only apply in this repository. Users got the
  versions of `ws` and `undici` that ccxt asks for, including known advisories.
- A backtest needed the release service and the exchange even when its program and candles
  were on the computer.
- The manifest of a release could name any host, and the WASM files were compared with 16
  hex characters for all nine files together.
- The first command of a day waited up to four seconds for npm to name the latest version.

## Decision

- `scripts/bundle-exchanges.mjs` packs the exchange classes that the tape runner lists into
  `dist/exchanges.mjs` (2.2 MB) during the build, with the license texts and a package list
  for the SBOM. ccxt is a development dependency, and the audits in CI now cover those.
- `vendor/backtest-runner` stays an unmodified copy. The CLI passes `createExchange`, so
  the runner does not reach its own `import("ccxt")`.
- `exchange-data.ts` wraps the exchange client. Past funding does not change, so a saved
  range is read again from disk, online too. Market rules do change, so the saved ones only
  serve when the exchange cannot be reached. The result then says so in `notes`.
- The last manifest is saved and used when the service does not answer.
- Files come only from `*.alphafox.app`, each with its own SHA-256 when the release has them.
- The update notice uses what an earlier check found. The check runs in its own process.

## Alternatives considered

- **Import single files of ccxt at run time.** The installation stays at 88 MB.
- **Own clients for the five exchanges.** Smaller still, but candles, symbols and precision
  would need upkeep that ccxt does for us.
- **Saved market rules also online, for a day.** Saves about a second per run, but a changed
  lot size would then silently give another result than the website.
- **Sign the manifest.** Protects against a changed bucket as well. It needs a key and its
  rotation in the Engine release; the digests and the fixed hosts come first.

## Consequences

- A new exchange in the runner is packed at the next build. A test compares both lists.
- A security fix in ccxt, `ws` or `undici` reaches users with a CLI release, not with
  `npm update`.
- `runtimeNote`, which was never released, is replaced by the list `notes`.
