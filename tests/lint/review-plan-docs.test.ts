import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { planReview } from "../../src/features/review-plan/index.js";

// The review skill points to the unit and angle references that `omc review plan` feeds. These checks hold the pointers
// and the headings that the skill relies on.

const REPO_ROOT = join(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf-8");

const skill = read("skills/review/SKILL.md");
const units = read("skills/review/references/units.md");
const angles = read("skills/review/references/angles.md");

describe("review skill: unit and angle references", () => {
  it("adds a review-units section right after the two-axes section", () => {
    const twoAxes = skill.indexOf("## Two axes, run apart");
    const units = skill.indexOf("## Review units");
    const rules = skill.indexOf("## Rules");

    expect(twoAxes).toBeGreaterThanOrEqual(0);
    expect(units).toBeGreaterThan(twoAxes);
    expect(rules).toBeGreaterThan(units);
  });

  it("names the plan command and both references in the review skill", () => {
    expect(skill).toContain("omc review plan");
    expect(skill).toContain("references/units.md");
    expect(skill).toContain("references/angles.md");
  });

  it("keeps the three unit templates in units.md as headings", () => {
    for (const heading of ["## Triage", "## Unit review", "## Unit design"]) {
      expect(units, `units.md has the heading ${heading}`).toContain(heading);
    }
  });

  it("reports each unit's error review and design review separately", () => {
    expect(units).toMatch(/reported separately/i);
  });

  it("holds the 1d and 1e angle briefs in angles.md", () => {
    expect(angles).toContain("## 1d");
    expect(angles).toContain("## 1e");
  });

  it("gates angle 1e on wrapperSignal, which runs unless the signal is explicitly false", () => {
    expect(angles).toContain("wrapperSignal");
    expect(angles).toMatch(/not explicitly `false`/);
  });

  it("keeps the unit mode opt-in behind --units, so an ordinary review runs as before", () => {
    const section = skill.slice(skill.indexOf("## Review units"), skill.indexOf("## Rules"));

    expect(section).toContain("`--units`");
  });

  it("ties the command the skill runs to the CLI flags and the plan JSON keys", () => {
    const cli = readFileSync(join(REPO_ROOT, "src/cli/commands/review.ts"), "utf-8");
    const plan = planReview("a".repeat(40), []);

    expect(skill).toContain("omc review plan --base <ref> --json");
    expect(cli).toContain("[--base REF]");
    expect(cli).toContain("[--json]");
    for (const key of ["units", "excluded", "wrapperSignal"]) {
      expect(Object.keys(plan)).toContain(key);
      expect(skill).toContain(key);
    }
  });
});
