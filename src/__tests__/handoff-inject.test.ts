import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const POST_TOOL_VERIFIER = join(REPO_ROOT, "scripts", "post-tool-verifier.mjs");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const NODE = process.execPath;
const HOST_PID = "4242";
const OTHER_HOST_PID = "5555";
const MARKER_NAME = "handoff-pending.json";
const TAKEOVER = "TAKEN OVER:";
const MINUTE_MS = 60_000;

const sha256 = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");

interface Fixture {
  root: string;
  project: string;
  home: string;
  handoff: string;
  marker: string;
}

function baseEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    OMC_NOTIFY: "0",
    // Marks the hook as a background child, so it does not start detached cleanup that races the temp-dir removal.
    OMC_HOOK_BACKGROUND_CHILD: "1",
    OMC_SESSION_OWNER_PID: HOST_PID,
    ...extra,
  };
}

function runHook(
  script: string,
  payload: Record<string, unknown>,
  fx: Fixture,
  extraEnv: Record<string, string> = {},
): { stdout: string; json: Record<string, any> } {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env: baseEnv(fx.home, extraEnv),
    timeout: 20000,
  });
  return { stdout, json: stdout.trim() ? JSON.parse(stdout) : {} };
}

// The writer: a successful Write of the handoff file, the way Claude Code reports it.
function writeHandoff(fx: Fixture, content: string, extraEnv: Record<string, string> = {}) {
  writeFileSync(fx.handoff, content, "utf-8");
  runHook(
    POST_TOOL_VERIFIER,
    {
      hook_event_name: "PostToolUse",
      session_id: "src-1",
      cwd: fx.project,
      tool_name: "Write",
      tool_input: { file_path: fx.handoff, content },
      tool_response: { type: "create", filePath: fx.handoff },
    },
    fx,
    extraEnv,
  );
}

function clearStart(fx: Fixture, extraEnv: Record<string, string> = {}, source = "clear") {
  return runHook(
    SESSION_START,
    { hook_event_name: "SessionStart", source, session_id: "dst-2", cwd: fx.project },
    fx,
    extraEnv,
  ).json;
}

function readMarker(fx: Fixture): Record<string, any> {
  return JSON.parse(readFileSync(fx.marker, "utf-8"));
}

function setMarkerAge(fx: Fixture, ageMs: number) {
  const marker = readMarker(fx);
  marker.created_at = new Date(Date.now() - ageMs).toISOString();
  writeFileSync(fx.marker, JSON.stringify(marker, null, 2));
}

function additionalContextOf(json: Record<string, any>): string {
  return json.hookSpecificOutput?.additionalContext ?? "";
}

