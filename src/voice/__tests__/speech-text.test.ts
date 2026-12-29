import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPEECH_REWRITE_PROMPT, buildClaudeSpawn, speechText, toSpeech } from "../speech-text.js";

// chmod-based failure injection does not restrict UID 0, so that test would
// assert failure against a deletion that actually succeeds under root.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat[stat.lastIndexOf(")") + 2] !== "Z";
    } catch {
      return false;
    }
  }
  return true;
}

async function waitForProcessGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !processAlive(pid);
}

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

  it("returns an empty string for markup-only replies", () => {
    expect(toSpeech("---", "en")).toBe("");
    expect(toSpeech("**", "en")).toBe("");
  });

  it("summarizes a fence opened on a list item line and keeps following prose", () => {
    expect(toSpeech("- ```ts\n  const x = 1;\n  ```\nDone.", "en")).toBe(
      "Code block, ts, 1 line. Done.",
    );
  });

  it("treats triple-backtick spans as inline code, not a fence opener", () => {
    expect(toSpeech("```npm test```\n\nDone.", "en")).toBe("npm test. Done.");
  });

  it("handles tilde code fences as pure code and in mixed prose", () => {
    expect(toSpeech("~~~\nx\n~~~", "en")).toBe("");
    expect(toSpeech("~~~ts\nconst x = 1;\n~~~\n\nDone.", "en")).toBe(
      "Code block, ts, 1 line. Done.",
    );
  });

  it("preserves quote markers inside an existing fenced code block", () => {
    expect(
      toSpeech("Example:\n\n```md\n> ```ts\n> const x = 1;\n> ```\n```\n\nDone.", "en"),
    ).toBe("Example. Code block, md, 3 lines. Done.");
  });

  it("ends a table before a following list item that contains a pipe", () => {
    expect(toSpeech("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n- run `a | b`", "en")).toBe(
      "Results. Table, 1 row. run a | b.",
    );
    expect(toSpeech("| a | b |\n|---|---|\n| 1 | 2 |\n- run `a | b`", "en")).toBe(
      "Table, 1 row. run a | b.",
    );
  });

  it("ends a table before pipe-containing headings and fences", () => {
    expect(toSpeech("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n## Section | details\n\nAfter.", "en")).toBe(
      "Results. Table, 1 row. Section | details. After.",
    );
    expect(
      toSpeech("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n```bash | grep x\ncmd\n```\nDone.", "en"),
    ).toBe("Results. Table, 1 row. Code block, bash, 1 line. Done.");
  });

  it("treats an indented block beginning with a list marker as code", () => {
    expect(toSpeech("    - name: build\n      run: make", "en")).toBe("");
    expect(toSpeech("Example:\n\n    - name: build\n      run: make\n\nDone.", "en")).toBe(
      "Example. Code block, 2 lines. Done.",
    );
  });

  it("treats item content past the list padding as an indented code block", () => {
    expect(toSpeech("-     const x = 1;", "en")).toBe("");
    expect(toSpeech("Build:\n\n-     const x = 1;\n      const y = 2;\n\nDone.", "en")).toBe(
      "Build. Code block, 2 lines. Done.",
    );
    // Up to four columns of padding still belong to the marker.
    expect(toSpeech("-    Build.", "en")).toBe("Build.");
  });

  it("counts bounded rows without a separator as a headerless table", () => {
    expect(toSpeech("Intro:\n| a | b |\n| 1 | 2 |\n\nOutro.", "en")).toBe(
      "Intro. Table, 2 rows. Outro.",
    );
    expect(toSpeech("| a | b |\n| 1 | 2 |", "en")).toBe("");
  });

  it("recognizes indented code after headings and thematic breaks without a blank line", () => {
    expect(toSpeech("---\n    const a = 1;", "en")).toBe("");
    expect(toSpeech("# Build\n    const a = 1;", "en")).toBe(
      "Build. Code block, 1 line.",
    );
  });

  it("measures tab-separated list markers in columns", () => {
    expect(toSpeech("-\tBuild.\n\n      Keep the logs.", "en")).toBe("Build. Keep the logs.");
  });

  it("handles many unmatched link openers without quadratic scanning", () => {
    expect(toSpeech("[".repeat(20_000), "en")).toBe("");
  });

  it("keeps unterminated link-target scans linear", () => {
    expect(toSpeech("[x](url", "en")).toBe("[x](url.");
    expect(toSpeech("[x](url no-close", "en")).toBe("[x](url no-close.");
    expect(toSpeech("[x](".repeat(16_000), "en")).not.toBe("");
    expect(toSpeech("[[x](url", "en")).toBe("[[x](url.");
  });

  it("does not treat an indented fence opener inside a paragraph as a fence", () => {
    expect(toSpeech("Intro\n    ~~~\nKeep the logs.", "en")).toBe("Intro. Keep the logs.");
  });

  it("stops table collection at blockquote boundaries", () => {
    expect(toSpeech("| a | b |\n|---|---|\n| 1 | 2 |\n> Run `a | b` next.", "en")).toBe(
      "Table, 1 row. Run a | b next.",
    );
  });

  it("preserves outer list indentation when entering a blockquote", () => {
    expect(
      toSpeech("- Build.\n  > ~~~ts\n  > x\n  > ~~~\n\n    Keep the logs.", "en"),
    ).toBe("Build. Code block, ts, 1 line. Keep the logs.");
  });

  it("ignores optional quote padding when measuring content indentation", () => {
    expect(toSpeech("   >  Keep the logs.", "en")).toBe("Keep the logs.");
    expect(toSpeech(">   >  Keep the logs.", "en")).toBe("Keep the logs.");
    expect(toSpeech("- Build.\n\n  >   Keep the logs.", "en")).toBe("Build. Keep the logs.");
  });

  it("ends table collection when its list container ends", () => {
    expect(
      toSpeech(
        "- Results:\n  | a | b |\n  |---|---|\n  | 1 | 2 |\nRun `a | b` next.",
        "en",
      ),
    ).toBe("Results. Table, 1 row. Run a | b next.");
  });

  it("ends a quoted fenced block when the blockquote ends", () => {
    expect(toSpeech("> ~~~ts\n> const x = 1;\n\nDone.", "en")).toBe(
      "Code block, ts, 1 line. Done.",
    );
  });

  it("ends a list-contained fenced block when the list ends", () => {
    expect(toSpeech("- ~~~ts\n  const x = 1;\n\nDone.", "en")).toBe(
      "Code block, ts, 1 line. Done.",
    );
  });

  it("rejects a closing fence indented more than three spaces", () => {
    expect(toSpeech("Example:\n~~~md\n    ~~~\nsample\n~~~\n\nDone.", "en")).toBe(
      "Example. Code block, md, 2 lines. Done.",
    );
  });

  it("expands tabs to tab stops so list continuations remain list content", () => {
    expect(toSpeech("- Build.\n\n   \tKeep the logs.", "en")).toBe("Build. Keep the logs.");
  });

  it("requires exact backtick runs when closing inline code", () => {
    expect(toSpeech("An empty template is `const s = ``;`.", "en")).toBe(
      "An empty template is const s = ``;.",
    );
  });

  it("summarizes fenced code inside a blockquote and keeps following prose", () => {
    expect(toSpeech("> ```ts\n> const x = 1;\n> ```\n\nDone.", "en")).toBe(
      "Code block, ts, 1 line. Done.",
    );
    expect(toSpeech("> ```ts\n> const x = 1;\n> ```", "en")).toBe("");
  });

  it("describes a table by its data rows and drops the header and separator", () => {
    expect(toSpeech("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |", "en")).toBe(
      "Results. Table, 2 rows.",
    );
  });

  it("returns an empty string for a table alone", () => {
    expect(toSpeech("| a | b |\n|---|---|\n| 1 | 2 |", "en")).toBe("");
  });

  it("describes a table without outer pipes and returns empty for a pure one", () => {
    expect(toSpeech("Name | Status\n--- | ---\nthing | ok", "en")).toBe("");
    expect(toSpeech("Results:\nName | Status\n--- | ---\nthing | ok", "en")).toBe(
      "Results. Table, 1 row.",
    );
    expect(toSpeech("Use a | b in the shell", "en")).toBe("Use a | b in the shell.");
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

  it("covers Polish singular and teen-boundary plural forms", () => {
    const plCode = (lines: number) => `Tekst:\n\`\`\`\n${"a\n".repeat(lines)}\`\`\``;
    const plTable = (rows: number) => `Tekst:\n| a |\n|---|\n${"| 1 |\n".repeat(rows)}`;
    expect(toSpeech(plCode(1), "pl")).toBe("Tekst. Blok kodu, 1 linia.");
    expect(toSpeech(plCode(12), "pl")).toBe("Tekst. Blok kodu, 12 linii.");
    expect(toSpeech(plCode(14), "pl")).toBe("Tekst. Blok kodu, 14 linii.");
    expect(toSpeech(plCode(22), "pl")).toBe("Tekst. Blok kodu, 22 linie.");
    expect(toSpeech(plTable(1), "pl")).toBe("Tekst. Tabela, 1 wiersz.");
    expect(toSpeech(plTable(12), "pl")).toBe("Tekst. Tabela, 12 wierszy.");
    expect(toSpeech(plTable(14), "pl")).toBe("Tekst. Tabela, 14 wierszy.");
    expect(toSpeech(plTable(22), "pl")).toBe("Tekst. Tabela, 22 wiersze.");
  });

  it("recognizes indented code blocks instead of reciting them as prose", () => {
    expect(toSpeech("    const a = 1;", "en")).toBe("");
    expect(toSpeech("Before.\n\n    const a = 1;\n    const b = 2;\n\nAfter.", "en")).toBe(
      "Before. Code block, 2 lines. After.",
    );
  });

  it("keeps loose-list continuations as list content, not indented code", () => {
    expect(toSpeech("1. Build.\n\n    - Run npm test.", "en")).toBe("Build. Run npm test.");
    expect(toSpeech("1. Build.\n\n    Keep the logs.", "en")).toBe("Build. Keep the logs.");
  });

  it("speaks the file name of a Windows path in inline code", () => {
    expect(toSpeech("Changed `C:\\src\\a\\b.ts` and `docs\\guide.md`.", "en")).toBe(
      "Changed b.ts and guide.md.",
    );
    expect(toSpeech("Changed `src\\a\\b\\`. ", "en")).toBe("Changed b.");
  });

  it("keeps a lone leading backslash escape in inline code", () => {
    expect(toSpeech("Match `\\d+` here", "en")).toBe("Match \\d+ here.");
  });

  it("does not apply emphasis replacements to inline code", () => {
    expect(toSpeech("Compute `2**3**2` and edit `src/pkg/__init__.py`", "en")).toBe(
      "Compute 2**3**2 and edit __init__.py.",
    );
  });

  it("keeps expressions, regexes and link-like inline code intact", () => {
    expect(toSpeech("Compute `6/2`, `a/b` and `/foo/i`", "en")).toBe(
      "Compute 6/2, a/b and /foo/i.",
    );
    expect(toSpeech("Call `handlers[i](event)` next", "en")).toBe(
      "Call handlers[i](event) next.",
    );
  });

  it("keeps the inline-code placeholder bounded for control-character replies", () => {
    expect(toSpeech("\u0000".repeat(32_768) + "Done.", "en")).toBe("Done.");
    expect(toSpeech("\u0000".repeat(4_096), "en")).toBe("");
    expect(toSpeech("Changed `\u0000src/a/b.ts\u0000` and \u0000 done.", "en")).toBe(
      "Changed b.ts and done.",
    );
  });

  it("speaks UNC, relative-prefix and extensionless multi-slash paths but keeps arithmetic", () => {
    expect(
      toSpeech(
        "Open `\\\\server\\share\\file.txt`, `./run`, `../lib/util`, `~/notes` and `src/components/Button`",
        "en",
      ),
    ).toBe("Open file.txt, run, util, notes and Button.");
    expect(toSpeech("Divide `6/2/3` and `a/b`", "en")).toBe("Divide 6/2/3 and a/b.");
  });
});

