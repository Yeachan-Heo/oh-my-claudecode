import { describe, expect, it } from "vitest";
import { nextFire, nextFireUntil, parseCron } from "../cron-schedule.js";

describe("cron expressions", () => {
  it("accepts five fields with steps, ranges and lists, and rejects the rest", () => {
    expect(() => parseCron("*/15 9-17 * * 1-5")).not.toThrow();
    expect(() => parseCron("0,30 8 1 * 0")).not.toThrow();
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* * *")).toThrow();
    expect(() => parseCron("* * * * 8")).toThrow();
  });

  it("finds the next minute that matches, in local time", () => {
    const nine = nextFire(parseCron("0 9 * * *"), new Date(2026, 11, 19, 8, 0));
    expect(nine.getTime()).toBe(new Date(2026, 11, 19, 9, 0).getTime());

    const tomorrow = nextFire(parseCron("0 9 * * *"), new Date(2026, 11, 19, 9, 0));
    expect(tomorrow.getTime()).toBe(new Date(2026, 11, 20, 9, 0).getTime());

    const quarter = nextFire(parseCron("*/15 * * * *"), new Date(2026, 11, 19, 10, 7));
    expect(quarter.getTime()).toBe(new Date(2026, 11, 19, 10, 15).getTime());
  });

  it("finds the next run after a run that is one second past its minute", () => {
    const next = nextFire(parseCron("0 3 * * *"), new Date(2026, 11, 29, 3, 0, 1));
    expect(next.getTime()).toBe(new Date(2026, 11, 30, 3, 0).getTime());
  });
});

describe("nextFireUntil", () => {
  it("returns null when the next run is after the bound", () => {
    const next = nextFireUntil(parseCron("0 3 * * *"), new Date(2026, 11, 29, 3, 0, 1), new Date(2026, 11, 30, 2, 59));
    expect(next).toBeNull();
  });

  // Inclusive bound: a run at exactly `until` is returned.
  it("returns the run when it is exactly at the bound", () => {
    const next = nextFireUntil(parseCron("0 3 * * *"), new Date(2026, 11, 29, 3, 0, 1), new Date(2026, 11, 30, 3, 0));
    expect(next?.getTime()).toBe(new Date(2026, 11, 30, 3, 0).getTime());
  });
});
