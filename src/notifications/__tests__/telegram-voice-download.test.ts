import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpsRequest } from "https";
import { TELEGRAM_TOTAL_TIMEOUT_MS, downloadTelegramFile } from "../telegram-voice.js";

type FakeResponse = EventEmitter & { statusCode?: number };

// Each https request is answered by `respond` with the path it was sent to. The response is not ended unless `respond` ends it.
// `destroyed` counts the requests destroyed by the code under test.
const fake = vi.hoisted(() => ({
  respond: (_res: EventEmitter & { statusCode?: number }, _path: string): void => {},
  destroyed: 0,
}));

vi.mock("https", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    request: vi.fn((options: { path: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { destroy(): void; end(): void };
      req.destroy = () => {
        fake.destroyed += 1;
      };
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & { statusCode?: number };
        res.statusCode = 200;
        callback(res);
        fake.respond(res, options.path);
      };
      return req;
    }),
  };
});

const TOKEN = "123456:ABC_def-GHI";

/** Answers the getFile request with a file path and ends it; any other request is left to the test. */
function answerGetFile(res: FakeResponse): void {
  res.emit("data", Buffer.from(JSON.stringify({ ok: true, result: { file_path: "voice/a.oga" } })));
  res.emit("end");
}

describe("downloadTelegramFile", () => {
  let dir: string;
  let dest: string;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-telegram-download-")));
    dest = join(dir, "voice.oga");
    fake.destroyed = 0;
    vi.mocked(httpsRequest).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects when the file response is cut off after its headers and never ends", async () => {
    fake.respond = (res, path) => {
      if (!path.includes("/getFile")) {
        res.emit("data", Buffer.from("partial"));
        res.emit("aborted");
        res.emit("error", new Error("aborted"));
        return;
      }
      answerGetFile(res);
    };

    await expect(downloadTelegramFile(TOKEN, "file-1", dest)).rejects.toThrow(/cut off/);
  });

  it("gives up after the total time limit when the file response stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.respond = (res, path) => {
      if (path.includes("/getFile")) answerGetFile(res);
    };

    const failure = downloadTelegramFile(TOKEN, "file-1", dest).then(
      () => null,
      (error: Error) => error,
    );
    await vi.advanceTimersByTimeAsync(TELEGRAM_TOTAL_TIMEOUT_MS);

    expect((await failure)?.message).toMatch(/time limit/);
  });

  it("sends no request when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(downloadTelegramFile(TOKEN, "file-1", dest, undefined, undefined, controller.signal)).rejects.toThrow(
      /aborted/,
    );
    expect(httpsRequest).not.toHaveBeenCalled();
    expect(existsSync(dest)).toBe(false);
  });

  it("destroys the getFile request when the signal aborts during it", async () => {
    const controller = new AbortController();
    fake.respond = () => controller.abort();

    await expect(downloadTelegramFile(TOKEN, "file-1", dest, undefined, undefined, controller.signal)).rejects.toThrow(
      /aborted/,
    );
    expect(fake.destroyed).toBe(1);
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("destroys the file request, rejects and writes no file when the signal aborts during the download", async () => {
    const controller = new AbortController();
    fake.respond = (res, path) => {
      if (path.includes("/getFile")) {
        answerGetFile(res);
        return;
      }
      controller.abort();
    };

    await expect(downloadTelegramFile(TOKEN, "file-1", dest, undefined, undefined, controller.signal)).rejects.toThrow(
      /aborted/,
    );
    expect(fake.destroyed).toBe(1);
    expect(httpsRequest).toHaveBeenCalledTimes(2);
    expect(existsSync(dest)).toBe(false);
  });

  it("writes the file and ignores a signal that aborts after the download", async () => {
    const controller = new AbortController();
    fake.respond = (res, path) => {
      if (path.includes("/getFile")) {
        answerGetFile(res);
        return;
      }
      res.emit("data", Buffer.from("voice-bytes"));
      res.emit("end");
    };

    await downloadTelegramFile(TOKEN, "file-1", dest, undefined, undefined, controller.signal);
    controller.abort();

    expect(fake.destroyed).toBe(0);
    expect(readFileSync(dest, "utf8")).toBe("voice-bytes");
  });

  it("downloads the file when no signal is given", async () => {
    fake.respond = (res, path) => {
      if (path.includes("/getFile")) {
        answerGetFile(res);
        return;
      }
      res.emit("data", Buffer.from("voice-bytes"));
      res.emit("end");
    };

    await downloadTelegramFile(TOKEN, "file-1", dest);

    expect(fake.destroyed).toBe(0);
    expect(readFileSync(dest, "utf8")).toBe("voice-bytes");
  });
});
