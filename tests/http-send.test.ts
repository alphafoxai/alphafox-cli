import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { apiError } from "../src/http/api-error";
import { sendRequest } from "../src/http/send";

const answer = (status: number, headers: Record<string, string> = {}) => ({
  status,
  headers: new Headers(headers),
});
const broken = (code: string) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

function sender(steps: Array<ReturnType<typeof answer> | Error>) {
  const waits: number[] = [];
  let calls = 0;
  const go = (read: boolean, repeat = read) =>
    sendRequest(
      async () => {
        const step = steps[calls++]!;
        if (step instanceof Error) throw step;
        return step;
      },
      { url: "https://alphafox.test/api", read, repeat, wait: async (ms) => waits.push(ms) }
    );
  return { go, waits, calls: () => calls };
}

describe("requests over a bad connection", () => {
  it("repeats a read after a short failure", async () => {
    const api = sender([broken("ECONNRESET"), answer(503), answer(200)]);
    assert.equal((await api.go(true)).status, 200);
    assert.deepEqual(api.waits, [500, 2_000]);
  });

  it("gives up after two repeats with the last answer", async () => {
    const api = sender([answer(502), answer(502), answer(502)]);
    assert.equal((await api.go(true)).status, 502);
    assert.equal(api.calls(), 3);
  });

  it("waits as long as the server asks, but not for minutes", async () => {
    const short = sender([answer(429, { "retry-after": "3" }), answer(200)]);
    await short.go(true);
    assert.deepEqual(short.waits, [3_000]);
    const long = sender([answer(429, { "retry-after": "60" })]);
    assert.equal((await long.go(true)).status, 429);
  });

  it("never repeats a write and says that it may have worked", async () => {
    assert.equal((await sender([answer(503)]).go(false)).status, 503);
    const lost = sender([broken("ECONNRESET")]);
    await assert.rejects(lost.go(false), {
      type: "network",
      code: "ECONNRESET",
      message: "Cannot reach alphafox.test (ECONNRESET).",
      hint: /may have been carried out/,
    });
    assert.equal(lost.calls(), 1);
    await assert.rejects(sender([broken("ENOTFOUND")]).go(false), { hint: /try again/ });
  });

  it("stops waiting for an answer that does not come", async () => {
    const hang = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        const keep = setTimeout(() => {}, 5_000);
        signal.addEventListener("abort", () => {
          clearTimeout(keep);
          reject(signal.reason);
        });
      });
    await assert.rejects(
      sendRequest(hang, { url: "https://alphafox.test", read: false, repeat: false, timeoutMs: 20 }),
      { subtype: "timeout", hint: /may have been carried out/ }
    );
  });

  it("leaves programming errors alone", async () => {
    await assert.rejects(sender([new RangeError("bug")]).go(true), RangeError);
  });
});

describe("refusals of the API", () => {
  const error = (status: number, json: unknown, headers = {}) =>
    apiError({ status, json, headers: new Headers(headers), bodyText: "<html>", requestId: "r1" });

  it("uses the words of the server and says what to do", () => {
    const refused = error(401, { error: { code: "missing", message: "Access token is required." } });
    assert.equal(refused.message, "Access token is required.");
    assert.equal(refused.code, "missing");
    assert.match(refused.hint ?? "", /alphafox auth login/);
    assert.equal(refused.requestId, "r1");
    assert.match(error(429, {}, { "retry-after": "7" }).hint ?? "", /in 7 s/);
  });

  it("does not show the web page of a gateway", () => {
    assert.equal(error(502, { raw: "<html>" }).message, "AlphaFox is not available right now (HTTP 502).");
  });
});
