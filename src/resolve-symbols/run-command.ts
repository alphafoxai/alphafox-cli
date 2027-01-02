import type { ProfileConfig } from "../config/profiles";
import { resolveProfile } from "../config/profiles";
import { writeHelp } from "../commands/help";
import { writeSuccess } from "../envelope";
import { apiError } from "../http/api-error";
import type { ApiRequestOptions, ApiResponse } from "../http/client";
import { apiRequest as defaultApiRequest } from "../http/client";
import { extractMarketCatalog, marketSymbolsPath } from "./catalog";
import { ResolveSymbolsError } from "./errors";
import { resolveSymbolsExchangeId } from "./exchanges";
import { indexCatalogSymbols, resolveQueryAgainstCatalog } from "./match";
import {
  parseResolveSymbolsArgs,
  RESOLVE_SYMBOLS_USAGE,
} from "./parse-args";
import type { ResolveSymbolsRunArgs, ResolveSymbolsSuccess } from "./types";

export interface ResolveSymbolsCliFlags {
  readonly profile?: string;
  readonly format: "json" | "jsonl" | "text";
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly noInput: boolean;
  readonly unsafeCustomEndpoint?: string;
  readonly jq?: string;
}

export interface ResolveSymbolsRunDeps {
  readonly apiRequest?: (
    options: ApiRequestOptions,
    env?: NodeJS.ProcessEnv
  ) => Promise<ApiResponse>;
}

export function resolveSymbolsHelpData(): {
  readonly name: string;
  readonly usage: string[];
  readonly notes: string[];
} {
  return {
    name: "resolve-symbols",
    usage: RESOLVE_SYMBOLS_USAGE,
    notes: [
      "Resolves user-mentioned tickers against market.symbols.list for the chosen catalog",
      "Default --exchange is binance (binance_perp_usdt). Built-in aliases: binance|okx|bybit|bitget|hyperliquid|aster",
      "US stock perps live in the same catalog (NVDA/USDT:USDT) and are tagged symbolMetadata.assetClass=equity_perp / isTradFiRwa",
      "For 美股 use --asset-class equity_perp. For gold/silver RWAs use rwa_perp. Crypto perps are untagged or --asset-class crypto",
      "Each match includes assetClass and isTradFiRwa. Do not treat an equity_perp as a crypto coin",
      "Catalog dump remains alphafox market symbols list --exchange <id>",
    ],
  };
}

export async function executeResolveSymbols(
  args: ResolveSymbolsRunArgs,
  flags: ResolveSymbolsCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: ResolveSymbolsRunDeps = {}
): Promise<ResolveSymbolsSuccess> {
  if (args.help) {
    throw new ResolveSymbolsError({
      type: "usage",
      message: "internal: help should be handled by the command wrapper",
    });
  }
  const exchange = resolveSymbolsExchangeId(args.exchange);
  const profile: ProfileConfig = resolveProfile(flags.profile, env, {
    unsafeCustomEndpoint: flags.unsafeCustomEndpoint,
  });
  const api = deps.apiRequest ?? defaultApiRequest;
  const res = await api(
    {
      method: "GET",
      path: marketSymbolsPath(exchange.id),
      profile,
    },
    env
  );
  if (res.status >= 400) {
    throw apiError(res);
  }

  const payload = extractMarketCatalog(res.json);
  const catalog = indexCatalogSymbols(payload.symbols, payload.symbolMetadata);
  if (
    args.assetClass !== "all" &&
    !catalog.some((item) => item.metadata?.assetClass)
  ) {
    throw new ResolveSymbolsError({
      type: "runtime",
      subtype: "metadata_missing",
      message:
        "market.symbols.list did not include symbolMetadata; cannot apply --asset-class",
      hint: "Retry without --asset-class, or use a catalog that returns symbolMetadata.assetClass.",
    });
  }
  return {
    exchange: exchange.id,
    exchangeLabel: exchange.label,
    catalogSize: catalog.length,
    queries: args.queries.map((query) =>
      resolveQueryAgainstCatalog(query, catalog, args.limit, args.assetClass)
    ),
  };
}

export async function cmdResolveSymbols(
  args: string[],
  flags: ResolveSymbolsCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: ResolveSymbolsRunDeps = {}
): Promise<number> {
  const parsed = parseResolveSymbolsArgs(args);

  if (parsed.help) {
    writeHelp(resolveSymbolsHelpData(), flags);
    return 0;
  }

  const exchange = resolveSymbolsExchangeId(parsed.exchange);
  if (flags.dryRun) {
    writeSuccess(
      {
        dryRun: true,
        operationId: "market.symbols.list",
        method: "GET",
        path: marketSymbolsPath(exchange.id),
        exchange: exchange.id,
        exchangeLabel: exchange.label,
        assetClass: parsed.assetClass,
        queries: parsed.queries,
      },
      { format: flags.format, jq: flags.jq }
    );
    return 0;
  }

  const result = await executeResolveSymbols(parsed, flags, env, deps);
  writeSuccess(result, {
    format: flags.format,
    jq: flags.jq,
    meta: { operationId: "market.symbols.list" },
  });
  return 0;
}
