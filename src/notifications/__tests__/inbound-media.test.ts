import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentRefusedError,
  AttachmentTooLargeError,
  INBOUND_MAX_FILES,
  attachmentPlaceholder,
  discordInboundFiles,
  mediaLimitBytes,
  renderInboundParts,
  safeFileName,
  slackInboundFiles,
  type InboundFile,
} from "../inbound-media.js";

const MB = 1024 * 1024;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXECUTABLE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

let dir: string;
let inbox: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-inbound-media-")));
  inbox = join(dir, "inbox");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const options = (maxBytes: number = 20 * MB) => ({
  inboxDir: inbox,
  maxBytes,
  maxVoiceChars: 500,
  transcribe: async () => "",
});

/** A file whose download writes `bytes`. */
const fileOf = (name: string, bytes: Buffer, extra: Partial<InboundFile> = {}): InboundFile => ({
  name,
  download: async (dest) => writeFileSync(dest, bytes),
  ...extra,
});

describe("mediaLimitBytes", () => {
  it("defaults to 20 MB and takes mediaMaxMb in megabytes", () => {
    expect(mediaLimitBytes(undefined)).toBe(20 * MB);
    expect(mediaLimitBytes(5)).toBe(5 * MB);
  });
});

describe("attachmentPlaceholder", () => {
  it("replaces an empty text of a message with files by the attachment count", () => {
    expect(attachmentPlaceholder("", 2)).toBe("[user sent 2 attachment(s)]");
  });

  it("keeps a text, and keeps an empty text of a message without files", () => {
    expect(attachmentPlaceholder("look", 2)).toBe("look");
    expect(attachmentPlaceholder("", 0)).toBe("");
  });
});

