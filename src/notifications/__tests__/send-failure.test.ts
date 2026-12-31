import { describe, it, expect, vi, afterEach } from "vitest";
import { httpRetry, networkRetry, slackRetry, type RetryHint } from "../send-failure.js";

/** `afterMs` is absent, not `undefined`, when there is no wait, so `toStrictEqual` matches the code. */
function withWait(afterMs: number | undefined): { afterMs?: number } {
  return afterMs === undefined ? {} : { afterMs };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("send failure hints", () => {
  it("takes the wait from Telegram's retry_after in the body", () => {
    expect(httpRetry(429, { body: '{"parameters":{"retry_after":7}}' })).toStrictEqual({ delivered: "no", afterMs: 7000 });
  });

  it("does not retry a 403", () => {
    expect(httpRetry(403)).toBeUndefined();
  });

  it("treats a 500 as possibly delivered", () => {
    expect(httpRetry(500)?.delivered).toBe("unknown");
  });

  it("treats a 503 as not delivered", () => {
    expect(httpRetry(503)?.delivered).toBe("no");
  });

  it("refuses the key on a 401", () => {
    expect(httpRetry(401)).toStrictEqual({ delivered: "no", refusedKey: true });
  });

  it("refuses the key on Slack invalid_auth", () => {
    expect(slackRetry("invalid_auth")).toStrictEqual({ delivered: "no", refusedKey: true });
  });

  it("keeps the wait on a refused key", () => {
    expect(httpRetry(401, { retryAfter: "2" })).toStrictEqual({ delivered: "no", refusedKey: true, afterMs: 2000 });
    expect(slackRetry("invalid_auth", "3")).toStrictEqual({ delivered: "no", refusedKey: true, afterMs: 3000 });
  });

  it("treats a cause with ENOTFOUND as not delivered", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    expect(networkRetry(error).delivered).toBe("no");
  });

  it("treats a connect ETIMEDOUT in the cause as not delivered", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT", syscall: "connect" } });
    expect(networkRetry(error).delivered).toBe("no");
  });

  it("treats a read ETIMEDOUT in the cause as possibly delivered", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT", syscall: "read" } });
    expect(networkRetry(error).delivered).toBe("unknown");
  });

  it("treats a TimeoutError as possibly delivered", () => {
    expect(networkRetry(new DOMException("x", "TimeoutError")).delivered).toBe("unknown");
  });
});

describe("httpRetry status table", () => {
  it.each<[number, RetryHint | undefined]>([
    [200, undefined],
    [204, undefined],
    [299, undefined],
    [400, undefined],
    [401, { delivered: "no", refusedKey: true }],
    [403, undefined],
    [404, undefined],
    [408, { delivered: "unknown" }],
    [409, undefined],
    [429, { delivered: "no" }],
    [500, { delivered: "unknown" }],
    [502, { delivered: "unknown" }],
    [503, { delivered: "no" }],
    [504, { delivered: "unknown" }],
    [599, { delivered: "unknown" }],
    [600, undefined],
  ])("httpRetry(%i) returns the table entry", (status, expected) => {
    expect(httpRetry(status)).toStrictEqual(expected);
  });

  it.each([400, 403, 404])("returns undefined for %i even with a Retry-After and a body wait", (status) => {
    expect(httpRetry(status, { retryAfter: "2", body: '{"parameters":{"retry_after":7}}' })).toBeUndefined();
  });

  it.each<[number, RetryHint]>([
    [408, { delivered: "unknown", afterMs: 2000 }],
    [429, { delivered: "no", afterMs: 2000 }],
    [502, { delivered: "unknown", afterMs: 2000 }],
    [503, { delivered: "no", afterMs: 2000 }],
  ])("keeps the Retry-After wait on %i", (status, expected) => {
    expect(httpRetry(status, { retryAfter: "2" })).toStrictEqual(expected);
  });
});

describe("httpRetry wait from the Retry-After header", () => {
  it.each<[string, number | undefined]>([
    ["0.25", 250],
    ["0", 0],
    ["2", 2000],
    ["3599.999", 3599999],
    ["3600", 3600000],
    ["3600.001", 3600000],
    ["-1", undefined],
    ["soon", undefined],
    ["NaN", undefined],
    ["1e3", undefined],
    ["1e400", undefined],
    ["0.0006", 1],
    ["", undefined],
  ])("reads Retry-After %j as afterMs %s", (header, expected) => {
    expect(httpRetry(429, { retryAfter: header })).toStrictEqual({ delivered: "no", ...withWait(expected) });
  });

  it("has no wait when Retry-After is null or absent", () => {
    expect(httpRetry(429, { retryAfter: null })).toStrictEqual({ delivered: "no" });
    expect(httpRetry(429)).toStrictEqual({ delivered: "no" });
  });
});

