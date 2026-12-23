import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { transcribe } from "../stt.js";

describe("transcribe", () => {
  let dir: string;
  let audio: string;
  let server: Server | undefined;
  const names = ["OMC_VOICE_STT_CMD", "OMC_VOICE_STT_URL", "OMC_VOICE_STT_KEY", "OMC_VOICE_LANG"] as const;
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

  it("stops a recognizer that prints past the output limit", async () => {
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer("while true; do echo spam; done") };

    await expect(transcribe(audio, { env })).rejects.toThrow(/printed more than/);
  });

  it("stops the whole process tree of a recognizer past the time limit", async () => {
    const marker = join(dir, "late");
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer(`(sleep 1; touch "${marker}") &\nsleep 30`) };

    await expect(transcribe(audio, { env, timeoutMs: 300 })).rejects.toThrow(/time limit/);
    // The grandchild would create the marker after one second if it were still running.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it("fails on an endpoint response past the size limit", async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "x".repeat(2 * 1024 * 1024) }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const env = { ...process.env, OMC_VOICE_STT_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions` };

    await expect(transcribe(audio, { env })).rejects.toThrow(/answered more than/);
  });

  it("refuses an endpoint URL that is neither https nor loopback http, naming the variable, before any request", async () => {
    const key = { OMC_VOICE_STT_KEY: "test-key-value" };
    const remote = { ...process.env, ...key, OMC_VOICE_STT_URL: "http://stt.example.com/v1/audio/transcriptions" };
    const notUrl = { ...process.env, ...key, OMC_VOICE_STT_URL: "not a url" };

    const remoteError = await transcribe(audio, { env: remote }).then(
      () => null,
      (error: Error) => error,
    );
    const notUrlError = await transcribe(audio, { env: notUrl }).then(
      () => null,
      (error: Error) => error,
    );

    expect(remoteError?.message).toMatch(/^OMC_VOICE_STT_URL must use https:\/\//);
    expect(notUrlError?.message).toBe("OMC_VOICE_STT_URL is not a valid URL");
    expect(remoteError?.message).not.toContain("test-key-value");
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

  it("refuses a redirect, so the recording never reaches the redirect target", async () => {
    let targetHits = 0;
    const target = createServer((_req, res) => {
      targetHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "leaked" }));
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
    try {
      const targetPort = (target.address() as AddressInfo).port;
      server = createServer((_req, res) => {
        res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/audio/transcriptions` });
        res.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const env = { ...process.env, OMC_VOICE_STT_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions` };

      await expect(transcribe(audio, { env })).rejects.toThrow(/unreachable/);
      expect(targetHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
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

  /** Starts an endpoint that hands each request body to `onBody` and answers with a transcript; returns its URL. */
  async function listen(onBody: (body: string) => void): Promise<string> {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        onBody(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "ok" }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/audio/transcriptions`;
  }

  it("sends OMC_VOICE_LANG as the language, en when it is unset, and an explicit lang over both", async () => {
    const sent: Array<string | undefined> = [];
    const url = await listen((body) => sent.push(/name="language"\r\n\r\n([^\r\n]*)/.exec(body)?.[1]));

    await transcribe(audio, { env: { ...process.env, OMC_VOICE_STT_URL: url, OMC_VOICE_LANG: "pl" } });
    await transcribe(audio, { env: { ...process.env, OMC_VOICE_STT_URL: url } });
    await transcribe(audio, { env: { ...process.env, OMC_VOICE_STT_URL: url, OMC_VOICE_LANG: "pl" }, lang: "de" });

    expect(sent).toEqual(["pl", "en", "de"]);
  });

  it("refuses a command template without {audio_path} before the recognizer runs", async () => {
    const marker = join(dir, "ran");
    const env = { ...process.env, OMC_VOICE_STT_CMD: `touch ${marker}` };

    await expect(transcribe(audio, { env })).rejects.toThrow(/OMC_VOICE_STT_CMD has no \{audio_path\}/);
    expect(existsSync(marker)).toBe(false);
  });

  it("passes a path with $ sequences to the recognizer unchanged", async () => {
    const odd = join(dir, "a$&$$.wav");
    writeFileSync(odd, "RIFF");
    const env = { ...process.env, OMC_VOICE_STT_CMD: fakeRecognizer('echo "$1"') };

    await expect(transcribe(odd, { env })).resolves.toEqual({ text: odd });
  });

  it("names OMC_VOICE_STT_CMD when its quote is unclosed", async () => {
    const env = { ...process.env, OMC_VOICE_STT_CMD: 'whisper "{audio_path}' };

    await expect(transcribe(audio, { env })).rejects.toThrow("OMC_VOICE_STT_CMD has an unclosed quote");
  });

  it("refuses to run without a recognizer", async () => {
    await expect(transcribe(audio, { env: { ...process.env } })).rejects.toThrow(/OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL/);
  });
});
