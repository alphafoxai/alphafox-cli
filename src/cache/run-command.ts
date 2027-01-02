import { writeError, writeSuccess } from "../envelope";
import { parseCommandFlags } from "../commands/flags";
import { writeHelp } from "../commands/help";
import { t } from "../output/language";
import { askToContinue } from "../safety/ask";
import { removeCacheRoot } from "./clean";
import { inspectDirectory } from "./inspect";
import {
  resolveRuntimeCacheRoot,
  resolveTapeCacheDir,
  TAPE_CACHE_REMIND_BYTES,
} from "./paths";

export interface CacheCliFlags {
  readonly format: "json" | "jsonl" | "text";
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly noInput?: boolean;
  readonly jq?: string;
}

export async function cmdCache(
  args: string[],
  flags: CacheCliFlags,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const sub = args[0];
  if (sub === "status" || !sub || sub === "help" || sub === "--help" || sub === "-h") {
    if (sub === "help" || sub === "--help" || sub === "-h") {
      writeHelp(
        {
          name: "cache",
          usage: [
            "alphafox cache status",
            "alphafox cache clean [--tape|--runtime|--all] [--yes|--dry-run]",
          ],
        },
        flags
      );
      return 0;
    }
    const tape = inspectDirectory(resolveTapeCacheDir(env));
    const runtime = inspectDirectory(resolveRuntimeCacheRoot(env));
    writeSuccess(
      {
        tape: { ...tape, large: tape.bytes >= TAPE_CACHE_REMIND_BYTES },
        runtime,
        remindAfterBytes: TAPE_CACHE_REMIND_BYTES,
        totalBytes: tape.bytes + runtime.bytes,
      },
      { format: flags.format, jq: flags.jq }
    );
    return 0;
  }

  if (sub === "clean") {
    const { switches } = parseCommandFlags(args.slice(1), {
      switches: ["--tape", "--runtime", "--all"],
    });
    const all = switches.has("--all");
    const runtimeOnly = switches.has("--runtime");
    const tapeOnly = switches.has("--tape") || (!all && !runtimeOnly);
    const clearTape = all || tapeOnly;
    const clearRuntime = all || runtimeOnly;

    const tapePath = resolveTapeCacheDir(env);
    const runtimePath = resolveRuntimeCacheRoot(env);
    const tapeBefore = inspectDirectory(tapePath);
    const runtimeBefore = inspectDirectory(runtimePath);

    if (flags.dryRun) {
      writeSuccess(
        {
          dryRun: true,
          cleared: [
            ...(clearTape ? (["tape"] as const) : []),
            ...(clearRuntime ? (["runtime"] as const) : []),
          ],
          tape: tapeBefore,
          runtime: runtimeBefore,
        },
        { format: flags.format, jq: flags.jq }
      );
      return 0;
    }

    const bytes =
      (clearTape ? tapeBefore.bytes : 0) + (clearRuntime ? runtimeBefore.bytes : 0);
    const question = t(
      `将删除 ${(bytes / 1e6).toFixed(0)} MB 回测缓存，下次回测会重新下载。`,
      `This deletes ${(bytes / 1e6).toFixed(0)} MB of backtest cache. The next backtest downloads it again.`
    );
    if (!flags.yes && !(await askToContinue(question, flags))) {
      writeError({
        type: "confirmation",
        subtype: "yes_required",
        message:
          "Cleaning local backtest cache requires --yes (or --dry-run).",
        status: 400,
      });
    }

    if (clearTape) {
      removeCacheRoot(tapePath, env);
    }
    if (clearRuntime) {
      removeCacheRoot(runtimePath, env);
    }

    writeSuccess(
      {
        dryRun: false,
        cleared: [
          ...(clearTape ? (["tape"] as const) : []),
          ...(clearRuntime ? (["runtime"] as const) : []),
        ],
        tape: inspectDirectory(tapePath),
        runtime: inspectDirectory(runtimePath),
        bytesFreed:
          (clearTape ? tapeBefore.bytes : 0) +
          (clearRuntime ? runtimeBefore.bytes : 0),
      },
      { format: flags.format, jq: flags.jq }
    );
    return 0;
  }

  writeError({
    type: "usage",
    message: "Usage: alphafox cache status|clean",
  });
}
