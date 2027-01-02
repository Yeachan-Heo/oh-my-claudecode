import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { withWriteOrigin } from "../../lib/write-origin.js";
import { transcribe, transcribeQueued } from "../stt.js";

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

  it("cuts a local transcript over the recognizer output limit at a whole character, and returns it", async () => {
    const bins = join(dir, "bin");
    // One byte of "a" puts the 64 KiB cut inside a two-byte character: that character is left out, not split.
    localRecognizer(bins, "whisper", `a${"ą".repeat(40 * 1024)}`);
    await expect(transcribeQueued(audio, { env: { ...process.env, PATH: bins } })).resolves.toEqual({
      text: `a${"ą".repeat(32767)}`,
      truncated: true,
    });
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

describe("speech recognition for an off-record session", () => {
  const REFUSED = "this session is off-record, so the recording is not sent to OMC_VOICE_STT_URL";
  let dir: string;
  let audio: string;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "remote text" })));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-stt-off-record-"));
    audio = join(dir, "a.wav");
    writeFileSync(audio, "RIFF");
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (url: string, offRecord: boolean) => transcribe(audio, { env: { OMC_VOICE_STT_URL: url }, projectDirs: [dir], offRecord });

  it.each(["https://stt.example.com/v1/audio/transcriptions", "http://localhost:9000/v1/audio/transcriptions"])("sends no recording to %s", async (url) => {
    await expect(run(url, true)).rejects.toThrow(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(run(url, false)).resolves.toEqual({ text: "remote text" });
  });

  it("still uses a loopback endpoint", async () => {
    await expect(run("http://127.0.0.1:9000/v1/audio/transcriptions", true)).resolves.toEqual({ text: "remote text" });
  });
});

describe("speech recognition with disableExternalLLM", () => {
  const REMOTE = "https://stt.example.com/v1/audio/transcriptions";
  const REFUSED = "disableExternalLLM is set, so the recording is not sent to OMC_VOICE_STT_URL";
  let dir: string;
  let audio: string;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "remote text" })));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-stt-strict-"));
    audio = join(dir, "a.wav");
    writeFileSync(audio, "RIFF");
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("OMC_SECURITY", "");
    vi.stubEnv("CLAUDE_PROJECT_DIR", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([REMOTE, "http://localhost:9000/v1/audio/transcriptions"])("sends no recording to %s", async (url) => {
    await expect(transcribe(audio, { env: { OMC_SECURITY: "strict", OMC_VOICE_STT_URL: url } })).rejects.toThrow(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:9000/v1/audio/transcriptions", "http://[::1]:9000/v1/audio/transcriptions"])(
    "still uses the loopback endpoint %s",
    async (url) => {
      await expect(transcribe(audio, { env: { OMC_SECURITY: "strict", OMC_VOICE_STT_URL: url } })).resolves.toEqual({ text: "remote text" });
    },
  );

  it("uses a remote endpoint until the project file sets the switch", async () => {
    await expect(transcribe(audio, { env: { OMC_VOICE_STT_URL: REMOTE }, projectDirs: [dir] })).resolves.toEqual({ text: "remote text" });

    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "omc.jsonc"), '{ "security": { "disableExternalLLM": true } }');
    await expect(transcribe(audio, { env: { OMC_VOICE_STT_URL: REMOTE }, projectDirs: [dir] })).rejects.toMatchObject({
      message: REFUSED,
      code: "EXTERNAL_LLM_DISABLED",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the switch of the repository for the directory of the session, also through a link into or out of it", async () => {
    const repo = join(dir, "repo");
    for (const folder of [".claude", "sub"]) mkdirSync(join(repo, folder), { recursive: true });
    writeFileSync(join(repo, ".claude", "omc.jsonc"), '{ "security": { "disableExternalLLM": true } }');
    mkdirSync(join(dir, "outside"));
    symlinkSync(join(repo, "sub"), join(dir, "link"));
    symlinkSync(join(dir, "outside"), join(repo, "workspace"));
    symlinkSync(join(dir, "outside"), join(repo, "sub", "out"));
    for (const session of [join(repo, "sub"), join(dir, "link"), join(repo, "workspace"), join(dir, "link", "out"), `${join(dir, "link")}/..`]) {
      const attempt = withWriteOrigin(session, () => transcribe(audio, { env: { OMC_VOICE_STT_URL: REMOTE } }));
      await expect(attempt).rejects.toThrow(REFUSED);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the project file of the process directory when the session names another directory", async () => {
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "omc.jsonc"), '{ "security": { "disableExternalLLM": true } }');
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const attempt = withWriteOrigin(tmpdir(), () => transcribe(audio, { env: { OMC_VOICE_STT_URL: REMOTE } }));
    await expect(attempt).rejects.toThrow(REFUSED);
  });

  it("does not read the project file of the process directory for a recording of another project", async () => {
    mkdirSync(join(dir, "listener", ".claude"), { recursive: true });
    writeFileSync(join(dir, "listener", ".claude", "omc.jsonc"), '{ "security": { "disableExternalLLM": true } }');
    vi.stubEnv("CLAUDE_PROJECT_DIR", join(dir, "listener"));
    vi.spyOn(process, "cwd").mockReturnValue(join(dir, "listener"));
    const env = { ...process.env, OMC_VOICE_STT_CMD: undefined, OMC_VOICE_STT_URL: REMOTE };
    mkdirSync(join(dir, "other"));
    await expect(transcribe(audio, { env, projectDirs: [join(dir, "other")] })).resolves.toEqual({ text: "remote text" });
    await expect(transcribe(audio, { env })).rejects.toThrow(REFUSED);
  });

  it.skipIf(process.platform === "win32")("does not wait on a config file that is a named pipe", () => {
    mkdirSync(join(dir, "sub", ".claude"), { recursive: true });
    execFileSync("mkfifo", [join(dir, "sub", ".claude", "omc.jsonc")]);
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "omc.jsonc"), '{ "security": { "disableExternalLLM": true } }');
    const reader = new URL("../../../scripts/lib/external-llm.mjs", import.meta.url).href;
    const script = `import { externalLlmDisabledIn } from ${JSON.stringify(reader)}; console.log(externalLlmDisabledIn(process.argv.slice(1)))`;
    const args = ["--input-type=module", "-e", script, join(dir, "sub"), dir];
    expect(execFileSync(process.execPath, args, { encoding: "utf8", timeout: 10_000 }).trim()).toBe("true");
  });

  it("goes on to a local recognizer in the queue", async () => {
    const bin = join(dir, "whisper");
    writeFileSync(bin, '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "--output_dir" ] && out="$2"; shift; done\necho "local text" > "$out/a.txt"\n');
    chmodSync(bin, 0o755);
    const env = { PATH: `${dir}:/usr/bin:/bin`, OMC_SECURITY: "strict", OMC_VOICE_STT_URL: REMOTE };

    await expect(transcribeQueued(audio, { env })).resolves.toEqual({ text: "local text" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
