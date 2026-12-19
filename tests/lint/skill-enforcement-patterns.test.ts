/**
 * Lint for the shared enforcement-pattern reference (Iron Law, rationalization
 * table, terminal state). The reference ships unlinked: skills whose default
 * prompt could load it (UNWIRED_SKILLS) must not mention it until the
 * maintainer decides how it is wired in.
 */

import { readFileSync, statSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const REFERENCE_PATH = "skills/skillify/references/enforcement-patterns.md";
const REFERENCE_NAME = "enforcement-patterns.md";
const UNWIRED_SKILLS = ["skillify", "figure-it-out"];
const REFERENCE_HEADINGS = [
  "## 1. Iron Law",
  "## 2. Rationalization table",
  "## 3. Terminal state",
];
const REFERENCE_MIN_BYTES = 2500;
const REFERENCE_MAX_BYTES = 3300;

describe("enforcement patterns reference", () => {
  it("has the three pattern headings", () => {
    const text = readFileSync(join(REPO_ROOT, REFERENCE_PATH), "utf-8");
    for (const heading of REFERENCE_HEADINGS) {
      expect(text, `${REFERENCE_PATH} is missing "${heading}"`).toContain(heading);
    }
  });

  it(`is between ${REFERENCE_MIN_BYTES} and ${REFERENCE_MAX_BYTES} bytes`, () => {
    const bytes = statSync(join(REPO_ROOT, REFERENCE_PATH)).size;
    expect(bytes).toBeGreaterThanOrEqual(REFERENCE_MIN_BYTES);
    expect(bytes).toBeLessThanOrEqual(REFERENCE_MAX_BYTES);
  });

  it("keeps the default prompts of skillify and figure-it-out free of the reference", () => {
    for (const skill of UNWIRED_SKILLS) {
      const text = readFileSync(join(REPO_ROOT, "skills", skill, "SKILL.md"), "utf-8");
      expect(text, `${skill} SKILL.md must not load ${REFERENCE_NAME} by default`).not.toContain(
        REFERENCE_NAME
      );
    }
  });
});
