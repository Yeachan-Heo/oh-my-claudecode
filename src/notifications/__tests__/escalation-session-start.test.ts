/**
 * SessionStart view of open escalations.
 *
 * Runs scripts/session-start.mjs as Claude Code does. The plugin dist is not
 * needed: the view reads the state file, and the same-start stale step is skipped
 * when dist is absent.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const BLOCK_LIMIT_BYTES = 600;

let project: string;
let configDir: string;

function entry(id: string, severity: string, minutesAgo = 1): Record<string, unknown> {
  return {
    id,
    severity,
    original_severity: severity,
    source: "test",
    message: `${severity} message for ${id}`,
    created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    acked_at: null,
    reescalation_count: 0,
    closed_at: null,
  };
}

function writeEscalations(escalations: Array<Record<string, unknown>>): void {
  const stateDir = join(project, ".omc", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "escalations.json"), JSON.stringify({ escalations }));
}

function sessionStart(env: Record<string, string>): string {
  const childEnv: Record<string, string> = { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: configDir, ...env };
  delete childEnv.CLAUDE_PLUGIN_ROOT;
  delete childEnv.OMC_STATE_DIR;
  if (!("OMC_ESCALATION" in env)) delete childEnv.OMC_ESCALATION;
  const result = spawnSync(process.execPath, [SESSION_START], {
    cwd: project,
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "esc-start", cwd: project, source: "startup" }),
    encoding: "utf8",
    env: childEnv,
    timeout: 30_000,
  });
  const output = JSON.parse(result.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
  return output.hookSpecificOutput?.additionalContext ?? "";
}

function escalationBlock(context: string): string {
  const start = context.indexOf("[ESCALATIONS]");
  if (start < 0) return "";
  const end = context.indexOf("</session-restore>", start);
  return context.slice(start, end < 0 ? undefined : end);
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "omc-escalation-start-"));
  configDir = join(project, "claude-config");
  mkdirSync(configDir, { recursive: true });
  // A .git entry makes the directory a workspace for the state root (<project>/.omc).
  mkdirSync(join(project, ".git"));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

describe("SessionStart escalation block", () => {
  it("lists the open escalations by severity, HIGH before MEDIUM, within 600 bytes", () => {
    writeEscalations([entry("esc-medium", "MEDIUM"), entry("esc-high", "HIGH")]);

    const context = sessionStart({ OMC_ESCALATION: "1" });
    const block = escalationBlock(context);

    expect(block).toContain("esc-high");
    expect(block).toContain("esc-medium");
    expect(block.indexOf("HIGH")).toBeLessThan(block.indexOf("MEDIUM"));
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(BLOCK_LIMIT_BYTES);
  });

  it("leaves out the severities whose routes do not name the inbox", () => {
    writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify({ escalation: { routes: { medium: ["webhook"] } } }));
    writeEscalations([entry("esc-medium", "MEDIUM"), entry("esc-high", "HIGH")]);

    const block = escalationBlock(sessionStart({ OMC_ESCALATION: "1" }));

    expect(block).toContain("esc-high");
    expect(block).not.toContain("esc-medium");
  });

  it("is absent when no escalation is open, and absent without the switch", () => {
    writeEscalations([{ ...entry("esc-acked", "HIGH"), acked_at: new Date().toISOString() }]);
    expect(escalationBlock(sessionStart({ OMC_ESCALATION: "1" }))).toBe("");

    writeEscalations([entry("esc-open", "HIGH")]);
    expect(escalationBlock(sessionStart({}))).toBe("");
  });
});
