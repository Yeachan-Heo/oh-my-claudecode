import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

// Partial mock: process-utils.ts calls promisify(execFile) at import time, so the other exports must stay.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

const { readScreenLock } = await import("../presence.js");
const { handoffAllows } = await import("../../notifications/platforms/handoff.js");

// Each test starts far enough after the last one that the answer cached by the previous test has expired.
let clock = 1700000000_000;
const savedSession = process.env.XDG_SESSION_ID;
const savedGetuid = process.getuid;

function ok(stdout: string) {
  return { stdout, status: 0, error: undefined };
}

/**
 * Answers loginctl: `display` to the user's display-session query; `type` and `lock` to the session query, which asks for
 * Type and LockedHint of the session.
 */
function loginctl(lock: string, display = "7\n", type = "Type=x11\n") {
  spawnSync.mockImplementation((_file: string, args: string[]) =>
    ok(args[0] === "show-user" ? display : type + lock),
  );
}

describe("screen lock probe", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 100_000;
    vi.setSystemTime(new Date(clock));
    delete process.env.XDG_SESSION_ID;
    // The user id is fixed: process.getuid is absent on Windows, where this suite also runs.
    process.getuid = () => 1000;
    spawnSync.mockReset();
    loginctl("LockedHint=yes\n");
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedSession === undefined) delete process.env.XDG_SESSION_ID;
    else process.env.XDG_SESSION_ID = savedSession;
    process.getuid = savedGetuid;
  });

  it("asks loginctl for the display session, then LockedHint and Type of that session, 1 s timeout", () => {
    expect(readScreenLock("linux").state).toBe("locked");
    expect(spawnSync).toHaveBeenCalledTimes(2);
    expect(spawnSync.mock.calls[0][0]).toBe("loginctl");
    expect(spawnSync.mock.calls[0][1]).toEqual(["show-user", "1000", "-p", "Display", "--value"]);
    expect(spawnSync.mock.calls[1][1]).toEqual(["show-session", "7", "-p", "LockedHint", "-p", "Type"]);
    expect(spawnSync.mock.calls[1][2]).toMatchObject({ timeout: 1000 });
  });

  it("prefers the display session to XDG_SESSION_ID, so an SSH login is not asked about", () => {
    process.env.XDG_SESSION_ID = "c3";
    expect(readScreenLock("linux").state).toBe("locked");
    expect(spawnSync.mock.calls[1][1]).toEqual(["show-session", "7", "-p", "LockedHint", "-p", "Type"]);
  });

  it("falls back to XDG_SESSION_ID when the user has no display session", () => {
    process.env.XDG_SESSION_ID = "c3";
    loginctl("LockedHint=no\n", "\n");
    expect(readScreenLock("linux").state).toBe("unlocked");
    expect(spawnSync.mock.calls[1][1]).toEqual(["show-session", "c3", "-p", "LockedHint", "-p", "Type"]);
  });

  it("reports unknown without asking about a session when there is no display session and no XDG_SESSION_ID", () => {
    loginctl("LockedHint=yes\n", "\n");
    expect(readScreenLock("linux").state).toBe("unknown");
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it("reports locked from LockedHint alone: IdleSinceHint is the last idle change, not the lock start", () => {
    loginctl("LockedHint=yes\nIdleSinceHint=1699999000123456\n");
    expect(readScreenLock("linux")).toStrictEqual({ state: "locked" });
  });

  it("reports unlocked when LockedHint is no", () => {
    loginctl("LockedHint=no\n");
    expect(readScreenLock("linux").state).toBe("unlocked");
  });

  it("reports unknown when the LockedHint line is missing", () => {
    loginctl("");
    expect(readScreenLock("linux").state).toBe("unknown");
  });

  it("reports unknown when loginctl cannot run or exits with an error", () => {
    process.env.XDG_SESSION_ID = "7";
    spawnSync.mockReturnValue({ stdout: "", status: null, error: new Error("spawnSync loginctl ENOENT") });
    expect(readScreenLock("linux").state).toBe("unknown");
    // The first answer is cached for LOCK_CACHE_MS; move past the window so the second probe really runs.
    vi.setSystemTime(new Date(clock + 6_000));
    spawnSync.mockReturnValue({ stdout: "LockedHint=yes\n", status: 1, error: undefined });
    expect(readScreenLock("linux").state).toBe("unknown");
    expect(spawnSync).toHaveBeenCalledTimes(4);
  });

  it("reads the macOS lock flag from ioreg, without a lock time", () => {
    spawnSync.mockReturnValue(ok('  "CGSSessionScreenIsLocked" = Yes\n'));
    expect(readScreenLock("darwin")).toEqual({ state: "locked" });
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
    expect(spawnSync).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date(clock + 6_000));
    loginctl("LockedHint=no\n");
    expect(readScreenLock("linux").state).toBe("unlocked");
    expect(spawnSync).toHaveBeenCalledTimes(4);
  });

  // The default sensor reads the platform's own probe, so this runs only where the linux probe is the one in use.
  it.runIf(process.platform === "linux")("handoff gate sends at once while locked, whatever IdleSinceHint says", () => {
    loginctl(`LockedHint=yes\nIdleSinceHint=${(clock - 30_000) * 1000}\n`);
    const env = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };
    expect(handoffAllows("fake-chat", undefined, env)).toBe(true);
  });

  it("sends on Linux with no graphical session, where the screen state is unknown and not unlocked", () => {
    // Over SSH or on a tty there is no display session and no XDG_SESSION_ID, so loginctl is asked for no session.
    loginctl("LockedHint=no\n", "\n");
    const sensor = { screenLock: () => readScreenLock("linux"), presenceCommandOk: () => false };
    const env = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };
    expect(handoffAllows("fake-chat", sensor, env)).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(1);

    // The same LockedHint=no on a desktop session is unlocked, so the gate holds. The cached unknown answer expires first.
    loginctl("LockedHint=no\n");
    vi.setSystemTime(new Date(clock + 6_000));
    expect(handoffAllows("fake-chat", sensor, env)).toBe(false);
  });
});
