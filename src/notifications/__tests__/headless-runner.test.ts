import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runHeadlessTurn, takeProviderAuthEnv, type HeadlessRunOptions } from "../headless-runner.js";

// The stand-in for `claude --print`. Like the real CLI it keeps one transcript per session in `sessions/`: a session
// id that already has a transcript is refused, and `--resume` of a missing session fails. Each run appends its
// arguments to a log (one NUL-terminated field per argument, records separated by 0x1e) and answers with a fixed line.
// While the `fail` file exists, the run writes its transcript and then exits with code 1, as a run whose API call
// failed does. While the `slow` file exists, the run sleeps until it is killed.
let dir: string;
let log: string;
let sessionsDir: string;
let options: HeadlessRunOptions;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-headless-"));
  log = join(dir, "calls.log");
  sessionsDir = join(dir, "sessions");
  const stub = join(dir, "claude");
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      `printf '%s\\0' "$@" >> '${log}'`,
      `printf '\\036' >> '${log}'`,
      `printf '%s' "\${CLAUDE_CODE_DISABLE_ATTACHMENTS:-unset}" > '${join(dir, "attachments")}'`,
      'mode=""; id=""; prev=""',
      'for arg in "$@"; do',
      '  case "$prev" in',
      '    --session-id) mode=new; id="$arg" ;;',
      '    --resume) mode=resume; id="$arg" ;;',
      "  esac",
      '  prev="$arg"',
      "done",
      'if [ "$mode" = new ]; then',
      `  if [ -e '${sessionsDir}'/"$id" ]; then echo "Error: Session ID $id is already in use." >&2; exit 1; fi`,
      `  mkdir -p '${sessionsDir}'; : > '${sessionsDir}'/"$id"`,
      "fi",
      `if [ "$mode" = resume ] && [ ! -e '${sessionsDir}'/"$id" ]; then echo "No conversation found with session ID $id" >&2; exit 1; fi`,
      `if [ -f '${join(dir, "fail")}' ]; then echo boom >&2; exit 1; fi`,
      `if [ -f '${join(dir, "slow")}' ]; then exec sleep 30; fi`,
      'echo "stub answer"',
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  options = {
    routeKey: "owner/repo#issue:12",
    prompt: "look at the issue",
    cwd: dir,
    sessionsFile: join(dir, "sessions.json"),
    claudeCommand: stub,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// The argument vectors of every stub run, oldest first.
function calls(): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf-8")
    .split("\x1e")
    .filter((record) => record.length > 0)
    .map((record) => record.split("\0").slice(0, -1));
}

// The session id a run was started with, or resumed with.
function sessionOf(args: string[]): string {
  const flag = args.includes("--resume") ? "--resume" : "--session-id";
  return args[args.indexOf(flag) + 1];
}

