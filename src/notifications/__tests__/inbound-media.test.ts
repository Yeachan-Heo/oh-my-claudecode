import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INBOUND_MAX_FILES,
  discordInboundFiles,
  mediaLimitBytes,
  renderInboundParts,
  safeFileName,
  slackInboundFiles,
  type InboundFile,
} from "../inbound-media.js";

const MB = 1024 * 1024;

let dir: string;
let inbox: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-inbound-media-"));
  inbox = join(dir, "inbox");
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const options = (maxBytes: number = 20 * MB) => ({
  inboxDir: inbox,
  maxBytes,
  maxVoiceChars: 500,
  transcribe: async () => "",
});

describe("mediaLimitBytes", () => {
  it("defaults to 20 MB and takes mediaMaxMb in megabytes", () => {
    expect(mediaLimitBytes(undefined)).toBe(20 * MB);
    expect(mediaLimitBytes(5)).toBe(5 * MB);
  });
});

describe("renderInboundParts", () => {
  it("saves each file in the inbox with owner-only mode and returns one attachment part per file, in order", async () => {
    const files: InboundFile[] = [
      { name: "a.jpg", download: async (dest) => writeFileSync(dest, "AAA") },
      { name: "b.jpg", download: async (dest) => writeFileSync(dest, "BBB") },
    ];

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual([`[attachment: ${join(inbox, "a.jpg")}]`, `[attachment: ${join(inbox, "b.jpg")}]`]);
    expect(readFileSync(join(inbox, "a.jpg"), "utf-8")).toBe("AAA");
    expect(statSync(join(inbox, "b.jpg")).mode & 0o777).toBe(0o600);
  });

  it("skips a file larger than the limit with a too-large note and downloads nothing for it", async () => {
    const download = vi.fn(async (dest: string) => writeFileSync(dest, "X"));

    const parts = await renderInboundParts([{ name: "big.bin", size: 21 * MB, download }], options());

    expect(parts).toEqual(["[attachment: too-large]"]);
    expect(download).not.toHaveBeenCalled();
  });

  it("checks the size the platform reports and the size the download delivers", async () => {
    const parts = await renderInboundParts(
      [
        {
          name: "grows.bin",
          download: async (dest, maxBytes) => {
            writeFileSync(dest, "x");
            if (maxBytes < 2) throw new Error("file is larger than the limit");
          },
        },
      ],
      options(1),
    );

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(existsSync(join(inbox, "grows.bin"))).toBe(false);
  });

  it("keeps only the base name of a platform file name inside the inbox", async () => {
    const parts = await renderInboundParts(
      [{ name: "../../outside/evil.sh", download: async (dest) => writeFileSync(dest, "x") }],
      options(),
    );

    expect(parts).toEqual([`[attachment: ${join(inbox, "evil.sh")}]`]);
    expect(readdirSync(inbox)).toEqual(["evil.sh"]);
  });

  it("answers unavailable when the download fails and leaves no partial file", async () => {
    const parts = await renderInboundParts(
      [
        {
          name: "broken.png",
          download: async (dest) => {
            writeFileSync(dest, "partial");
            throw new Error("HTTP 404");
          },
        },
      ],
      options(),
    );

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(existsSync(join(inbox, "broken.png"))).toBe(false);
  });

  it("keeps INBOUND_MAX_FILES files and says how many it skipped", async () => {
    const files: InboundFile[] = Array.from({ length: INBOUND_MAX_FILES + 2 }, (_, index) => ({
      name: `f${index}.txt`,
      download: async (dest: string) => writeFileSync(dest, "x"),
    }));

    const parts = await renderInboundParts(files, options());

    expect(parts).toHaveLength(INBOUND_MAX_FILES + 1);
    expect(parts[parts.length - 1]).toBe("[attachment: skipped 2]");
  });

  it("cuts a voice transcript to maxVoiceChars", async () => {
    const parts = await renderInboundParts(
      [{ name: "long.ogg", mime: "audio/ogg", download: async (dest) => writeFileSync(dest, "x") }],
      { ...options(), transcribe: async () => "w".repeat(2000) },
    );

    expect(parts).toEqual([`[voice] ${"w".repeat(500)}`]);
  });
});

