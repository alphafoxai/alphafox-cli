import { closest } from "../catalog/suggest";
import { fetchUsesEnvProxy } from "../http/env-proxy";
import { EngineBacktestError } from "./errors";
import { fetchRuntimeManifest } from "./fetch-runtime";
import { startNativeClient } from "./native-client";
import { ensureNativeProgram, nativePlatform } from "./native-program";
import { DEFAULT_EXECUTION_MODEL } from "./persist";
import {
  hasExplicitLocalDir,
  loadBacktestRunner,
  loadBacktestWasm,
} from "./resolve-packages";
import type { EngineBacktestRunDeps } from "./run-command";
import type {
  BacktestClientLike,
  BacktestRunnerModule,
  BacktestWasmModule,
} from "./types";

export interface BacktestRuntime {
  readonly kind: "native" | "wasm";
  /** Why this run uses the slower WASM runtime. */
  readonly note?: string;
  readonly client: BacktestClientLike;
  /** One client per parallel run; a client that runs several at once repeats. */
  clients(count: number): Promise<BacktestClientLike[]>;
  close(): void;
}

interface OpenRuntimeOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly verbose: boolean;
  readonly deps: Pick<
    EngineBacktestRunDeps,
    | "createNodeBacktestClient"
    | "loadTape"
    | "assembleScenario"
    | "resolveTapeExchange"
    | "defaultExecutionModel"
    | "resolveHooks"
  >;
  /** Download of the program, 0 to 1. */
  readonly onDownload?: (fraction: number) => void;
}

/**
 * The runner reads candle archive files with fetch. It leaves them out when a
 * proxy is configured, unless it is given a fetch that uses the proxy.
 */
export function tapeLoadOptions(): { readonly archiveFetcher?: ArchiveFetcher } {
  if (!fetchUsesEnvProxy()) return {};
  return { archiveFetcher: (url, signal) => fetch(url, { signal }) };
}

type ArchiveFetcher = (url: string, signal: AbortSignal) => Promise<Response>;

/** The venue of the candles, by id or short name such as `binance`. */
export function resolveExchange(
  runner: BacktestRunnerModule,
  name: string
): ReturnType<BacktestRunnerModule["resolveTapeExchange"]> {
  try {
    return runner.resolveTapeExchange(name);
  } catch (err) {
    const known = ["binance", "okx", "bybit", "bitget", "hyperliquid"];
    const meant = closest(name, known);
    throw new EngineBacktestError({
      type: "usage",
      subtype: "invalid_exchange",
      message: err instanceof Error ? err.message : String(err),
      hint: `${meant ? `Did you mean ${meant}? ` : ""}Known: ${known.join(", ")}`,
      status: 400,
    });
  }
}

/** What a run and a parameter search both need before they can plan. */
export async function openBacktest(options: OpenRuntimeOptions): Promise<{
  readonly runtime: BacktestRuntime;
  readonly runner: BacktestRunnerModule;
}> {
  const { deps, env } = options;
  if (
    deps.createNodeBacktestClient &&
    deps.loadTape &&
    deps.assembleScenario &&
    deps.resolveTapeExchange
  ) {
    return {
      runtime: await openWasm(deps.createNodeBacktestClient, options.verbose),
      runner: {
        loadTape: deps.loadTape,
        assembleScenario: deps.assembleScenario,
        resolveTapeExchange: deps.resolveTapeExchange,
        DEFAULT_EXECUTION_MODEL:
          deps.defaultExecutionModel ?? DEFAULT_EXECUTION_MODEL,
      },
    };
  }
  const opening = openBacktestRuntime(options);
  try {
    const runner = await loadBacktestRunner(env, deps.resolveHooks);
    return { runtime: await opening, runner: runner.module };
  } catch (error) {
    // Do not leave a started program behind when the runner cannot load.
    await opening.then((runtime) => runtime.close(), () => undefined);
    throw error;
  }
}

/**
 * Starts the runtime that replays the backtest. The native program is several
 * times faster and returns the same result as the WASM runtime, so WASM is used
 * when the program is not there for this machine or cannot run on it.
 */
async function openBacktestRuntime(
  options: OpenRuntimeOptions
): Promise<BacktestRuntime> {
  const { env, verbose } = options;
  const hooks = { ...options.deps.resolveHooks, onDownload: options.onDownload };
  const ownProgram = env.ALPHAFOX_BACKTEST_PROGRAM?.trim();
  if (ownProgram) {
    return nativeRuntime(await startNativeClient(ownProgram, { verbose }));
  }
  if (
    env.ALPHAFOX_BACKTEST_RUNTIME?.trim() === "wasm" ||
    hasExplicitLocalDir("wasm", env)
  ) {
    const wasm = await loadBacktestWasm(env, hooks);
    return openWasm(wasm.module.createNodeBacktestClient, verbose);
  }

  const manifest = await fetchRuntimeManifest(env, hooks);
  const program = manifest.nativePrograms[nativePlatform()];
  let note = `There is no native backtest program for ${nativePlatform()} in this release; the run used the slower WASM runtime.`;
  if (program) {
    try {
      const path = await ensureNativeProgram(program, env, hooks);
      return nativeRuntime(await startNativeClient(path, { verbose }));
    } catch (error) {
      note = `The native backtest program could not be used (${error instanceof Error ? error.message : String(error)}); the run used the slower WASM runtime.`;
    }
  }
  const wasm = await loadBacktestWasm(env, hooks, manifest);
  return openWasm(wasm.module.createNodeBacktestClient, verbose, note);
}

function nativeRuntime(client: BacktestClientLike): BacktestRuntime {
  return {
    kind: "native",
    client,
    clients: async (count) => Array.from({ length: count }, () => client),
    close: () => client.terminate(),
  };
}

async function openWasm(
  create: BacktestWasmModule["createNodeBacktestClient"],
  verbose: boolean,
  note?: string
): Promise<BacktestRuntime> {
  const started: BacktestClientLike[] = [];
  const start = async () => {
    const client = create({ verbose });
    started.push(client);
    if (typeof client.init === "function") await client.init();
    return client;
  };
  const close = () => {
    for (const client of started) client.terminate();
  };
  try {
    const client = await start();
    return {
      kind: "wasm",
      note,
      client,
      clients: async (count) => {
        if (client.concurrent) return Array.from({ length: count }, () => client);
        await Promise.all(
          Array.from({ length: Math.max(0, count - started.length) }, start)
        );
        return started.slice(0, count);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
