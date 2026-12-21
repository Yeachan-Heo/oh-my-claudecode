import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { transcribe, transcribeQueued } from "../stt.js";

describe("transcribe", () => {
  let dir: string;
  let audio: string;
  let server: Server | undefined;
  const names = ["OMC_VOICE_STT_CMD", "OMC_VOICE_STT_URL", "OMC_VOICE_STT_KEY"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-stt-"));
    audio = join(dir, "a.wav");
    writeFileSync(audio, "RIFF");
    for (const name of names) saved[name] = process.env[name];
    for (const name of names) delete process.env[name];
  });

  afterEach(async () => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeRecognizer(body: string): string {
    const path = join(dir, "fake-stt");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return `${path} {audio_path}`;
  }

  it("returns the text printed by OMC_VOICE_STT_CMD", async () => {
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer("echo 'list the files'") };

    await expect(transcribe(audio, { env })).resolves.toEqual({ text: "list the files" });
  });

  it("drops a silence phrase as empty text", async () => {
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer("echo 'Thank you.'") };

    await expect(transcribe(audio, { env })).resolves.toEqual({ text: "" });
  });

  it("stops a recognizer that runs past the time limit", async () => {
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer("sleep 5") };

    await expect(transcribe(audio, { env, timeoutMs: 300 })).rejects.toThrow(/time limit/);
  });

  it("posts the audio to an OpenAI-compatible endpoint with the key as bearer token", async () => {
    const seen: { auth?: string; body?: string } = {};
    server = createServer((req, res) => {
      seen.auth = req.headers.authorization;
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        seen.body = body;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "run the tests" }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const env = {
      ...process.env,
      OMC_VOICE_STT_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      OMC_VOICE_STT_KEY: "test-key-value",
    };

    await expect(transcribe(audio, { env, lang: "en" })).resolves.toEqual({ text: "run the tests" });
    expect(seen.auth).toBe("Bearer test-key-value");
    expect(seen.body).toContain('name="file"');
  });

  it("fails on an HTTP error without echoing the key", async () => {
    server = createServer((_req, res) => {
      res.writeHead(401);
      res.end("no");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const env = {
      ...process.env,
      OMC_VOICE_STT_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      OMC_VOICE_STT_KEY: "test-key-value",
    };

    const failure = transcribe(audio, { env }).then(
      () => null,
      (error: Error) => error,
    );
    const error = await failure;
    expect(error?.message).toMatch(/HTTP 401/);
    expect(error?.message).not.toContain("test-key-value");
  });

  it("refuses to run without a recognizer", async () => {
    await expect(transcribe(audio, { env: { ...process.env } })).rejects.toThrow(/OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL/);
  });
});

describe("transcribeQueued", () => {
  let dir: string;
  let audio: string;
  const names = ["OMC_VOICE_STT_CMD", "OMC_VOICE_STT_URL", "OMC_VOICE_STT_KEY", "OMC_VOICE_LANG"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-queue-"));
    audio = join(dir, "a.mp3");
    writeFileSync(audio, Buffer.alloc(2048, "x"));
    for (const name of names) saved[name] = process.env[name];
    for (const name of names) delete process.env[name];
  });

  afterEach(async () => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  let server: Server | undefined;

  /** A fake recognizer on its own bin dir. It logs its working directory and writes `<stem>.txt` into --output_dir. */
  function recognizer(name: string, text: string): string {
    const bins = join(dir, "bin");
    mkdirSync(bins, { recursive: true });
    const file = join(bins, name);
    writeFileSync(
      file,
      [
        "#!/bin/sh",
        `echo "$(pwd)" >> "${join(dir, `${name}.cwd`)}"`,
        'out=""; while [ $# -gt 0 ]; do case "$1" in --output_dir|--output-dir) out="$2"; shift;; esac; shift; done',
        `[ -n "$out" ] && printf '%s' '${text}' > "$out/a.txt"`,
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(file, 0o755);
    return bins;
  }

  it("moves past a recognizer that prints no text to the next one", async () => {
    recognizer("parakeet-mlx", "");
    const bins = recognizer("whisper", "hello");
    const env = { ...process.env, PATH: bins };
    await expect(transcribeQueued(audio, { env })).resolves.toEqual({ text: "hello" });
  });

  it("runs a local recognizer in a scratch directory, not the project directory", async () => {
    const bins = recognizer("whisper", "hello");
    await transcribeQueued(audio, { env: { ...process.env, PATH: bins } });
    const ran = readFileSync(join(dir, "whisper.cwd"), "utf8").trim();
    expect(ran).not.toBe(process.cwd());
    expect(ran).not.toBe(dir);
  });

  it("finds a recognizer through a PATH key with another case", async () => {
    const bins = recognizer("whisper", "hello");
    const env: NodeJS.ProcessEnv = { ...process.env, Path: bins };
    delete env.PATH;
    await expect(transcribeQueued(audio, { env })).resolves.toEqual({ text: "hello" });
  });

  it("sends OMC_VOICE_LANG as the language of the endpoint request", async () => {
    const seen: { body?: string } = {};
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        seen.body = body;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "dzien dobry" }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const env = {
      ...process.env,
      PATH: join(dir, "empty-bin"),
      OMC_VOICE_STT_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      OMC_VOICE_LANG: "pl",
    };
    await expect(transcribeQueued(audio, { env })).resolves.toEqual({ text: "dzien dobry" });
    expect(seen.body).toMatch(/name="language"\r\n\r\npl\r\n/);
  });
});

describe("transcribeQueued order, empty text, limits and deadline", () => {
  let dir: string;
  let audio: string;
  const names = ["OMC_VOICE_STT_CMD", "OMC_VOICE_STT_URL", "OMC_VOICE_LANG"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-queue-order-"));
    audio = join(dir, "a.mp3");
    writeFileSync(audio, Buffer.alloc(2048, "x"));
    for (const name of names) saved[name] = process.env[name];
    for (const name of names) delete process.env[name];
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** A local recognizer stand-in: logs each call and writes `text` as the transcript in its --output_dir. */
  function localRecognizer(bins: string, name: string, text: string, exit = 0): void {
    mkdirSync(bins, { recursive: true });
    const file = join(bins, name);
    writeFileSync(
      file,
      [
        "#!/bin/sh",
        `echo call >> "${join(dir, `${name}.calls`)}"`,
        'out=""; while [ $# -gt 0 ]; do case "$1" in --output_dir|--output-dir) out="$2"; shift;; esac; shift; done',
        `printf '%s' '${text}' > "$out/a.txt"`,
        `exit ${exit}`,
        "",
      ].join("\n"),
    );
    chmodSync(file, 0o755);
  }

  /** The configured recognizer (OMC_VOICE_STT_CMD): logs each call and prints `text` on stdout. */
  function configuredRecognizer(text: string, exit = 0): string {
    const file = join(dir, "configured-stt");
    writeFileSync(
      file,
      ["#!/bin/sh", `echo call >> "${join(dir, "configured.calls")}"`, exit === 0 ? `echo '${text}'` : "", `exit ${exit}`, ""].join("\n"),
    );
    chmodSync(file, 0o755);
    return `${file} {audio_path}`;
  }

  const calls = (name: string): number =>
    existsSync(join(dir, `${name}.calls`)) ? readFileSync(join(dir, `${name}.calls`), "utf8").split("\n").filter(Boolean).length : 0;

  it("runs the configured recognizer before the local ones", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "parakeet-mlx", "local");
    const env = { ...process.env, PATH: bins, OMC_VOICE_STT_CMD: configuredRecognizer("configured") };
    await expect(transcribeQueued(audio, { env })).resolves.toEqual({ text: "configured" });
    expect(calls("parakeet-mlx")).toBe(0);
  });

  it("tries parakeet-mlx before whisper when both are on the PATH", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "parakeet-mlx", "parakeet");
    localRecognizer(bins, "whisper", "whisper");
    await expect(transcribeQueued(audio, { env: { ...process.env, PATH: bins } })).resolves.toEqual({ text: "parakeet" });
    expect(calls("whisper")).toBe(0);
  });

  it("returns empty text only when every recognizer printed none, and calls each one", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "parakeet-mlx", "");
    localRecognizer(bins, "whisper", "");
    await expect(transcribeQueued(audio, { env: { ...process.env, PATH: bins } })).resolves.toEqual({ text: "" });
    expect(calls("parakeet-mlx")).toBe(1);
    expect(calls("whisper")).toBe(1);
  });

  it("throws, and does not return empty text, when one recognizer printed none and another failed", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "parakeet-mlx", "");
    localRecognizer(bins, "whisper", "nie", 1);
    const failure = transcribeQueued(audio, { env: { ...process.env, PATH: bins } }).then(
      () => null,
      (error: Error) => error,
    );
    expect((await failure)?.message).toMatch(/returned no text.*exit code 1/);
  });

  it("accepts a file of exactly maxBytes and refuses one byte more before any recognizer runs", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "whisper", "w");
    const env = { ...process.env, PATH: bins };
    await expect(transcribeQueued(audio, { env, maxBytes: 2048 })).resolves.toEqual({ text: "w" });
    await expect(transcribeQueued(audio, { env, maxBytes: 2047 })).rejects.toThrow(/larger than OMC_MEDIA_MAX_BYTES/);
    expect(calls("whisper")).toBe(1);
  });

  it("starts no recognizer when the deadline has already passed", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "whisper", "w");
    const env = { ...process.env, PATH: bins };
    await expect(transcribeQueued(audio, { env, deadlineAt: 1000, now: () => 2000 })).rejects.toThrow(/deadline reached/);
    expect(calls("whisper")).toBe(0);
  });

  it("ends the queue at the deadline between two recognizers, without starting the second", async () => {
    const bins = join(dir, "bin");
    localRecognizer(bins, "whisper", "w");
    const times = [0, 2000];
    const now = () => times.shift() ?? 2000;
    const env = { ...process.env, PATH: bins, OMC_VOICE_STT_CMD: configuredRecognizer("", 1) };
    await expect(transcribeQueued(audio, { env, deadlineAt: 1000, now })).rejects.toThrow(/deadline reached/);
    expect(calls("configured")).toBe(1);
    expect(calls("whisper")).toBe(0);
  });
});