describe("renderInboundParts", () => {
  it("saves each file with owner-only mode and returns one attachment part per file, in order", async () => {
    const parts = await renderInboundParts([fileOf("a.jpg", JPEG), fileOf("b.png", PNG)], options());

    expect(parts).toEqual([`[attachment: ${join(inbox, "a.jpg")}]`, `[attachment: ${join(inbox, "b.png")}]`]);
    expect(readFileSync(join(inbox, "a.jpg"))).toEqual(JPEG);
    expect(statSync(join(inbox, "b.png")).mode & 0o777).toBe(0o600);
  });

  it("skips an image over 8 MiB with the image limit in the note and downloads nothing for it", async () => {
    const download = vi.fn(async () => {});

    const parts = await renderInboundParts([{ name: "big.jpg", mime: "image/jpeg", size: 9 * MB, download }], options());

    expect(parts).toEqual(["[attachment: skipped: too large (limit 8388608)]"]);
    expect(download).not.toHaveBeenCalled();
  });

  it("skips a non-image file over the configured limit and names that limit", async () => {
    const download = vi.fn(async () => {});

    const parts = await renderInboundParts([{ name: "big.zip", size: 21 * MB, download }], options());

    expect(parts).toEqual(["[attachment: skipped: too large (limit 20971520)]"]);
    expect(download).not.toHaveBeenCalled();
  });

  it("refuses bytes whose type is not recognized and leaves no file", async () => {
    const parts = await renderInboundParts([fileOf("a.jpg", EXECUTABLE)], options());

    expect(parts).toEqual(["[attachment: type not recognized]"]);
    expect(existsSync(join(inbox, "a.jpg"))).toBe(false);
  });

  it("keeps only the base name of a platform file name inside the inbox", async () => {
    const parts = await renderInboundParts([fileOf("../../outside/evil.jpg", JPEG)], options());

    expect(parts).toEqual([`[attachment: ${join(inbox, "evil.jpg")}]`]);
    expect(readdirSync(inbox)).toEqual(["evil.jpg"]);
  });

  it("answers unavailable when the download fails and leaves no file", async () => {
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

  it("takes at most 5 files of a message", async () => {
    const files = Array.from({ length: 6 }, (_, index) => fileOf(`f${index}.jpg`, JPEG));

    const parts = await renderInboundParts(files, options());

    expect(INBOUND_MAX_FILES).toBe(5);
    expect(parts).toHaveLength(6);
    expect(parts[5]).toBe("[attachment: skipped 1]");
    expect(readdirSync(inbox)).toHaveLength(5);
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
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JPEG));
    vi.stubGlobal("fetch", fetchMock);
    const [file] = discordInboundFiles([
      { id: "1", filename: "shot.jpg", size: 6, url: "https://cdn.discordapp.com/attachments/1/2/shot.jpg", content_type: "image/jpeg" },
    ]);

    expect(file.name).toBe("shot.jpg");
    expect(file.mime).toBe("image/jpeg");
    expect(file.size).toBe(6);
    const parts = await renderInboundParts([file], options());

    expect(fetchMock.mock.calls[0][0]).toBe("https://cdn.discordapp.com/attachments/1/2/shot.jpg");
    expect(parts).toEqual([`[attachment: ${join(inbox, "shot.jpg")}]`]);
    expect(readFileSync(join(inbox, "shot.jpg"))).toEqual(JPEG);
  });

  it("refuses a URL outside the allowed hosts before any request", async () => {
    const fetchMock = vi.fn(async () => new Response(JPEG));
    vi.stubGlobal("fetch", fetchMock);
    const files = discordInboundFiles([{ id: "1", filename: "a.jpg", url: "https://evil.example/a.jpg" }]);

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(inbox, "a.jpg"))).toBe(false);
  });

  it("refuses a plain http URL even on an allowed host", async () => {
    const fetchMock = vi.fn(async () => new Response(JPEG));
    vi.stubGlobal("fetch", fetchMock);
    const files = discordInboundFiles([{ id: "1", filename: "a.jpg", url: "http://cdn.discordapp.com/a.jpg" }]);

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops a stream that grows past the image limit, keeps no file and names the limit", async () => {
    const chunk = new Uint8Array(MB);
    chunk.set(JPEG.subarray(0, 3), 0);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 12) controller.close();
        else controller.enqueue(chunk);
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-length": String(1 * MB) } })),
    );
    const files = discordInboundFiles([{ id: "1", filename: "grows.jpg", size: 1 * MB, url: "https://cdn.discordapp.com/grows.jpg" }]);

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual(["[attachment: skipped: too large (limit 8388608)]"]);
    expect(existsSync(join(inbox, "grows.jpg"))).toBe(false);
    expect(pulls).toBeLessThan(12);
  });

  it("refuses a declared length over the limit without reading the body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.alloc(8), { headers: { "content-length": "64" } })));
    const files = discordInboundFiles([{ id: "1", filename: "a.zip", url: "https://cdn.discordapp.com/a.zip" }]);

    const parts = await renderInboundParts(files, options(16));

    expect(parts).toEqual(["[attachment: skipped: too large (limit 16)]"]);
  });

  it("refuses a redirect to a host outside the allowed list", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.redirect === "manual"
        ? new Response(null, { status: 302, headers: { location: "https://evil.example/a.jpg" } })
        : new Response(JPEG),
    );
    vi.stubGlobal("fetch", fetchMock);
    const files = discordInboundFiles([{ id: "1", filename: "a.jpg", url: "https://cdn.discordapp.com/a.jpg" }]);

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(["https://cdn.discordapp.com/a.jpg"]);
    expect(existsSync(join(inbox, "a.jpg"))).toBe(false);
  });

  it("follows a redirect to another allowed host without sending the bot token there", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      init?.redirect === "manual" && url.startsWith("https://files.slack.com/")
        ? new Response(null, { status: 302, headers: { location: "https://cdn.discordapp.com/x.jpg" } })
        : new Response(JPEG),
    );
    vi.stubGlobal("fetch", fetchMock);
    const [file] = slackInboundFiles([{ id: "F1", name: "x.jpg", url_private_download: "https://files.slack.com/x.jpg" }], "xoxb-test");

    const parts = await renderInboundParts([file], options());

    expect(parts).toEqual([`[attachment: ${join(inbox, "x.jpg")}]`]);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer xoxb-test" } });
    expect(fetchMock.mock.calls[1][0]).toBe("https://cdn.discordapp.com/x.jpg");
    expect((fetchMock.mock.calls[1][1] as { headers: Record<string, string> }).headers).toEqual({});
  });

  it("gives up after 3 redirects", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.redirect === "manual"
        ? new Response(null, { status: 302, headers: { location: "https://cdn.discordapp.com/loop.jpg" } })
        : new Response(JPEG),
    );
    vi.stubGlobal("fetch", fetchMock);
    const files = discordInboundFiles([{ id: "1", filename: "loop.jpg", url: "https://cdn.discordapp.com/loop.jpg" }]);

    const parts = await renderInboundParts(files, options());

    expect(parts).toEqual(["[attachment: unavailable]"]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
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
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://evil.example/x.txt" } }));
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

    await expect(mapped[1].download("/unused/moved.txt", 20 * MB)).rejects.toThrow("download host is not allowed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer xoxb-test" });
  });

  it("downloads Slack files with the bot token, maps every one of them and saves at most 5", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JPEG));
    vi.stubGlobal("fetch", fetchMock);
    const files = Array.from({ length: 10 }, (_, index) => ({
      id: `F${index}`,
      name: `n${index}.jpg`,
      mimetype: "image/jpeg",
      size: JPEG.length,
      url_private_download: `https://files.slack.com/files-pri/T1-F${index}/n${index}.jpg`,
    }));

    const mapped = slackInboundFiles(files, "xoxb-test");
    const parts = await renderInboundParts(mapped, options());

    expect(mapped).toHaveLength(10);
    expect(parts).toHaveLength(6);
    expect(parts[5]).toBe("[attachment: skipped 5]");
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe("Bearer xoxb-test");
    expect(readFileSync(join(inbox, "n0.jpg"))).toEqual(JPEG);
  });
});

