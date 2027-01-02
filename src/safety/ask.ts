import { confirmTty } from "../install/exec";
import { t } from "../output/language";

/**
 * Asks a person at the terminal. Nobody is asked with `--no-input`, in a pipe
 * or with JSON output; those need `--yes`.
 */
export async function askToContinue(
  reason: string,
  flags: { readonly format: string; readonly noInput?: boolean }
): Promise<boolean> {
  if (flags.format !== "text" || flags.noInput) return false;
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  process.stderr.write(`${reason}\n`);
  return confirmTty(t("继续吗？", "Continue?"), false);
}
