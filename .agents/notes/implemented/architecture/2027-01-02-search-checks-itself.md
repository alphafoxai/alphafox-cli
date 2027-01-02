# Agent Note: a parameter search that checks itself

Status: implemented

## Problem

The CLI named the combination with the highest return of the whole range as the best one.
With many combinations the highest return is often luck, and a deep drawdown did not count
against it. The website had moved on: it ranks by return against drawdown on the first two
thirds of the days and checks the places on the rest. The same search therefore had two
different answers. The website also compares every run with buying and keeping the markets.

Accounts on the Lite plan could not save a backtest at all, because the CLI did not know
the plan.

## Decision

- `sweep-kernel` is again a copy of the website's folder. `sweep-split.ts`,
  `sweep-ranking.ts` and `hold-benchmark.ts` follow the website's rules for the split, the
  places, the check, the warnings and the hold figures, without its table and chart code.
- The Engine already returns both parts of each run when a batch carries
  `validationFromMs`. An older runtime ignores it; `split` is then `null` and the text says
  that nothing was checked.
- Runs and searches are stored with the same fields as on the website, so that it shows the
  split and the hold line for them too.
- Parallel runs keep the website's limits, because the server refuses others: 1 to 8 on
  Pro, one at a time on the other plans. Without `--concurrency` the native program uses the
  processor cores up to that limit. It runs every combination on one copy of the candles.
  WASM workers each hold a copy, so they stay at two.
- `--concurrency 9` is an error. It used to run two at a time without a word.
- A batch returns no warnings, so `funding-gap.ts` repeats the Engine's rule for missing
  funding history.

## Alternatives considered

- **Rank on the whole range and only add the drawdown.** The best place would still be
  chosen on the days that are supposed to test it.
- **A package shared with the website.** Right in the long run, but it needs a registry
  that both can read. The copied folder and a comparison against the website's functions
  are enough for about 300 lines.
- **More than 8 parallel runs without an account.** The saved search would be refused, and
  two limits are harder to explain than one.

## Consequences

- `data.best` of the same search can name another combination than before. `data.points` is
  in the order of the places instead of the order of execution.
- A change of the rules on the website needs the same change here.
