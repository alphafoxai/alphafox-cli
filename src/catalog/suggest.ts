import { editDistance } from "../commands/flags";
import { COMMAND_NAMES } from "../commands/help";
import { CATALOG_OPERATIONS } from "./operations";

const words = (value: string): string[] =>
  value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Close enough for one or two typing errors, or the singular of a word. */
function matches(typed: string, word: string): boolean {
  if (typed.length >= 4 && word.startsWith(typed.replace(/s$/, ""))) return true;
  const allowed = word.length >= 7 ? 2 : word.length >= 4 ? 1 : 0;
  return editDistance(typed, word) <= allowed;
}

/** The value that was probably meant. */
export function closest(
  typed: string,
  known: readonly string[]
): string | undefined {
  const name = typed.toLowerCase();
  let best: { value: string; distance: number } | undefined;
  for (const value of known) {
    const distance = editDistance(name, value.toLowerCase());
    if (distance <= Math.max(1, Math.floor(value.length / 4)) && distance < (best?.distance ?? Infinity)) {
      best = { value, distance };
    }
  }
  return best?.value;
}

/** Commands that the operator may have meant, best first. */
export function suggestCommands(tokens: readonly string[], limit = 5): string[] {
  const typed = tokens.flatMap(words);
  if (typed.length === 0) return [];
  const commands = COMMAND_NAMES.filter((name) => {
    const parts = words(name);
    return typed.length >= 1 && parts.some((part) => matches(typed[0]!, part));
  }).map((name) => `alphafox ${name}`);
  const operations = CATALOG_OPERATIONS.map(({ operationId }) => {
    const parts = words(operationId);
    return {
      operationId,
      depth: parts.length,
      score: typed.filter((word) => parts.some((part) => matches(word, part))).length,
    };
  }).filter(({ score }) => score > 0);
  const top = Math.max(0, ...operations.map(({ score }) => score));
  return [
    ...new Set(commands),
    ...operations
      .filter(({ score }) => score === top)
      .sort((a, b) => a.depth - b.depth)
      .map(({ operationId }) => `alphafox ${operationId.split(".").join(" ")}`),
  ].slice(0, limit);
}
