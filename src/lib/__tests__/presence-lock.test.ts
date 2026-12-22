import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({ spawnSync: (...args: unknown[]) => spawnSync(...args) }));

const { readScreenLock } = await import("../presence.js");
const { handoffAllows } = await import("../../notifications/platforms/handoff.js");

// Each test starts far enough after the last one that the answer cached by the previous test has expired.
let clock = 1700000000_000;
const savedSession = process.env.XDG_SESSION_ID;
const savedGetuid = process.getuid;

function ok(stdout: string) {
  return { stdout, status: 0, error: undefined };
}

describe("screen lock probe", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 100_000;
    vi.setSystemTime(new Date(clock));
    process.env.XDG_SESSION_ID = "7";
    // The user id is fixed: process.getuid is absent on Windows, where this suite also runs.
    process.getuid = () => 1000;
    spawnSync.mockReset();
    spawnSync.mockReturnValue(ok("LockedHint=yes\nIdleSinceHint=1699999000123456\n"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedSession === undefined) delete process.env.XDG_SESSION_ID;
    else process.env.XDG_SESSION_ID = savedSession;
    process.getuid = savedGetuid;
  });

  it("asks loginctl about the session named by XDG_SESSION_ID, with a one second timeout", () => {
    expect(readScreenLock("linux").state).toBe("locked");
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("loginctl");
    expect(spawnSync.mock.calls[0][1]).toEqual(["show-session", "7", "-p", "LockedHint", "-p", "IdleSinceHint"]);
    expect(spawnSync.mock.calls[0][2]).toMatchObject({ timeout: 1000 });
  });

  it("reports the lock time from IdleSinceHint, converted from microseconds to milliseconds", () => {
    expect(readScreenLock("linux")).toEqual({ state: "locked", lockedSinceMs: 1699999000123 });
  });

  it("reports no lock time when IdleSinceHint is 0", () => {
    spawnSync.mockReturnValue(ok("LockedHint=yes\nIdleSinceHint=0\n"));
    expect(readScreenLock("linux")).toEqual({ state: "locked", lockedSinceMs: undefined });
  });

  it("reports unlocked when LockedHint is no", () => {
    spawnSync.mockReturnValue(ok("LockedHint=no\nIdleSinceHint=0\n"));
    expect(readScreenLock("linux").state).toBe("unlocked");
  });

  it("reports unknown when the LockedHint line is missing", () => {
    spawnSync.mockReturnValue(ok("IdleSinceHint=0\n"));
    expect(readScreenLock("linux").state).toBe("unknown");
  });

  it("reports unknown when loginctl cannot run or exits with an error", () => {
    spawnSync.mockReturnValue({ stdout: "", status: null, error: new Error("spawnSync loginctl ENOENT") });
    expect(readScreenLock("linux").state).toBe("unknown");
    // The first answer is cached for LOCK_CACHE_MS; move past the window so the second probe really runs.
    vi.setSystemTime(new Date(clock + 6_000));
    spawnSync.mockReturnValue({ stdout: "LockedHint=yes\n", status: 1, error: undefined });
    expect(readScreenLock("linux").state).toBe("unknown");
  });

  it("without XDG_SESSION_ID, asks for the user's display session first", () => {
    delete process.env.XDG_SESSION_ID;
    spawnSync.mockReturnValueOnce(ok("7\n")).mockReturnValueOnce(ok("LockedHint=yes\n"));
    expect(readScreenLock("linux").state).toBe("locked");
    expect(spawnSync).toHaveBeenCalledTimes(2);
    expect(spawnSync.mock.calls[0][1]).toEqual(expect.arrayContaining(["show-user", "-p", "Display", "--value"]));
    expect(spawnSync.mock.calls[1][1]).toEqual(["show-session", "7", "-p", "LockedHint", "-p", "IdleSinceHint"]);
  });

  it("reports unknown, without asking loginctl about a session, when the user has no display session", () => {
    delete process.env.XDG_SESSION_ID;
    spawnSync.mockReturnValueOnce(ok("\n"));
    expect(readScreenLock("linux").state).toBe("unknown");
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it("reads the macOS lock flag from ioreg, without a lock time", () => {
    spawnSync.mockReturnValue(ok('  "CGSSessionScreenIsLocked" = Yes\n'));
    expect(readScreenLock("darwin")).toEqual({ state: "locked", lockedSinceMs: undefined });
    expect(spawnSync.mock.calls[0][0]).toBe("ioreg");
  });

  it("reports unlocked on macOS when ioreg does not list the lock flag", () => {
    spawnSync.mockReturnValue(ok(""));
    expect(readScreenLock("darwin").state).toBe("unlocked");
  });

  it("reports unknown on other platforms, without running a probe", () => {
    expect(readScreenLock("win32").state).toBe("unknown");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("reuses one answer for the platforms of a dispatch, then probes again after the cache window", () => {
    expect(readScreenLock("linux").state).toBe("locked");
    vi.setSystemTime(new Date(clock + 4_000));
    expect(readScreenLock("linux").state).toBe("locked");
    expect(spawnSync).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(clock + 6_000));
    spawnSync.mockReturnValue(ok("LockedHint=no\nIdleSinceHint=0\n"));
    expect(readScreenLock("linux").state).toBe("unlocked");
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  // The default sensor reads the platform's own probe, so this runs only where the linux probe is the one in use.
  it.runIf(process.platform === "linux")("the handoff gate reads the lock time from loginctl through the default sensor", () => {
    const lockedAt = clock - 30_000;
    spawnSync.mockReturnValue(ok(`LockedHint=yes\nIdleSinceHint=${lockedAt * 1000}\n`));
    const env = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };
    expect(handoffAllows("fake-chat", undefined, env, undefined, clock)).toBe(false);
    vi.setSystemTime(new Date(clock + 31_000));
    expect(handoffAllows("fake-chat", undefined, env, undefined, clock + 31_000)).toBe(true);
  });
});
