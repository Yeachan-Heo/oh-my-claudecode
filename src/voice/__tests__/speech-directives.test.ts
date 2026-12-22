import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerVoiceCommand } from "../../cli/commands/voice.js";
import { rememberReply, speakReply } from "../reply.js";
import { speak } from "../tts.js";
import { cutSpeechText, maxSpeechLength, parseTtsDirectives } from "../speech-text.js";

vi.mock("../tts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tts.js")>();
  return { ...actual, speak: vi.fn(() => 4321) };
});

describe("parseTtsDirectives", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("removes a speed directive line and speaks only the text block", () => {
    expect(parseTtsDirectives("Hej.\n[[tts:speed=1.1]]\n[[tts:text]](śmiech) raz[[/tts:text]]")).toEqual({
      visible: "Hej.",
      speech: "(śmiech) raz",
      overrides: { speed: 1.1 },
    });
  });

  it("keeps the directives inside a code block as text", () => {
    const text = "Run:\n```\n[[tts:speed=2]]\n[[tts:text]]x[[/tts:text]]\n```\nDone.";
    expect(parseTtsDirectives(text)).toEqual({ visible: text, speech: text, overrides: {} });
  });

  it("reads voice, model and language, and skips an unknown key with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseTtsDirectives("[[tts:voice=alloy model=m1 language=pl colour=red]]\nHi")).toEqual({
      visible: "Hi",
      speech: "Hi",
      overrides: { voice: "alloy", model: "m1", language: "pl" },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("colour"));
  });

  it("ignores a speed that is not a positive number, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseTtsDirectives("[[tts:speed=fast]]\nHi").overrides).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("speed"));
  });

  it("warns that the voice engine does not use a speed or language directive", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    parseTtsDirectives("[[tts:speed=1.3 language=pl]]\nHi");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("speed"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("language"));
  });

  it("ignores a voice directive that is not a plain voice name, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseTtsDirectives("[[tts:voice=/tmp/x.onnx]]\nHi").overrides).toEqual({});
    expect(parseTtsDirectives("[[tts:voice=-model]]\nHi").overrides).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("voice"));
  });

  it("keeps a voice directive that is a plain voice name", () => {
    expect(parseTtsDirectives("[[tts:voice=en_US-lessac-medium]]\nHi").overrides).toEqual({ voice: "en_US-lessac-medium" });
  });

  it("speaks a text block that spans lines, keeping its line breaks", () => {
    expect(parseTtsDirectives("Intro\n[[tts:text]]Linia 1\nLinia 2[[/tts:text]]").speech).toBe("Linia 1\nLinia 2");
  });

  it("speaks the whole reply when there is no text block", () => {
    expect(parseTtsDirectives("Plain reply.")).toEqual({ visible: "Plain reply.", speech: "Plain reply.", overrides: {} });
  });
});

describe("cutSpeechText", () => {
  it("returns the text unchanged within the limit", () => {
    expect(cutSpeechText("Krótko.", 100)).toBe("Krótko.");
  });

  it("cuts after the last sentence end that fits", () => {
    expect(cutSpeechText("Jeden. Dwa. Trzy.", 10)).toBe("Jeden.");
  });

  it("cuts at a word boundary when no sentence ends within the limit", () => {
    expect(cutSpeechText("alfa beta gamma delta", 12)).toBe("alfa beta");
  });

  it("does not cut at a sentence end in the first half of the limit when the text goes on", () => {
    const cut = cutSpeechText(`Gotowe. ${"lista ".repeat(300)}`, 1500);
    expect(cut.startsWith("Gotowe. lista")).toBe(true);
    expect(cut.length).toBeGreaterThan(1400);
  });

  it("does not take a dot inside a number as a sentence end at the edge of the limit", () => {
    expect(cutSpeechText("Wersja 3.14 jest gotowa", 9)).toBe("Wersja");
  });
});

describe("maxSpeechLength", () => {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-speech-len-"));
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    mkdirSync(join(dir, "claude"), { recursive: true });
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeVoice(voice: unknown): void {
    writeFileSync(join(dir, "claude", ".omc-config.json"), JSON.stringify({ voice }));
    chmodSync(join(dir, "claude", ".omc-config.json"), 0o600);
  }

  it("is 1500 characters when voice.maxLength is not set", () => {
    expect(maxSpeechLength()).toBe(1500);
  });

  it("reads voice.maxLength within 100 to 4096", () => {
    writeVoice({ maxLength: 800 });
    expect(maxSpeechLength()).toBe(800);
  });

  it("falls back to 1500 with a warning for a value outside 100 to 4096", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeVoice({ maxLength: 50 });
    expect(maxSpeechLength()).toBe(1500);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("voice.maxLength"));
  });
});

describe("omc voice latest and say", () => {
  const savedHome = process.env.OMC_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omc-voice-latest-"));
    process.env.OMC_HOME = home;
    vi.mocked(speak).mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function runVoice(args: string[]): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerVoiceCommand(program);
    await program.parseAsync(["node", "omc", "voice", ...args]);
  }

  it("reads the last reply once: a second call finds it read and does not start the engine", async () => {
    rememberReply("Ostatnia odpowiedź.");
    await runVoice(["latest"]);
    await runVoice(["latest"]);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(vi.mocked(speak).mock.calls[0][0]).toContain("Ostatnia odpowiedź");
  });

  it("says nothing new when no reply has been stored", async () => {
    await runVoice(["latest"]);
    expect(speak).not.toHaveBeenCalled();
  });

  it("says the given text once, without storing it as the last reply", async () => {
    await runVoice(["say", "Cześć"]);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(vi.mocked(speak).mock.calls[0][0]).toContain("Cześć");
    expect(existsSync(join(home, "state", "voice-latest.json"))).toBe(false);
  });

  it("speaks the speech text of a directive with its voice, cut to voice.maxLength", async () => {
    await runVoice(["say", `[[tts:voice=alloy]]Cześć. ${"słowo ".repeat(400)}`]);
    const [text, options] = vi.mocked(speak).mock.calls[0];
    expect(text).not.toContain("[[tts");
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(options).toMatchObject({ voice: "alloy" });
  });

  it("leaves the stored last reply unchanged when text is said", async () => {
    rememberReply("Ostatnia odpowiedź.");
    await runVoice(["say", "Cześć"]);
    const latest = JSON.parse(readFileSync(join(home, "state", "voice-latest.json"), "utf8"));
    expect(latest.text).toBe("Ostatnia odpowiedź.");
    expect(latest.spokenHash).toBeUndefined();
  });

  it("keeps a reply stored while an earlier reply is being spoken, unread", async () => {
    const pending = speakReply("Pierwsza odpowiedź.", {});
    rememberReply("Druga odpowiedź.");
    expect(await pending).toBe(true);
    const latest = JSON.parse(readFileSync(join(home, "state", "voice-latest.json"), "utf8"));
    expect(latest.text).toBe("Druga odpowiedź.");
    expect(latest.spokenHash).toBeUndefined();
  });
});
