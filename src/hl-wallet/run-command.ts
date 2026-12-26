import { resolveProfile } from "../config/profiles";
import { writeError, writeSuccess } from "../envelope";
import type { ApiRequestOptions, ApiResponse } from "../http/client";
import { apiRequest as defaultApiRequest } from "../http/client";
import { isHlWalletExportError } from "./errors";
import {
  FILLS_PATH,
  HlWalletExporter,
  type WalletExportResult,
} from "./export";
import {
  HL_WALLET_EXPORT_USAGE,
  parseHlWalletExportArgs,
  type HlWalletExportArgs,
} from "./parse-args";

export interface HlWalletExportCliFlags {
  readonly profile?: string;
  readonly format: "json" | "jsonl" | "text";
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly noInput: boolean;
  readonly unsafeCustomEndpoint?: string;
  readonly jq?: string;
}

export interface HlWalletExportRunDeps {
  readonly apiRequest?: (
    options: ApiRequestOptions,
    env?: NodeJS.ProcessEnv
  ) => Promise<ApiResponse>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly readFile?: (path: string) => string;
  readonly progress?: (event: Record<string, unknown>) => void;
}

export function hlWalletExportHelpData() {
  return {
    name: "hl_wallet export",
    usage: HL_WALLET_EXPORT_USAGE,
    notes: [
      "Writes <out>/<address>/fills/<day>.csv.gz (one UTC day each, archive order), manifest.json and round_trips.csv",
      "Rows inside a day keep the archive's venue sequence; do not re-sort by trade id before replaying positions",
      "A rerun skips days already applied; other days are fetched again",
      "After the walk, each applied day's row count is checked against hl_wallet summary; a mismatch fails the command",
      "Days that are missing, waiting, partial or provisional are reported as not final, never as zero activity",
      "round_trips.csv follows the wallet page: perp only, carried_in when the first fill starts from a position",
    ],
  };
}

function writeExportError(err: {
  type: string;
  subtype?: string;
  message: string;
  hint?: string;
  status?: number;
  code?: string | number;
  details?: unknown;
}): never {
  writeError(
    {
      type: err.type,
      subtype: err.subtype,
      message: err.message,
      hint: err.hint,
      status: err.status,
      code: err.code,
      details: err.details,
    },
    { exitCode: err.status === 401 || err.status === 403 ? 77 : undefined }
  );
}

export async function executeHlWalletExport(
  args: HlWalletExportArgs,
  flags: HlWalletExportCliFlags,
  env: NodeJS.ProcessEnv,
  deps: HlWalletExportRunDeps,
  today: string
): Promise<{ wallets: WalletExportResult[] }> {
  const profile = resolveProfile(flags.profile, env, {
    unsafeCustomEndpoint: flags.unsafeCustomEndpoint,
  });
  const exporter = new HlWalletExporter({
    apiRequest: deps.apiRequest ?? defaultApiRequest,
    profile,
    env,
    sleep: deps.sleep,
    progress: deps.progress,
  });
  const wallets: WalletExportResult[] = [];
  for (const address of args.addresses) {
    wallets.push(await exporter.exportWallet(address, args, today));
  }
  return { wallets };
}

export async function cmdHlWalletExport(
  args: string[],
  flags: HlWalletExportCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: HlWalletExportRunDeps = {}
): Promise<number> {
  const today = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);
  let parsed: HlWalletExportArgs;
  try {
    parsed = parseHlWalletExportArgs(args, { today, readFile: deps.readFile });
  } catch (err) {
    if (isHlWalletExportError(err)) writeExportError(err);
    throw err;
  }
  if (parsed.help) {
    writeSuccess(hlWalletExportHelpData(), { format: flags.format, jq: flags.jq });
    return 0;
  }
  if (flags.dryRun) {
    writeSuccess(
      {
        dryRun: true,
        operationId: "hl_wallet.fills.get",
        method: "GET",
        path: FILLS_PATH,
        addresses: parsed.addresses,
        from: parsed.from,
        to: parsed.to,
        out: parsed.out,
      },
      { format: flags.format, jq: flags.jq }
    );
    return 0;
  }
  // Progress goes to stderr so stdout stays one envelope.
  const progress =
    deps.progress ??
    ((event: Record<string, unknown>) =>
      process.stderr.write(`${JSON.stringify(event)}\n`));
  try {
    const result = await executeHlWalletExport(
      parsed,
      flags,
      env,
      { ...deps, progress },
      today
    );
    const mismatched = result.wallets.filter((w) => w.mismatches.length > 0);
    if (mismatched.length > 0) {
      writeExportError({
        type: "runtime",
        subtype: "incomplete_export",
        message: `Exported row counts differ from the archive summary for ${mismatched.length} wallet(s); rerun the export for those days.`,
        details: result,
      });
    }
    writeSuccess(result, {
      format: flags.format,
      jq: flags.jq,
      meta: { operationId: "hl_wallet.fills.get" },
    });
    return 0;
  } catch (err) {
    if (isHlWalletExportError(err)) writeExportError(err);
    throw err;
  }
}
