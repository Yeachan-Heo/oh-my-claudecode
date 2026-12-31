import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

// Partial mock: process-utils.ts calls promisify(execFile) at import time, so the other exports must stay.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

const { readScreenLock } = await import("../presence.js");

// The screen lock answer is cached for a few seconds, so each probe moves the clock past that window.
let clock = 1700000000_000;

/** Answers loginctl: the display-session query gets no answer, so the session comes from XDG_SESSION_ID. */
function probe(sessionLines: string): string {
  clock += 10_000;
  vi.setSystemTime(new Date(clock));
  spawnSync.mockImplementation((_file: string, args: string[]) => ({
    stdout: args[0] === "show-user" ? "" : sessionLines,
    status: 0,
    error: undefined,
  }));
  return readScreenLock("linux").state;
}

describe("screen lock probe by session type", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("XDG_SESSION_ID", "7");
    spawnSync.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("reports unknown for an SSH session with LockedHint=no, and unlocked only for a graphical session", () => {
    // An SSH login has a session with no screen behind it: loginctl gives Type=tty and LockedHint=no.
    expect(probe("Type=tty\nLockedHint=no\n")).toBe("unknown");
    expect(spawnSync).toHaveBeenCalledWith(
      "loginctl",
      ["show-session", "7", "-p", "LockedHint", "-p", "Type"],
      expect.objectContaining({ timeout: 1000 }),
    );

    expect(probe("Type=x11\nLockedHint=no\n")).toBe("unlocked");
    expect(probe("Type=wayland\nLockedHint=yes\n")).toBe("locked");
  });
});
