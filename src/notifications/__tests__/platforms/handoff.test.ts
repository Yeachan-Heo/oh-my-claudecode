import { describe, expect, it } from "vitest";
import { handoffAllows, handoffSettings, type PresenceSensor } from "../../platforms/handoff.js";
import { presenceCommandOk, type ScreenLockReading } from "../../../lib/presence.js";

const IDLE_ENV = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };
const NOW = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

function sensor(screen: ScreenLockReading, commandOk = false): PresenceSensor {
  return { screenLock: () => screen, presenceCommandOk: () => commandOk };
}

const unlocked: ScreenLockReading = { state: "unlocked" };

function locked(lockedSinceMs?: number): ScreenLockReading {
  return { state: "locked", lockedSinceMs };
}

describe("handoff gate", () => {
  it("forwards every notification when no handoff settings are set", () => {
    expect(handoffAllows("fake-chat", sensor(unlocked), {}, undefined, NOW)).toBe(true);
    expect(handoffAllows("fake-chat", sensor(locked(NOW)), {}, undefined, NOW)).toBe(true);
  });

  it("holds a notification while the screen is unlocked", () => {
    expect(handoffAllows("fake-chat", sensor(unlocked), IDLE_ENV, undefined, NOW)).toBe(false);
  });

  it("holds a notification while the screen has been locked for less than idleSeconds", () => {
    expect(handoffAllows("fake-chat", sensor(locked(NOW)), IDLE_ENV, undefined, NOW + 59_999)).toBe(false);
  });

  it("sends once the lock has lasted idleSeconds, counted from the lock time the system reports", () => {
    expect(handoffAllows("fake-chat", sensor(locked(NOW)), IDLE_ENV, undefined, NOW + 60_000)).toBe(true);
  });

  it("sends the only notification of a lock that began long before it, instead of waiting for a second one", () => {
    // Locked 30 minutes ago and nothing sent since: the first and only notification of this lock must go out.
    expect(handoffAllows("fake-chat", sensor(locked(NOW - 1_800_000)), IDLE_ENV, undefined, NOW)).toBe(true);
  });

  it("sends at once while locked when idleSeconds is 0", () => {
    const env = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "0" };
    expect(handoffAllows("fake-chat", sensor(locked(NOW)), env, undefined, NOW)).toBe(true);
  });

  it("counts from the lock that is current, not from an earlier lock with an unnotified unlock", () => {
    // Locked at 10:00, unlocked without a notification, locked again at 14:00: five seconds into the new lock must hold.
    const relockedAt = NOW + 4 * HOUR_MS;
    expect(handoffAllows("fake-chat", sensor(locked(relockedAt)), IDLE_ENV, undefined, relockedAt + 5_000)).toBe(false);
  });

  it("sends when the system does not report when the lock began", () => {
    expect(handoffAllows("fake-chat", sensor(locked()), IDLE_ENV, undefined, NOW)).toBe(true);
  });

  it("sends when the screen state is unknown, instead of holding silently", () => {
    expect(handoffAllows("fake-chat", sensor({ state: "unknown" }), IDLE_ENV, undefined, NOW)).toBe(true);
  });

  it("sends when the presence command exits 0, even while unlocked", () => {
    const env = { ...IDLE_ENV, OMC_FAKE_CHAT_HANDOFF_PRESENCE_CMD: "true" };
    expect(handoffAllows("fake-chat", sensor(unlocked, true), env, undefined, NOW)).toBe(true);
    expect(handoffAllows("fake-chat", sensor(unlocked, false), env, undefined, NOW)).toBe(false);
  });

  it("reads idleSeconds as a whole number and ignores anything else", () => {
    expect(handoffSettings("fake-chat", IDLE_ENV)).toEqual({ idleSeconds: 60, presenceCmd: undefined });
    expect(handoffSettings("fake-chat", { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "soon" })).toBeUndefined();
  });

  it("runs the presence command through the shell and reads its status", () => {
    expect(presenceCommandOk("exit 0")).toBe(true);
    expect(presenceCommandOk("exit 3")).toBe(false);
  });
});
