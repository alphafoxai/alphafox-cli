# Agent Note: Keep tokens on their own site, stop on unknown flags, and settle funding in local backtests

Status: implemented

## Problem

- An expired session was renewed before the CLI compared the token with the target. With a custom endpoint, the refresh token (30 days of access) went to that endpoint first and the request was refused afterwards.
- Unknown flags of a write were ignored, so `--dryrun` sent the order that the operator wanted to preview.
- Hyperliquid copy, rebate copy, update-and-start and lite strategies start trading at once. The catalog lists them as plain writes, so they ran without `--yes` and without a word about it.
- Local backtests left funding out. A 60-day BTC and SOL grid returned −57.92 % in the CLI and −58.73 % on the website. Grid strategies did not run at all, because the CLI added `common.execution.leverage`, which their schema rejects.
- `doctor` only read the file store and reported "no tokens stored" to signed-in macOS users. The macOS keychain entry was written with the tokens as a process argument, which other local processes can read.

## Decision

- `src/auth/token-site.ts` decides where stored tokens may go. Product calls and the refresh itself both ask it before sending.
- Endpoints must use TLS, except on a loopback address.
- Every command parses its flags with `src/commands/flags.ts`. Writes and built-in commands reject unknown flags. Reads pass them on as query parameters, because the catalog does not describe query parameters, and reject only what looks like a typing error.
- `src/safety/starts-trading.ts` raises the risk of operations that start a strategy and supplies the notice for the dry run, the confirmation error and the success output. It never lowers a risk. Creating with `autoStart: true` stays the default in the Skills; the operator is told before and after.
- Leverage is added only when the strategy's schema has the field.
- The tape runner loads funding and the highest leverage for every run, as the website does. The change is made in `alphafox-engine/npm/backtest-runner` and copied to `vendor/`.
- macOS tokens go through the standard input of `security -i`. The file store is written under a temporary name and renamed, always with mode 0600.

## Alternatives considered

- Correct the risk in the contracts registry instead. That registry also drives other clients; the CLI gate should not depend on its release. Both can be true, because the CLI only raises.
- Create strategies without starting them by default. Rejected by the product owner: starting at once stays, with a clear notice.
- Reject unknown query parameters as well. That would block valid reads until the contracts describe them.

## Consequences

Scripts that called one of the five starting operations without `--yes` now stop with exit code 10. Scripts with unknown flags stop with exit code 64. Development servers on another computer need TLS or a local tunnel.
