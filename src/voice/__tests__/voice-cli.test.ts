import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";

function fakeListCommand(dir: string, lines: string[]): string {
  const path = join(dir, "fake-voices");
  const body = lines.map((line) => `echo '${line}'`).join("\n");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function runVoice(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerVoiceCommand(program);
  await program.parseAsync(["node", "omc", "voice", ...args]);
}

describe("omc voice", () => {
  let dir: string;
  let configDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const names = ["CLAUDE_CONFIG_DIR", "OMC_VOICE_LIST_CMD"];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-voice-cli-"));
    configDir = join(dir, "claude");
    for (const name of names) savedEnv[name] = process.env[name];
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const name of names) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function printedLines(): string[] {
    return vi
      .mocked(console.log)
      .mock.calls.flatMap((call) => String(call[0]).split("\n"))
      .filter((line) => line.length > 0);
  }

  it("lists 50 voices at most when asked for 100", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `voice-${i + 1}`);
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, lines);

    await runVoice(["list", "100"]);

    expect(printedLines()).toHaveLength(50);
    expect(process.exitCode).toBeUndefined();
  });

  it("lists 12 voices by default", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `voice-${i + 1}`);
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, lines);

    await runVoice(["list"]);

    expect(printedLines()).toHaveLength(12);
  });

  it("exits with code 1 when no voice matches", async () => {
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, ["polish-1"]);

    await runVoice(["set", "zzz"]);

    expect(process.exitCode).toBe(1);
    expect(readConfig()).toBeNull();
  });

  it("saves the voice id of a unique partial match to voice.voiceId", async () => {
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, ["polish-1", "english-2"]);

    await runVoice(["set", "pol"]);

    expect(process.exitCode).toBeUndefined();
    expect(readConfig()?.voice).toEqual({ voiceId: "polish-1" });
  });

  it("refuses an ambiguous partial match and writes nothing", async () => {
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, ["polish-1", "polish-2"]);

    await runVoice(["set", "pol"]);

    expect(process.exitCode).toBe(1);
    expect(readConfig()).toBeNull();
  });

  it("keeps other config keys when saving the voice", async () => {
    writeConfig({ notifications: { enabled: true } });
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, ["polish-1"]);

    await runVoice(["set", "polish-1"]);

    expect(readConfig()).toEqual({ notifications: { enabled: true }, voice: { voiceId: "polish-1" } });
  });

  function readConfig(): Record<string, any> | null {
    const path = join(configDir, ".omc-config.json");
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  }

  function writeConfig(value: Record<string, unknown>): void {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(value));
  }
});