describe("httpRetry wait from an HTTP-date Retry-After header", () => {
  // Fixed clock inside the second the dates below name, so the wait is exact.
  const NOW = Date.UTC(1994, 10, 6, 8, 49, 0);

  it.each<[string, string, number]>([
    ["IMF-fixdate in the future", "Sun, 06 Nov 1994 08:49:37 GMT", 37000],
    ["RFC 850 form in the future", "Sunday, 06-Nov-94 08:49:37 GMT", 37000],
    ["asctime form in the future", "Sun Nov  6 08:49:37 1994", 37000],
    ["date at the current second", "Sun, 06 Nov 1994 08:49:00 GMT", 0],
    ["date in the past", "Sun, 06 Nov 1994 08:48:00 GMT", 0],
    ["date over the one-hour cap", "Sun, 06 Nov 1994 10:49:00 GMT", 3600000],
  ])("%s: %s gives afterMs %s", (_label, header, expected) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(httpRetry(429, { retryAfter: header })).toStrictEqual({ delivered: "no", ...withWait(expected) });
  });

  it("has no wait when the header only looks like a date but does not parse", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(httpRetry(429, { retryAfter: "Sun, 99 Foo 1994 08:49:37 GMT" })).toStrictEqual({ delivered: "no" });
  });

  it("reads the timezone-less asctime form as GMT on a host in another timezone", () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "Asia/Seoul";
    try {
      vi.spyOn(Date, "now").mockReturnValue(NOW);
      expect(httpRetry(429, { retryAfter: "Sun Nov  6 08:49:37 1994" })).toStrictEqual({ delivered: "no", afterMs: 37000 });
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});

describe("httpRetry wait from the JSON body", () => {
  // Each row is a JSON literal placed at parameters.retry_after.
  it.each<[string, number | undefined]>([
    ["0.25", 250],
    ["0", 0],
    ["3599.999", 3599999],
    ["3600", 3600000],
    ["3600.001", 3600000],
    ["-1", undefined],
    ['"7"', 7000],
    ['"soon"', undefined],
    ['""', undefined],
    ['"NaN"', undefined],
    ["NaN", undefined],
    ["null", undefined],
    ["true", undefined],
  ])("reads parameters.retry_after %s as afterMs %s", (json, expected) => {
    const body = `{"parameters":{"retry_after":${json}}}`;
    expect(httpRetry(429, { body })).toStrictEqual({ delivered: "no", ...withWait(expected) });
  });

  it("reads Discord's top-level retry_after as a float of seconds", () => {
    expect(httpRetry(429, { body: '{"message":"rate limited","retry_after":1.5,"global":false}' })).toStrictEqual({
      delivered: "no",
      afterMs: 1500,
    });
  });
});

describe("httpRetry wait source precedence", () => {
  // Order: parameters.retry_after, then retry_after, then the header. An invalid value is skipped for the next source.
  it.each<[string, string | undefined, string | null | undefined, number | undefined]>([
    ["Telegram beats Discord and header", '{"parameters":{"retry_after":7},"retry_after":3}', "2", 7000],
    ["Discord beats header", '{"retry_after":3}', "2", 3000],
    ["invalid Telegram value falls to Discord", '{"parameters":{"retry_after":-1},"retry_after":3}', "2", 3000],
    ["invalid Telegram and Discord fall to header", '{"parameters":{"retry_after":"soon"},"retry_after":-1}', "2", 2000],
    ["Telegram without retry_after falls to Discord", '{"parameters":{"message":"x"},"retry_after":3}', "2", 3000],
    ["Telegram that is a number falls to header", '{"parameters":5}', "2", 2000],
    ["Telegram that is an array falls to header", '{"parameters":[7]}', "2", 2000],
    ["body that is not JSON falls to header", "not json", "2", 2000],
    ["body that is a JSON number falls to header", "5", "2", 2000],
    ["body that is JSON null falls to header", "null", "2", 2000],
    ["body that is a JSON string falls to header", '"7"', "2", 2000],
    ["body that is a JSON array falls to header", "[7]", "2", 2000],
    ["no body uses header", undefined, "2", 2000],
    ["Telegram only, no header", '{"parameters":{"retry_after":7}}', null, 7000],
    ["Discord only, no header", '{"retry_after":1.5}', undefined, 1500],
    ["valid Telegram beats invalid header", '{"parameters":{"retry_after":7}}', "soon", 7000],
    ["all sources invalid gives no wait", '{"parameters":{"retry_after":-1}}', "soon", undefined],
    ["no source gives no wait", undefined, undefined, undefined],
    ["cap applies to body value", '{"retry_after":99999}', "2", 3600000],
  ])("%s", (_label, body, header, expected) => {
    expect(httpRetry(429, { body, retryAfter: header })).toStrictEqual({ delivered: "no", ...withWait(expected) });
  });

  it("falls back to an HTTP-date header when the body has no valid wait", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(1994, 10, 6, 8, 49, 0));
    expect(httpRetry(429, { body: '{"retry_after":-1}', retryAfter: "Sun, 06 Nov 1994 08:49:37 GMT" })).toStrictEqual({
      delivered: "no",
      afterMs: 37000,
    });
  });
});

