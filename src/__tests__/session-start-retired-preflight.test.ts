import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const NODE = process.execPath;
const RETIRED_VAR = "OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runSessionStart(extraEnv: Record<string, string>): Record<string, any> {
  const root = mkdtempSync(join(tmpdir(), "omc-retired-preflight-"));
  roots.push(root);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const stdout = execFileSync(NODE, [SESSION_START], {
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      source: "startup",
      session_id: "session-retired-preflight",
      cwd: project,
    }),
    encoding: "utf-8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      OMC_NOTIFY: "0",
      // Marks the hook as a background child so it does not spawn detached cleanup racing the temp-dir removal.
      OMC_HOOK_BACKGROUND_CHILD: "1",
      OMC_SESSION_OWNER_PID: "4242",
      ...extraEnv,
    },
    timeout: 20000,
  });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

describe("session-start retired agent preflight notice", () => {
  it("prints a retirement notice when OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD is set", () => {
    const output = runSessionStart({ [RETIRED_VAR]: "50" });
    expect(String(output.systemMessage ?? "")).toContain(
      "OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD is retired and has no effect",
    );
    expect(String(output.systemMessage ?? "")).toContain("OMC_CONTEXT_GUARD_THRESHOLD");
  });

  it.each([
    ["unset", {}],
    ["blank", { [RETIRED_VAR]: "" }],
  ])("prints no notice when the variable is %s", (_case, extraEnv) => {
    const output = runSessionStart(extraEnv);
    expect(JSON.stringify(output)).not.toContain(RETIRED_VAR);
  });
});
