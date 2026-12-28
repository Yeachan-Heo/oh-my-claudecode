/**
 * The PostToolUse hook run as a process (scripts/post-tool-verifier.mjs) answers with its full response: the masked tool output of
 * OMC_REDACT_TOOL_OUTPUT=1 is in it, with and without the output compression switch. A ReferenceError inside main() makes the hook
 * print only { continue: true }, which drops the masking, so these runs fail when a name used by main() is not declared.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const POST_TOOL_VERIFIER = join(PLUGIN_ROOT, "scripts", "post-tool-verifier.mjs");
const AWS_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

function runHook(extraEnv: Record<string, string>): { continue?: boolean; hookSpecificOutput?: { updatedToolOutput?: { stdout?: string } } } {
  const testDir = mkdtempSync(join(homedir(), "post-tool-verifier-run-"));
  try {
    const stdout = execFileSync(process.execPath, [POST_TOOL_VERIFIER], {
      cwd: testDir,
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "cat .env" },
        tool_response: { stdout: `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\n`, stderr: "", interrupted: false, isImage: false },
        session_id: "post-tool-verifier-run",
        cwd: testDir,
      }),
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        HOME: testDir,
        USERPROFILE: testDir,
        CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
        CLAUDE_CONFIG_DIR: join(testDir, ".claude"),
        DISABLE_OMC: "",
        OMC_SKIP_HOOKS: "",
        OMC_STATE_DIR: "",
        OMC_QUIET: "0",
        OMC_COMPRESS_OUTPUT: "",
        OMC_REDACT_TOOL_OUTPUT: "1",
        ...extraEnv,
      },
    });
    expect(stdout.trim()).not.toBe("");
    return JSON.parse(stdout.trim());
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

describe("PostToolUse hook run as a process", () => {
  it("answers with the masked tool output", () => {
    const response = runHook({});
    expect(response.continue).toBe(true);
    expect(response.hookSpecificOutput?.updatedToolOutput?.stdout).toBeDefined();
    expect(response.hookSpecificOutput?.updatedToolOutput?.stdout).not.toContain(AWS_SECRET);
  });

  it("answers with the masked tool output when the output compression runs in shadow mode", () => {
    const response = runHook({ OMC_COMPRESS_OUTPUT: "shadow" });
    expect(response.continue).toBe(true);
    expect(response.hookSpecificOutput?.updatedToolOutput?.stdout).toBeDefined();
    expect(response.hookSpecificOutput?.updatedToolOutput?.stdout).not.toContain(AWS_SECRET);
  });
});
