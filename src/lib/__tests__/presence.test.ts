import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({ spawnSync: (...args: unknown[]) => spawnSync(...args) }));

const { isScreenLocked } = await import("../presence.js");

// Each test starts far enough after the last one that the answer cached by the previous test has expired.
let clock = 1700000000_000;

describe("screen lock probe", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 100_000;
    vi.setSystemTime(new Date(clock));
    spawnSync.mockReset();
    spawnSync.mockReturnValue({ stdout: "LockedHint=yes\n", error: undefined });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs loginctl with a one second timeout, so a hung probe does not hold a hook for long", () => {
    expect(isScreenLocked("linux")).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("loginctl");
    expect(spawnSync.mock.calls[0][2]).toMatchObject({ timeout: 1000 });
  });

  it("reuses one answer for the platforms of a dispatch, then probes again after the cache window", () => {
    expect(isScreenLocked("linux")).toBe(true);
    vi.setSystemTime(new Date(clock + 4_000));
    expect(isScreenLocked("linux")).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(clock + 6_000));
    spawnSync.mockReturnValue({ stdout: "LockedHint=no\n", error: undefined });
    expect(isScreenLocked("linux")).toBe(false);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });
});