describe("on-request handoff (on by default; OMC_HANDOFF=0 turns it off)", () => {
  let fx: Fixture;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "omc-handoff-inject-"));
    const project = join(root, "project");
    const home = join(root, "home");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(home, { recursive: true });
    fx = {
      root,
      project,
      home,
      handoff: join(project, "HANDOFF.md"),
      marker: join(project, ".omc", "state", MARKER_NAME),
    };
  });

  afterEach(() => {
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("writes the marker with the file hash and the host pid by default, and nothing with OMC_HANDOFF=0", () => {
    const content = "# Handoff\n\nGoal: finish the parser.\n";
    writeHandoff(fx, content);
    expect(existsSync(fx.marker)).toBe(true);
    const marker = readMarker(fx);
    expect(marker.sha256).toBe(sha256(content));
    expect(marker.host_pid).toBe(Number(HOST_PID));
    expect(marker.path).toBe(fx.handoff);
    expect(marker.source_session_id).toBe("src-1");
    expect(marker.claimed_by).toBeNull();

    rmSync(fx.marker, { force: true });
    writeHandoff(fx, content, { OMC_HANDOFF: "0" });
    expect(existsSync(fx.marker)).toBe(false);
  });

  it("injects the handoff block on clear and appends the takeover line", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: finish the parser.\n");
    setMarkerAge(fx, 5 * MINUTE_MS);

    const json = clearStart(fx);
    const context = additionalContextOf(json);
    expect(context).toContain("<handoff-context");
    expect(context).toContain(fx.handoff);
    expect(context).toContain("Goal: finish the parser.");

    const lines = readFileSync(fx.handoff, "utf-8").split("\n");
    const takeover = lines.find((line) => line.startsWith(TAKEOVER));
    expect(takeover).toBeDefined();
    expect(takeover?.slice(TAKEOVER.length).trim().split(/\s+/)[0]).toBe("dst-2");
    expect(readMarker(fx).claimed_by).toBe("dst-2");
  });

  it("does not inject the same handoff a second time", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: once only.\n");
    expect(additionalContextOf(clearStart(fx))).toContain("<handoff-context");
    expect(additionalContextOf(clearStart(fx))).not.toContain("<handoff-context");
  });

  it("does not inject on clear when OMC_HANDOFF=0, even with a recorded marker", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: switched off.\n");
    setMarkerAge(fx, 5 * MINUTE_MS);
    const json = clearStart(fx, { OMC_HANDOFF: "0" });
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(readMarker(fx).claimed_by).toBeNull();
  });

  it("neither records nor injects a HANDOFF.md in a subdirectory", () => {
    const nested = join(fx.project, "docs", "HANDOFF.md");
    mkdirSync(join(fx.project, "docs"), { recursive: true });
    const content = "# Project docs\n\nNot a handoff.\n";
    writeFileSync(nested, content, "utf-8");
    runHook(
      POST_TOOL_VERIFIER,
      {
        hook_event_name: "PostToolUse",
        session_id: "src-1",
        cwd: fx.project,
        tool_name: "Write",
        tool_input: { file_path: nested, content },
        tool_response: { type: "create", filePath: nested },
      },
      fx,
    );
    expect(existsSync(fx.marker)).toBe(false);
    expect(additionalContextOf(clearStart(fx))).not.toContain("<handoff-context");
    expect(readFileSync(nested, "utf-8")).toBe(content);
  });

  it("leaves the file and the marker unchanged on startup", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: keep for clear.\n");
    const fileBefore = readFileSync(fx.handoff, "utf-8");
    const markerBefore = readFileSync(fx.marker, "utf-8");

    const json = clearStart(fx, { OMC_HANDOFF: "1" }, "startup");
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(readFileSync(fx.handoff, "utf-8")).toBe(fileBefore);
    expect(readFileSync(fx.marker, "utf-8")).toBe(markerBefore);
  });

  it("does not inject or claim a marker written by another host process", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: belongs to the first host.\n");
    const markerBefore = readFileSync(fx.marker, "utf-8");

    const json = runHook(
      SESSION_START,
      { hook_event_name: "SessionStart", source: "clear", session_id: "dst-2", cwd: fx.project },
      fx,
      { OMC_HANDOFF: "1", OMC_SESSION_OWNER_PID: OTHER_HOST_PID },
    ).json;
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(readFileSync(fx.marker, "utf-8")).toBe(markerBefore);
  });

  it("ignores a marker that names a file other than the handoff file", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: real handoff.\n");
    const other = join(fx.project, "NOTES.md");
    const otherContent = "# Notes\n\nNot a handoff.\n";
    writeFileSync(other, otherContent, "utf-8");
    const marker = readMarker(fx);
    marker.path = other;
    marker.sha256 = sha256(otherContent);
    writeFileSync(fx.marker, JSON.stringify(marker, null, 2));

    const json = clearStart(fx);
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(readFileSync(other, "utf-8")).toBe(otherContent);
  });

  it("does not inject a marker older than 60 minutes", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: too old.\n");
    setMarkerAge(fx, 2 * 60 * MINUTE_MS);
    const json = clearStart(fx);
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(readMarker(fx).claimed_by).toBeNull();
  });

  it("reports one systemMessage line and injects nothing when the file changed after the marker", () => {
    writeHandoff(fx, "# Handoff\n\nGoal: first version.\n");
    writeFileSync(fx.handoff, "# Handoff\n\nGoal: edited by hand.\n", "utf-8");

    const json = clearStart(fx);
    expect(additionalContextOf(json)).not.toContain("<handoff-context");
    expect(typeof json.systemMessage).toBe("string");
    expect(json.systemMessage.split("\n")).toHaveLength(1);
    expect(readMarker(fx).claimed_by).toBeNull();
  });

  it("caps the full block at 2500 characters and keeps the path for a 20,000-character file", () => {
    const heading = "# Plan of record\n\n";
    const body = `${heading}${"lorem ipsum dolor sit amet ".repeat(800)}`;
    expect(body.length).toBeGreaterThan(20000);
    writeHandoff(fx, body.slice(0, 20000));

    const context = additionalContextOf(clearStart(fx));
    const start = context.indexOf("<handoff-context");
    const end = context.indexOf("</handoff-context>");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = context.slice(start, end + "</handoff-context>".length);
    expect(block.length).toBeLessThanOrEqual(2500);
    expect(block).toContain(fx.handoff);
    expect(block).toContain("# Plan of record");
  });

  it("delivers nothing at a 200-character budget, then delivers at 6000 on the next clear", () => {
    // Other context already fills most of a 200-character budget, so the one-line form does not fit either.
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "notepad.md"),
      `## Priority Context\n${"- keep this priority line\n".repeat(6)}`,
      "utf-8",
    );
    writeHandoff(fx, "# Handoff\n\nGoal: budget check.\n");
    const fileBefore = readFileSync(fx.handoff, "utf-8");

    const small = clearStart(fx, { OMC_HANDOFF: "1", OMC_SESSION_START_CONTEXT_BUDGET: "200" });
    expect(additionalContextOf(small)).not.toContain("<handoff-context");
    expect(readMarker(fx).claimed_by).toBeNull();
    expect(readFileSync(fx.handoff, "utf-8")).toBe(fileBefore);
    expect(readFileSync(fx.handoff, "utf-8")).not.toContain(TAKEOVER);

    const big = clearStart(fx, { OMC_HANDOFF: "1", OMC_SESSION_START_CONTEXT_BUDGET: "6000" });
    expect(additionalContextOf(big)).toContain("<handoff-context");
    expect(readMarker(fx).claimed_by).toBe("dst-2");
  });
});

describe("handoff skill registration", () => {
  it("lists the skill in plugin.json", () => {
    const plugin = JSON.parse(
      readFileSync(join(REPO_ROOT, ".claude-plugin", "plugin.json"), "utf-8"),
    ) as { skills: string[] };
    expect(plugin.skills).toContain("./skills/handoff/");
  });
});
