/**
 * Both SessionStart hooks (the plugin script and the installed template) carry their own
 * inlined Bedrock and Vertex model-ID patterns. A subprocess per entrypoint checks that a
 * session model naming a provider gets the model-routing override and a Claude model does not.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyHookLibDir } from "../../src/__tests__/helpers/hook-lib.js";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
// The standalone template imports ./lib/ at load time; the installer provides that
// directory from scripts/lib, so the fixture mirrors the installed layout.
const STANDALONE_HOOKS_ROOT = mkdtempSync(join(tmpdir(), "omc-session-start-standalone-"));
copyHookLibDir(join(STANDALONE_HOOKS_ROOT, "lib"));
copyFileSync(join(PROJECT_ROOT, "templates", "hooks", "session-start.mjs"), join(STANDALONE_HOOKS_ROOT, "session-start.mjs"));
afterAll(() => rmSync(STANDALONE_HOOKS_ROOT, { recursive: true, force: true }));
const ENTRYPOINTS = [
  ["scripts/session-start.mjs", join(PROJECT_ROOT, "scripts", "session-start.mjs")],
  ["templates/hooks/session-start.mjs", join(STANDALONE_HOOKS_ROOT, "session-start.mjs")],
] as const;

// Session model values and whether the hook must announce a non-standard provider.
const MODELS: [string, Record<string, string>, boolean][] = [
  ["a us. Bedrock profile", { ANTHROPIC_MODEL: "us.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["an eu. Bedrock profile", { ANTHROPIC_MODEL: "eu.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["an ap. Bedrock profile", { ANTHROPIC_MODEL: "ap.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["an apac. Bedrock profile", { ANTHROPIC_MODEL: "apac.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["an upper-case apac. Bedrock profile", { ANTHROPIC_MODEL: "APAC.ANTHROPIC.CLAUDE-SONNET-4-6-V1:0" }, true],
  ["an apac. Bedrock profile in CLAUDE_MODEL", { CLAUDE_MODEL: "apac.anthropic.claude-opus-4-6-v1:0" }, true],
  ["a global. Bedrock profile", { ANTHROPIC_MODEL: "global.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["a bare anthropic.claude Bedrock ID", { ANTHROPIC_MODEL: "anthropic.claude-3-haiku-20240307-v1:0" }, true],
  ["a Bedrock inference-profile ARN", { ANTHROPIC_MODEL: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["a Vertex ID", { ANTHROPIC_MODEL: "vertex_ai/claude-sonnet-4-6" }, true],
  ["a model that is not Claude's", { ANTHROPIC_MODEL: "deepseek-chat" }, true],
  ["a padded apac. Bedrock profile", { ANTHROPIC_MODEL: " apac.anthropic.claude-sonnet-4-6-v1:0 " }, true],
  ["a padded us. Bedrock profile in CLAUDE_MODEL", { CLAUDE_MODEL: "\tus.anthropic.claude-sonnet-4-6-v1:0\n" }, true],
  ["a padded bare Bedrock ID", { ANTHROPIC_MODEL: "  anthropic.claude-3-haiku-20240307-v1:0" }, true],
  ["a padded Bedrock inference-profile ARN", { ANTHROPIC_MODEL: " arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0 " }, true],
  ["a padded Vertex ID", { ANTHROPIC_MODEL: " vertex_ai/claude-sonnet-4-6 " }, true],
  ["a blank CLAUDE_MODEL before a Bedrock ANTHROPIC_MODEL", { CLAUDE_MODEL: "  ", ANTHROPIC_MODEL: "apac.anthropic.claude-sonnet-4-6-v1:0" }, true],
  ["a blank CLAUDE_MODEL before a non-Claude ANTHROPIC_MODEL", { CLAUDE_MODEL: " ", ANTHROPIC_MODEL: "deepseek-chat" }, true],
  ["a padded Claude model ID", { ANTHROPIC_MODEL: " claude-sonnet-4-6 " }, false],
  ["a blank CLAUDE_MODEL before a Claude ANTHROPIC_MODEL", { CLAUDE_MODEL: "  ", ANTHROPIC_MODEL: "claude-sonnet-4-6" }, false],
  ["only blank session models", { CLAUDE_MODEL: " ", ANTHROPIC_MODEL: "\t" }, false],
  ["a Claude model ID", { ANTHROPIC_MODEL: "claude-sonnet-4-6" }, false],
  // Claude Code's own names (tier aliases, opusplan, default, best), with or without a context suffix, are not a foreign provider.
  ["the opusplan name", { ANTHROPIC_MODEL: "opusplan" }, false],
  ["the default name", { ANTHROPIC_MODEL: "default" }, false],
  ["the best name", { CLAUDE_MODEL: "best" }, false],
  ["a tier alias", { ANTHROPIC_MODEL: "opus" }, false],
  ["an opus[1m] session", { ANTHROPIC_MODEL: "opus[1m]" }, false],
  ["a sonnet[1m] session", { ANTHROPIC_MODEL: "sonnet[1m]" }, false],
  ["a non-Claude name with a [1m] suffix", { ANTHROPIC_MODEL: "deepseek-chat[1m]" }, true],
  ["a bare name that only contains a tier alias", { ANTHROPIC_MODEL: "my-opus-proxy" }, true],
  ["no model", {}, false],
];

describe("SessionStart hooks: provider detection from the session model", () => {
  let dir: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "session-start-provider-"));
    home = join(dir, "home");
    project = join(dir, "project");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(project, ".git"), { recursive: true });
  });

  afterEach(async () => {
    // A detached lifecycle child may still write under dir briefly. rmSync's
    // maxRetries only retries the final rmdir after one recursive pass, so an
    // entry recreated during that pass keeps the directory non-empty for every
    // retry. Re-run the full removal until the child exits, without masking a
    // persistent error.
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          (code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "EPERM") ||
          Date.now() >= deadline
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }, 20_000);

  function context(entrypoint: string, env: Record<string, string>) {
    const result = spawnSync(process.execPath, [entrypoint], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "session-provider-detection", cwd: project }),
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, "config"),
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        OMC_STATE_DIR: join(dir, ".omc"),
        OMC_NOTIFY: "0",
        NODE_NO_WARNINGS: "1",
        ...env,
      },
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}");
    expect(output.continue).toBe(true);
    return (output.hookSpecificOutput?.additionalContext ?? "") as string;
  }

  describe.each(ENTRYPOINTS)("%s", (_name, entrypoint) => {
    it.each(MODELS)("%s", (_label, env, announces) => {
      const text = context(entrypoint, env);
      if (announces) expect(text).toContain("[MODEL ROUTING OVERRIDE");
      else expect(text).not.toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    // The loopback account-pool gateway is Anthropic only when every condition holds; each variant below must still announce.
    it.each([
      ["a marked account-pool gateway", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "41007", ANTHROPIC_BASE_URL: "http://127.0.0.1:41007" }, false],
      ["a loopback URL without the marker", { ANTHROPIC_BASE_URL: "http://127.0.0.1:41007" }, true],
      ["a gateway on another port", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "41007", ANTHROPIC_BASE_URL: "http://127.0.0.1:41008" }, true],
      ["a gateway on localhost", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "41007", ANTHROPIC_BASE_URL: "http://localhost:41007" }, true],
      ["a gateway over https", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "41007", ANTHROPIC_BASE_URL: "https://127.0.0.1:41007" }, true],
      ["a port marker that is not a number", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "x41007", ANTHROPIC_BASE_URL: "http://127.0.0.1:41007" }, true],
      ["a marked gateway on the HTTP default port 80", { OMC_ACCOUNT_POOL: "anthropic", OMC_ALLOW_LOOPBACK_PROXY_PORT: "80", ANTHROPIC_BASE_URL: "http://127.0.0.1:80" }, false],
    ])("%s", (_label, env, announces) => {
      const text = context(entrypoint, { ANTHROPIC_MODEL: "claude-sonnet-4-6", ...env });
      if (announces) expect(text).toContain("[MODEL ROUTING OVERRIDE");
      else expect(text).not.toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Bedrock flag announces the override whatever the model is", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Bedrock flag with 'true' announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_BEDROCK: "true", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Bedrock flag with 'TRUE' (uppercase) announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_BEDROCK: "TRUE", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Bedrock flag with ' true ' (padded) announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_BEDROCK: " true ", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Vertex flag announces the override whatever the model is", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Vertex flag with 'true' announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_VERTEX: "true", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Vertex flag with 'TRUE' (uppercase) announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_VERTEX: "TRUE", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the Vertex flag with ' true ' (padded) announces the override (issue #5131)", () => {
      expect(context(entrypoint, { CLAUDE_CODE_USE_VERTEX: " true ", ANTHROPIC_MODEL: "claude-sonnet-4-6" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    const LOOPBACK = { ANTHROPIC_BASE_URL: "http://127.0.0.1:18787", ANTHROPIC_MODEL: "claude-sonnet-4-6" };

    it("the loopback proxy of omc --headroom (OMC_PROXY_TRANSPARENT=1, its port) is not a foreign provider", () => {
      expect(context(entrypoint, { ...LOOPBACK, OMC_PROXY_TRANSPARENT: "1", OMC_ALLOW_LOOPBACK_PROXY_PORT: "18787" })).not.toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the same loopback URL without the transparent marker still announces the override", () => {
      expect(context(entrypoint, { ...LOOPBACK, OMC_ALLOW_LOOPBACK_PROXY_PORT: "18787" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);

    it("the transparent marker does not exempt a loopback URL on another port", () => {
      expect(context(entrypoint, { ...LOOPBACK, OMC_PROXY_TRANSPARENT: "1", OMC_ALLOW_LOOPBACK_PROXY_PORT: "19999" })).toContain("[MODEL ROUTING OVERRIDE");
    }, 20000);
  });
});
