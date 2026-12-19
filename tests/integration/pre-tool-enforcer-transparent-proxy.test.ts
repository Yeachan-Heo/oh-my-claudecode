/**
 * pre-tool-enforcer.mjs behind the loopback proxy of `omc --headroom` (OMC_PROXY_TRANSPARENT=1).
 *
 * The same Agent call with a tier alias runs through the hook under three base URLs. The proxy
 * serves Claude models, so the transparent proxy must decide exactly as the direct Anthropic
 * endpoint does, and a loopback URL without the marker stays a foreign provider.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PROXY_PORT = "18787";

describe("pre-tool-enforcer.mjs: loopback proxy of omc --headroom", () => {
  let dir: string;
  let base: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pte-transparent-"));
    base = {
      PATH: process.env.PATH,
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: join(dir, "config"),
      CLAUDE_CONFIG_DIR: join(dir, "claude"),
      OMC_STATE_DIR: join(dir, ".omc"),
      OMC_NOTIFY: "0",
      NODE_NO_WARNINGS: "1",
      OMC_DISABLE_MULTIREPO: "1",
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: "0",
      // forceInherit: the tier alias `sonnet` must resolve to a model the provider serves.
      OMC_ROUTING_FORCE_INHERIT: "true",
      // A plain Claude model name: the provider gate accepts it only behind a foreign provider.
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
    };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  /** The permission decision the hook prints for an Agent call that names the tier alias `sonnet`. */
  function decisionUnder(extraEnv: NodeJS.ProcessEnv): string | null {
    const input = {
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_input: {
        description: "Check the build",
        prompt: "Run the build and report the result.",
        subagent_type: "general-purpose",
        model: "sonnet",
      },
      cwd: dir,
      session_id: "pte-transparent-proxy",
    };
    const result = spawnSync(process.execPath, [join(PROJECT_ROOT, "scripts", "pre-tool-enforcer.mjs")], {
      cwd: dir,
      env: { ...base, ...extraEnv },
      input: JSON.stringify(input),
      encoding: "utf-8",
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    const text = result.stdout.trim();
    if (text === "") return null;
    // The hook prints one JSON document, possibly over several lines.
    const output = JSON.parse(text) as { hookSpecificOutput?: { permissionDecision?: string } };
    return output.hookSpecificOutput?.permissionDecision ?? null;
  }

  it("decides as the direct Anthropic endpoint does when the loopback proxy is the transparent one", () => {
    const direct = decisionUnder({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" });
    const transparent = decisionUnder({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`,
      OMC_PROXY_TRANSPARENT: "1",
      OMC_ALLOW_LOOPBACK_PROXY_PORT: PROXY_PORT,
    });

    expect(direct).toBe("deny");
    expect(transparent).toBe(direct);
  });

  it("keeps the foreign-provider decision for the same loopback URL without the transparent marker", () => {
    const foreign = decisionUnder({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`,
      OMC_ALLOW_LOOPBACK_PROXY_PORT: PROXY_PORT,
    });

    expect(foreign).not.toBe("deny");
  });
});
