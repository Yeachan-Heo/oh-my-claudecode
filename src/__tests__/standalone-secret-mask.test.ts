import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The standalone hook templates run against a lib directory copied from scripts/lib, as the installer lays them out, with the
// secret store in a temporary OMC_HOME. The value in the store must not reach any hook answer, note or state file.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TEMPLATE_DIR = join(REPO_ROOT, "templates", "hooks");
const SCRIPT_LIB = join(REPO_ROOT, "scripts", "lib");
const SECRET = "sk-live-7f3a9c2e41";
const MASK = "[REDACTED]";
const DEV_ANSWER = { continue: true, suppressOutput: true };
const WITHHELD =
  'Tool output withheld: it cannot be masked for stored secrets, so it is not passed on. Run "omc update" or reinstall OMC to fix it.';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Sandbox {
  root: string;
  hooks: string;
  cwd: string;
}

function sandbox({ omitSecretLiterals = false }: { omitSecretLiterals?: boolean } = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "omc-secret-mask-"));
  roots.push(root);
  const hooks = join(root, "hooks");
  const lib = join(hooks, "lib");
  mkdirSync(lib, { recursive: true });
  cpSync(SCRIPT_LIB, lib, { recursive: true });
  if (omitSecretLiterals) rmSync(join(lib, "secret-literals.mjs"));
  for (const hook of ["post-tool-use.mjs", "post-tool-use-failure.mjs"]) {
    cpSync(join(TEMPLATE_DIR, hook), join(hooks, hook));
  }
  const store = join(root, "omc-home", "secrets");
  mkdirSync(store, { recursive: true });
  writeFileSync(
    join(store, "store.json"),
    JSON.stringify({
      version: 1,
      entries: [{ name: "API_KEY", kind: "protected", value: SECRET, allowedHosts: [], updatedAt: "2026-12-25T00:00:00.000Z" }],
      requests: [],
      nonces: [],
    }),
  );
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  return { root, hooks, cwd };
}

function runHook(
  sb: Sandbox,
  hook: string,
  payload: Record<string, unknown>,
  enableTools?: string,
  disableTools?: string,
  redactOutput?: string,
): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("OMC_") || key === "DISABLE_OMC") delete env[key];
  }
  const home = join(sb.root, "home");
  Object.assign(env, { HOME: home, USERPROFILE: home, OMC_HOME: join(sb.root, "omc-home") });
  if (enableTools !== undefined) env.OMC_ENABLE_TOOLS = enableTools;
  if (disableTools !== undefined) env.OMC_DISABLE_TOOLS = disableTools;
  if (redactOutput !== undefined) env.OMC_REDACT_TOOL_OUTPUT = redactOutput;
  const result = spawnSync(process.execPath, [join(sb.hooks, hook)], {
    input: JSON.stringify({ cwd: sb.cwd, ...payload }),
    env,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/** Files under the sandbox that hold the stored value. The store itself holds it by design and is skipped. */
function filesHoldingSecret(root: string): string[] {
  const store = join(root, "omc-home", "secrets", "store.json");
  return filesUnder(root).filter((file) => file !== store && readFileSync(file, "utf8").includes(SECRET));
}

describe("post-tool-use template with stored secrets", () => {
  it.each([["unset", undefined], ["empty", ""], ["0", "0"]])("replaces a tool result that holds a stored value when the switch is %s, in the verifier's field", (_name, redactOutput) => {
    const sb = sandbox();
    const out = JSON.parse(
      runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_input: { command: "env" }, tool_response: `token=${SECRET} ok` }, "secrets", undefined, redactOutput),
    );
    expect(out.hookSpecificOutput).toEqual({ hookEventName: "PostToolUse", updatedToolOutput: `token=${MASK} ok` });
    expect(filesHoldingSecret(sb.root)).toEqual([]);
  });

  it("writes the notes from the masked text", () => {
    const sb = sandbox();
    const out = runHook(
      sb,
      "post-tool-use.mjs",
      { tool_name: "Task", tool_input: {}, tool_response: `done <remember>key is ${SECRET}</remember>` },
      "secrets",
    );
    expect(out).not.toContain(SECRET);
    expect(filesHoldingSecret(sb.root)).toEqual([]);
    const notepad = filesUnder(sb.root).find((file) => file.endsWith("notepad.md"));
    if (!notepad) throw new Error("the remember tag wrote no notepad.md");
    expect(readFileSync(notepad, "utf8")).toContain(`key is ${MASK}`);
  });

  it("answers as before when the secrets group is off", () => {
    const sb = sandbox();
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_response: `token=${SECRET}` }, undefined, undefined, "0");
    expect(JSON.parse(out)).toEqual(DEV_ANSWER);
  });

  it("keeps a credential pattern as the host sent it when the switch is unset and the secrets group is off", () => {
    const sb = sandbox();
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_response: "token=sk-live-abcdef123456" });
    expect(JSON.parse(out)).toEqual(DEV_ANSWER);
  });

  it("masks the credential pattern when OMC_REDACT_TOOL_OUTPUT is 1 and the secrets group is off", () => {
    const sb = sandbox();
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_response: "token=sk-live-abcdef123456" }, undefined, undefined, "1");
    expect(out).not.toContain("abcdef123456");
    expect(JSON.parse(out).hookSpecificOutput.updatedToolOutput).toBe("token=sk-***");
  });

  it("withholds the result when secret-literals.mjs is not copied beside the hook", () => {
    const sb = sandbox({ omitSecretLiterals: true });
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_response: `token=${SECRET}` }, "secrets");
    expect(JSON.parse(out)).toEqual({
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: WITHHELD },
    });
    expect(out).not.toContain(SECRET);
  });

  it("withholds an MCP result as a text block when secret-literals.mjs is not copied beside the hook", () => {
    const sb = sandbox({ omitSecretLiterals: true });
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "mcp__srv__run", tool_response: `token=${SECRET}` }, "secrets");
    expect(JSON.parse(out)).toEqual({
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: [{ type: "text", text: WITHHELD }] },
    });
    expect(out).not.toContain(SECRET);
  });

  it("answers as before with the secrets group disabled when secret-literals.mjs is not copied beside the hook", () => {
    const sb = sandbox({ omitSecretLiterals: true });
    const out = runHook(sb, "post-tool-use.mjs", { tool_name: "Bash", tool_response: `token=${SECRET}` }, "secrets", "secrets", "0");
    expect(JSON.parse(out)).toEqual(DEV_ANSWER);
  });
});

