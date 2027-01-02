import { spawn, type ChildProcess } from "node:child_process";

import { EngineBacktestError } from "./errors";
import { NATIVE_PROGRAM_PROTOCOL } from "./fetch-runtime";
import type {
  BacktestClientLike,
  EngineBacktestBatchRequest,
  EngineBacktestScenario,
  EngineBacktestTapeInput,
} from "./types";

/** macOS checks a new program before its first start, which can take seconds. */
const START_TIMEOUT_MS = 30_000;
const STDERR_TAIL = 4_000;
const NEWLINE = 0x0a;

interface PendingCall {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onProgress?: (fraction: number) => void;
}

interface Answer {
  readonly id: number;
  readonly progress?: number;
  readonly result?: unknown;
}

/**
 * The backtest runtime as a program of its own. Requests are lines of JSON on
 * its standard input, each followed by the candle buffers it announces; answers
 * are lines of JSON (alphafox-engine cmd/alphafox-backtest/serve.go).
 */
export async function startNativeClient(
  program: string,
  options: { readonly verbose?: boolean; readonly startTimeoutMs?: number } = {}
): Promise<BacktestClientLike> {
  const child = spawn(program, options.verbose ? ["-verbose"] : [], {
    stdio: ["pipe", "pipe", options.verbose ? "inherit" : "pipe"],
    // It needs nothing from the environment, so tokens and keys in it stay here.
    // Windows programs cannot start without SystemRoot.
    env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    windowsHide: true,
  });
  const connection = connect(child);
  let timer: NodeJS.Timeout | undefined;
  try {
    const hello = (await Promise.race([
      connection.call("hello"),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(programError("The backtest program did not start in time.")),
          options.startTimeoutMs ?? START_TIMEOUT_MS
        );
      }),
    ])) as { protocol?: number; engineVersion?: string };
    if (hello.protocol !== NATIVE_PROGRAM_PROTOCOL) {
      throw programError(
        `The backtest program speaks protocol ${String(hello.protocol)}, this CLI ${NATIVE_PROGRAM_PROTOCOL}.`
      );
    }
    return nativeClient(connection, hello.engineVersion ?? "native");
  } catch (error) {
    connection.stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type Connection = ReturnType<typeof connect>;

function nativeClient(
  { call, stop }: Connection,
  engineVersion: string
): BacktestClientLike {
  // The program answers with the same JSON as the WASM runtime.
  const ask = <T>(...args: Parameters<Connection["call"]>) =>
    call(...args) as Promise<T>;
  return {
    concurrent: true,
    init: async () => engineVersion,
    version: async () => engineVersion,
    strategyDefinitions: () => ask("strategyDefinitions"),
    planBacktest: (payload) => ask("planBacktest", { payload }),
    prepareTape: (tape: EngineBacktestTapeInput, buffers) =>
      ask("prepareTape", { payload: tape }, { buffers }),
    runPreparedBacktest: (
      handle: string,
      payload: EngineBacktestScenario,
      onProgress
    ) => ask("runPreparedBacktest", { handle, payload }, { onProgress }),
    runPreparedBacktestBatch: (
      handle: string,
      payload: EngineBacktestBatchRequest,
      onProgress
    ) => ask("runPreparedBacktestBatch", { handle, payload }, { onProgress }),
    releaseTape: (handle) => ask("releaseTape", { handle }),
    terminate: stop,
  };
}

function connect(child: ChildProcess) {
  const pending = new Map<number, PendingCall>();
  const input = child.stdin!;
  let sequence = 0;
  let stderr = "";
  let ended: Error | undefined;

  const end = (error: Error) => {
    ended ??= error;
    for (const { reject } of pending.values()) reject(ended);
    pending.clear();
  };
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
  });
  child.on("error", (error) =>
    end(programError(`Cannot start the backtest program: ${error.message}`))
  );
  child.on("close", (code, signal) =>
    end(
      programError(
        `The backtest program ended unexpectedly (${signal ?? `exit ${String(code)}`}).`,
        stderr
      )
    )
  );
  // The exit says more than the broken pipe that comes with it.
  input.on("error", () => {});
  readLines(child.stdout!, (line) => {
    let answer: Answer;
    try {
      answer = JSON.parse(line) as Answer;
    } catch {
      end(programError("The backtest program sent an unreadable answer."));
      return;
    }
    const waiting = pending.get(answer.id);
    if (!waiting) return;
    if (answer.progress !== undefined) {
      waiting.onProgress?.(answer.progress);
      return;
    }
    pending.delete(answer.id);
    waiting.resolve(answer.result);
  });

  const call = (
    method: string,
    fields: { readonly payload?: unknown; readonly handle?: string } = {},
    extra: {
      readonly buffers?: Readonly<Record<string, ArrayBuffer>>;
      readonly onProgress?: (fraction: number) => void;
    } = {}
  ): Promise<unknown> => {
    if (ended) return Promise.reject(ended);
    const id = ++sequence;
    const buffers = Object.entries(extra.buffers ?? {});
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, onProgress: extra.onProgress });
      input.write(
        `${JSON.stringify({
          id,
          method,
          ...fields,
          buffers: buffers.map(([key, value]) => ({ key, bytes: value.byteLength })),
        })}\n`
      );
      for (const [, value] of buffers) input.write(Buffer.from(value));
    });
  };
  const stop = () => {
    end(programError("The backtest program was stopped."));
    child.kill("SIGKILL");
  };
  return { call, stop };
}

/** Lines can be many megabytes long, so join their pieces only once. */
function readLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void
): void {
  let pieces: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => {
    let start = 0;
    for (
      let at = chunk.indexOf(NEWLINE);
      at >= 0;
      at = chunk.indexOf(NEWLINE, start)
    ) {
      pieces.push(chunk.subarray(start, at));
      onLine(Buffer.concat(pieces).toString("utf8"));
      pieces = [];
      start = at + 1;
    }
    if (start < chunk.length) pieces.push(chunk.subarray(start));
  });
}

function programError(message: string, stderr = ""): EngineBacktestError {
  return new EngineBacktestError({
    type: "runtime",
    subtype: "native_program_failed",
    message,
    hint: "Set ALPHAFOX_BACKTEST_RUNTIME=wasm to run without the native program.",
    details: stderr.trim() ? { stderr: stderr.trim() } : undefined,
  });
}
