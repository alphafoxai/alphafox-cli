# Agent Note: A Forager sweep fails as a whole

Status: implemented

## Problem

Engine cannot backtest a strategy that picks its symbols at run time. For Passivbot and Smart DCA Forager configs its planner returns `support.status: "unsupported"` with the reason code `dynamic_selection_not_supported`. `engine-backtest run` reports that as an error, but `sweep` recorded it as an ordinary failed point. A Forager sweep therefore ended with `ok: true`, exit code 0 and zero successful points, and with persistence on it could save an empty experiment.

## Decision

`planCoordinate` in `src/engine-backtest/sweep-command.ts` throws `plan_unsupported` when the planner returns `dynamic_selection_not_supported`, keeping Engine's reason code and message. Planning runs for every coordinate before tape download, execution and persistence, so nothing is downloaded or saved. The error ends the whole sweep even when only some coordinates select Forager.

Every other planning failure stays a failed point, because an axis can produce a few invalid configs while the rest of the sweep is useful.

## Alternatives considered

**Fail the sweep on any unsupported plan.** Rejected: ordinary unsupported or invalid candidates are expected in a parameter scan and are reported per point.

**Keep failed points and only skip saving when all of them failed.** Rejected: the command would still report success for a strategy Engine cannot backtest.

## Consequences

- Scripts that treated a Forager sweep as successful now get exit code 1 and `error.code: "dynamic_selection_not_supported"`.
- The check depends on Engine's reason code. When Engine supports dynamic selection it stops returning the code and the sweep runs without a CLI change.

## Verification

On 2026-12-26 the production runtime (`engineSha` `55c199c9`) was driven with a `passivbot_v8` Forager config and `--no-persist`. This branch exited 1 with `plan_unsupported` / `dynamic_selection_not_supported` in standard and fast search. The CLI at `888e6c9` exited 0 with two failed points for the same command.
