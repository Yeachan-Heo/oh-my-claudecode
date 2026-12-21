import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handoffAllows, handoffSettings, type PresenceSensor } from "../../platforms/handoff.js";
import { presenceCommandOk } from "../../../lib/presence.js";

const IDLE_ENV = { OMC_FAKE_CHAT_HANDOFF_IDLE_SECONDS: "60" };

function sensor(locked: boolean, commandOk = false): PresenceSensor {
  return { isScreenLocked: () => locked, presenceCommandOk: () => commandOk };
}

describe("handoff gate", () => {
  let dir: string;
  let stateFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-handoff-"));
    stateFile = join(dir, "handoff.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("forwards every notification when no handoff settings are set", () => {
    expect(handoffAllows("fake-chat", sensor(false), {}, stateFile, 0)).toBe(true);
    expect(handoffAllows("fake-chat", sensor(true), {}, stateFile, 0)).toBe(true);
  });

  it("holds a notification while the screen is unlocked", () => {
    expect(handoffAllows("fake-chat", sensor(false), IDLE_ENV, stateFile, 0)).toBe(false);
  });

  it("holds a notification while the screen has been locked for less than idleSeconds", () => {
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 0)).toBe(false);
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 30_000)).toBe(false);
  });

  it("sends once the screen has been locked for longer than idleSeconds", () => {
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 0)).toBe(false);
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 61_000)).toBe(true);
  });

  it("starts the lock time again after an unlock", () => {
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 0)).toBe(false);
    expect(handoffAllows("fake-chat", sensor(false), IDLE_ENV, stateFile, 10_000)).toBe(false);
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 20_000)).toBe(false);
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 50_000)).toBe(false);
    // Locked since 20 s: 50 s is under the 60 s limit. Without the reset the lock would count from 0 and pass here.
    expect(handoffAllows("fake-chat", sensor(true), IDLE_ENV, stateFile, 70_000)).toBe(false);
  });

  it("sends when the presence command exits 0, even while unlocked", () => {
    const env = { ...IDLE_ENV, OMC_FAKE_CHAT_HANDOFF_PRESENCE_CMD: "true" };
    expect(handoffAllows("fake-chat", sensor(false, true), env, stateFile, 0)).toBe(true);
    expect(handoffAllows("fake-chat", sensor(false, false), env, stateFile, 0)).toBe(false);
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
