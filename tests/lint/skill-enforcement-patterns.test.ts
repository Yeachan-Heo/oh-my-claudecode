/**
 * Lint for the shared enforcement-pattern reference (Iron Law, rationalization
 * table, terminal state). Skills that author or design skills must link the
 * reference. Every skill listed in SKILLS_WITH_PATTERNS may carry at most one
 * Iron Law block, a rationalization table of 4 to 8 rows, a Terminal State that
 * names an existing skill, and no MANDATORY or CRITICAL beyond its baseline.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const REFERENCE_PATH = "skills/skillify/references/enforcement-patterns.md";
const REFERENCE_NAME = "enforcement-patterns.md";
const FIGURE_IT_OUT_LINK = "../skillify/references/enforcement-patterns.md";
const LINKING_SKILLS = ["skillify", "figure-it-out"];
const REFERENCE_HEADINGS = [
  "## 1. Iron Law",
  "## 2. Rationalization table",
  "## 3. Terminal state",
];
const REFERENCE_MIN_BYTES = 2500;
const REFERENCE_MAX_BYTES = 3300;
const FENCE = "```";

// Process skills that carry the reference patterns.
export const SKILLS_WITH_PATTERNS: string[] = ["tdd", "verify", "review", "ultragoal"];

// Agent prompts that carry the TDD Iron Law as a bare code block.
export const AGENTS_WITH_PATTERNS: string[] = ["test-engineer"];

// MANDATORY and CRITICAL counts when this lint was written. A count may only shrink.
const EMPHASIS_BASELINE: Readonly<Record<string, number>> = {
  tdd: 0,
  verify: 0,
  review: 0,
  ultragoal: 0,
  "test-engineer": 1,
};

const RATIONALIZATION_MIN_ROWS = 4;
const RATIONALIZATION_MAX_ROWS = 8;
const TEST_ENGINEER_RULE = "No production code without a failing test first.";

function readSkill(root: string, skill: string): string {
  return readFileSync(join(root, "skills", skill, "SKILL.md"), "utf-8");
}

function readPattern(root: string, name: string): string {
  const path = AGENTS_WITH_PATTERNS.includes(name)
    ? join(root, "agents", `${name}.md`)
    : join(root, "skills", name, "SKILL.md");
  return readFileSync(path, "utf-8");
}

function writeSkill(root: string, skill: string, text: string): void {
  mkdirSync(join(root, "skills", skill), { recursive: true });
  writeFileSync(join(root, "skills", skill, "SKILL.md"), text);
}

// Counts fenced code blocks that sit under a heading containing "Iron Law".
function countIronLawBlocks(text: string): number {
  let heading = "";
  let inFence = false;
  let count = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith(FENCE)) {
      if (!inFence && /iron law/i.test(heading)) count++;
      inFence = !inFence;
    } else if (!inFence && line.startsWith("#")) {
      heading = line;
    }
  }
  return count;
}

function ironLawErrors(root: string, skills: readonly string[]): string[] {
  return skills.flatMap((skill) => {
    const count = countIronLawBlocks(readSkill(root, skill));
    return count > 1 ? [`${skill}: ${count} Iron Law blocks, at most one`] : [];
  });
}

function linkErrors(root: string, skill: string): string[] {
  return readSkill(root, skill).includes(REFERENCE_NAME)
    ? []
    : [`${skill}: SKILL.md does not link ${REFERENCE_NAME}`];
}

function skillWithIronLaws(count: number): string {
  const sections = Array.from(
    { length: count },
    (_, i) => `## Iron Law ${i + 1}\n\n${FENCE}text\nNO CODE WITHOUT A FAILING TEST\n${FENCE}\n`
  );
  return ["---", "name: tdd", "description: fixture", "---", "", ...sections].join("\n");
}

function skillWithTerminalState(next: string): string {
  return ["---", "name: tdd", "description: fixture", "---", "", "## Terminal State", "", `Then invoke \`${next}\`.`, ""].join("\n");
}

// Lines under the first heading that contains `title`, up to the next level-2 heading.
function sectionLines(text: string, title: string): string[] | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("#") && line.includes(title));
  if (start < 0) return undefined;
  const next = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start + 1, next < 0 ? undefined : next);
}

function terminalStateErrors(root: string, skill: string): string[] {
  const section = sectionLines(readSkill(root, skill), "Terminal State");
  if (!section) return [`${skill}: no Terminal State section`];
  const successors = section.flatMap((line) => [...line.matchAll(/invoke `([a-z0-9-]+)`/g)].map((m) => m[1]));
  if (successors.length === 0) return [`${skill}: Terminal State names no successor skill`];
  return successors.flatMap((name) =>
    existsSync(join(root, "skills", name, "SKILL.md")) ? [] : [`${skill}: Terminal State names missing skill ${name}`]
  );
}

function rationalizationErrors(root: string, skill: string): string[] {
  const section = sectionLines(readSkill(root, skill), "Rationalization");
  if (!section) return [`${skill}: no Rationalization table`];
  // The table has a header row and a separator row before its data rows.
  const rows = Math.max(section.filter((line) => line.startsWith("|")).length - 2, 0);
  return rows < RATIONALIZATION_MIN_ROWS || rows > RATIONALIZATION_MAX_ROWS
    ? [`${skill}: rationalization table has ${rows} rows, want ${RATIONALIZATION_MIN_ROWS} to ${RATIONALIZATION_MAX_ROWS}`]
    : [];
}

function emphasisErrors(root: string, name: string): string[] {
  const count = (readPattern(root, name).match(/\b(MANDATORY|CRITICAL)\b/g) ?? []).length;
  const baseline = EMPHASIS_BASELINE[name];
  return count > baseline ? [`${name}: ${count} MANDATORY/CRITICAL, baseline is ${baseline}`] : [];
}

// The test-engineer rule is a bare code block: the line before and after it is a fence, and no all-caps form remains.
function testEngineerRuleErrors(root: string): string[] {
  const text = readFileSync(join(root, "agents", "test-engineer.md"), "utf-8");
  const lines = text.split("\n").map((line) => line.trim());
  const at = lines.indexOf(TEST_ENGINEER_RULE);
  const errors: string[] = [];
  if (at < 1 || lines[at - 1] !== FENCE || lines[at + 1] !== FENCE) {
    errors.push("test-engineer: iron law is not a bare code block");
  }
  if (text.includes("THE IRON LAW") || text.includes("NO PRODUCTION CODE")) {
    errors.push("test-engineer: iron law still in capitals");
  }
  return errors;
}

describe("enforcement patterns reference", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "enforcement-patterns-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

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

  it("is linked from every skill that drafts skills", () => {
    for (const skill of LINKING_SKILLS) {
      expect(linkErrors(REPO_ROOT, skill)).toEqual([]);
    }
  });

  it("resolves the figure-it-out link to the reference file", () => {
    expect(readSkill(REPO_ROOT, "figure-it-out")).toContain(FIGURE_IT_OUT_LINK);
    expect(existsSync(join(REPO_ROOT, "skills/figure-it-out", FIGURE_IT_OUT_LINK))).toBe(true);
  });

  it("names skillify when its SKILL.md lost the link", () => {
    const stripped = readSkill(REPO_ROOT, "skillify")
      .split("\n")
      .filter((line) => !line.includes(REFERENCE_NAME))
      .join("\n");
    writeSkill(tmp, "skillify", stripped);
    expect(linkErrors(tmp, "skillify")).toEqual([
      `skillify: SKILL.md does not link ${REFERENCE_NAME}`,
    ]);
  });

  it("accepts a listed skill with one Iron Law block", () => {
    writeSkill(tmp, "tdd", skillWithIronLaws(1));
    expect(ironLawErrors(tmp, ["tdd"])).toEqual([]);
  });

  it("names a listed skill that has two Iron Law blocks", () => {
    writeSkill(tmp, "tdd", skillWithIronLaws(2));
    expect(ironLawErrors(tmp, ["tdd"])).toEqual(["tdd: 2 Iron Law blocks, at most one"]);
  });

  it("passes for the current SKILLS_WITH_PATTERNS list", () => {
    expect(ironLawErrors(REPO_ROOT, SKILLS_WITH_PATTERNS)).toEqual([]);
  });

  it("gives every listed skill a Terminal State that names an existing skill", () => {
    for (const skill of SKILLS_WITH_PATTERNS) {
      expect(terminalStateErrors(REPO_ROOT, skill)).toEqual([]);
    }
  });

  it("names a Terminal State that invokes a missing skill", () => {
    writeSkill(tmp, "tdd", skillWithTerminalState("nieistniejacy"));
    expect(terminalStateErrors(tmp, "tdd")).toEqual(["tdd: Terminal State names missing skill nieistniejacy"]);
  });

  it("keeps every listed skill's rationalization table between 4 and 8 rows", () => {
    for (const skill of SKILLS_WITH_PATTERNS) {
      expect(rationalizationErrors(REPO_ROOT, skill)).toEqual([]);
    }
  });

  it("keeps MANDATORY and CRITICAL within the baseline for every pattern file", () => {
    for (const name of [...SKILLS_WITH_PATTERNS, ...AGENTS_WITH_PATTERNS]) {
      expect(emphasisErrors(REPO_ROOT, name)).toEqual([]);
    }
  });

  it("keeps the test-engineer iron law as a bare code block without capitals", () => {
    expect(testEngineerRuleErrors(REPO_ROOT)).toEqual([]);
  });
});
