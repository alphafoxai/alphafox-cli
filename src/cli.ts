import { runCli } from "./commands/run";
import { useProxyFromEnv } from "./http/env-proxy";

/**
 * Except on Linux, a write to a pipe returns before all of it is taken, and
 * process.exit then cuts off everything after the first 64 KB. Node only offers
 * this on the handle of the stream.
 */
function writeWholeOutput(): void {
  for (const stream of [process.stdout, process.stderr]) {
    const { _handle: handle } = stream as typeof stream & {
      _handle?: { setBlocking?: (blocking: boolean) => void };
    };
    handle?.setBlocking?.(true);
  }
  // The reader has enough, for example `head`.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
    process.exit(0);
  });
}

async function main(): Promise<void> {
  writeWholeOutput();
  useProxyFromEnv();
  const code = await runCli(process.argv.slice(2), process.env);
  if (typeof code === "number") {
    process.exit(code);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      error: { type: "runtime", message },
    })}\n`
  );
  process.exit(1);
});
