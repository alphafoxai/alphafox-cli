/**
 * Flags of one command. A flag that the command does not know is an error:
 * ignoring `--dryrun` would send the order that the operator wanted to preview.
 */

export const GLOBAL_FLAGS = [
  "--profile",
  "--format",
  "--yes",
  "--dry-run",
  "--no-input",
  "--unsafe-custom-endpoint",
  "--jq",
  "--help",
] as const;

export class UsageError extends Error {
  readonly type = "usage";
  readonly status = 400;
  readonly subtype: string;
  readonly hint?: string;

  constructor(subtype: string, message: string, hint?: string) {
    super(message);
    this.name = "UsageError";
    this.subtype = subtype;
    this.hint = hint;
  }
}

export interface FlagSpec {
  /** Flags followed by a value, with the leading dashes. */
  readonly values?: readonly string[];
  /** Flags without a value. */
  readonly switches?: readonly string[];
  /** Largest number of arguments that are not flags. */
  readonly positionals?: number;
  /** Any other flag is a query parameter, unless it looks like a typing error. */
  readonly openQuery?: boolean;
}

export interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
  readonly positionals: readonly string[];
  /** Filled with `openQuery` only; names without the dashes. */
  readonly query: ReadonlyArray<readonly [string, string]>;
}

export function parseCommandFlags(
  args: readonly string[],
  spec: FlagSpec
): ParsedFlags {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const positionals: string[] = [];
  const query: [string, string][] = [];
  const known = [
    ...(spec.values ?? []),
    ...(spec.switches ?? []),
    ...GLOBAL_FLAGS,
  ];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      if (positionals.length > (spec.positionals ?? 0)) {
        throw new UsageError("unexpected_arg", `Unexpected argument: ${arg}`);
      }
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    if (spec.switches?.includes(flag)) {
      if (inline !== undefined) {
        throw new UsageError("unexpected_value", `${flag} takes no value`);
      }
      switches.add(flag);
      continue;
    }
    const isValue = spec.values?.includes(flag) ?? false;
    if (!isValue) {
      const meant = closestFlag(flag, known);
      if (!spec.openQuery || meant || !/^--[A-Za-z]/.test(flag)) {
        throw unknownFlag(flag, meant, spec);
      }
    }
    const value = inline ?? args[i + 1];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      throw new UsageError("missing_flag_value", `Missing value for ${flag}`);
    }
    if (inline === undefined) i += 1;
    if (isValue) {
      if (values.has(flag)) {
        throw new UsageError("duplicate_flag", `${flag} is given twice`);
      }
      values.set(flag, value);
    } else {
      query.push([flag.slice(2), value]);
    }
  }
  return { values, switches, positionals, query };
}

function unknownFlag(
  flag: string,
  meant: string | undefined,
  spec: FlagSpec
): UsageError {
  const own = [...(spec.values ?? []), ...(spec.switches ?? [])];
  return new UsageError(
    "unknown_flag",
    `Unknown flag ${flag}; nothing was sent.`,
    meant
      ? `Did you mean ${meant}?`
      : own.length > 0
        ? `This command knows: ${own.join(", ")}`
        : "This command has no flags of its own."
  );
}

/** The flag that was probably meant: other spelling, or one or two typing errors. */
export function closestFlag(
  flag: string,
  known: readonly string[]
): string | undefined {
  const name = plain(flag);
  const sameLetters = known.find((candidate) => plain(candidate) === name);
  if (sameLetters) return sameLetters;
  let best: { flag: string; distance: number } | undefined;
  for (const candidate of known) {
    const target = plain(candidate);
    // Two typing errors in a short word can be a different word.
    const allowed = target.length >= 6 ? 2 : target.length >= 4 ? 1 : 0;
    const distance = editDistance(name, target);
    if (distance <= allowed && (!best || distance < best.distance)) {
      best = { flag: candidate, distance };
    }
  }
  return best?.flag;
}

function plain(flag: string): string {
  return flag.replace(/[-_]/g, "").toLowerCase();
}

/** Typing errors between two words; two swapped letters are one error. */
export function editDistance(a: string, b: string): number {
  let previous: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        next[j] = Math.min(next[j]!, previous[j - 2]! + 1);
      }
    }
    previous = row;
    row = next;
  }
  return row[b.length]!;
}