describe("slackRetry codes", () => {
  it.each<[string, RetryHint]>([
    ["invalid_auth", { delivered: "no", refusedKey: true }],
    ["token_revoked", { delivered: "no", refusedKey: true }],
    ["account_inactive", { delivered: "no", refusedKey: true }],
    ["ratelimited", { delivered: "no" }],
    ["service_unavailable", { delivered: "no" }],
    ["internal_error", { delivered: "unknown" }],
    ["fatal_error", { delivered: "unknown" }],
    ["request_timeout", { delivered: "unknown" }],
  ])("slackRetry(%s) returns the table entry", (code, expected) => {
    expect(slackRetry(code)).toStrictEqual(expected);
  });

  it.each(["channel_not_found", "", "RATELIMITED"])("returns undefined for the unknown code %j", (code) => {
    expect(slackRetry(code, "3")).toBeUndefined();
  });

  it("returns undefined when there is no code", () => {
    expect(slackRetry(undefined, "3")).toBeUndefined();
  });

  it("keeps the Retry-After wait on a possibly delivered code", () => {
    expect(slackRetry("request_timeout", "60")).toStrictEqual({ delivered: "unknown", afterMs: 60000 });
  });

  it.each<[string | null | undefined, number | undefined]>([
    ["0.25", 250],
    ["3", 3000],
    ["3600.001", 3600000],
    ["soon", undefined],
    ["-1", undefined],
    ["", undefined],
    [null, undefined],
    [undefined, undefined],
  ])("ratelimited with Retry-After %j gives afterMs %s", (header, expected) => {
    expect(slackRetry("ratelimited", header)).toStrictEqual({ delivered: "no", ...withWait(expected) });
  });

  it("reads an HTTP-date Retry-After", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(1994, 10, 6, 8, 49, 0));
    expect(slackRetry("ratelimited", "Sun, 06 Nov 1994 08:49:37 GMT")).toStrictEqual({ delivered: "no", afterMs: 37000 });
  });
});

