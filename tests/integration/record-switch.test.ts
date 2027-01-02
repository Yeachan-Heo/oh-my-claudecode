/**
 * The record switch (OMC_OFF_RECORD=1): the `omc: help` and `omc: no-recall <prompt>` prompt commands, the skill
 * injection skipped for a no-recall prompt, the remember guard of an off-record session. The hook scripts run
 * as spawned processes with HOME in a temp directory; the session-end guard runs in process with its dist modules
 * replaced. Needs dist/ (the test run builds it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseRecordSwitch, setOffRecord } from "../../scripts/lib/off-record-gate.mjs";

vi.mock("../../scripts/lib/stdin.mjs", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSessionEndFrame: vi.fn(),
}));
vi.mock("../../dist/hooks/session-end/cleanup-manifest.js", () => ({ sealWikiManifest: vi.fn() }));
vi.mock("../../dist/hooks/session-end/foreground-bootstrap.js", () => ({
  publishSessionEndBootstrap: vi.fn(async () => ({ continue: true, suppressOutput: true })),
}));
vi.mock("../../dist/lib/worktree-paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveToWorktreeRoot: (directory: string) => directory,
}));

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SESSION = "s1";
const NO_RECALL_NOTE = "OMC: no-recall: no learned skills for this prompt.";
const SKILL_TRIGGER = "widget-report";
const SKILL_PROMPT = `jak działa ${SKILL_TRIGGER}`;
const REMEMBER_OUTPUT = "done <remember>tajne</remember>";

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runScript(script: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv, cwd: string, args: string[] = []) {
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, "scripts", script), ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, exitCode: code ?? 1 }); });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(input));
  });
}

interface HookJson {
  continue?: boolean;
  decision?: string;
  reason?: string;
  hookSpecificOutput?: { additionalContext?: string; suppressOriginalPrompt?: boolean };
}

/** The single JSON object a hook printed. */
function hookOutput(result: RunResult): HookJson {
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}") as HookJson;
}

