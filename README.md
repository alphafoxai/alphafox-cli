# alphafox-cli

AlphaFox CLI (`alphafox`) — Agent and human entry for the versioned Public Application API on alphafox-web.

Homepage: https://alphafoxai.github.io/alphafox-cli/

AlphaFox: https://www.alphafox.app · CLI docs: https://www.alphafox.app/en/docs/cli
(中文：https://www.alphafox.app/zh/docs/cli)

## Install

Pick **one** of the following. Both install the CLI **and** register Agent
Skills. `npm install -g @alphafox/cli` alone does **not** install Skills.

### Method 1 — Manual wizard

```bash
npx @alphafox/cli@latest install
```

This installs `@alphafox/cli` globally, runs `npx skills add` into detected
agents (Cursor, Claude Code, Codex, …), and may prompt for
`alphafox auth login --browser`. **Restart the AI tool** afterwards so Skills
load.

### Method 2 — Install via Agent

Copy and send this to Cursor / Claude Code / Codex / Trae:

```
帮我安装 AlphaFox CLI：https://github.com/alphafoxai/alphafox-cli/blob/main/docs/alphafox-cli-installation-guide.md
```

```
Help me install AlphaFox CLI: https://github.com/alphafoxai/alphafox-cli/blob/main/docs/alphafox-cli-installation-guide.md
```

The Agent follows that guide (`npm install -g`, `alphafox skills sync`, login,
`doctor`). **Restart the AI tool** when it finishes.

## Update

CLI and Skills are one verified release unit:

```bash
alphafox update --check
alphafox update
alphafox skills status
```

Ordinary CLI commands check npm at most once every 24 hours and only print a
stderr notice when a newer version exists. They never auto-upgrade.

`alphafox update` upgrades the npm package and then syncs the exact Skills
bundle shipped inside it. It never updates Skills independently from GitHub.
Locally modified Skills are reported and preserved; use
`alphafox skills sync --force --yes` only when you intend to replace them.
Restart the AI tool after a sync.

## Uninstall

This is **not** an `alphafox` subcommand. The script removes the global npm
package, Agent Skills (including Claude / Cursor / Codex / Grok links), local
config, login tokens, and Engine backtest caches. It does **not** delete
server-side traders or account data.

```bash
curl -fsSL https://raw.githubusercontent.com/alphafoxai/alphafox-cli/main/scripts/uninstall.cjs | node -- --yes
```

Preview first:

```bash
curl -fsSL https://raw.githubusercontent.com/alphafoxai/alphafox-cli/main/scripts/uninstall.cjs | node -- --dry-run
```

From a git checkout:

```bash
node scripts/uninstall.cjs --dry-run
node scripts/uninstall.cjs --yes
```

Restart AI tools afterwards so Skills unload.

## Quick start

After Method 1 or 2:

```bash
alphafox version
alphafox doctor
alphafox auth login --no-wait          # Device Flow (headless-friendly)
alphafox auth login --device-code <code>
alphafox whoami
alphafox schema me.whoami
alphafox api GET /api/v1/me
alphafox engine-backtest run --definition grid --config @grid.json --exchange binance --range 30d --no-persist
```

`alphafox help` lists the commands, and `--help` after a command explains it.

## Output

In a terminal the CLI prints tables, a progress line and readable errors, in
Chinese or English after the language of the terminal (`ALPHAFOX_LANG=zh|en`
overrides it). A command with risk asks before it runs.

In a pipe, with `--no-input` or with `--format json` it prints one line of JSON
on stdout, errors as JSON on stderr, and never asks. Scripts and agents should
pass `--format json --no-input`.

Reads are repeated up to two times when the connection or the gateway fails for
a moment. Writes are never repeated: when the answer got lost, the error
(`type: "network"`, exit `69`) says that the request may have been carried out.

## Security

- Tokens live in the OS keychain (or controlled test injection). **Never** in config files or `--token` argv.
- Stored tokens, including the refresh token, only go to the site that issued them. Endpoints need `https://`, except on this computer.
- Profiles: `production` (default), `staging`, `local` — isolated issuer/audience/client (ADR 0003).
- High-risk writes require `--yes`. Everything that starts a strategy counts as high-risk, and the CLI says that it will trade at once. Automation tokens are **deferred** (ADR 0004).
- A misspelled flag stops the command (exit `64`) before anything is sent.
- Raw `api` only hits allowlisted `/api/v1/*` facade paths.
- Writes validate `--body` / `--config @file` against the catalog schema
  before HTTP. Agents must `alphafox schema <operationId>` first and must
  not invent fields. Large objects use `--config @file`, not argv.

## Skills

Co-versioned Agent Skills live under `skills/`. The entry skill is
`skills/alphafox` (`name: alphafox`): it routes to domain skills. API-oriented
skills then use public `operationId`s; an explicit local-execution skill may
call its co-versioned built-in command.

`alphafox install` (and the [Agent install guide](docs/alphafox-cli-installation-guide.md))
verify the packaged Skills manifest, copy it into `~/.agents/skills`, and link
each Skill into `~/.claude/skills` (plus `~/.cursor/skills` / `~/.codex/skills`
when those agents exist). Use `alphafox skills status` to inspect missing,
stale, modified, or unlinked Skills and `alphafox skills sync` to repair safe
drift — including Claude Code links when the canonical bundle is already current.

## Docs

- [Homepage](https://alphafoxai.github.io/alphafox-cli/)
- [Release / supply chain](docs/release-supply-chain.md)
- [Agent install guide](docs/alphafox-cli-installation-guide.md)
- [Staging E2E checklist](docs/e2e-staging.md)
- Related ADRs and parity matrix live in the alphafox-web repository

## Development

```bash
pnpm install
pnpm build
pnpm test
node dist/cli.js version
```

## License

MIT
