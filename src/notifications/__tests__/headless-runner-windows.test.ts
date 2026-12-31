import { describe, it, expect, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { runHeadlessTurn } from "../headless-runner.js";

// process.platform is replaced with win32 and COMSPEC with a stand-in for cmd.exe. The stand-in records its arguments
// (NUL separated) and its stdin, then prints a fixed answer, so the test checks what cmd.exe would be handed.
describe("headless runner on Windows", () => {
  it("starts claude through cmd.exe with every argument quoted, and sends the prompt over stdin, not in the command line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-"));
    const argsFile = join(dir, "cmd-args");
    const stdinFile = join(dir, "cmd-stdin");
    const comSpec = join(dir, "cmd");
    writeFileSync(
      comSpec,
      ["#!/bin/sh", `printf '%s\\0' "$@" > '${argsFile}'`, `cat > '${stdinFile}'`, "printf 'stub answer'", ""].join("\n"),
    );
    chmodSync(comSpec, 0o755);
    const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    vi.stubEnv("COMSPEC", comSpec);
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      // A multi-line prompt with cmd.exe metacharacters: it cannot pass through a command line, so it must reach stdin unchanged.
      const prompt = 'look at the issue\n--dangerously-skip-permissions & "quoted" %PATH%';
      const result = await runHeadlessTurn({
        routeKey: "owner/repo#issue:12",
        prompt,
        cwd: dir,
        sessionsFile: join(dir, "sessions.json"),
        claudeCommand: "claude",
      });

      expect(result).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
      const argv = readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
      expect(argv).toHaveLength(4);
      expect(argv.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(argv[3]).toMatch(
        /^claude --print --tools Read,Grep,Glob --allowedTools "Read\(\.\/\*\*\)" --permission-mode dontAsk --permission-prompts none --strict-mcp-config --setting-sources project --session-id [0-9a-f-]{36}$/,
      );
      expect(argv.join("\0")).not.toContain("look at the issue");
      expect(readFileSync(stdinFile, "utf8")).toBe(prompt);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * A cmd.exe stand-in for a run with an appended prompt. It takes the command line from its 4th argument, copies the file
 * that `--append-system-prompt-file` names to `copied` while the file still exists, writes that path to `pathFile`, then
 * runs `tail`. `set -f` keeps the quoted words of the command line from being globbed.
 */
function promptFileStub(dir: string, tail: string[]): { comSpec: string; copied: string; pathFile: string } {
  const copied = join(dir, "copied-prompt");
  const pathFile = join(dir, "prompt-path");
  const comSpec = join(dir, "cmd");
  writeFileSync(
    comSpec,
    [
      "#!/bin/sh",
      "set -f",
      "previous=",
      "for word in $4; do",
      `  if [ "$previous" = "--append-system-prompt-file" ]; then cp "$word" '${copied}'; printf '%s' "$word" > '${pathFile}'; fi`,
      '  previous="$word"',
      "done",
      `cat > '${join(dir, "cmd-stdin")}'`,
      ...tail,
      "",
    ].join("\n"),
  );
  chmodSync(comSpec, 0o755);
  return { comSpec, copied, pathFile };
}

/** Runs `body` with Windows as the platform and `comSpec` as cmd.exe. The platform is restored when `body` settles. */
async function onWindows<T>(comSpec: string, body: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  vi.stubEnv("COMSPEC", comSpec);
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  }
}

describe("headless runner on Windows with a multi-line appended prompt", () => {
  const appendSystemPrompt = "channel memory\nsecond line: --dangerously-skip-permissions & %PATH%";
  const runOptions = (dir: string, signal?: AbortSignal) => ({
    routeKey: "owner/repo#issue:12",
    prompt: "what changed?",
    cwd: dir,
    sessionsFile: join(dir, "sessions.json"),
    claudeCommand: "claude",
    appendSystemPrompt,
    signal,
  });

  it("passes the prompt in a file and removes the file and its directory after a successful run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const stub = promptFileStub(dir, ["printf 'stub answer'"]);
      const result = await onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir)));

      expect(result).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
      expect(readFileSync(stub.copied, "utf8")).toBe(appendSystemPrompt);
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
      expect(existsSync(dirname(promptFile))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes the file and its directory after a failed run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const stub = promptFileStub(dir, ["printf 'stub failure' >&2", "exit 3"]);
      const result = await onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir)));

      expect(result).toMatchObject({ ok: false, aborted: false, exitCode: 3 });
      expect(readFileSync(stub.copied, "utf8")).toBe(appendSystemPrompt);
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
      expect(existsSync(dirname(promptFile))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes the file and its directory when the run is aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const stub = promptFileStub(dir, ["exec sleep 30"]);
      const controller = new AbortController();
      const run = onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir, controller.signal)));
      await vi.waitFor(() => expect(existsSync(stub.pathFile)).toBe(true));
      controller.abort();

      expect(await run).toEqual({ ok: false, aborted: true });
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
      expect(existsSync(dirname(promptFile))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
