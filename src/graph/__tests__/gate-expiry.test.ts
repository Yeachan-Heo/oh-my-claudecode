import { describe, expect, it } from "vitest";

import { evaluateGate } from "../gates.js";

// A gh call that fails (non-zero exit): the gate is diagnosed as open, and it still expires at its deadline.
const failing = () => ({ status: 1, stdout: "", stderr: "boom" });

describe("evaluateGate with a failing gh call", () => {
  it("expires once timeout_ms has passed", () => {
    const result = evaluateGate({ gate: { type: "gh_run", run_id: "42" }, timeout_ms: 1000 }, 5000, 0, failing);
    expect(result.status).toBe("expired");
  });

  it("stays open with its diagnosis before the deadline", () => {
    const result = evaluateGate({ gate: { type: "gh_run", run_id: "42" }, timeout_ms: 10_000 }, 5000, 0, failing);
    expect(result).toEqual({ status: "open", diagnosis: "gh call failed" });
  });
});
