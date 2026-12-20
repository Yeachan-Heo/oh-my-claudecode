import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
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
