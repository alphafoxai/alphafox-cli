# Agent Note: native backtests and archive candles

Status: implemented

## Problem

The first backtest of two contracts over 59 days at 1m took 61 s: 44 s to download candles
from Binance's rate-limited API and 15 s to replay them in WASM. With cached candles it
still took 18 s. A parameter search started one WASM instance per worker, one after
another, each with its own copy of the candles.

## Decision

- The CLI runs the native program of the Engine release (alphafox-engine
  `cmd/alphafox-backtest`). The Engine's CI proves for every strategy that it returns the
  same bytes as the WASM runtime the website uses.
- The program is downloaded from the release manifest, stored under its SHA-256 and checked
  before every start. It gets no environment variables, so tokens stay in the CLI.
- If there is no program for the computer, or it cannot be downloaded or started, the WASM
  runtime of the same release does the work. The result says so in `runtimeNote`.
- A search hands out small batches from one queue instead of a fixed share per worker.
- The vendored tape runner reads closed Binance candles from the exchange's archive files.
- The CLI tells Node to use `HTTPS_PROXY`. Before, market data went through the proxy and
  the AlphaFox API around it.

## Alternatives considered

- **Put the programs in the npm package.** Every user would download five programs of
  28 MB, and the program would lag behind the Engine the website uses.
- **Stop when the program fails.** The numbers are the same in WASM, so a slower result is
  better than none.
- **Fall back without a word.** A user would see a slow backtest and no reason.

## Consequences

- Measured on an M-series Mac, BTC and SOL, 2026-11-02 to 2026-12-31 at 1m: first run
  6.5 s, later runs 4.6 s. 24 combinations over one month with 8 workers: 28.8 s in WASM,
  9.0 s native, same points.
- Until the Engine has published a release with programs, the CLI uses WASM and adds the
  note.
- Node before 24.14 cannot route `fetch` through a proxy. With a proxy set, those versions
  download candles from the API instead of the archive.
