import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { processSubagentStart, type SubagentStartInput } from "../hooks/subagent-tracker/index.js";
import {
  matchOverlay,
  overlayText,
  prepareOverlay,
  readHostModel,
  rememberAgentCallModel,
  subagentOverlay,
  writeHostModel,
} from "../../scripts/lib/model-overlay.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const MODEL_SWITCH = join(REPO_ROOT, "scripts", "model-overlay.mjs");
const OWNER_PID = "987654";
const opening = (name: string) => `<model-overlay name="${name}">`;

function env(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OMC_NOTIFY: "0",
    OMC_MODEL_OVERLAY: "1",
    OMC_SESSION_OWNER_PID: OWNER_PID,
    CLAUDE_MODEL: "",
    ANTHROPIC_MODEL: "",
    ...extra,
  };
}

function sessionStart(project: string, home: string, input: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const stdout = execFileSync(process.execPath, [SESSION_START], {
    input: JSON.stringify({ hook_event_name: "SessionStart", cwd: project, ...input }),
    encoding: "utf-8",
    env: env(home, extra),
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext || "";
}

function modelSwitch(project: string, home: string, input: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const stdout = execFileSync(process.execPath, [MODEL_SWITCH], {
    input: JSON.stringify({ hook_event_name: "PostModelSwitch", cwd: project, ...input }),
    encoding: "utf-8",
    env: env(home, extra),
    timeout: 15000,
  }).trim();
  if (!stdout) return "";
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext || "";
}

describe("model overlay: SessionStart", () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omc-model-overlay-"));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(join(project, ".omc"), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("adds the overlay block exactly once on startup with a model in the input", () => {
    const context = sessionStart(project, home, { source: "startup", session_id: "s-startup", model: "claude-opus-5" });
    expect(context.split(opening("claude-opus")).length - 1).toBe(1);
  });

  it("adds the block on compact with the same session id, and always on clear", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-compact", model: "claude-opus-5" });
    expect(sessionStart(project, home, { source: "compact", session_id: "s-compact", model: "claude-opus-5" })).toContain(opening("claude-opus"));
    expect(sessionStart(project, home, { source: "clear", session_id: "s-clear", model: "claude-opus-5" })).toContain(opening("claude-opus"));
  });

  it("omits the block on resume when the marker already names the same overlay", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-resume", model: "claude-opus-5" });
    expect(sessionStart(project, home, { source: "resume", session_id: "s-resume", model: "claude-opus-5" })).not.toContain("<model-overlay");
  });

  it("takes the model from the host-model record of the owner pid when clear has no model field", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-record", model: "claude-opus-5" });
    expect(readHostModel(join(project, ".omc", "state"), Number(OWNER_PID))).toBe("claude-opus-5");
    expect(sessionStart(project, home, { source: "clear", session_id: "s-record-2" })).toContain(opening("claude-opus"));
  });

  it("takes the model from ANTHROPIC_MODEL when no other source is set", () => {
    const context = sessionStart(project, home, { source: "clear", session_id: "s-env" }, { ANTHROPIC_MODEL: "claude-haiku-4-5" });
    expect(context).toContain(opening("claude-haiku"));
  });

  it("omits the block without error when no model source exists", () => {
    expect(sessionStart(project, home, { source: "clear", session_id: "s-none" })).not.toContain("<model-overlay");
  });

  it("with a 200-character budget adds no block and writes no marker; the next start with room delivers the block", () => {
    // The sandbox HUD reminder already takes part of the 200 characters, so neither form of the block fits.
    const body = overlayText("claude-opus", "main")?.text ?? "__missing__";
    const small = sessionStart(project, home, { source: "startup", session_id: "s-budget", model: "claude-opus-5" }, {
      OMC_SESSION_START_CONTEXT_BUDGET: "200",
    });
    expect(small).not.toContain("<model-overlay");
    expect(existsSync(join(project, ".omc", "state", "sessions", "s-budget", "model-overlay.json"))).toBe(false);
    const next = sessionStart(project, home, { source: "startup", session_id: "s-budget", model: "claude-opus-5" });
    expect(next).toContain(body);
  });

  it("writes the session model record with the model", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-model-file", model: "claude-sonnet-4-5" });
    const record = JSON.parse(readFileSync(join(project, ".omc", "state", "sessions", "s-model-file", "session-model.json"), "utf-8")) as { model: string };
    expect(record.model).toBe("claude-sonnet-4-5");
  });

  it("adds nothing when the switch is off", () => {
    expect(sessionStart(project, home, { source: "startup", session_id: "s-off", model: "claude-opus-5" }, { OMC_MODEL_OVERLAY: "0" })).not.toContain("<model-overlay");
  });
});

describe("model overlay: PostModelSwitch", () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omc-model-switch-"));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(join(project, ".omc"), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("adds the block of the new overlay when the target model has a different overlay", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-switch", model: "claude-opus-5" });
    expect(modelSwitch(project, home, { session_id: "s-switch", to_model: "claude-sonnet-4-5" })).toContain(opening("claude-sonnet"));
  });

  it("emits nothing when the target model has the same overlay", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-same", model: "claude-opus-5" });
    expect(modelSwitch(project, home, { session_id: "s-same", to_model: "claude-opus-5" })).toBe("");
  });

  it("emits one line when the target model has no overlay", () => {
    sessionStart(project, home, { source: "startup", session_id: "s-none-switch", model: "claude-opus-5" });
    const context = modelSwitch(project, home, { session_id: "s-none-switch", to_model: "gpt-5" });
    expect(context).toContain("previous model overlay no longer applies");
    expect(context).not.toContain("<model-overlay");
  });

  it("emits nothing when the switch is off", () => {
    expect(modelSwitch(project, home, { session_id: "s-off-switch", to_model: "claude-sonnet-4-5" }, { OMC_MODEL_OVERLAY: "0" })).toBe("");
  });
});

