import { readFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";

export class RequestBodyError extends Error {
  readonly type = "usage";
  readonly subtype: string;
  readonly hint?: string;

  constructor(input: {
    readonly message: string;
    readonly subtype: string;
    readonly hint?: string;
  }) {
    super(input.message);
    this.name = "RequestBodyError";
    this.subtype = input.subtype;
    this.hint = input.hint;
  }
}

export function isRequestBodyError(
  value: unknown
): value is RequestBodyError {
  return value instanceof RequestBodyError;
}

export interface LoadJsonOptions {
  readonly cwd?: string;
  readonly readFile?: (path: string) => string;
}

export function loadJsonArg(
  raw: string,
  options: LoadJsonOptions = {}
): unknown {
  const cwd = options.cwd ?? process.cwd();
  const read = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  if (raw.startsWith("@")) {
    const rel = raw.slice(1);
    if (!rel) {
      throw new RequestBodyError({
        subtype: "missing_config",
        message: "@path is empty",
        hint: "Use --config @./payload.json",
      });
    }
    const abs = isAbsolute(rel) ? rel : resolvePath(cwd, rel);
    try {
      return JSON.parse(read(abs));
    } catch (err) {
      throw new RequestBodyError({
        subtype: "invalid_config",
        message: `Cannot read JSON file ${abs}: ${err instanceof Error ? err.message : String(err)}`,
        hint: "Pass a JSON object file via --config @path",
      });
    }
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new RequestBodyError({
      subtype: "invalid_body",
      message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      hint: "Small payloads: --body '{...}'. Large objects: --config @./payload.json",
    });
  }
}

/** The JSON of `--body` or `--config`; undefined when neither is given. */
export function loadRequestBody(
  input: { readonly body?: string; readonly config?: string },
  options: LoadJsonOptions = {}
): unknown {
  if (input.body !== undefined && input.config !== undefined) {
    throw new RequestBodyError({
      subtype: "body_and_config",
      message: "Use either --body or --config, not both",
      hint: "Prefer --config @file for nested / large objects",
    });
  }
  const raw = input.config ?? input.body;
  return raw === undefined ? undefined : loadJsonArg(raw, options);
}
