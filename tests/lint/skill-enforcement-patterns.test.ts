/**
 * Lint for the enforcement patterns in process skills (Iron Law, rationalization
 * table, terminal state). Every skill listed in SKILLS_WITH_PATTERNS carries exactly one
 * Iron Law block, a rationalization table of 4 to 8 rows, a Terminal State that
 * names an existing skill by frontmatter name or states that it is terminal, and
 * no MANDATORY or CRITICAL beyond its baseline. The Terminal State successors of
 * all skills must form no cycle.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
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
const TERMINAL_MARKER = "Do not start another skill";
const TEST_ENGINEER_RULE = "No production code without a failing test first.";

// SKILL.md text, plus the pattern file it links when it keeps part of its patterns (ultragoal: enforcement.md).
function readSkill(root: string, skill: string): string {
  const text = readFileSync(join(root, "skills", skill, "SKILL.md"), "utf-8");
  const linked = /\]\((enforcement\.md)\)/.exec(text);
  return linked ? `${text}\n${readFileSync(join(root, "skills", skill, linked[1]), "utf-8")}` : text;
}

function readPattern(root: string, name: string): string {
  if (AGENTS_WITH_PATTERNS.includes(name)) return readFileSync(join(root, "agents", `${name}.md`), "utf-8");
  return readSkill(root, name);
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
    return count !== 1 ? [`${skill}: ${count} Iron Law blocks, want exactly one`] : [];
  });
}

function skillWithIronLaws(count: number): string {
  const sections = Array.from(
    { length: count },
    (_, i) => `## Iron Law ${i + 1}\n\n${FENCE}text\nNO CODE WITHOUT A FAILING TEST\n${FENCE}\n`
  );
  return ["---", "name: tdd", "description: fixture", "---", "", ...sections].join("\n");
}

function skillWithSection(name: string, body: string): string {
  return ["---", `name: ${name}`, "description: fixture", "---", "", "## Terminal State", "", body, ""].join("\n");
}

function skillWithTerminalState(next: string, name = "tdd"): string {
  return skillWithSection(name, `Then invoke \`${next}\`.`);
}

// Lines under the first heading that contains `title`, up to the next level-2 heading.
function sectionLines(text: string, title: string): string[] | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("#") && line.includes(title));
  if (start < 0) return undefined;
  const next = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start + 1, next < 0 ? undefined : next);
}

// The skill name in a SKILL.md frontmatter block, or undefined when there is none.
function frontmatterName(text: string): string | undefined {
  const [open, ...rest] = text.split("\n");
  if (open !== "---") return undefined;
  const close = rest.indexOf("---");
  const line = rest.slice(0, close < 0 ? undefined : close).find((l) => l.startsWith("name:"));
  return line?.slice("name:".length).trim();
}

// Directory of each skill keyed by its frontmatter name: `omc-review` maps to `review`.
function dirsByFrontmatterName(root: string): Map<string, string> {
  const dirs = new Map<string, string>();
  const skillsRoot = join(root, "skills");
  if (!existsSync(skillsRoot)) return dirs;
  for (const dir of readdirSync(skillsRoot).sort()) {
    const path = join(skillsRoot, dir, "SKILL.md");
    const name = existsSync(path) ? frontmatterName(readFileSync(path, "utf-8")) : undefined;
    if (name) dirs.set(name, dir);
  }
  return dirs;
}

// Successor names are frontmatter names written as invoke `name`.
function successorNames(section: string[]): string[] {
  return section.flatMap((line) => [...line.matchAll(/invoke `([a-z0-9-]+)`/g)].map((m) => m[1]));
}

function terminalStateErrors(root: string, skill: string): string[] {
  const section = sectionLines(readSkill(root, skill), "Terminal State");
  if (!section) return [`${skill}: no Terminal State section`];
  const names = successorNames(section);
  if (names.length === 0) {
    return section.some((line) => line.includes(TERMINAL_MARKER))
      ? []
      : [`${skill}: Terminal State names no successor and does not say "${TERMINAL_MARKER}"`];
  }
  const dirs = dirsByFrontmatterName(root);
  return names.flatMap((name) => (dirs.has(name) ? [] : [`${skill}: Terminal State names missing skill ${name}`]));
}

// The first cycle of skill directories in the Terminal State graph, or undefined. Every skill with a Terminal State is a node.
function terminalStateCycle(root: string): string[] | undefined {
  const dirs = dirsByFrontmatterName(root);
  const graph = new Map<string, string[]>();
  for (const dir of new Set(dirs.values())) {
    const section = sectionLines(readSkill(root, dir), "Terminal State");
    if (!section) continue;
    graph.set(
      dir,
      successorNames(section).flatMap((name) => {
        const next = dirs.get(name);
        return next ? [next] : [];
      })
    );
  }
  const state = new Map<string, "open" | "done">();
  const path: string[] = [];
  const visit = (node: string): string[] | undefined => {
    if (state.get(node) === "done") return undefined;
    if (state.get(node) === "open") return [...path.slice(path.indexOf(node)), node];
    state.set(node, "open");
    path.push(node);
    for (const next of graph.get(node) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(node, "done");
    return undefined;
  };
  for (const node of graph.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return undefined;
}

function terminalStateCycleErrors(root: string): string[] {
  const cycle = terminalStateCycle(root);
  return cycle ? [`Terminal State cycle: ${cycle.join(" -> ")}`] : [];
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
  const baseline = EMPHASIS_BASELINE[name] ?? 0;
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

describe("enforcement patterns in process skills", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "enforcement-patterns-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("accepts a listed skill with one Iron Law block", () => {
    writeSkill(tmp, "tdd", skillWithIronLaws(1));
    expect(ironLawErrors(tmp, ["tdd"])).toEqual([]);
  });

  it("names a listed skill that has two Iron Law blocks", () => {
    writeSkill(tmp, "tdd", skillWithIronLaws(2));
    expect(ironLawErrors(tmp, ["tdd"])).toEqual(["tdd: 2 Iron Law blocks, want exactly one"]);
  });

  it("names a listed skill that has no Iron Law block", () => {
    writeSkill(tmp, "tdd", skillWithIronLaws(0));
    expect(ironLawErrors(tmp, ["tdd"])).toEqual(["tdd: 0 Iron Law blocks, want exactly one"]);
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

  it("resolves a successor by frontmatter name, not by directory name", () => {
    writeSkill(tmp, "review", skillWithTerminalState("verify", "omc-review"));
    writeSkill(tmp, "tdd", skillWithTerminalState("omc-review"));
    expect(terminalStateErrors(tmp, "tdd")).toEqual([]);
    writeSkill(tmp, "tdd", skillWithTerminalState("review"));
    expect(terminalStateErrors(tmp, "tdd")).toEqual(["tdd: Terminal State names missing skill review"]);
  });

  it("accepts a Terminal State that names no successor and says so", () => {
    writeSkill(tmp, "verify", skillWithSection("verify", `Report. ${TERMINAL_MARKER}.`));
    expect(terminalStateErrors(tmp, "verify")).toEqual([]);
  });

  it("names a Terminal State with no successor and no terminal marker", () => {
    writeSkill(tmp, "verify", skillWithSection("verify", "Report the result."));
    expect(terminalStateErrors(tmp, "verify")).toEqual([
      `verify: Terminal State names no successor and does not say "${TERMINAL_MARKER}"`,
    ]);
  });

  it("keeps the Terminal State graph free of cycles", () => {
    expect(terminalStateCycleErrors(REPO_ROOT)).toEqual([]);
  });

  it("names a Terminal State cycle between two skills", () => {
    writeSkill(tmp, "tdd", skillWithTerminalState("verify"));
    writeSkill(tmp, "verify", skillWithTerminalState("tdd", "verify"));
    expect(terminalStateCycleErrors(tmp)).toEqual(["Terminal State cycle: tdd -> verify -> tdd"]);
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

  it("names a pattern file with MANDATORY or CRITICAL words and no baseline entry", () => {
    writeSkill(tmp, "plan", "---\nname: plan\ndescription: fixture\n---\n\nCRITICAL: do it.\n");
    expect(emphasisErrors(tmp, "plan")).toEqual(["plan: 1 MANDATORY/CRITICAL, baseline is 0"]);
  });

  it("keeps the test-engineer iron law as a bare code block without capitals", () => {
    expect(testEngineerRuleErrors(REPO_ROOT)).toEqual([]);
  });

  it("scopes the tdd Iron Law to practical seams and names the impractical and no-seam exits", () => {
    const text = readSkill(REPO_ROOT, "tdd");
    expect(sectionLines(text, "Iron Law")?.join("\n")).toContain("WHERE A CONVENTIONAL TEST IS PRACTICAL");
    const terminal = sectionLines(text, "Terminal State")?.join("\n") ?? "";
    expect(terminal).toContain("impractical");
    expect(terminal).toContain("no seam fits");
  });

  it("gives the verify Terminal State an outcome for rows without artifacts and for no verification path", () => {
    const terminal = sectionLines(readSkill(REPO_ROOT, "verify"), "Terminal State")?.join("\n") ?? "";
    expect(terminal).toContain("every PASS or FAIL row has an artifact");
    expect(terminal).toContain("no realistic verification path");
  });

  it("scopes the ultragoal Iron Law to the final story and accepts the review-blocker cap hand-off", () => {
    const text = readSkill(REPO_ROOT, "ultragoal");
    expect(sectionLines(text, "Iron Law")?.join("\n")).toContain("THE FINAL STORY ALSO NEEDS A CLEAN FINAL GATE");
    expect(sectionLines(text, "Terminal State")?.join("\n")).toContain("OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS");
  });

  it("keeps the review Iron Law to correctness and risk and returns review and verify to the caller in a launch run", () => {
    const review = readSkill(REPO_ROOT, "review");
    expect(review).toContain("The Iron Law covers correctness and risk findings");
    const reviewTerminal = sectionLines(review, "Terminal State")?.join("\n") ?? "";
    expect(reviewTerminal).toContain("In a launch or team run, return to the caller");
    expect(reviewTerminal).toContain("once the author has applied the fix");
    const verifyTerminal = sectionLines(readSkill(REPO_ROOT, "verify"), "Terminal State")?.join("\n") ?? "";
    expect(verifyTerminal).toContain("In a launch or team run, return to the caller");
  });

  it("tells the ultragoal model in SKILL.md itself to read enforcement.md before any work", () => {
    const text = readFileSync(join(REPO_ROOT, "skills", "ultragoal", "SKILL.md"), "utf-8");
    expect(text).toMatch(/^Before any work, read \[enforcement\.md\]\(enforcement\.md\)/m);
  });

  it("states in enforcement.md that the /goal guard blocks tool calls until a /goal is active", () => {
    const text = readFileSync(join(REPO_ROOT, "skills", "ultragoal", "enforcement.md"), "utf-8");
    expect(text).toContain("blocks tool calls until it observes an active `/goal`");
  });
});
