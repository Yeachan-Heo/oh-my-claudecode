/**
 * The presence hint in the hooks. The hooks read the presence module from dist/,
 * so this test needs a built dist/ (the CI run builds it).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));

describe("presence hint in SessionStart and UserPromptSubmit", () => {
  let dir: string;
  let home: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-presence-hint-"));
    home = join(dir, "home");
    // SessionStart takes the workspace path only inside a repository.
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runHook(script: string, input: Record<string, unknown>, presenceCmd: string): Record<string, any> {
    const result = spawnSync(process.execPath, [join(SCRIPTS, script)], {
      cwd: dir,
      input: JSON.stringify({ cwd: dir, ...input }),
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        XDG_CONFIG_HOME: join(home, ".config"),
        OMC_DISABLE_MULTIREPO: "1",
        OMC_NOTIFY: "0",
        OMC_HOOK_BACKGROUND_CHILD: "1",
        OMC_PRESENCE_HINT: "1",
        OMC_PRESENCE_CMD: presenceCmd,
      },
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }

  it("adds the state at SessionStart, then only when it changes", () => {
    const sessionId = "presence-hint";
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "hello there" };

    const start = runHook(
      "session-start.mjs",
      { hook_event_name: "SessionStart", source: "startup", session_id: sessionId },
      "echo 900",
    );
    const startContext: string = start.hookSpecificOutput.additionalContext;
    expect(startContext).toContain("user_presence=away");
    expect(startContext).not.toContain("900");

    const sameState = runHook("keyword-detector.mjs", prompt, "echo 900");
    expect(JSON.stringify(sameState)).not.toContain("user_presence");

    const changed = runHook("keyword-detector.mjs", prompt, "echo 3");
    expect(changed.hookSpecificOutput.additionalContext).toContain("user_presence=active");
  });
});
