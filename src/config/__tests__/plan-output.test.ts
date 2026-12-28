import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkAutopilot } from "../../hooks/autopilot/enforcement.js";
import { processHook } from "../../hooks/bridge.js";
import {
  getPlanPath,
  initAutopilot,
  readAutopilotState,
  writeAutopilotState,
} from "../../hooks/autopilot/state.js";
import {
  DEFAULT_PLAN_OUTPUT_DIRECTORY,
  DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE,
  getPlanOutputDirectory,
  getPlanOutputFilenameTemplate,
  resolveAutopilotPlanPath,
  resolveOpenQuestionsPlanPath,
  resolvePlanOutputAbsolutePath,
  resolvePlanOutputFilename,
  resolvePlanOutputPath,
} from "../plan-output.js";

describe("plan output helpers", () => {
  it("uses default directory and filename template", () => {
    expect(getPlanOutputDirectory()).toBe(DEFAULT_PLAN_OUTPUT_DIRECTORY);
    expect(getPlanOutputFilenameTemplate()).toBe(
      DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE,
    );
  });

  it("renders default artifact paths", () => {
    expect(resolveAutopilotPlanPath()).toBe(".omc/plans/autopilot-impl.md");
    expect(resolveOpenQuestionsPlanPath()).toBe(".omc/plans/open-questions.md");
  });

  it("applies custom directory and filename template", () => {
    const config = {
      planOutput: {
        directory: "docs/plans",
        filenameTemplate: "plan-{{name}}.md",
      },
    };

    expect(resolvePlanOutputFilename("autopilot-impl", config)).toBe(
      "plan-autopilot-impl.md",
    );
    expect(resolvePlanOutputPath("autopilot-impl", config)).toBe(
      "docs/plans/plan-autopilot-impl.md",
    );
  });

  it("falls back safely for invalid directory and filename templates", () => {
    const config = {
      planOutput: {
        directory: "../outside",
        filenameTemplate: "../bad.md",
      },
    };

    expect(resolvePlanOutputPath("Autopilot Impl", config)).toBe(
      ".omc/plans/autopilot-impl.md",
    );
  });

  it("builds absolute paths from the configured relative output path", () => {
    const config = {
      planOutput: {
        directory: "docs/plans",
        filenameTemplate: "{{kind}}.plan.md",
      },
    };

    expect(
      resolvePlanOutputAbsolutePath("/repo", "autopilot-impl", config),
    ).toBe("/repo/docs/plans/autopilot-impl.plan.md");
  });
});

describe("autopilot plan path uses the plan output settings", () => {
  const isolatedEnv = [
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "APPDATA",
    "CLAUDE_CONFIG_DIR",
  ] as const;
  const previousEnv: Record<string, string | undefined> = {};
  let testDir: string;
  let outsideDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "plan-output-legacy-"));
    outsideDir = mkdtempSync(join(tmpdir(), "plan-output-elsewhere-"));
    for (const name of isolatedEnv) previousEnv[name] = process.env[name];
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    process.env.XDG_CONFIG_HOME = join(testDir, "xdg-config");
    process.env.APPDATA = join(testDir, "appdata");
    process.env.CLAUDE_CONFIG_DIR = join(testDir, "claude-config");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(outsideDir, { recursive: true, force: true });
    rmSync(testDir, { recursive: true, force: true });
    for (const name of isolatedEnv) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  });

  async function planningPrompt(sessionId: string): Promise<string> {
    initAutopilot(testDir, "ship the feature", sessionId);
    const state = readAutopilotState(testDir, sessionId)!;
    writeAutopilotState(testDir, { ...state, phase: "planning" }, sessionId);

    const result = await checkAutopilot(sessionId, testDir);
    expect(result?.shouldBlock).toBe(true);
    return result?.message ?? "";
  }

  it("names the configured plan directory in the planning prompt", async () => {
    mkdirSync(join(testDir, ".claude"), { recursive: true });
    writeFileSync(
      join(testDir, ".claude", "omc.jsonc"),
      '{"planOutput":{"directory":"docs/plans"}}',
    );

    const prompt = await planningPrompt("legacy-plan-dir-configured");
    expect(prompt).toContain("docs/plans/autopilot-impl.md");
    expect(prompt).not.toContain(".omc/plans/autopilot-impl.md");
  });

  it("keeps the default plan path when planOutput is not set", async () => {
    const prompt = await planningPrompt("legacy-plan-dir-default");
    expect(prompt).toContain(".omc/plans/autopilot-impl.md");
  });

  function writeProjectPlanOutput(): void {
    mkdirSync(join(testDir, ".claude"), { recursive: true });
    writeFileSync(
      join(testDir, ".claude", "omc.jsonc"),
      '{"planOutput":{"directory":"docs/plans"}}',
    );
  }

  it("getPlanPath reads the project settings when the process runs elsewhere", () => {
    writeProjectPlanOutput();
    vi.spyOn(process, "cwd").mockReturnValue(outsideDir);

    expect(getPlanPath(testDir)).toBe(
      join(testDir, "docs", "plans", "autopilot-impl.md"),
    );
  });

  it("getPlanPath keeps the default path without the setting when the process runs elsewhere", () => {
    vi.spyOn(process, "cwd").mockReturnValue(outsideDir);

    expect(getPlanPath(testDir)).toBe(
      join(testDir, ".omc", "plans", "autopilot-impl.md"),
    );
  });

  it("the bridge planning prompt reads the project settings when the process runs elsewhere", async () => {
    writeProjectPlanOutput();
    vi.spyOn(process, "cwd").mockReturnValue(outsideDir);
    const sessionId = "bridge-plan-dir-elsewhere";
    initAutopilot(testDir, "ship the feature", sessionId);
    const state = readAutopilotState(testDir, sessionId)!;
    writeAutopilotState(testDir, { ...state, phase: "planning" }, sessionId);

    const result = await processHook("autopilot", { sessionId, directory: testDir });
    expect(result.message).toContain("docs/plans/autopilot-impl.md");
    expect(result.message).not.toContain(".omc/plans/autopilot-impl.md");
  });

  it("the bridge planning prompt keeps the default path without the setting when the process runs elsewhere", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(outsideDir);
    const sessionId = "bridge-plan-dir-default-elsewhere";
    initAutopilot(testDir, "ship the feature", sessionId);
    const state = readAutopilotState(testDir, sessionId)!;
    writeAutopilotState(testDir, { ...state, phase: "planning" }, sessionId);

    const result = await processHook("autopilot", { sessionId, directory: testDir });
    expect(result.message).toContain(".omc/plans/autopilot-impl.md");
  });
});
