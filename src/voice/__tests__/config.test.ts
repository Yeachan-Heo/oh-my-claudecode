import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readVoiceConfig } from "../config.js";

describe("readVoiceConfig", () => {
  let dir: string;
  let saved: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-config-"));
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(content: unknown): void {
    writeFileSync(join(dir, ".omc-config.json"), JSON.stringify(content));
  }

  it("reads the voice section, and an absent one as empty", () => {
    writeConfig({ voice: { voiceId: "alloy" } });
    expect(readVoiceConfig()).toEqual({ voiceId: "alloy" });

    writeConfig({});
    expect(readVoiceConfig()).toEqual({});
  });

  it("refuses a voice section that is not an object, and names the section", () => {
    writeConfig({ voice: "alloy" });

    expect(() => readVoiceConfig()).toThrow(/"voice" must be a JSON object/);
  });

  it("refuses a voiceId that is not a string, and names the field", () => {
    writeConfig({ voice: { voiceId: 3 } });

    expect(() => readVoiceConfig()).toThrow(/"voice.voiceId" must be a string/);
  });
});