describe("model overlay: templates and registration", () => {
  it("ships an index with at least two entries whose files exist and are at most 1000 characters", () => {
    const templateDir = join(REPO_ROOT, "templates", "model-overlays");
    const index = JSON.parse(readFileSync(join(templateDir, "index.json"), "utf-8")) as { overlays: Array<{ file: string }> };
    expect(index.overlays.length).toBeGreaterThanOrEqual(2);
    for (const entry of index.overlays) {
      expect(existsSync(join(templateDir, entry.file)), entry.file).toBe(true);
      expect(readFileSync(join(templateDir, entry.file), "utf-8").length, entry.file).toBeLessThanOrEqual(1000);
    }
  });

  it("matches full model ids and the aliases opus, sonnet and haiku", () => {
    expect(matchOverlay("claude-opus-5", "main").map((e) => e.name)).toContain("claude-opus");
    expect(matchOverlay("sonnet", "main").map((e) => e.name)).toContain("claude-sonnet");
    expect(matchOverlay("haiku", "main").map((e) => e.name)).toContain("claude-haiku");
    expect(matchOverlay("gpt-5", "main")).toEqual([]);
  });

  it("returns no overlay when the index is corrupt", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-bad-index-"));
    try {
      writeFileSync(join(dir, "index.json"), "{ not json");
      expect(matchOverlay("claude-opus-5", "main", { templateDir: dir })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers a user file with the same name over the shipped one", () => {
    const home = mkdtempSync(join(tmpdir(), "omc-user-overlay-"));
    const previousHome = process.env.HOME;
    try {
      mkdirSync(join(home, ".omc", "model-overlays"), { recursive: true });
      writeFileSync(join(home, ".omc", "model-overlays", "claude-main.md"), "User main overlay text.");
      process.env.HOME = home;
      expect(overlayText("claude-opus", "main")?.text).toBe("User main overlay text.");
    } finally {
      process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps PostModelSwitch out of hooks.json and documents its manual registration in HOOKS.md", () => {
    expect(readFileSync(join(REPO_ROOT, "hooks", "hooks.json"), "utf-8")).not.toContain("PostModelSwitch");
    const docs = readFileSync(join(REPO_ROOT, "docs", "HOOKS.md"), "utf-8");
    expect(docs).toContain("PostModelSwitch");
    expect(docs).toContain("2.1.251");
  });
});

describe("model overlay: SubagentStart hook", () => {
  let root: string;
  let project: string;
  let previous: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omc-subagent-hook-"));
    project = join(root, "project");
    mkdirSync(project, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
    previous = process.env.OMC_MODEL_OVERLAY;
    process.env.OMC_MODEL_OVERLAY = "1";
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MODEL_OVERLAY;
    else process.env.OMC_MODEL_OVERLAY = previous;
    rmSync(root, { recursive: true, force: true });
  });

  it("appends the frontmatter-alias overlay of the agent type to the start context", () => {
    const input = {
      session_id: "s-hook",
      transcript_path: "",
      cwd: project,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "a-1",
      agent_type: "critic",
      prompt: "review",
    } as unknown as SubagentStartInput;
    const context = processSubagentStart(input).hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("Agent critic started (a-1)");
    expect(context).toContain(opening("claude-opus"));
  });
});

describe("model overlay: subagents and building blocks", () => {
  let root: string;
  let sessionDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omc-subagent-overlay-"));
    sessionDir = join(root, "sessions", "s-sub");
    mkdirSync(sessionDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("uses the model recorded for the Agent call, with the subagent role", () => {
    const now = Date.now();
    rememberAgentCallModel(sessionDir, "critic", "claude-haiku-4-5", now);
    expect(subagentOverlay({ sessionDir, agentType: "critic", now: now + 1000 })?.full).toContain(opening("claude-haiku"));
  });

  it("falls back to the frontmatter alias when nothing was recorded", () => {
    expect(subagentOverlay({ sessionDir, agentType: "critic", now: Date.now() })?.full).toContain(opening("claude-opus"));
  });

  it("drops a recorded model older than 60 seconds when it names a different overlay than the alias", () => {
    const now = Date.now();
    rememberAgentCallModel(sessionDir, "critic", "claude-haiku-4-5", now - 61_000);
    expect(subagentOverlay({ sessionDir, agentType: "critic", now })).toBeNull();
  });

  it("writes the host model record with the model and reads it back by pid", () => {
    writeHostModel(root, 4242, "claude-opus-5");
    expect(readHostModel(root, 4242)).toBe("claude-opus-5");
    expect(readHostModel(root, 4243)).toBe("");
  });

  it("builds a block whose commit writes the marker, and skips a resume with the same overlay", () => {
    const block = prepareOverlay({ sessionDir, source: "startup", model: "claude-opus-5", role: "main" });
    expect(block?.full).toContain(opening("claude-opus"));
    expect(existsSync(join(sessionDir, "model-overlay.json"))).toBe(false);
    block?.commit();
    expect(existsSync(join(sessionDir, "model-overlay.json"))).toBe(true);
    expect(prepareOverlay({ sessionDir, source: "resume", model: "claude-opus-5", role: "main" })).toBeNull();
  });
});
