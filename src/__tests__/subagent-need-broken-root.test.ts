/**
 * The subagent-question step of the PostToolUse hook (OMC_SUBAGENT_QUESTIONS=1) must not drop the rest of the hook when
 * the state root cannot be resolved: the masked tool output of OMC_REDACT_TOOL_OUTPUT=1 has to reach the model.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const POST_TOOL_VERIFIER = fileURLToPath(new URL("../../scripts/post-tool-verifier.mjs", import.meta.url));
const AWS_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

describe("PostToolUse with a state root that cannot be resolved", () => {
  it("still returns the masked tool output when the subagent-question step fails", () => {
    const testDir = mkdtempSync(join(homedir(), "subagent-need-broken-root-"));
    try {
      // A plugin root whose state-root module throws on import, so resolveOmcStateRoot rejects.
      const pluginRoot = join(testDir, "plugin");
      mkdirSync(join(pluginRoot, "dist", "lib"), { recursive: true });
      writeFileSync(join(pluginRoot, "dist", "lib", "worktree-paths.js"), "throw new Error('broken state root');\n");

      const stdout = execFileSync(process.execPath, [POST_TOOL_VERIFIER], {
        cwd: testDir,
        input: JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: "cat .env" },
          tool_response: { stdout: `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\n`, stderr: "", interrupted: false, isImage: false },
          session_id: "subagent-need-broken-root",
          cwd: testDir,
        }),
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          HOME: testDir,
          USERPROFILE: testDir,
          CLAUDE_PLUGIN_ROOT: pluginRoot,
          CLAUDE_CONFIG_DIR: join(testDir, ".claude"),
          DISABLE_OMC: "",
          OMC_SKIP_HOOKS: "",
          OMC_STATE_DIR: "",
          OMC_QUIET: "0",
          OMC_SUBAGENT_QUESTIONS: "1",
          OMC_REDACT_TOOL_OUTPUT: "1",
        },
      });

      const response = JSON.parse(stdout.trim());
      expect(response.hookSpecificOutput?.updatedToolOutput?.stdout).toBeDefined();
      expect(response.hookSpecificOutput.updatedToolOutput.stdout).not.toContain(AWS_SECRET);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });
});
