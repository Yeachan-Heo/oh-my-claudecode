/**
 * The presence hint in the hooks. The hooks read the presence module from dist/,
 * so the hint tests need a built dist/ (the CI run builds it).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));
const PRESENCE_MODULE = fileURLToPath(new URL("../../dist/lib/presence.js", import.meta.url));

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

  // The hint switch is on only when the caller passes OMC_PRESENCE_HINT in presenceEnv.
  function runHook(script: string, input: Record<string, unknown>, presenceEnv: Record<string, string>): Record<string, any> {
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
        ...presenceEnv,
      },
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }

  const on = (cmd: string) => ({ OMC_PRESENCE_HINT: "1", OMC_PRESENCE_CMD: cmd });
  // The per-session record of the repository the hooks run in.
  const recordFile = (sessionId: string) => join(dir, ".omc", "state", `presence-${sessionId}.json`);

  it("adds nothing and writes no record while the switch is off", () => {
    const sessionId = "presence-off";
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "hello there" };
    const cmd = { OMC_PRESENCE_CMD: "echo 900" };

    const start = runHook(
      "session-start.mjs",
      { hook_event_name: "SessionStart", source: "startup", session_id: sessionId },
      cmd,
    );
    expect(JSON.stringify(start)).not.toContain("user_presence");
    expect(JSON.stringify(runHook("keyword-detector.mjs", prompt, cmd))).not.toContain("user_presence");
    expect(JSON.stringify(runHook("keyword-detector.mjs", prompt, { OMC_PRESENCE_HINT: "0", ...cmd }))).not.toContain(
      "user_presence",
    );
    expect(existsSync(recordFile(sessionId))).toBe(false);
  });

  // OMC_PRESENCE_CMD runs without a shell, and `echo` is a cmd builtin on Windows, so these run on Linux and macOS.
  describe.skipIf(process.platform === "win32")("with a command source", () => {
    beforeAll(() => {
      if (!existsSync(PRESENCE_MODULE)) throw new Error("dist/lib/presence.js is missing: run npm run build first");
    });

    it("adds the state at SessionStart, then only when it changes", () => {
      const sessionId = "presence-hint";
      const prompt = { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "hello there" };

      const start = runHook(
        "session-start.mjs",
        { hook_event_name: "SessionStart", source: "startup", session_id: sessionId },
        on("echo 900"),
      );
      const startContext: string = start.hookSpecificOutput.additionalContext;
      expect(startContext).toContain("user_presence=away");
      expect(startContext).not.toContain("900");
      expect(existsSync(recordFile(sessionId))).toBe(true);

      const sameState = runHook("keyword-detector.mjs", prompt, on("echo 900"));
      expect(JSON.stringify(sameState)).not.toContain("user_presence");

      // Age the recorded reading past its 30 s reuse window, so the next prompt reads the source again.
      writeFileSync(recordFile(sessionId), `${JSON.stringify({ state: "away", readAtMs: 0 })}\n`);
      const changed = runHook("keyword-detector.mjs", prompt, on("echo 3"));
      expect(changed.hookSpecificOutput.additionalContext).toContain("user_presence=active");
    });

    it("bounds a slow SessionStart read and still answers inside the hook budget", () => {
      const started = Date.now();
      const start = runHook(
        "session-start.mjs",
        { hook_event_name: "SessionStart", source: "startup", session_id: "presence-slow" },
        on("sleep 5"),
      );
      // The read gets about a second of the inner budget, so the hook answers well before its 5 s limit.
      expect(Date.now() - started).toBeLessThan(4500);
      expect(start.continue).toBe(true);
    });

    it("gives the state again when the prompt that first reads it exits early", () => {
      const sessionId = "presence-early";
      const base = { hook_event_name: "UserPromptSubmit", session_id: sessionId };

      // `/ask` exits before the output that carries the hint, so the state must not count as delivered.
      const ask = runHook("keyword-detector.mjs", { ...base, prompt: "/ask codex hello" }, on("echo 900"));
      expect(JSON.stringify(ask)).not.toContain("user_presence");

      const next = runHook("keyword-detector.mjs", { ...base, prompt: "hello there" }, on("echo 900"));
      expect(next.hookSpecificOutput.additionalContext).toContain("user_presence=away");
    });
  });
});
