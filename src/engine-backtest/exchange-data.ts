import { stat } from "node:fs/promises";
import { join } from "node:path";

import { keepJsonFile, readJsonFile } from "../cache/json-file";
import type {
  EngineBacktestTapeInput,
  InclusiveUtcDateRange,
  TapeExchangeDefinition,
} from "./types";

const HOUR_MS = 3_600_000;
/** The runner asks for one funding interval before the range. */
const FUNDING_LEAD_MS = 8 * HOUR_MS;

/** The part of a ccxt exchange that the tape runner uses. */
interface ExchangeClient {
  markets?: Record<string, Record<string, unknown>>;
  loadMarkets(...args: unknown[]): Promise<unknown>;
  fetchTime(): Promise<number>;
  fetchFundingRateHistory(
    symbol: string,
    since?: number,
    limit?: number,
    params?: { readonly pageNo?: number }
  ): Promise<FundingEntry[]>;
}

interface FundingEntry {
  readonly timestamp: number;
  readonly fundingRate: number;
}

/** dist/exchanges.mjs: the classes by ccxt id, and the error of a lost connection. */
export type ExchangeModule = Record<
  string,
  new (options: Record<string, unknown>) => ExchangeClient
> & { readonly NetworkError: new () => Error };

interface SavedMarkets {
  readonly savedAt: string;
  readonly markets: NonNullable<ExchangeClient["markets"]>;
}

/** All settlements from `sinceMs` up to, but not including, `untilMs`. */
interface SavedFunding {
  readonly sinceMs: number;
  readonly untilMs: number;
  readonly rates: ReadonlyArray<readonly [timestamp: number, rate: number]>;
}

/**
 * Keeps what a backtest reads from an exchange besides candles, which the runner
 * keeps itself. Past funding does not change, so a saved range is used again.
 * Markets do change, so the saved ones only serve when the exchange cannot be
 * reached. With both, a backtest that ran before runs again without a connection.
 */
export class ExchangeData {
  private marketsSavedAt: string | undefined;
  private readonly fundingFromDisk = new Set<string>();

  constructor(
    private readonly cacheDir: string,
    private readonly range: InclusiveUtcDateRange,
    private readonly loadModule: () => Promise<ExchangeModule>
  ) {}

  /** When the markets were saved, if the exchange could not be reached. */
  get offlineSince(): string | undefined {
    return this.marketsSavedAt;
  }

  /** For the `createExchange` option of the tape runner. */
  readonly open = async (
    exchange: TapeExchangeDefinition,
    options: Record<string, unknown>
  ): Promise<ExchangeClient> => {
    const exchanges = await this.loadModule();
    const client = new exchanges[exchange.ccxtId]!(options);
    const loadMarkets = client.loadMarkets.bind(client);
    const fetchTime = client.fetchTime.bind(client);
    const fetchFunding = client.fetchFundingRateHistory.bind(client);
    const marketsFile = this.file(exchange.id, "markets.json");

    client.loadMarkets = async (...args) => {
      if (this.marketsSavedAt) return client.markets;
      try {
        const markets = await loadMarkets(...args);
        await keepMarkets(marketsFile, client.markets ?? {});
        return markets;
      } catch (error) {
        if (!(error instanceof exchanges.NetworkError)) throw error;
        const saved = await readJsonFile<SavedMarkets>(marketsFile);
        if (!saved) throw error;
        client.markets = saved.markets;
        this.marketsSavedAt = saved.savedAt;
        return client.markets;
      }
    };
    client.fetchTime = async () =>
      this.marketsSavedAt ? Date.now() : fetchTime();
    client.fetchFundingRateHistory = async (symbol, since, limit, params) => {
      const saved = await this.savedFunding(exchange.id, symbol);
      if (!saved || !covers(saved, this.range)) {
        return fetchFunding(symbol, since, limit, params);
      }
      this.fundingFromDisk.add(symbol);
      if ((params?.pageNo ?? 1) > 1) return [];
      return saved.rates
        .filter(([timestamp]) => timestamp >= (since ?? 0))
        .map(([timestamp, fundingRate]) => ({ timestamp, fundingRate }));
    };
    return client;
  };

  /** Call after the runner has loaded all pages of every symbol. */
  async keepFunding(
    exchangeId: string,
    tape: EngineBacktestTapeInput
  ): Promise<void> {
    // The last settlements may not be published yet.
    if (this.range.toMs > Date.now() - HOUR_MS) return;
    for (const [symbol, samples] of Object.entries(tape.fundingRates ?? {})) {
      if (this.fundingFromDisk.has(symbol)) continue;
      const loaded: SavedFunding = {
        sinceMs: this.range.fromMs - FUNDING_LEAD_MS,
        untilMs: this.range.toMs,
        rates: (samples as ReadonlyArray<{ timestamp: number; rate: number }>).map(
          ({ timestamp, rate }) => [timestamp, rate] as const
        ),
      };
      const saved = await this.savedFunding(exchangeId, symbol);
      await keepJsonFile(
        this.fundingFile(exchangeId, symbol),
        saved ? merge(saved, loaded) : loaded
      );
    }
  }

  private savedFunding(
    exchangeId: string,
    symbol: string
  ): Promise<SavedFunding | undefined> {
    return readJsonFile<SavedFunding>(this.fundingFile(exchangeId, symbol));
  }

  private fundingFile(exchangeId: string, symbol: string): string {
    return this.file(exchangeId, `funding-${encodeURIComponent(symbol)}.json`);
  }

  private file(exchangeId: string, name: string): string {
    return join(this.cacheDir, "exchanges", exchangeId, name);
  }
}

async function keepMarkets(
  file: string,
  markets: NonNullable<ExchangeClient["markets"]>
): Promise<void> {
  const saved = await stat(file).catch(() => undefined);
  if (saved && Date.now() - saved.mtimeMs < 24 * HOUR_MS) return;
  await keepJsonFile(file, {
    savedAt: new Date().toISOString(),
    // `info` is the raw answer of the exchange, several times larger.
    markets: Object.fromEntries(
      Object.entries(markets).map(([symbol, { info: _info, ...market }]) => [
        symbol,
        market,
      ])
    ),
  } satisfies SavedMarkets);
}

function covers(saved: SavedFunding, range: InclusiveUtcDateRange): boolean {
  return (
    saved.sinceMs <= range.fromMs - FUNDING_LEAD_MS &&
    saved.untilMs >= range.toMs
  );
}

/** One range without a hole; the new one alone when they do not touch. */
function merge(saved: SavedFunding, loaded: SavedFunding): SavedFunding {
  if (loaded.untilMs < saved.sinceMs || loaded.sinceMs > saved.untilMs) {
    return loaded;
  }
  const rates = new Map([...saved.rates, ...loaded.rates].map((item) => [item[0], item]));
  return {
    sinceMs: Math.min(saved.sinceMs, loaded.sinceMs),
    untilMs: Math.max(saved.untilMs, loaded.untilMs),
    rates: [...rates.values()].sort((left, right) => left[0] - right[0]),
  };
}