describe("buildClaudeSpawn", () => {
  it("routes claude through cmd.exe on Windows with cmd-quoted arguments", () => {
    const launch = buildClaudeSpawn(
      ["-p", "--tools", "", "--mcp-config", '{"mcpServers":{}}', "--system-prompt-file", "C:\\Users\\A B\\prompt.txt"],
      "win32",
    );
    expect(launch).toEqual({
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '"claude -p --tools "" --mcp-config "{""mcpServers"":{}}" --system-prompt-file "C:\\Users\\A B\\prompt.txt""',
      ],
      windowsVerbatimArguments: true,
    });
  });

  it("spawns claude directly off Windows", () => {
    const args = ["-p", "--system-prompt-file", "/tmp/prompt.txt"];
    expect(buildClaudeSpawn(args, "linux")).toEqual({ command: "claude", args });
  });
});

describe.skipIf(process.platform === "win32")("speechText with OMC_VOICE_REWRITE=model", () => {
  let dir: string;
  let fakeBin: string;
  let savedPath: string | undefined;

  // A stand-in `claude` on PATH: records argv, stdin, DISABLE_OMC and CLAUDE_CODE_DISABLE_CLAUDE_MDS, then prints `reply`.
  function installFakeClaude(body: string): void {
    writeFileSync(
      join(fakeBin, "claude"),
      `#!/bin/sh\n` +
        `for a in "$@"; do printf '%s\\0' "$a"; done > '${join(dir, "argv")}'\n` +
        `cat > '${join(dir, "stdin")}'\n` +
        `printf '%s' "$DISABLE_OMC" > '${join(dir, "disable")}'\n` +
        `printf '%s' "$CLAUDE_CODE_DISABLE_CLAUDE_MDS" > '${join(dir, "disable-mds")}'\n` +
        `while [ "$#" -gt 0 ]; do\n` +
        `  if [ "$1" = "--system-prompt-file" ] && [ "$#" -ge 2 ]; then cp "$2" '${join(dir, "prompt")}'; fi\n` +
        `  shift\n` +
        `done\n` +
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

  it("uses the model reply and calls claude -p with the rewrite prompt, DISABLE_OMC=1 and CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", async () => {
    installFakeClaude("printf 'Spoken reply.\\n'");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(out).toBe("Spoken reply.");
    const argv = readFileSync(join(dir, "argv"), "utf8").split("\0");
    // The same restriction set as the provider advisor: no tools, no project or user settings, no slash commands, no MCP servers.
    expect(argv).toEqual([
      "-p",
      "--model",
      "haiku",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--permission-mode",
      "plan",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--system-prompt-file",
      expect.stringContaining("omc-speech-"),
      "",
    ]);
    expect(readFileSync(join(dir, "prompt"), "utf8")).toBe(SPEECH_REWRITE_PROMPT);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("Changed `src/a/b/c.ts`.");
    expect(readFileSync(join(dir, "disable"), "utf8")).toBe("1");
    expect(readFileSync(join(dir, "disable-mds"), "utf8")).toBe("1");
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

  it("runs claude in an empty directory, not in the caller's working directory", async () => {
    installFakeClaude("pwd > '" + join(dir, "cwd") + "'\nprintf 'Spoken reply.\\n'");
    await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(readFileSync(join(dir, "cwd"), "utf8").trim()).not.toBe(process.cwd());
  });

  it("falls back to the deterministic text when the model reply is larger than the output limit", async () => {
    installFakeClaude("head -c 40000 /dev/zero | tr '\\0' a");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(out).toBe("Changed c.ts.");
  });

  it("kills the whole process group, not only the shell, when claude runs past the timeout", async () => {
    const grandchild = join(dir, "grandchild");
    installFakeClaude(`sleep 30 & echo $! > '${grandchild}'\nwait`);
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", {
      env: modelEnv(),
      timeoutMs: 300,
    });
    expect(out).toBe("Changed c.ts.");
    const pid = Number(readFileSync(grandchild, "utf8"));
    expect(await waitForProcessGone(pid, 3000)).toBe(true);
  });

  it("falls back to the deterministic text when claude exits 0 with no output", async () => {
    installFakeClaude("exit 0");
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    expect(out).toBe("Changed c.ts.");
  });

  it("falls back to the deterministic text when claude is not on PATH", async () => {
    const emptyBin = join(dir, "empty");
    mkdirSync(emptyBin);
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", {
      env: { ...process.env, PATH: emptyBin, OMC_VOICE_REWRITE: "model" },
    });
    expect(out).toBe("Changed c.ts.");
  });

  it("does not call claude for a reply with no prose", async () => {
    installFakeClaude("printf 'Spoken reply.\\n'");
    const out = await speechText("```ts\nx\n```", "en", { env: modelEnv() });
    expect(out).toBe("");
    expect(existsSync(join(dir, "argv"))).toBe(false);
  });

  it("falls back to the deterministic text when claude exits before reading its input", async () => {
    writeFileSync(join(fakeBin, "claude"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(fakeBin, "claude"), 0o755);
    // Larger than the pipe buffer, so the write to stdin fails with EPIPE.
    const out = await speechText("Changed `src/a/b/c.ts`.\n```\n" + "x\n".repeat(100_000) + "```", "en", {
      env: modelEnv(),
    });
    expect(out).toBe("Changed c.ts. Code block, 100000 lines.");
  });

  it("stops the rewrite process when stdin closes early and the reply overflows the pipe", async () => {
    const pidFile = join(dir, "child-pid");
    writeFileSync(
      join(fakeBin, "claude"),
      `#!/bin/sh\necho $$ > '${pidFile}'\nexec 0<&-\nsleep 30\n`,
    );
    chmodSync(join(fakeBin, "claude"), 0o755);
    const out = await speechText("Changed `src/a/b/c.ts`.\n```\n" + "x\n".repeat(100_000) + "```", "en", {
      env: modelEnv(),
      timeoutMs: 10_000,
    });
    expect(out).toBe("Changed c.ts. Code block, 100000 lines.");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(await waitForProcessGone(pid, 3000)).toBe(true);
  });

  it.skipIf(isRoot)("returns the reply when the temporary directory cannot be removed", async () => {
    // The directory keeps a file and loses write permission, so removing it fails.
    installFakeClaude(`touch keep\npwd > '${join(dir, "cwd")}'\nchmod 500 .\nprintf 'Spoken reply.\\n'`);
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: modelEnv() });
    const speechDir = readFileSync(join(dir, "cwd"), "utf8").trim();
    chmodSync(speechDir, 0o700);
    rmSync(speechDir, { recursive: true, force: true });
    expect(out).toBe("Spoken reply.");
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
