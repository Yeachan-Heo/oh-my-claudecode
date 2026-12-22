import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { routeSessionId, runHeadlessTurn, takeProviderAuthEnv, type HeadlessRunOptions } from "../headless-runner.js";

// The stand-in for `claude --print`: it appends its arguments to a log (one NUL-terminated field per argument,
// records separated by 0x1e) and answers with a fixed line. While the `fail` file exists it exits with code 1.
let dir: string;
let log: string;
let options: HeadlessRunOptions;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-headless-"));
  log = join(dir, "calls.log");
  const stub = join(dir, "claude");
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      `printf '%s\\0' "$@" >> '${log}'`,
      `printf '\\036' >> '${log}'`,
      `if [ -f '${join(dir, "fail")}' ]; then echo boom >&2; exit 1; fi`,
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

describe("headless runner", () => {
  it("runs claude --print with the route's session id, the permission and tool flags, and the prompt last", async () => {
    const id = routeSessionId(options.routeKey);

    const result = await runHeadlessTurn(options);

    expect(result).toEqual({ ok: true, exitCode: 0, stdout: "stub answer" });
    expect(calls()).toEqual([
      ["--print", "--permission-prompts", "none", "--allowedTools", "Read,Grep,Glob", "--session-id", id, "--", "look at the issue"],
    ]);
  });

  it("resumes the same session for the next event on the same route", async () => {
    const id = routeSessionId(options.routeKey);

    await runHeadlessTurn(options);
    await runHeadlessTurn({ ...options, prompt: "and the reply" });

    expect(calls()).toHaveLength(2);
    expect(calls()[1]).toEqual([
      "--print", "--permission-prompts", "none", "--allowedTools", "Read,Grep,Glob", "--resume", id, "--", "and the reply",
    ]);
  });

  it("starts the session again when the first run of a route failed, since that session never started", async () => {
    const id = routeSessionId(options.routeKey);
    writeFileSync(join(dir, "fail"), "");

    const failed = await runHeadlessTurn(options);
    expect(failed).toEqual({ ok: false, exitCode: 1, error: "boom" });

    rmSync(join(dir, "fail"));
    await runHeadlessTurn(options);
    expect(calls()[1]).toContain("--session-id");
    expect(calls()[1]).toContain(id);
  });

  it("keeps a session per route and derives the id from the route key", () => {
    const first = routeSessionId("owner/repo#issue:12");
    expect(first).toBe(routeSessionId("owner/repo#issue:12"));
    expect(first).not.toBe(routeSessionId("owner/repo#pr:12"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("passes only the tools it is given, comma-joined", async () => {
    await runHeadlessTurn({ ...options, allowedTools: ["Read", "Edit"] });

    expect(calls()[0]).toEqual(expect.arrayContaining(["--allowedTools", "Read,Edit"]));
  });

  it("gives a run with an empty tool list no tools, no MCP servers, no skills or commands and no user settings: --tools with an empty value, --strict-mcp-config, --disallowedTools for MCP tools, --disable-slash-commands and --setting-sources with an empty value", async () => {
    await runHeadlessTurn({ ...options, allowedTools: [] });

    expect(calls()).toEqual([
      [
        "--print",
        "--permission-prompts",
        "none",
        "--tools",
        "",
        "--strict-mcp-config",
        "--disallowedTools",
        "mcp__*",
        "--disable-slash-commands",
        "--setting-sources",
        "",
        "--session-id",
        routeSessionId(options.routeKey),
        "--",
        "look at the issue",
      ],
    ]);
  });

  it("refuses a tool name that would split into two tools", () => {
    expect(() => runHeadlessTurn({ ...options, allowedTools: ["Read,Bash"] })).toThrow();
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
});
