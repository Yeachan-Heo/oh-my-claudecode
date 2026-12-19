import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { speechText, toSpeech } from "../speech-text.js";

describe("toSpeech", () => {
  it("turns paths, links, code blocks and list items into spoken sentences", () => {
    expect(
      toSpeech(
        "Changed `src/a/b/c.ts`. See https://x.io/p?q=1\n```ts\nconst a=1;\n```\n- **first** item\n- second",
        "en",
      ),
    ).toBe("Changed c.ts. See link. Code block, ts, 1 line. first item. second.");
  });

  it("returns an empty string for pure code", () => {
    expect(toSpeech("```ts\nx\n```", "en")).toBe("");
  });

  it("describes a table by its data rows and drops the header and separator", () => {
    expect(toSpeech("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |", "en")).toBe(
      "Results. Table, 2 rows.",
    );
  });

  it("returns an empty string for a table alone", () => {
    expect(toSpeech("| a | b |\n|---|---|\n| 1 | 2 |", "en")).toBe("");
  });

  it("speaks the label of a Markdown link instead of its target", () => {
    expect(toSpeech("Read [the Bun issue](https://github.com/oven-sh/bun/issues/1) first", "en")).toBe(
      "Read the Bun issue first.",
    );
  });

  it("keeps the period after a URL at the end of a sentence", () => {
    expect(toSpeech("Docs are at https://x.io.", "en")).toBe("Docs are at link.");
  });

  it("uses the Polish phrases and plural forms for lang pl", () => {
    expect(toSpeech("Zmieniono `src/a/b/c.ts`.\n```\na\nb\n```", "pl")).toBe(
      "Zmieniono c.ts. Blok kodu, 2 linie.",
    );
    expect(toSpeech("Tabela:\n| a |\n|---|\n| 1 |\n| 2 |\n| 3 |\n| 4 |\n| 5 |", "pl")).toBe(
      "Tabela. Tabela, 5 wierszy.",
    );
  });
});

describe("speechText with OMC_VOICE_REWRITE=model", () => {
  let dir: string;
  let fakeBin: string;
  let savedPath: string | undefined;

  // A stand-in `claude` on PATH: records argv, stdin and DISABLE_OMC, then prints `reply`.
  function installFakeClaude(body: string): void {
    writeFileSync(
      join(fakeBin, "claude"),
      `#!/bin/sh\n` +
        `for a in "$@"; do printf '%s\\0' "$a"; done > '${join(dir, "argv")}'\n` +
        `cat > '${join(dir, "stdin")}'\n` +
        `printf '%s' "$DISABLE_OMC" > '${join(dir, "disable")}'\n` +
        `${body}\n`,
    );
    chmodSync(join(fakeBin, "claude"), 0o755);
  }

  function modelEnv(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: `${fakeBin}:${savedPath ?? ""}`, OMC_VOICE_REWRITE: "model" };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "voice-speech-"));
    fakeBin = join(dir, "bin");
    savedPath = process.env.PATH;
    mkdirSync(fakeBin);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses the model reply and calls claude -p with the rewrite prompt and DISABLE_OMC=1", async () => {
    installFakeClaude("printf 'Spoken reply.\\n'");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(out).toBe("Spoken reply.");
    const argv = readFileSync(join(dir, "argv"), "utf8").split("\0");
    expect(argv.slice(0, 7)).toEqual([
      "-p",
      "--model",
      "haiku",
      "--no-session-persistence",
      "--system-prompt",
      expect.stringContaining("Output ONLY spoken words"),
      "",
    ]);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("Changed `src/a/b/c.ts`.");
    expect(readFileSync(join(dir, "disable"), "utf8")).toBe("1");
  });

  it("falls back to the deterministic text when claude exits non-zero", async () => {
    installFakeClaude("exit 1");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(out).toBe("Changed c.ts.");
  });

  it("falls back to the deterministic text when claude runs past the timeout", async () => {
    installFakeClaude("sleep 30");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", {
      env: modelEnv(),
      timeoutMs: 200,
    });
    expect(out).toBe("Changed c.ts.");
  });

  it("does not call claude by default", async () => {
    installFakeClaude("printf 'Spoken reply.\\n'");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", {
      env: { ...process.env, PATH: `${fakeBin}:${savedPath ?? ""}`, OMC_VOICE_REWRITE: "" },
    });
    expect(out).toBe("Changed c.ts.");
    expect(existsSync(join(dir, "argv"))).toBe(false);
  });
});
