/**
 * SessionStart view of open escalations.
 *
 * Runs scripts/session-start.mjs as Claude Code does. The plugin dist is not
 * needed for the view: it reads the state file. The re-escalation child imports
 * dist/notifications/index.js, so the re-escalation tests point CLAUDE_PLUGIN_ROOT
 * at a stub dist.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const BLOCK_LIMIT_BYTES = 600;
const CLOSE_TAG = "</session-restore>";

let project: string;
let configDir: string;
let pluginRoot: string;

function entry(id: string, severity: string, minutesAgo = 1): Record<string, unknown> {
  const raisedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    id,
    severity,
    original_severity: severity,
    source: "test",
    message: `${severity} message for ${id}`,
    created_at: raisedAt,
    last_escalated_at: raisedAt,
    acked_at: null,
    reescalation_count: 0,
    closed_at: null,
  };
}

function pendingMarker(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token: "token",
    pid: process.pid,
    started_at: new Date().toISOString(),
    before: {
      severity: "MEDIUM",
      reescalation_count: 0,
      last_escalated_at: new Date(Date.now() - 300 * 60_000).toISOString(),
    },
    ...overrides,
  };
}

function writeEscalations(escalations: Array<Record<string, unknown>>): void {
  const stateDir = join(project, ".omc", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "escalations.json"), JSON.stringify({ escalations }));
}

// A stub dist: the child imports dist/notifications/index.js and calls reescalateStale(file).
// It writes the file argument to the marker named by OMC_TEST_REESCALATE_MARKER.
function writeStubDist(): void {
  mkdirSync(join(pluginRoot, "dist", "notifications"), { recursive: true });
  writeFileSync(join(pluginRoot, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(pluginRoot, "dist", "notifications", "index.js"),
    [
      'import { writeFileSync } from "node:fs";',
      "export async function reescalateStale(file) {",
      "  writeFileSync(process.env.OMC_TEST_REESCALATE_MARKER, file);",
      "  return [];",
      "}",
      "",
    ].join("\n"),
  );
}

function sessionStart(env: Record<string, string>, root?: string): string {
  const childEnv: Record<string, string> = { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: configDir, ...env };
  delete childEnv.CLAUDE_PLUGIN_ROOT;
  if (root !== undefined) childEnv.CLAUDE_PLUGIN_ROOT = root;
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

// The whole wrapped block, <session-restore> tag included, or "" when there is none.
function escalationBlock(context: string): string {
  const marker = context.indexOf("[ESCALATIONS]");
  if (marker < 0) return "";
  const start = context.lastIndexOf("<session-restore>", marker);
  const end = context.indexOf(CLOSE_TAG, marker);
  return context.slice(start, end < 0 ? undefined : end + CLOSE_TAG.length);
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "omc-escalation-start-"));
  configDir = join(project, "claude-config");
  pluginRoot = join(project, "plugin");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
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

  it("cuts a long list to the 600-byte limit, names the rows left out, and keeps HIGH rows first", () => {
    // 15 HIGH and 15 MEDIUM rows do not fit in 600 bytes: about 11 rows fit, all of them HIGH.
    writeEscalations(
      Array.from({ length: 30 }, (_, i) => entry(`esc-${String(i).padStart(2, "0")}`, i < 15 ? "HIGH" : "MEDIUM", i + 1)),
    );

    const block = escalationBlock(sessionStart({ OMC_ESCALATION: "1" }));

    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(BLOCK_LIMIT_BYTES);
    const shown = block.match(/^- esc-\d+ HIGH /gm) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    expect(block).not.toContain("MEDIUM");
    expect(block).toContain(`... ${30 - shown.length} more: omc escalate list`);
    expect(block).toContain("Unacknowledged escalations: 30.");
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

describe("SessionStart re-escalation of stale entries", () => {
  it("starts a background child with OMC_ESCALATION=1 that re-escalates the store of this project", async () => {
    writeStubDist();
    writeEscalations([entry("esc-stale", "HIGH", 300)]);
    const marker = join(project, "reescalated.txt");

    sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

    expect(await waitFor(() => existsSync(marker))).toBe(true);
    expect(readFileSync(marker, "utf8")).toMatch(/[\\/]\.omc[\\/]state[\\/]escalations\.json$/);
  });

  it("starts no child when no entry is stale, so a fresh store costs no background process", async () => {
    writeStubDist();
    writeEscalations([
      entry("esc-fresh", "HIGH", 1),
      entry("esc-critical", "CRITICAL", 300),
      { ...entry("esc-pending", "HIGH", 300), pending_raise: pendingMarker() },
    ]);
    const marker = join(project, "reescalated.txt");

    sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it("starts no child without OMC_ESCALATION", async () => {
    writeStubDist();
    writeEscalations([entry("esc-stale", "HIGH", 300)]);
    const marker = join(project, "reescalated.txt");

    sessionStart({ OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it("starts a recovery child for orphaned pending raises with a dead owner, including a pending CRITICAL", async () => {
    writeStubDist();
    writeEscalations([
      { ...entry("esc-orphan", "HIGH", 300), pending_raise: pendingMarker({ pid: 0 }) },
      { ...entry("esc-orphan-critical", "CRITICAL", 300), pending_raise: pendingMarker({ pid: 0 }) },
    ]);
    const marker = join(project, "reescalated.txt");

    sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

    expect(await waitFor(() => existsSync(marker))).toBe(true);
  });

  it("starts a recovery child when a pending raise lease has expired even with a live pid", async () => {
    writeStubDist();
    writeEscalations([
      {
        ...entry("esc-expired", "HIGH", 300),
        pending_raise: pendingMarker({
          pid: process.pid,
          started_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        }),
      },
    ]);
    const marker = join(project, "reescalated.txt");

    sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

    expect(await waitFor(() => existsSync(marker))).toBe(true);
  });

  it("starts a recovery child when a pending marker's pid was reused by a newer process", async () => {
    writeStubDist();
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
      writeEscalations([
        {
          ...entry("esc-reused", "HIGH", 300),
          pending_raise: pendingMarker({
            pid: child.pid,
            started_at: new Date(Date.now() - 10 * 60_000).toISOString(),
          }),
        },
      ]);
      const marker = join(project, "reescalated.txt");

      sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

      expect(await waitFor(() => existsSync(marker))).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("starts a recovery child for a pending raise owned by a zombie process", async () => {
    if (process.platform !== "linux") return;
    writeStubDist();
    const py = spawn("python3", ["-c", [
      "import os, time",
      "pid = os.fork()",
      "if pid == 0:",
      "    os._exit(0)",
      "while True:",
      "    try:",
      "        s = open(f\"/proc/{pid}/stat\").read()",
      "        if s[s.rfind(\")\") + 2] == \"Z\": break",
      "    except OSError:",
      "        pass",
      "    time.sleep(0.01)",
      "print(pid, flush=True)",
      "time.sleep(30)",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const zombiePid = Number(await new Promise<string>((resolve) => py.stdout!.once("data", (data) => resolve(String(data)))));
      writeEscalations([{ ...entry("esc-zombie", "HIGH", 300), pending_raise: pendingMarker({ pid: zombiePid }) }]);
      const marker = join(project, "reescalated.txt");

      sessionStart({ OMC_ESCALATION: "1", OMC_TEST_REESCALATE_MARKER: marker }, pluginRoot);

      expect(await waitFor(() => existsSync(marker))).toBe(true);
    } finally {
      py.kill("SIGKILL");
    }
  });
});
