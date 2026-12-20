import { describe, expect, it } from "vitest";

import { evaluateGate } from "../gates.js";

describe("timer gate whose wait is longer than its timeout", () => {
  // The wait can never end before the deadline, so the gate expires at the deadline and is never satisfied after it.
  it("expires once its deadline has passed, even after its wait", () => {
    const result = evaluateGate({ gate: { type: "timer", wait_ms: 864_000_000 }, timeout_ms: 604_800_000 }, 900_000_000, 0);
    expect(result.status).toBe("expired");
  });

  it("is open before its deadline", () => {
    const result = evaluateGate({ gate: { type: "timer", wait_ms: 864_000_000 }, timeout_ms: 604_800_000 }, 600_000_000, 0);
    expect(result.status).toBe("open");
  });
});

describe("timer gate whose wait fits its timeout", () => {
  it("is satisfied once its wait has passed", () => {
    const result = evaluateGate({ gate: { type: "timer", wait_ms: 1_000 }, timeout_ms: 5_000 }, 2_000, 0);
    expect(result.status).toBe("satisfied");
  });
});
