import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { killProcessTree } from "../../platform/process-utils.js";
import { runHeadlessTurn } from "../headless-runner.js";

// Windows ends a run's tree with taskkill /T /F. These tests run on POSIX, so the stand-in tree is ended here instead: the root
// pid passed in, and the pids the stand-in wrote to `standIn.pidFiles`, are all signalled.
const standIn = vi.hoisted(() => ({ pidFiles: [] as string[] }));
vi.mock("../../platform/process-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/process-utils.js")>()),
  killProcessTree: vi.fn(async (pid: number) => {
    const recorded = standIn.pidFiles.flatMap((file) =>
      existsSync(file) ? readFileSync(file, "utf8").split(/\s+/).filter(Boolean).map(Number) : [],
    );
    for (const target of [pid, ...recorded]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // already gone
      }
    }
    return true;
  }),
}));

beforeEach(() => {
  standIn.pidFiles.length = 0;
});

afterEach(() => {
  vi.mocked(killProcessTree).mockClear();
});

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
 * that `--append-system-prompt-file` names to `copied` while the file still exists, writes that path to `pathFile`, writes the
 * command line to `commandLine`, then runs `tail`. `set -f` keeps the quoted words of the command line from being globbed.
 */
function promptFileStub(
  dir: string,
  tail: string[],
): { comSpec: string; copied: string; pathFile: string; commandLine: string } {
  const copied = join(dir, "copied-prompt");
  const pathFile = join(dir, "prompt-path");
  const commandLine = join(dir, "command-line");
  const comSpec = join(dir, "cmd");
  writeFileSync(
    comSpec,
    [
      "#!/bin/sh",
      "set -f",
      `printf '%s' "$4" > '${commandLine}'`,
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
  return { comSpec, copied, pathFile, commandLine };
}

/**
 * A tail for a stand-in that starts a grandchild, as claude does under cmd.exe. It writes its own pid to `rootPidFile`, and the
 * pid of the grandchild to `grandchildPidFile`, then waits for it.
 */
function treeTail(dir: string): { tail: string[]; rootPidFile: string; grandchildPidFile: string } {
  const rootPidFile = join(dir, "root-pid");
  const grandchildPidFile = join(dir, "grandchild-pid");
  return {
    tail: [`printf '%s' $$ > '${rootPidFile}'`, `sleep 30 & printf '%s' $! > '${grandchildPidFile}'`, "wait"],
    rootPidFile,
    grandchildPidFile,
  };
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

describe("headless runner on Windows with an appended prompt", () => {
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

  it("passes a single-line appended prompt in a file, so cmd.exe never sees its %NAME% or its dashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const line = "remember %PATH% and --dangerously-skip-permissions";
      const stub = promptFileStub(dir, ["printf 'stub answer'"]);
      const result = await onWindows(stub.comSpec, () => runHeadlessTurn({ ...runOptions(dir), appendSystemPrompt: line }));

      expect(result).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
      expect(readFileSync(stub.copied, "utf8")).toBe(line);
      const commandLine = readFileSync(stub.commandLine, "utf8");
      expect(commandLine).toContain("--append-system-prompt-file");
      expect(commandLine).not.toContain("%PATH%");
      expect(commandLine).not.toContain("dangerously-skip-permissions");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes the prompt in a file and removes the file and its directory after a failed run", async () => {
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

  it("ends the whole tree once, and removes the prompt file, when the run is aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const tree = treeTail(dir);
      const stub = promptFileStub(dir, tree.tail);
      standIn.pidFiles.push(tree.grandchildPidFile);
      const controller = new AbortController();
      const run = onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir, controller.signal)));
      await vi.waitFor(() => expect(readFileSync(tree.grandchildPidFile, "utf8")).toMatch(/^\d+$/));
      controller.abort();

      expect(await run).toEqual({ ok: false, aborted: true });
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      expect(killProcessTree).toHaveBeenCalledWith(Number(readFileSync(tree.rootPidFile, "utf8")), "SIGKILL");
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
      expect(existsSync(dirname(promptFile))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends the whole tree once when the run exceeds its time limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const tree = treeTail(dir);
      const stub = promptFileStub(dir, tree.tail);
      standIn.pidFiles.push(tree.grandchildPidFile);
      const run = onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir)));
      await vi.waitFor(() => expect(readFileSync(tree.grandchildPidFile, "utf8")).toMatch(/^\d+$/));
      vi.advanceTimersByTime(300_000);

      expect(await run).toEqual({
        ok: false,
        aborted: false,
        exitCode: null,
        error: "claude run timed out after 300000 ms",
      });
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      expect(killProcessTree).toHaveBeenCalledWith(Number(readFileSync(tree.rootPidFile, "utf8")), "SIGKILL");
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("settles the run when taskkill fails and a child of the shell still holds its output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    const tree = treeTail(dir);
    try {
      const stub = promptFileStub(dir, tree.tail);
      const controller = new AbortController();
      // taskkill fails: only the root pid is signalled, so the grandchild keeps the output pipes open.
      vi.mocked(killProcessTree).mockImplementationOnce(async (pid: number) => {
        process.kill(pid, "SIGKILL");
        return false;
      });
      const run = onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir, controller.signal)));
      await vi.waitFor(() => expect(readFileSync(tree.grandchildPidFile, "utf8")).toMatch(/^\d+$/));
      controller.abort();

      const outcome = await Promise.race([run, new Promise<"unsettled">((resolve) => setTimeout(() => resolve("unsettled"), 5_000))]);
      expect(outcome).toEqual({ ok: false, aborted: true });
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      try {
        process.kill(Number(readFileSync(tree.grandchildPidFile, "utf8")), "SIGKILL");
      } catch {
        // already gone
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("fails a run whose output exceeds the limit, even when it exits with code 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-headless-win-prompt-"));
    try {
      const stub = promptFileStub(dir, ["head -c 1100000 /dev/zero | tr '\\0' a", "exit 0"]);
      const result = await onWindows(stub.comSpec, () => runHeadlessTurn(runOptions(dir)));

      expect(result).toEqual({
        ok: false,
        aborted: false,
        exitCode: null,
        error: "claude run printed more than 1048576 bytes",
      });
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      const promptFile = readFileSync(stub.pathFile, "utf8");
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
