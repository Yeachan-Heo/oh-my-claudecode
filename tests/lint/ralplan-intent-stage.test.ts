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

describe("ralplan intent stage", () => {
  it("ralplan/SKILL.md has an Intent stage section after the Planning/Execution Boundary", () => {
    const boundary = RALPLAN.indexOf("## Planning/Execution Boundary");
    const intent = RALPLAN.indexOf("## Intent stage");
    const invoke = RALPLAN.indexOf("This skill invokes the Plan skill in consensus mode");
    expect(boundary).toBeGreaterThan(0);
    expect(intent).toBeGreaterThan(boundary);
    expect(invoke).toBeGreaterThan(intent);
  });

  it("ralplan/SKILL.md names the five intent fields and says Architect and Critic receive them each iteration", () => {
    for (const field of FIELDS) expect(RALPLAN).toContain(`**${field}**`);
    expect(RALPLAN).toMatch(/Architect and Critic[^\n]*every iteration/);
  });

  it("plan/SKILL.md has an Intent stage section with the five fields", () => {
    expect(PLAN).toContain("Intent stage");
    for (const field of FIELDS) expect(PLAN).toContain(`**${field}**`);
  });

  it("plan/SKILL.md writes current_phase intent on entry and a working phase before iteration 1", () => {
    const intentWrite = PLAN.indexOf('current_phase="intent"');
    const iterationOne = PLAN.indexOf("1. **Planner** creates initial plan");
    expect(intentWrite).toBeGreaterThan(0);
    expect(iterationOne).toBeGreaterThan(intentWrite);
    const workingWrite = PLAN.indexOf('current_phase="planning"');
    expect(workingWrite).toBeGreaterThan(intentWrite);
    expect(workingWrite).toBeLessThan(iterationOne);
  });
});