describe("headless runner", () => {
  it("starts a session with a random id, and runs claude --print with only the given tools, no MCP servers and no user settings", async () => {
    const result = await runHeadlessTurn(options);

    expect(result).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
    const [args] = calls();
    const id = sessionOf(args);
    expect(id).toMatch(UUID);
    expect(args).toEqual([
      "--print",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "Read(./**)",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--session-id",
      id,
      "--",
      "look at the issue",
    ]);
  });

  it("resumes the session for the next event on the same route in the same directory", async () => {
    await runHeadlessTurn(options);
    const id = sessionOf(calls()[0]);

    await runHeadlessTurn({ ...options, prompt: "and the reply" });

    expect(calls()).toHaveLength(2);
    expect(calls()[1]).toEqual([
      "--print",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "Read(./**)",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--resume",
      id,
      "--",
      "and the reply",
    ]);
  });

  it("passes the prompt after --, so a prompt that starts with a dash is never read as an option", async () => {
    await runHeadlessTurn({ ...options, prompt: "--dangerously-skip-permissions" });

    expect(calls()[0].slice(-2)).toEqual(["--", "--dangerously-skip-permissions"]);
  });

  it("runs claude with file attachments off, so an @path in the prompt is read as text, not attached as a file", async () => {
    await runHeadlessTurn({ ...options, prompt: "see @/etc/passwd" });

    expect(readFileSync(join(dir, "attachments"), "utf-8")).toBe("1");
  });

  it("starts a new session after a first run failed, even though that run had already written its transcript", async () => {
    writeFileSync(join(dir, "fail"), "");
    const failed = await runHeadlessTurn(options);
    expect(failed).toEqual({ ok: false, aborted: false, exitCode: 1, error: "boom" });

    rmSync(join(dir, "fail"));
    const retried = await runHeadlessTurn(options);

    expect(retried).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
    expect(calls()[1]).toContain("--session-id");
    expect(sessionOf(calls()[1])).not.toBe(sessionOf(calls()[0]));
  });

  it("forgets a session that fails to resume, so the route starts a new one instead of failing on every event", async () => {
    await runHeadlessTurn(options);
    rmSync(sessionsDir, { recursive: true, force: true });

    const lost = await runHeadlessTurn({ ...options, prompt: "again" });
    expect(lost).toMatchObject({ ok: false, aborted: false });
    const next = await runHeadlessTurn({ ...options, prompt: "and again" });

    expect(next).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
    expect(calls()[2]).toContain("--session-id");
  });

  it("rejects with both errors when the record of a session that failed to resume cannot be removed", async () => {
    const state = join(dir, "state");
    const sessionsFile = join(state, "sessions.json");
    mkdirSync(state);
    await runHeadlessTurn({ ...options, sessionsFile });
    const breaking = join(dir, "claude-breaking");
    // The run replaces the directory of the sessions file with a plain file, so the rewrite after it fails.
    writeFileSync(breaking, `#!/bin/sh\nrm -r '${state}'\n: > '${state}'\necho boom >&2\nexit 1\n`);
    chmodSync(breaking, 0o755);

    await expect(runHeadlessTurn({ ...options, claudeCommand: breaking, sessionsFile }))
      .rejects.toThrow(/^headless run failed: boom; the session record of owner\/repo#issue:12 could not be removed: /);
  });

  it("still gives the answer of a finished first run whose session cannot be recorded, with a warning", async () => {
    const state = join(dir, "state");
    const breaking = join(dir, "claude-breaking");
    writeFileSync(breaking, `#!/bin/sh\n: > '${state}'\necho done\n`);
    chmodSync(breaking, 0o755);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await runHeadlessTurn({ ...options, claudeCommand: breaking, sessionsFile: join(state, "sessions.json") }))
        .toEqual({ ok: true, exitCode: 0, stdout: "done" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("the session of owner/repo#issue:12 could not be recorded: "));
    } finally {
      warn.mockRestore();
    }
  });

  it("does not resume a session that was started in another directory", async () => {
    await runHeadlessTurn(options);
    const other = join(dir, "other");
    mkdirSync(other);

    await runHeadlessTurn({ ...options, cwd: other });

    expect(calls()[1]).toContain("--session-id");
    expect(sessionOf(calls()[1])).not.toBe(sessionOf(calls()[0]));
  });

  it("passes only the tools it is given, comma-joined, to --tools and --allowedTools", async () => {
    await runHeadlessTurn({ ...options, allowedTools: ["Read", "Edit"] });

    expect(calls()[0]).toEqual(expect.arrayContaining(["--tools", "Read,Edit", "--allowedTools", "Read(./**),Edit"]));
  });

  it("gives a run with an empty tool list no tools, no MCP servers, no skills or commands and no user settings: --tools with an empty value, --strict-mcp-config, --disallowedTools for MCP tools, --disable-slash-commands and --setting-sources with an empty value", async () => {
    await runHeadlessTurn({ ...options, allowedTools: [] });

    const [args] = calls();
    expect(args).toEqual([
      "--print",
      "--tools",
      "",
      "--disallowedTools",
      "mcp__*",
      "--disable-slash-commands",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--session-id",
      sessionOf(args),
      "--",
      "look at the issue",
    ]);
  });

  it("refuses a tool entry that is not a plain tool name, so a pattern or a list never reaches --tools", () => {
    expect(() => runHeadlessTurn({ ...options, allowedTools: ["Read,Bash"] })).toThrow();
    expect(() => runHeadlessTurn({ ...options, allowedTools: ["Bash(git log:*)"] })).toThrow();
    expect(() => runHeadlessTurn({ ...options, allowedTools: [""] })).toThrow();
    expect(calls()).toEqual([]);
  });

  it("ends the options before the prompt, so a prompt that starts with a dash is text and not a flag", async () => {
    await runHeadlessTurn({ ...options, prompt: "--dangerously-skip-permissions" });
    await runHeadlessTurn({ ...options, prompt: "/compact" });

    expect(calls().map((args) => args.slice(-2))).toEqual([
      ["--", "--dangerously-skip-permissions"],
      ["--", "/compact"],
    ]);
  });

  it("gives the run the environment it is passed, over the inherited one", async () => {
    const envStub = join(dir, "claude-env");
    const envFile = join(dir, "env.txt");
    writeFileSync(envStub, `#!/bin/sh\nprintf '%s' "\${ANTHROPIC_API_KEY:-unset}" > '${envFile}'\necho ok\n`);
    chmodSync(envStub, 0o755);

    await runHeadlessTurn({ ...options, claudeCommand: envStub, env: { ANTHROPIC_API_KEY: "sk-test" } });

    expect(readFileSync(envFile, "utf-8")).toBe("sk-test");
  });

  it("takes the provider credentials out of an environment and returns them", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "sk-test",
      AWS_REGION: "eu-central-1",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-test",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AWS_BEARER_TOKEN_BEDROCK: "bedrock-test",
      ANTHROPIC_MODEL: "model-test",
      ANTHROPIC_VERTEX_BASE_URL: "https://vertex.test",
    };

    expect(takeProviderAuthEnv(env)).toEqual({
      ANTHROPIC_API_KEY: "sk-test",
      AWS_REGION: "eu-central-1",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-test",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AWS_BEARER_TOKEN_BEDROCK: "bedrock-test",
      ANTHROPIC_MODEL: "model-test",
      ANTHROPIC_VERTEX_BASE_URL: "https://vertex.test",
    });
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("gives a run the provider variables it is passed, and writes no credential to the sessions file", async () => {
    const envStub = join(dir, "claude-provider");
    const envFile = join(dir, "provider.txt");
    writeFileSync(envStub, `#!/bin/sh\nprintf '%s\\n' "\${ANTHROPIC_FOUNDRY_API_KEY:-unset}" "\${ANTHROPIC_CUSTOM_HEADERS:-unset}" > '${envFile}'\necho ok\n`);
    chmodSync(envStub, 0o755);
    const env = takeProviderAuthEnv({ ANTHROPIC_FOUNDRY_API_KEY: "foundry-test", ANTHROPIC_CUSTOM_HEADERS: "x-key: headers-test" });

    await runHeadlessTurn({ ...options, claudeCommand: envStub, env });

    expect(readFileSync(envFile, "utf-8")).toBe("foundry-test\nx-key: headers-test\n");
    expect(readFileSync(options.sessionsFile, "utf-8")).not.toMatch(/foundry-test|headers-test/);
  });

  it("refuses a sessions file that cannot be read, so a broken file cannot start a second session", () => {
    writeFileSync(options.sessionsFile, "{not json");

    expect(() => runHeadlessTurn(options)).toThrow();
    expect(calls()).toEqual([]);
  });

  it("kills a run that is aborted, resolves as aborted, and records no session", async () => {
    writeFileSync(join(dir, "slow"), "");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    const result = await runHeadlessTurn({ ...options, signal: controller.signal });

    expect(result).toEqual({ ok: false, aborted: true });
    expect(existsSync(options.sessionsFile)).toBe(false);
  });

  it("starts no run when its signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    expect(await runHeadlessTurn({ ...options, signal: controller.signal })).toEqual({ ok: false, aborted: true });
    expect(calls()).toEqual([]);
  });
});
