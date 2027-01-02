import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMapping } from "../session-registry.js";

// The speech recognizer prints a fixed sentence, and the ffmpeg conversion only copies a marker to the WAV path.
const stt = vi.hoisted(() => ({ text: "run tests", calls: [] as string[], projects: [] as unknown[] }));
vi.mock("../../voice/stt.js", () => ({
  transcribe: vi.fn(async (wavPath: string, options?: { projectDirs?: string[] }) => {
    stt.calls.push(wavPath);
    stt.projects.push(options?.projectDirs);
    return { text: stt.text };
  }),
}));

vi.mock("../telegram-voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../telegram-voice.js")>()),
  runFfmpeg: vi.fn(async (args: string[]) => {
    const { copyFileSync } = await import("node:fs");
    copyFileSync(args[args.indexOf("-i") + 1], args[args.length - 1]);
  }),
}));

type ReplyModule = typeof import("../reply-listener.js");
type InboundModule = typeof import("../inbound-media.js");

let home: string;
let project: string;
let oldEnv: Record<string, string | undefined>;
let reply: ReplyModule;
let inbound: InboundModule;

const SAVED_KEYS = ["OMC_HOME", "HOME", "USERPROFILE"];

function mappingFor(projectPath: string | undefined): SessionMapping {
  return {
    platform: "discord-bot",
    messageId: "1",
    sessionId: "s1",
    tmuxPaneId: "%42",
    tmuxSessionName: "main",
    event: "session-idle",
    createdAt: new Date().toISOString(),
    projectPath,
  };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omc-channel-audio-"));
  project = join(home, "project");
  mkdirSync(project, { recursive: true });
  oldEnv = Object.fromEntries(SAVED_KEYS.map((key) => [key, process.env[key]]));
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  reply = await import("../reply-listener.js");
  inbound = await import("../inbound-media.js");
});

beforeEach(() => {
  stt.text = "run tests";
  stt.calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(Buffer.from("OGG-BYTES"))),
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const key of SAVED_KEYS) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
});

describe("renderInboundParts with audio", () => {
  it("transcribes an audio file and returns it as a voice part; the audio file is not kept", async () => {
    const inbox = join(home, "inbox-audio");
    const parts = await inbound.renderInboundParts(
      [
        {
          name: "voice.ogg",
          mime: "audio/ogg",
          download: async (dest) => writeFileSync(dest, "OGG-BYTES"),
        },
      ],
      {
        inboxDir: inbox,
        maxBytes: 20 * 1024 * 1024,
        maxVoiceChars: 500,
        transcribe: async (audioPath: string) => {
          expect(existsSync(audioPath)).toBe(true);
          return stt.text;
        },
      },
    );

    expect(parts).toEqual(["[voice] run tests"]);
    expect(existsSync(inbox)).toBe(false);
  });

  it("gives a voice part with no text when the recognizer hears nothing", async () => {
    stt.text = "";
    const parts = await inbound.renderInboundParts(
      [{ name: "quiet.mp3", mime: "audio/mpeg", download: async (dest) => writeFileSync(dest, "x") }],
      { inboxDir: join(home, "inbox-quiet"), maxBytes: 1024, maxVoiceChars: 500, transcribe: async () => "" },
    );

    expect(parts).toEqual([]);
  });
});

describe("Slack and Discord audio", () => {
  it("Discord: an audio attachment is transcribed and the message text is [voice] <text>", async () => {
    const text = await reply.discordMessageText(
      { discordBotToken: "x" } as never,
      mappingFor(project),
      {
        id: "900",
        content: "",
        attachments: [
          {
            id: "a1",
            filename: "voice-message.ogg",
            size: 9,
            url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
            content_type: "audio/ogg",
          },
        ],
      },
    );

    expect(text).toBe(`${reply.PARTS_SEPARATOR}[voice] run tests`);
    expect(stt.calls).toHaveLength(1);
    // The recognizer reads disableExternalLLM for the project of the session, not for the directory of the listener.
    expect(stt.projects.at(-1)).toEqual([project]);
    expect(existsSync(join(project, ".omc", "inbox", "900"))).toBe(false);
  });

  it("Slack: an audio file is transcribed with the bot token and the message text is [voice] <text>", async () => {
    const text = await reply.slackMessageText(
      {} as never,
      "xoxb-test",
      mappingFor(project),
      {
        ts: "1700000000.000100",
        text: "",
        files: [
          {
            id: "F1",
            name: "clip.mp3",
            mimetype: "audio/mpeg",
            size: 9,
            url_private_download: "https://files.slack.com/files-pri/T1-F1/clip.mp3",
          },
        ],
      },
    );

    expect(text).toBe(`${reply.PARTS_SEPARATOR}[voice] run tests`);
    const fetchMock = vi.mocked(globalThis.fetch);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe("Bearer xoxb-test");
  });

  it("keeps a text message and its voice part in one text, the text first", async () => {
    const text = await reply.slackMessageText(
      {} as never,
      "xoxb-test",
      mappingFor(project),
      {
        ts: "1700000000.000200",
        text: "listen",
        files: [{ id: "F2", name: "a.ogg", mimetype: "audio/ogg", url_private_download: "https://files.slack.com/a.ogg" }],
      },
    );

    expect(text).toBe(`listen${reply.PARTS_SEPARATOR}[voice] run tests`);
  });
});