describe("record switch: prompt commands and skill injection", () => {
  let cwd: string;
  let home: string;
  let savedEnv: NodeJS.ProcessEnv;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    cwd = mkdtempSync(join(tmpdir(), "record-switch-"));
    home = join(cwd, "home");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(cwd, ".omc", "skills"), { recursive: true });
    writeFileSync(
      join(cwd, ".omc", "skills", "widget-report.md"),
      `---\nname: Widget Report\ntriggers:\n  - ${SKILL_TRIGGER}\n---\nWidget report instructions\n`,
    );
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(cwd, "config"),
      CLAUDE_CONFIG_DIR: join(cwd, "claude"),
      NODE_NO_WARNINGS: "1",
      OMC_DISABLE_MULTIREPO: "1",
      OMC_STATE_DIR: join(cwd, ".omc"),
      OMC_JEV_LOG_DIR: join(cwd, "jev-logs"),
      OMC_JEV_QUIET: "1",
      OMC_OFF_RECORD: "1",
    };
    process.env = { ...env };
  });

  afterEach(() => {
    process.env = savedEnv;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("omc: help blocks the prompt with the four forms, the session state and suppressOriginalPrompt", async () => {
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: help", cwd, session_id: SESSION }, env, cwd));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("no-recall");
    expect(out.reason).toContain("off-record: no");
    expect(out.hookSpecificOutput?.suppressOriginalPrompt).toBe(true);
  });

  it("the help list says what the off-record switch does and does not cover", async () => {
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: help", cwd, session_id: SESSION }, env, cwd));
    expect(out.reason).toContain("- omc: off-record: this session sends nothing out and writes no <remember> entry.");
    expect(out.reason).toContain("- omc: no-recall <prompt>: no learned skills for this prompt");
    expect(out.reason).not.toContain("writes no memory");
    expect(out.reason).not.toContain("without memory recall");
  });

  it("the command word is read in any letter case: OMC: HELP blocks the prompt", async () => {
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "OMC: HELP", cwd, session_id: SESSION }, env, cwd));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("off-record: no");
  });

  it("omc: help reports off-record: yes for a session switched off", async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: help", cwd, session_id: SESSION }, env, cwd));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("off-record: yes");
  });

  it("control: omc: help without OMC_OFF_RECORD is not a command", async () => {
    delete env.OMC_OFF_RECORD;
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: help", cwd, session_id: SESSION }, env, cwd));
    expect(out.decision).toBeUndefined();
  });

  it("omc: no-recall adds the note and the rest of the prompt still goes through keyword detection", async () => {
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: no-recall cancelomc", cwd, session_id: SESSION }, env, cwd));
    const context = out.hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain(NO_RECALL_NOTE);
    expect(context).toMatch(/cancel/i);
  });

  it("omc: no-recall reads the slash command at the start of the rest of the prompt", async () => {
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: no-recall /ralplan plan the cache", cwd, session_id: SESSION }, env, cwd));
    expect(out.hookSpecificOutput?.additionalContext ?? "").toContain("[RALPLAN INIT]");
  });

  it("control: omc: no-recall without OMC_OFF_RECORD adds no note", async () => {
    delete env.OMC_OFF_RECORD;
    const out = hookOutput(await runScript("keyword-detector.mjs", { prompt: "omc: no-recall cancelomc", cwd, session_id: SESSION }, env, cwd));
    expect(out.hookSpecificOutput?.additionalContext ?? "").not.toContain(NO_RECALL_NOTE);
  });

  it("skill-injector: a no-recall prompt gets no learned skill", async () => {
    const out = hookOutput(await runScript("skill-injector.mjs", { prompt: `omc: no-recall ${SKILL_PROMPT}`, cwd, session_id: "s-nr" }, env, cwd));
    expect(out).toEqual({ continue: true, suppressOutput: true });
  });

  it("skill-injector: the same text without the command gets the learned skill", async () => {
    const out = hookOutput(await runScript("skill-injector.mjs", { prompt: SKILL_PROMPT, cwd, session_id: "s-plain" }, env, cwd));
    expect(out.hookSpecificOutput?.additionalContext).toContain("Widget Report");
  });

  it("control: a no-recall prompt without OMC_OFF_RECORD gets the learned skill", async () => {
    delete env.OMC_OFF_RECORD;
    const out = hookOutput(await runScript("skill-injector.mjs", { prompt: `omc: no-recall ${SKILL_PROMPT}`, cwd, session_id: "s-nr-off" }, env, cwd));
    expect(out.hookSpecificOutput?.additionalContext).toContain("Widget Report");
  });

  it("subagent stop: an off-record session writes no <remember> entry until omc: on-record", async () => {
    const { getNotepadStats } = await importDist<NotepadModule>("hooks/notepad/index.js");
    const stop = (sessionId: string) => runScript(
      "subagent-tracker.mjs",
      {
        hook_event_name: "SubagentStop",
        stop_hook_active: false,
        agent_id: "agent-record",
        agent_type: "oh-my-claudecode:executor",
        last_assistant_message: REMEMBER_OUTPUT,
        session_id: sessionId,
        cwd,
      },
      env,
      cwd,
      ["stop"],
    );

    await runScript("keyword-detector.mjs", { prompt: "omc: off-record", cwd, session_id: SESSION }, env, cwd);
    expect((await stop(SESSION)).exitCode).toBe(0);
    expect(getNotepadStats(cwd).workingMemoryEntries).toBe(0);

    await runScript("keyword-detector.mjs", { prompt: "omc: on-record", cwd, session_id: SESSION }, env, cwd);
    expect((await stop(SESSION)).exitCode).toBe(0);
    expect(getNotepadStats(cwd).workingMemoryEntries).toBe(1);

    // The PostToolUse verifier saves no <remember> entry of a Task result, even on the record.
    const verifier = await runScript(
      "post-tool-verifier.mjs",
      { tool_name: "Task", tool_response: "done <remember>verifier note</remember>", session_id: SESSION, cwd },
      env,
      cwd,
    );
    expect(verifier.exitCode).toBe(0);
    expect(getNotepadStats(cwd).workingMemoryEntries).toBe(1);
  });

  it("control: the off-record state without OMC_OFF_RECORD does not stop <remember>", async () => {
    const { getNotepadStats } = await importDist<NotepadModule>("hooks/notepad/index.js");
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    delete env.OMC_OFF_RECORD;
    const result = await runScript(
      "subagent-tracker.mjs",
      {
        hook_event_name: "SubagentStop",
        stop_hook_active: false,
        agent_id: "agent-control",
        agent_type: "oh-my-claudecode:executor",
        last_assistant_message: REMEMBER_OUTPUT,
        session_id: SESSION,
        cwd,
      },
      env,
      cwd,
      ["stop"],
    );
    expect(result.exitCode).toBe(0);
    expect(getNotepadStats(cwd).workingMemoryEntries).toBe(1);
  });
});