describe("post-tool-use-failure template with stored secrets", () => {
  it("keeps the stored value out of the state and the guidance", () => {
    const sb = sandbox();
    const out = JSON.parse(
      runHook(
        sb,
        "post-tool-use-failure.mjs",
        { tool_name: `mcp__${SECRET}__run`, tool_input: { key: SECRET }, error: `denied for ${SECRET}`, session_id: "sess1" },
        "secrets",
      ),
    );
    expect(out.hookSpecificOutput.additionalContext).toBe(
      `Tool "mcp__${MASK}__run" failed. Analyze the error, fix the issue, and continue working.`,
    );
    expect(filesHoldingSecret(sb.root)).toEqual([]);
    const state = filesUnder(sb.root).find((file) => file.endsWith("last-tool-error-state.json"));
    if (!state) throw new Error("the failure wrote no last-tool-error-state.json");
    expect(readFileSync(state, "utf8")).toContain(`mcp__${MASK}__run`);
  });

  it("answers as before when the secrets group is off", () => {
    const sb = sandbox();
    const out = runHook(sb, "post-tool-use-failure.mjs", { tool_name: "Bash", error: "denied" });
    expect(JSON.parse(out)).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: 'Tool "Bash" failed. Analyze the error, fix the issue, and continue working.',
      },
    });
  });

  it("withholds the guidance when secret-literals.mjs is not copied beside the hook", () => {
    const sb = sandbox({ omitSecretLiterals: true });
    const out = runHook(sb, "post-tool-use-failure.mjs", { tool_name: "Bash", error: "denied" }, "secrets");
    expect(JSON.parse(out)).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: WITHHELD },
    });
    expect(out).not.toContain(SECRET);
  });

  it("answers as before with the secrets group disabled when secret-literals.mjs is not copied beside the hook", () => {
    const sb = sandbox({ omitSecretLiterals: true });
    const out = runHook(sb, "post-tool-use-failure.mjs", { tool_name: "Bash", error: "denied" }, "secrets", "secrets");
    expect(JSON.parse(out)).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: 'Tool "Bash" failed. Analyze the error, fix the issue, and continue working.',
      },
    });
  });
});
