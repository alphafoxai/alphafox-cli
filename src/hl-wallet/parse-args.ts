import { readFileSync } from "node:fs";

import { HlWalletExportError } from "./errors";

export const HL_WALLET_EXPORT_USAGE = [
  "alphafox hl_wallet export --address 0x… --from YYYY-MM-DD [--to YYYY-MM-DD] --out DIR",
  "alphafox hl_wallet export --addresses @wallets.txt --from 2026-06-01 --out ./hl-export",
];

const ADDRESS = /^0x[0-9a-f]{40}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
/** One export walks at most this many UTC days per wallet. */
export const HL_WALLET_EXPORT_MAX_DAYS = 400;

export interface HlWalletExportArgs {
  readonly help: boolean;
  readonly addresses: readonly string[];
  readonly from: string;
  readonly to: string;
  readonly out: string;
}

function usage(message: string, subtype = "invalid_args"): never {
  throw new HlWalletExportError({
    type: "usage",
    subtype,
    message,
    hint: HL_WALLET_EXPORT_USAGE[0],
    status: 400,
  });
}

function takeValue(args: readonly string[], i: number, flag: string): string {
  const next = args[i + 1];
  if (next === undefined || next.startsWith("--")) {
    usage(`Missing value for ${flag}`, "missing_flag_value");
  }
  return next;
}

function readDay(value: string, flag: string): string {
  const parsed = DAY.test(value) ? new Date(`${value}T00:00:00.000Z`) : null;
  if (
    !parsed ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    usage(`${flag} must be a UTC day (YYYY-MM-DD)`);
  }
  return value;
}

function readAddressFile(
  value: string,
  readFile: (path: string) => string
): string[] {
  const path = value.startsWith("@") ? value.slice(1) : value;
  let text: string;
  try {
    text = readFile(path);
  } catch (err) {
    usage(
      `Cannot read --addresses file ${path}: ${err instanceof Error ? err.message : String(err)}`,
      "addresses_file_unreadable"
    );
  }
  // One address per line; anything after the address (a label) is ignored.
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(/#.*$/u, "").trim().split(/[\s,]+/u)[0] ?? "")
    .filter((token) => token.length > 0);
}

export function parseHlWalletExportArgs(
  args: readonly string[],
  options: {
    readonly today: string;
    readonly readFile?: (path: string) => string;
  }
): HlWalletExportArgs {
  const readFile = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const raw: string[] = [];
  let from: string | undefined;
  let to: string | undefined;
  let out: string | undefined;
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--address") {
      raw.push(takeValue(args, i, a));
      i += 1;
    } else if (a === "--addresses") {
      raw.push(...readAddressFile(takeValue(args, i, a), readFile));
      i += 1;
    } else if (a === "--from") {
      from = readDay(takeValue(args, i, a), a);
      i += 1;
    } else if (a === "--to") {
      to = readDay(takeValue(args, i, a), a);
      i += 1;
    } else if (a === "--out") {
      out = takeValue(args, i, a);
      i += 1;
    } else {
      usage(`Unknown argument: ${a}`, "unknown_argument");
    }
  }
  if (help) return { help, addresses: [], from: "", to: "", out: "" };

  const addresses: string[] = [];
  for (const value of raw) {
    // Shortened forms (0x0a50…956a) are not addresses; never guess one.
    const address = value.toLowerCase();
    if (!ADDRESS.test(address)) {
      usage(`Not a full Hyperliquid address: ${value}`, "invalid_address");
    }
    if (!addresses.includes(address)) addresses.push(address);
  }
  if (addresses.length === 0) usage("Pass --address or --addresses");
  if (!from) usage("--from is required");
  if (!out) usage("--out is required");
  const end = to ?? options.today;
  if (end > options.today) usage("--to must be no later than today (UTC)");
  if (from > end) usage("--from must not be after --to");
  const span =
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000 +
    1;
  if (span > HL_WALLET_EXPORT_MAX_DAYS) {
    usage(
      `--from..--to spans ${span} days; export at most ${HL_WALLET_EXPORT_MAX_DAYS} per run`
    );
  }
  return { help, addresses, from, to: end, out };
}