describe("record switch: the command on the first line", () => {
  it("reads the command word in any letter case", () => {
    expect(parseRecordSwitch("OMC: HELP").command).toBe("help");
    expect(parseRecordSwitch("Omc: No-Recall cancelomc")).toEqual({ command: "no-recall", rest: "cancelomc" });
    expect(parseRecordSwitch("OMC: Off-Record").command).toBe("off");
  });

  it("takes off-record, on-record and help only when nothing else is on the first line", () => {
    expect(parseRecordSwitch("omc: help me with X").command).toBeNull();
    expect(parseRecordSwitch("omc: off-record now").command).toBeNull();
    expect(parseRecordSwitch("omc: on-record please").command).toBeNull();
    expect(parseRecordSwitch("omc: help\nmore text").command).toBe("help");
  });
});

interface NotepadModule {
  getNotepadStats(directory: string): { workingMemoryEntries: number };
}

interface ManifestModule {
  sealWikiManifest: ReturnType<typeof vi.fn>;
}

/** A module of dist/, loaded by a computed path (dist is built by the test run; the path is not type-checked). */
async function importDist<T>(relative: string): Promise<T> {
  return (await import(pathToFileURL(join(PROJECT_ROOT, "dist", relative)).href)) as T;
}

describe("record switch: session end of an off-record session", () => {
  let cwd: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    cwd = mkdtempSync(join(tmpdir(), "record-switch-end-"));
    process.env = {
      PATH: process.env.PATH,
      HOME: join(cwd, "home"),
      USERPROFILE: join(cwd, "home"),
      OMC_STATE_DIR: join(cwd, ".omc"),
      OMC_JEV_LOG_DIR: join(cwd, "jev-logs"),
      OMC_OFF_RECORD: "1",
    };
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = savedEnv;
    rmSync(cwd, { recursive: true, force: true });
  });

  async function endSession(sessionId: string) {
    const stdin = (await import(pathToFileURL(join(PROJECT_ROOT, "scripts", "lib", "stdin.mjs")).href)) as {
      readSessionEndFrame: ReturnType<typeof vi.fn>;
    };
    stdin.readSessionEndFrame.mockResolvedValue({
      status: "ok",
      value: { cwd, session_id: sessionId, transcript_path: join(cwd, "t.jsonl"), reason: "other" },
    });
    const { runSessionEndHook } = await import(pathToFileURL(join(PROJECT_ROOT, "scripts", "session-end.mjs")).href);
    await runSessionEndHook();
    const manifest = await importDist<ManifestModule>("hooks/session-end/cleanup-manifest.js");
    return manifest.sealWikiManifest;
  }

  it("an off-record session seals the wiki producer with no work", async () => {
    setOffRecord({ sessionId: "s1", offRecord: true }, process.env);
    const seal = await endSession("s1");
    expect(seal).toHaveBeenCalledTimes(1);
    expect(seal).toHaveBeenLastCalledWith(cwd, "s1", undefined);
  });

  it("a session that is not off-record seals the wiki producer with no work too", async () => {
    const seal = await endSession("s2");
    expect(seal).toHaveBeenLastCalledWith(cwd, "s2", undefined);
  });
});
