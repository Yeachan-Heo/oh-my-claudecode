import { describe, expect, it } from "vitest";
import { cachedPresenceSensor, handoffAllows, handoffSettings, type PresenceSensor } from "../../platforms/handoff.js";
import { presenceCommandOk, type ScreenLockReading } from "../../../lib/presence.js";

const SWITCH_ENV = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };

function sensor(screen: ScreenLockReading, commandOk = false): PresenceSensor {
  return { screenLock: () => screen, presenceCommandOk: () => commandOk };
}

const unlocked: ScreenLockReading = { state: "unlocked" };
const locked: ScreenLockReading = { state: "locked" };

describe("handoff gate", () => {
  it("forwards every notification when no handoff settings are set", () => {
    expect(handoffAllows("fake-chat", sensor(unlocked), {})).toBe(true);
    expect(handoffAllows("fake-chat", sensor(locked), {})).toBe(true);
  });

  it("holds a notification while the screen is unlocked", () => {
    expect(handoffAllows("fake-chat", sensor(unlocked), SWITCH_ENV)).toBe(false);
  });

  it("sends at once while the screen is locked", () => {
    expect(handoffAllows("fake-chat", sensor(locked), SWITCH_ENV)).toBe(true);
  });

  it("sends when the screen state is unknown, instead of holding silently", () => {
    expect(handoffAllows("fake-chat", sensor({ state: "unknown" }), SWITCH_ENV)).toBe(true);
  });

  it("sends when the presence command exits 0, even while unlocked", () => {
    const env = { ...SWITCH_ENV, OMC_FAKE_CHAT_HANDOFF_PRESENCE_CMD: "true" };
    expect(handoffAllows("fake-chat", sensor(unlocked, true), env)).toBe(true);
    expect(handoffAllows("fake-chat", sensor(unlocked, false), env)).toBe(false);
  });

  it("reads the switch as a whole number and ignores anything else", () => {
    expect(handoffSettings("fake-chat", SWITCH_ENV)).toEqual({ presenceCmd: undefined });
    expect(handoffSettings("fake-chat", { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "soon" })).toBeUndefined();
  });

  it("runs the presence command through the shell and reads its status", () => {
    expect(presenceCommandOk("exit 0")).toBe(true);
    expect(presenceCommandOk("exit 3")).toBe(false);
  });
});

describe("cachedPresenceSensor", () => {
  it("answers probes inside the reuse window from one call", () => {
    let locks = 0;
    let clock = 0;
    const base: PresenceSensor = {
      screenLock: () => {
        locks += 1;
        return { state: "locked" };
      },
      presenceCommandOk: () => false,
    };
    const sensor = cachedPresenceSensor(base, () => clock);

    expect(sensor.screenLock()).toEqual({ state: "locked" });
    expect(sensor.screenLock()).toEqual({ state: "locked" });
    expect(locks).toBe(1);

    clock = 5000;
    sensor.screenLock();
    expect(locks).toBe(2);
  });
});
