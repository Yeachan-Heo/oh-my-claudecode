/**
 * Lint for the shared enforcement-pattern reference (Iron Law, rationalization
 * table, terminal state). Skills that author or design skills must link the
 * reference, and every skill listed in SKILLS_WITH_PATTERNS must state its Iron
 * Law and carry at most one Iron Law block.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

// Skills that carry the reference patterns. Each entry must carry an Iron Law
// and at most one Iron Law block.
export const SKILLS_WITH_PATTERNS: string[] = ["skillify", "figure-it-out"];

function readSkill(root: string, skill: string): string {
  return readFileSync(join(root, "skills", skill, "SKILL.md"), "utf-8");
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

// A listed skill must state its Iron Law and carry at most one Iron Law block.
function ironLawErrors(root: string, skills: readonly string[]): string[] {
  return skills.flatMap((skill) => {
    const text = readSkill(root, skill);
    const errors: string[] = [];
    if (!/iron law/i.test(text)) errors.push(`${skill}: SKILL.md does not carry an Iron Law`);
    const count = countIronLawBlocks(text);
    if (count > 1) errors.push(`${skill}: ${count} Iron Law blocks, at most one`);
    return errors;
  });
}

function linkingSkills(root: string): string[] {
  return readdirSync(join(root, "skills")).filter(
    (skill) =>
      existsSync(join(root, "skills", skill, "SKILL.md")) &&
      readSkill(root, skill).includes(REFERENCE_NAME)
  );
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

  it("lists every shipped skill that links the reference", () => {
    expect(linkingSkills(REPO_ROOT).filter((skill) => !SKILLS_WITH_PATTERNS.includes(skill))).toEqual([]);
  });

  it("passes for the current SKILLS_WITH_PATTERNS list", () => {
    expect(ironLawErrors(REPO_ROOT, SKILLS_WITH_PATTERNS)).toEqual([]);
  });

  it("names a listed skill that is missing its Iron Law", () => {
    writeSkill(tmp, "figure-it-out", "---\nname: figure-it-out\ndescription: fixture\n---\n\n## Steps\n\nNo pattern here.\n");
    expect(ironLawErrors(tmp, ["figure-it-out"])).toEqual([
      "figure-it-out: SKILL.md does not carry an Iron Law",
    ]);
  });

  it("keeps the default prompts of skillify and figure-it-out free of the reference", () => {
    for (const skill of ["skillify", "figure-it-out"]) {
      expect(readSkill(REPO_ROOT, skill), `${skill} SKILL.md must not load ${REFERENCE_NAME} by default`).not.toContain(REFERENCE_NAME);
    }
  });
});
