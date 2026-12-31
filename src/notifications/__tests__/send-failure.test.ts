import { describe, it, expect } from "vitest";
import { httpRetry, networkRetry, slackRetry } from "../send-failure.js";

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