describe("download retries and time limit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("tries a file three times on HTTP 503 and keeps the file of the third try", async () => {
    let calls = 0;
    const existedBeforeTry: boolean[] = [];
    const file: InboundFile = {
      name: "a.jpg",
      download: async (dest) => {
        calls += 1;
        existedBeforeTry.push(existsSync(dest));
        if (calls < 3) {
          writeFileSync(dest, "partial");
          throw new Error("HTTP 503");
        }
        writeFileSync(dest, JPEG);
      },
    };

    const promise = renderInboundParts([file], options());
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1500);

    expect(await promise).toEqual([`[attachment: ${join(inbox, "a.jpg")}]`]);
    expect(existedBeforeTry).toEqual([false, false, false]);
    expect(readFileSync(join(inbox, "a.jpg"))).toEqual(JPEG);
  });

  it("waits 500 ms, then 1500 ms, between the tries", async () => {
    let calls = 0;
    const file: InboundFile = {
      name: "a.jpg",
      download: async () => {
        calls += 1;
        throw new Error("HTTP 503");
      },
    };

    const promise = renderInboundParts([file], options());
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1499);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    expect(await promise).toEqual(["[attachment: unavailable]"]);
  });

  it.each(["HTTP 408", "HTTP 429"])("retries %s", async (reason) => {
    let calls = 0;
    const file: InboundFile = {
      name: "a.jpg",
      download: async (dest) => {
        calls += 1;
        if (calls === 1) throw new Error(reason);
        writeFileSync(dest, JPEG);
      },
    };

    const promise = renderInboundParts([file], options());
    await vi.advanceTimersByTimeAsync(500);

    expect(await promise).toEqual([`[attachment: ${join(inbox, "a.jpg")}]`]);
    expect(calls).toBe(2);
  });

  it("does not retry HTTP 404", async () => {
    const download = vi.fn(async () => {
      throw new Error("HTTP 404");
    });

    expect(await renderInboundParts([{ name: "a.jpg", download }], options())).toEqual(["[attachment: unavailable]"]);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("does not retry a refused download or a file over the limit", async () => {
    const refused = vi.fn(async () => {
      throw new AttachmentRefusedError("download host is not allowed");
    });
    const tooLarge = vi.fn(async () => {
      throw new AttachmentTooLargeError();
    });

    const parts = await renderInboundParts(
      [
        { name: "a.jpg", download: refused },
        { name: "b.zip", download: tooLarge },
      ],
      options(),
    );

    expect(parts).toEqual(["[attachment: unavailable]", "[attachment: skipped: too large (limit 20971520)]"]);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(tooLarge).toHaveBeenCalledTimes(1);
  });

  it("gives a download that ignores its signal up at 120 s, and every later file at once", async () => {
    const endless = vi.fn(() => new Promise<void>(() => {}));
    const later = vi.fn(() => new Promise<void>(() => {}));
    let settled = false;
    const promise = renderInboundParts(
      [
        { name: "a.jpg", download: endless },
        { name: "b.jpg", download: later },
      ],
      options(),
    ).then((parts) => {
      settled = true;
      return parts;
    });

    await vi.advanceTimersByTimeAsync(119_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await promise).toEqual(["[attachment: unavailable]", "[attachment: unavailable]"]);
    expect(endless).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
  });

  it("stops a Discord download at the time limit through the signal it is given", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const files = discordInboundFiles([{ id: "1", filename: "a.jpg", url: "https://cdn.discordapp.com/a.jpg" }]);

    const promise = renderInboundParts(files, options());
    await vi.advanceTimersByTimeAsync(120_000);

    expect(await promise).toEqual(["[attachment: unavailable]"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("skipAudio", () => {
  it("leaves audio out without a download or a transcript", async () => {
    const download = vi.fn(async () => {});
    const transcribe = vi.fn(async () => "hello");

    const parts = await renderInboundParts([{ name: "note.ogg", mime: "audio/ogg", download }], {
      ...options(),
      skipAudio: true,
      transcribe,
    });

    expect(parts).toEqual(["[attachment: omitted]"]);
    expect(download).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });
});

describe("document files", () => {
  it("keeps a UTF-8 text file with Polish and Japanese text, and refuses one with a NUL byte", async () => {
    const text = Buffer.from("zażółć 日本語\n", "utf8");
    const parts = await renderInboundParts(
      [fileOf("notes.txt", text), fileOf("bad.txt", Buffer.from([0x61, 0x00, 0x62]))],
      options(),
    );

    expect(parts).toEqual([`[attachment: ${join(inbox, "notes.txt")}]`, "[attachment: type not recognized]"]);
    expect(readFileSync(join(inbox, "notes.txt"))).toEqual(text);
    expect(existsSync(join(inbox, "bad.txt"))).toBe(false);
  });

  it("keeps an Office file that starts with the zip header and refuses a zip file", async () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

    const parts = await renderInboundParts([fileOf("report.DOCX", zip), fileOf("archive.zip", zip)], options());

    expect(parts).toEqual([`[attachment: ${join(inbox, "report.DOCX")}]`, "[attachment: type not recognized]"]);
    expect(existsSync(join(inbox, "archive.zip"))).toBe(false);
  });
});
