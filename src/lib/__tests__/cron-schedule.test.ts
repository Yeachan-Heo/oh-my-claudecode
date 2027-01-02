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

  it("names the five-year limit for a date that never comes", () => {
    expect(() => nextFire(parseCron("0 0 31 2 *"), new Date(2026, 11, 19))).toThrow("five years");
  });

  it("does not step back in the hour a clock goes back", () => {
    const saved = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      // On 2026-10-25 03:00 CEST becomes 02:00 CET, so 02:30 happens twice. This is the second 02:30 (01:30 UTC).
      const after = new Date(Date.UTC(2026, 9, 25, 1, 30));
      const next = nextFire(parseCron("*/10 * * * *"), after);
      expect(next.getTime()).toBe(Date.UTC(2026, 9, 25, 1, 40));
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it("runs a fixed time once in the hour a clock goes back, and a repeating schedule in both", () => {
    const saved = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      // On 2026-10-25 03:00 CEST becomes 02:00 CET, so 02:30 happens at 00:30 UTC and again at 01:30 UTC.
      const daily = parseCron("30 2 * * *");
      const first = nextFire(daily, new Date(Date.UTC(2026, 9, 25, 0, 0)));
      expect(first.getTime()).toBe(Date.UTC(2026, 9, 25, 0, 30));
      expect(nextFire(daily, first).getTime()).toBe(Date.UTC(2026, 9, 26, 1, 30));

      const repeating = parseCron("*/30 2 * * *");
      expect(nextFire(repeating, first).getTime()).toBe(Date.UTC(2026, 9, 25, 1, 0));
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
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
