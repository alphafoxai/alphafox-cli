# Agent Note: text for people, JSON for programs

Status: implemented

## Problem

The CLI printed one line of JSON everywhere. At a terminal that is hard to read, a
backtest showed nothing for its whole run, and `alphafox strategy --help` or
`alphafox --version` answered with a 404. A request without an answer waited forever.

## Decision

- Output is text when stdout is a terminal and JSON otherwise. `--format`, `--no-input`
  and `--jq` decide before that. Errors follow stderr in the same way. Agents already pass
  `--format json --no-input`, so nothing changes for them.
- One renderer turns any API answer into tables and fields and names what it leaves out.
  Only backtests, help, login, version and doctor have their own text.
- The renderer removes control characters, because names and descriptions come from other
  users and could otherwise rewrite the terminal.
- Text follows the language of the terminal (Chinese or English). JSON messages stay
  English, so that programs see the same words everywhere.
- A command with risk asks at a terminal, with no as the default. In a pipe it still stops
  with exit code 10.
- Every request ends after 120 s. Reads are repeated twice after a short failure, writes
  never, because the first one may have been carried out.
- Commands throw one `CliError`; a single place prints it and chooses the exit code. The
  three copies of the error class and the four copies of the API error parsing are gone.

## Alternatives considered

- **A new `--pretty` flag, JSON stays the default.** People would have to know the flag to
  read their first result.
- **A table library and a progress library.** Two dependencies in a package that holds
  trading credentials, for about 200 lines.
- **Translate every message.** Error messages are part of the JSON contract. Only text that
  a person reads is translated.

## Consequences

- An unknown command is now a usage error (exit 64) instead of `not_found` (exit 66).
  Failed calls of `alphafox api` use the same exit codes as typed commands.
- `experimentId` and `experimentUrl` are absent when a backtest is not saved. Before, a
  local backtest needed an experiment id that it did not use.
- `cache clean` refuses flags that it does not know. Before, a misspelled `--runtime`
  deleted the candles.
