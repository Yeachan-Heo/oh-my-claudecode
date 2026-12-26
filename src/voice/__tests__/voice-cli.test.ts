import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";
import { updateVoiceConfig } from "../config.js";
import { matchVoice, parseEspeakLine, parseSayLine } from "../voices.js";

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

describe("voice matching, parsers, config and wiring", () => {
  let dir: string;
  let configDir: string;
  const names = ["CLAUDE_CONFIG_DIR", "OMC_VOICE_LIST_CMD", "OMC_VOICE"];
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "voice-wiring-"));
    configDir = join(dir, "claude");
    mkdirSync(configDir, { recursive: true });
    for (const name of names) savedEnv[name] = process.env[name];
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.OMC_VOICE;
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

  it("prefers an exact id, then an exact name, and refuses an ambiguous partial match", () => {
    const voices = [
      { id: "polish-1", name: "Polish One" },
      { id: "polish-10", name: "Polish Ten" },
    ];
    expect(matchVoice(voices, "polish-1").id).toBe("polish-1");
    expect(matchVoice(voices, "polish ten").id).toBe("polish-10");
    expect(() => matchVoice(voices, "polish")).toThrow("matches 2 voices");
    expect(() => matchVoice(voices, "  ")).toThrow();
  });

  it("parses the say and espeak-ng listings, and skips the espeak header", () => {
    expect(parseSayLine("Zosia Premium       pl_PL    # Dzien dobry")).toEqual({ id: "Zosia Premium", name: "Zosia Premium" });
    expect(parseSayLine("no sample column here")).toBeNull();
    expect(parseEspeakLine("Pty Language Age/Gender VoiceName File Other")).toBeNull();
    expect(parseEspeakLine("5  pl  M  Polish  gmw/pl")).toEqual({ id: "gmw/pl", name: "Polish" });
  });

  it("takes a tab-separated id and name from a custom list, and set matches the name", async () => {
    process.env.OMC_VOICE_LIST_CMD = fakeListCommand(dir, ["pl-1\tPolish One"]);
    await runVoice(["set", "Polish One"]);
    expect(process.exitCode).toBeUndefined();
    const saved = JSON.parse(readFileSync(join(configDir, ".omc-config.json"), "utf8"));
    expect(saved.voice.voiceId).toBe("pl-1");
  });

  it("status prints the OMC_VOICE switch and the saved voice", async () => {
    await runVoice(["status"]);
    const printed = vi.mocked(console.log).mock.calls.map((call) => String(call[0])).join("\n");
    expect(printed).toContain("OMC_VOICE: off");
    expect(printed).toContain("voice: (engine default)");
  });

  it("list refuses a limit of 0 with exit 1 and the reason", async () => {
    await runVoice(["list", "0"]);
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.map((call) => String(call[0])).join("\n")).toContain("limit must be a positive whole number");
  });

  it("writes through a symbolic link to .omc-config.json and keeps the link and the file mode", () => {
    const target = join(dir, "dotfiles-config.json");
    writeFileSync(target, `${JSON.stringify({ theme: "dark" })}\n`);
    chmodSync(target, 0o644);
    symlinkSync(target, join(configDir, ".omc-config.json"));

    updateVoiceConfig(() => ({ voiceId: "polish-1" }));

    expect(lstatSync(join(configDir, ".omc-config.json")).isSymbolicLink()).toBe(true);
    const written = JSON.parse(readFileSync(target, "utf8"));
    expect(written.theme).toBe("dark");
    expect(written.voice).toEqual({ voiceId: "polish-1" });
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  it("registers the voice command in the root program", async () => {
    const previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = "1";
    try {
      vi.resetModules();
      const { buildProgram } = await import("../../cli/index.js");
      expect(buildProgram().commands.some((command) => command.name() === "voice")).toBe(true);
    } finally {
      if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
    }
  });
});