describe("discordInboundFiles", () => {
  it("maps Discord attachments to files that download from their CDN url", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(Buffer.from("PNG-BYTES")));
    vi.stubGlobal("fetch", fetchMock);
    const [file] = discordInboundFiles([
      { id: "1", filename: "shot.png", size: 9, url: "https://cdn.discordapp.com/attachments/1/2/shot.png", content_type: "image/png" },
    ]);

    expect(file.name).toBe("shot.png");
    expect(file.mime).toBe("image/png");
    expect(file.size).toBe(9);
    await file.download(join(inbox, "shot.png"), 20 * MB);

    expect(fetchMock.mock.calls[0][0]).toBe("https://cdn.discordapp.com/attachments/1/2/shot.png");
    expect(readFileSync(join(inbox, "shot.png"), "utf-8")).toBe("PNG-BYTES");
  });

  it("refuses a download whose body is larger than the limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.alloc(64))));
    const [file] = discordInboundFiles([{ id: "1", filename: "a.bin", size: 64, url: "https://cdn.discordapp.com/a.bin" }]);

    await expect(file.download(join(inbox, "a.bin"), 16)).rejects.toThrow("larger than the limit");
    expect(existsSync(join(inbox, "a.bin"))).toBe(false);
  });
});

describe("safeFileName", () => {
  it("keeps the extension when a long name is clipped to 120 characters", () => {
    const name = safeFileName(`${"a".repeat(200)}.pdf`);
    expect(name.length).toBe(120);
    expect(name.endsWith(".pdf")).toBe(true);
  });

  it("cuts a long extension, so the name never runs past 120 characters", () => {
    const name = safeFileName(`a.${"e".repeat(200)}`);
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name.startsWith("a.")).toBe(true);
  });

  it("prefixes Windows device names, with or without an extension", () => {
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("nul.txt")).toBe("_nul.txt");
    expect(safeFileName("COM1.log")).toBe("_COM1.log");
    expect(safeFileName("CONSOLE.txt")).toBe("CONSOLE.txt");
  });
});

describe("slackInboundFiles", () => {
  it("stops reading a body that runs past maxBytes when the size is not declared", async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(endless)));
    const mapped = slackInboundFiles(
      [{ id: "F9", name: "big.bin", url_private_download: "https://files.slack.com/big.bin" }],
      "xoxb-test",
    );

    await expect(mapped[0].download("/unused/big.bin", 2 * MB)).rejects.toThrow("larger than the limit");
    expect(pulls).toBeLessThan(10);
  });

  it("sends the bot token only to Slack file hosts; a URL off Slack makes no request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://evil.example/x.txt" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const mapped = slackInboundFiles(
      [
        { id: "F1", name: "external.txt", url_private_download: "https://example.com/external.txt" },
        { id: "F2", name: "moved.txt", url_private_download: "https://files.slack.com/moved.txt" },
      ],
      "xoxb-test",
    );

    await expect(mapped[0].download("/unused/external.txt", 20 * MB)).rejects.toThrow("not a Slack file URL");
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(mapped[1].download("/unused/moved.txt", 20 * MB)).rejects.toThrow("HTTP 404");
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer xoxb-test" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://evil.example/x.txt");
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({});
  });

  it("downloads Slack files with the bot token and maps every one of them", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(Buffer.from("SLACK")));
    vi.stubGlobal("fetch", fetchMock);
    const files = Array.from({ length: 10 }, (_, index) => ({
      id: `F${index}`,
      name: `n${index}.txt`,
      mimetype: "text/plain",
      size: 5,
      url_private_download: `https://files.slack.com/files-pri/T1-F${index}/n${index}.txt`,
    }));

    const mapped = slackInboundFiles(files, "xoxb-test");

    expect(mapped).toHaveLength(10);
    await mapped[0].download(join(inbox, "n0.txt"), 20 * MB);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe("Bearer xoxb-test");
    expect(readFileSync(join(inbox, "n0.txt"), "utf-8")).toBe("SLACK");
  });
});
