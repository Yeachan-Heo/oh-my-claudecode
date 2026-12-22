import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const RALPLAN = readFileSync(join(ROOT, "skills/ralplan/SKILL.md"), "utf-8");
const PLAN = readFileSync(join(ROOT, "skills/plan/SKILL.md"), "utf-8");

const FIELDS = [
  "User goal",
  "Out of scope",
  "Success criterion",
  "Assumptions",
  "Open questions",
];

describe("ralplan intent stage (opt-in)", () => {
  it("ralplan/SKILL.md has an Intent stage section after the Planning/Execution Boundary", () => {
    const boundary = RALPLAN.indexOf("## Planning/Execution Boundary");
    const intent = RALPLAN.indexOf("## Intent stage");
    const invoke = RALPLAN.indexOf("This skill invokes the Plan skill in consensus mode");
    expect(boundary).toBeGreaterThan(0);
    expect(intent).toBeGreaterThan(boundary);
    expect(invoke).toBeGreaterThan(intent);
  });

  it("ralplan/SKILL.md names the five intent fields, the OMC_RALPLAN_INTENT=1 switch, and says Architect and Critic receive them each iteration", () => {
    for (const field of FIELDS) expect(RALPLAN).toContain(`**${field}**`);
    expect(RALPLAN).toContain("OMC_RALPLAN_INTENT=1");
    expect(RALPLAN).toMatch(/Architect and Critic[^\n]*every iteration/);
  });

  it("plan/SKILL.md gates the intent stage on OMC_RALPLAN_INTENT=1 and keeps the default on-entry write", () => {
    expect(PLAN).toContain("**Intent stage** (opt-in: only when `OMC_RALPLAN_INTENT=1`");
    expect(PLAN).toContain("Before iteration 1** (only when `OMC_RALPLAN_INTENT=1`)");
    expect(PLAN).toContain('state_write(mode="ralplan", active=true, session_id=<current_session_id>)');
  });

  it("plan/SKILL.md has the five intent fields inside the opt-in Intent stage", () => {
    const stage = PLAN.indexOf("**Intent stage**");
    expect(stage).toBeGreaterThan(0);
    const section = PLAN.slice(stage);
    for (const field of FIELDS) expect(section).toContain(`**${field}**`);
  });

  it("plan/SKILL.md writes the working phase only in the opt-in branch, before iteration 1", () => {
    const iterationOne = PLAN.indexOf("1. **Planner** creates initial plan");
    const workingWrite = PLAN.indexOf('current_phase="planning"');
    expect(workingWrite).toBeGreaterThan(0);
    expect(workingWrite).toBeLessThan(iterationOne);
  });
});
