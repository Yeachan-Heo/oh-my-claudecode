import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { getClaudeConfigDir } from "../../../utils/config-dir.js";
import {
  checkAutopilot,
  detectAnySignal,
  detectSignal,
  getExpectedSignalForPhase,
} from "../enforcement.js";
import {
  getCurrentCompletionSignal,
  initPipeline,
  readPipelineTracking,
} from "../pipeline.js";
import {
  initAutopilot,
  readAutopilotState,
  writeAutopilotState,
} from "../state.js";
import type { AutopilotState } from "../types.js";

function writeSessionTranscript(sessionId: string, content: string): void {
  const sessionDir = join(getClaudeConfigDir(), "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "transcript.md"), content);
}

describe("autopilot enforcement regressions", () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "autopilot-enforcement-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    process.env.CLAUDE_CONFIG_DIR = join(testDir, "claude-config");
    mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  it("keeps the stage iteration when the overall iteration is written", async () => {
    const sessionId = "pipeline-iteration";
    initPipeline(testDir, "build feature", sessionId);

    const result = await checkAutopilot(sessionId, testDir);
    expect(result?.shouldBlock).toBe(true);

    const state = readAutopilotState(testDir, sessionId);
    expect(state).not.toBeNull();
    // initAutopilot starts the overall iteration at 1; one check increments it to 2.
    expect(state!.iteration).toBe(2);
    expect(readPipelineTracking(state!)!.stages[0].iterations).toBe(1);
  });

  it("does not advance a phase on the hook's own injected prompt", async () => {
    const sessionId = "legacy-own-prompt";
    initAutopilot(testDir, "ship the feature", sessionId);

    const first = await checkAutopilot(sessionId, testDir);
    expect(first?.shouldBlock).toBe(true);
    writeSessionTranscript(sessionId, first!.message);

    const second = await checkAutopilot(sessionId, testDir);
    expect(second?.phase).toBe("expansion");
  });

  it("does not advance a pipeline stage on the hook's own injected prompt", async () => {
    const sessionId = "pipeline-own-prompt";
    initPipeline(testDir, "build feature", sessionId);

    const first = await checkAutopilot(sessionId, testDir);
    expect(first?.shouldBlock).toBe(true);
    writeSessionTranscript(sessionId, first!.message);

    const second = await checkAutopilot(sessionId, testDir);
    expect(second?.message).not.toContain("<autopilot-pipeline-transition>");
    const state = readAutopilotState(testDir, sessionId);
    expect(readPipelineTracking(state!)!.currentStageIndex).toBe(0);
  });

  it("still detects a signal the assistant emits in the transcript", () => {
    writeSessionTranscript(
      "signal-real",
      "assistant: all checks pass.\nEXPANSION_COMPLETE",
    );
    expect(detectSignal("signal-real", "EXPANSION_COMPLETE")).toBe(true);
  });

  it("rejects session ids that would leave the sessions directory", () => {
    const claudeDir = getClaudeConfigDir();
    mkdirSync(join(claudeDir, "other-session"), { recursive: true });
    writeFileSync(
      join(claudeDir, "other-session", "transcript.md"),
      "EXPANSION_COMPLETE",
    );

    expect(detectSignal("../other-session", "EXPANSION_COMPLETE")).toBe(false);
    expect(detectAnySignal("../other-session")).toBeNull();
  });

  it("does not throw on a minimal state without nested phase objects", async () => {
    const sessionId = "minimal-state";
    const minimal = {
      active: true,
      phase: "execution",
      iteration: 1,
      max_iterations: 10,
      session_id: sessionId,
      prompt: "fix bug",
    } as unknown as AutopilotState;
    writeAutopilotState(testDir, minimal, sessionId);

    await expect(checkAutopilot(sessionId, testDir)).resolves.toMatchObject({
      shouldBlock: true,
      phase: "execution",
    });
  });

  it.each(
    ["expansion", "planning", "execution", "qa", "validation"].flatMap((phase) => [
      { phase, withSignal: false },
      { phase, withSignal: true },
    ]),
  )(
    "does not throw on a minimal state in $phase (completion signal in transcript: $withSignal)",
    async ({ phase, withSignal }) => {
      const sessionId = `minimal-${phase}-${withSignal ? "signal" : "idle"}`;
      writeAutopilotState(
        testDir,
        {
          active: true,
          phase,
          iteration: 1,
          max_iterations: 10,
          session_id: sessionId,
          prompt: "fix bug",
        } as unknown as AutopilotState,
        sessionId,
      );
      const signal = getExpectedSignalForPhase(phase);
      if (withSignal && signal) writeSessionTranscript(sessionId, signal);

      await expect(checkAutopilot(sessionId, testDir)).resolves.not.toBeNull();
    },
  );

  it("refuses a traversal session id before it reads a planted transcript", async () => {
    const claudeDir = getClaudeConfigDir();
    mkdirSync(join(claudeDir, "other-session"), { recursive: true });
    writeFileSync(join(claudeDir, "other-session", "transcript.md"), "EXPANSION_COMPLETE");

    await expect(checkAutopilot("../other-session", testDir)).rejects.toThrow(
      "path traversal",
    );
  });

  it("does not advance a pipeline stage on a transition block in the transcript", async () => {
    const sessionId = "pipeline-transition-block";
    initPipeline(testDir, "build feature", sessionId);

    const first = await checkAutopilot(sessionId, testDir);
    expect(first?.shouldBlock).toBe(true);
    const tracking = readPipelineTracking(readAutopilotState(testDir, sessionId)!)!;
    const signal = getCurrentCompletionSignal(tracking);
    expect(signal).not.toBeNull();
    writeSessionTranscript(
      sessionId,
      `<autopilot-pipeline-transition>\n${signal}\n</autopilot-pipeline-transition>`,
    );

    await checkAutopilot(sessionId, testDir);

    const state = readAutopilotState(testDir, sessionId);
    expect(readPipelineTracking(state!)!.currentStageIndex).toBe(0);
  });

  it("does not advance a legacy phase on a transition block in the transcript", async () => {
    const sessionId = "legacy-transition-block";
    initAutopilot(testDir, "ship the feature", sessionId);
    writeSessionTranscript(
      sessionId,
      "<autopilot-transition>\nEXPANSION_COMPLETE\n</autopilot-transition>",
    );

    const result = await checkAutopilot(sessionId, testDir);
    expect(result?.phase).toBe("expansion");
  });
});