describe("networkRetry codes", () => {
  // Network failures that only happen before a connection exists, placed on the error itself and on its cause.
  const NETWORK_NO_CODES = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"];
  // Codes that can also surface after the connection is up, so they are refused only with a connect-phase syscall.
  const CONNECT_PHASE_CODES = ["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"];

  it.each(NETWORK_NO_CODES)("refuses on %s in the error itself", (code) => {
    expect(networkRetry(Object.assign(new Error("connect"), { code }))).toStrictEqual({ delivered: "no" });
  });

  it.each(NETWORK_NO_CODES)("refuses on %s in the cause", (code) => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: { code } }))).toStrictEqual({
      delivered: "no",
    });
  });

  it.each(CONNECT_PHASE_CODES)("refuses on connect-phase %s in the error itself", (code) => {
    expect(networkRetry(Object.assign(new Error("connect"), { code, syscall: "connect" }))).toStrictEqual({ delivered: "no" });
  });

  it.each(CONNECT_PHASE_CODES)("refuses on connect-phase %s in the cause", (code) => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: { code, syscall: "connect" } }))).toStrictEqual({
      delivered: "no",
    });
  });

  it.each(CONNECT_PHASE_CODES)("treats post-connect %s as possibly delivered", (code) => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: { code, syscall: "write" } }))).toStrictEqual({
      delivered: "unknown",
    });
  });

  it.each(CONNECT_PHASE_CODES)("treats %s without a known connection phase as possibly delivered", (code) => {
    expect(networkRetry(Object.assign(new Error("network down"), { code }))).toStrictEqual({ delivered: "unknown" });
  });

  it("refuses on a connect ETIMEDOUT in the error itself", () => {
    expect(networkRetry(Object.assign(new Error("connect"), { code: "ETIMEDOUT", syscall: "connect" }))).toStrictEqual({
      delivered: "no",
    });
  });

  it("treats a read ETIMEDOUT in the error itself as possibly delivered", () => {
    expect(networkRetry(Object.assign(new Error("read"), { code: "ETIMEDOUT", syscall: "read" }))).toStrictEqual({
      delivered: "unknown",
    });
  });

  it("treats an ETIMEDOUT without a syscall as possibly delivered", () => {
    expect(networkRetry(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toStrictEqual({ delivered: "unknown" });
  });

  it.each(["ECONNRESET", "EPIPE"])("treats %s in the error itself as possibly delivered", (code) => {
    expect(networkRetry(Object.assign(new Error("x"), { code }))).toStrictEqual({ delivered: "unknown" });
  });

  it.each(["ECONNRESET", "EPIPE"])("treats %s in the cause as possibly delivered", (code) => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: { code } }))).toStrictEqual({
      delivered: "unknown",
    });
  });

  it("treats a non-string code as possibly delivered", () => {
    expect(networkRetry(Object.assign(new Error("x"), { code: 111 }))).toStrictEqual({ delivered: "unknown" });
  });

  it("treats a numeric code in the cause as possibly delivered", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: 110, syscall: "connect" } });
    expect(networkRetry(error)).toStrictEqual({ delivered: "unknown" });
  });

  it("refuses on a cause code when the error's own code is not in the table", () => {
    const error = Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET", cause: { code: "ENOTFOUND" } });
    expect(networkRetry(error)).toStrictEqual({ delivered: "no" });
  });

  it("treats a pre-connect code with a post-connect syscall as possibly delivered", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", syscall: "write" } });
    expect(networkRetry(error)).toStrictEqual({ delivered: "unknown" });
  });

  it("reads only one level of cause", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { cause: { code: "ENOTFOUND" } } });
    expect(networkRetry(error)).toStrictEqual({ delivered: "unknown" });
  });

  it("treats a cause without a code as possibly delivered", () => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: { message: "x" } }))).toStrictEqual({
      delivered: "unknown",
    });
  });

  it("treats a string cause as possibly delivered", () => {
    expect(networkRetry(Object.assign(new TypeError("fetch failed"), { cause: "ECONNREFUSED" }))).toStrictEqual({
      delivered: "unknown",
    });
  });

  it.each<[string, unknown]>([
    ["string naming a refusal code", "ENOTFOUND"],
    ["null", null],
    ["undefined", undefined],
    ["number", 111],
  ])("treats a thrown %s as possibly delivered", (_label, error) => {
    expect(networkRetry(error)).toStrictEqual({ delivered: "unknown" });
  });

  it("refuses an AggregateError when every connection attempt was refused before its connection", () => {
    const attempts = [
      Object.assign(new Error("connect"), { code: "ECONNREFUSED", syscall: "connect" }),
      Object.assign(new Error("connect"), { code: "ETIMEDOUT", syscall: "connect" }),
    ];
    expect(networkRetry(new AggregateError(attempts, "fetch failed"))).toStrictEqual({ delivered: "no" });
  });

  it("refuses an AggregateError in the cause when every connection attempt was refused", () => {
    const attempts = [Object.assign(new Error("connect"), { code: "ENOTFOUND", syscall: "getaddrinfo" })];
    const error = Object.assign(new TypeError("fetch failed"), { cause: new AggregateError(attempts, "connect failed") });
    expect(networkRetry(error)).toStrictEqual({ delivered: "no" });
  });

  it("treats an AggregateError as possibly delivered when one attempt failed after its connection", () => {
    const attempts = [
      Object.assign(new Error("connect"), { code: "ECONNREFUSED", syscall: "connect" }),
      Object.assign(new Error("read"), { code: "ECONNRESET" }),
    ];
    expect(networkRetry(new AggregateError(attempts, "fetch failed"))).toStrictEqual({ delivered: "unknown" });
  });

  it("treats an AggregateError without attempts as possibly delivered", () => {
    expect(networkRetry(new AggregateError([], "fetch failed"))).toStrictEqual({ delivered: "unknown" });
  });
});
