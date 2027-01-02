import { CliError } from "../errors";
import type { ApiResponse } from "./client";

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return value && typeof value === "object" ? (value as Fields) : {};
}

/** The refusal of the API in the words of the server. */
export function apiError(res: ApiResponse): CliError {
  const answer = fields(res.json);
  const nested = fields(answer.error);
  const message = [answer.message, answer.detail, answer.error, nested.message].find(
    (value): value is string => typeof value === "string" && value !== ""
  );
  const code = [answer.code, nested.code].find(
    (value): value is string | number =>
      typeof value === "string" || typeof value === "number"
  );
  return new CliError({
    type: "http",
    status: res.status,
    code,
    message: message ?? statusMessage(res.status),
    hint: statusHint(res),
    details: res.json,
    requestId: res.requestId,
  });
}

/** The body can be a web page of a proxy, which explains nothing. */
function statusMessage(status: number): string {
  return status >= 500
    ? `AlphaFox is not available right now (HTTP ${status}).`
    : `Request failed (HTTP ${status}).`;
}

function statusHint(res: ApiResponse): string | undefined {
  if (res.status === 401) {
    return "You are not signed in, or the session has expired. Run alphafox auth login.";
  }
  if (res.status === 429) {
    const seconds = Number(res.headers?.get?.("retry-after"));
    return seconds > 0
      ? `Too many requests. Try again in ${seconds} s.`
      : "Too many requests. Wait a moment and try again.";
  }
  return undefined;
}

/** The id of what a create call made. */
export function createdId(json: unknown): string | undefined {
  const answer = fields(json);
  return [answer.id, fields(answer.data).id]
    .find((id): id is string => typeof id === "string" && id.trim() !== "")
    ?.trim();
}
