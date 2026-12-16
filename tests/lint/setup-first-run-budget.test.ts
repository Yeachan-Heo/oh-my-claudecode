/**
 * First-run budget for the setup wizard.
 *
 * Pins two numbers a first-time user and the shell feel directly:
 *  - `**Question` prompts in skills/omc-setup (one AskUserQuestion each)
 *  - lines that call `jq` in skills/omc-setup and the setup scripts
 *
 * The ceilings are today's counts. A change that removes a prompt or a jq
 * call lowers its ceiling in the same change, so the numbers only go down.
 * Raising a ceiling is a decision for the maintainer, not a fix.
 *
 * Rollback boundary: delete tests/lint/setup-first-run-budget.test.ts — no
 * runtime change.
 */

import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const SKILL_DIR = join(REPO_ROOT, "skills", "omc-setup");
const SETUP_SCRIPTS = [
  join(REPO_ROOT, "scripts", "setup-progress.sh"),
  join(REPO_ROOT, "scripts", "setup-claude-md.sh"),
];

/** Ceiling for `**Question` prompts in skills/omc-setup. */
const MAX_QUESTION_PROMPTS = 8;
/** Ceiling for lines using `jq` in skills/omc-setup and the setup scripts (jq is no longer a setup dependency). */
const MAX_JQ_LINES = 0;

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

function countMatchingLines(files: string[], pattern: RegExp): number {
  return files.reduce(
    (total, file) =>
      total + readFileSync(file, "utf-8").split("\n").filter((line) => pattern.test(line)).length,
    0,
  );
}

describe("setup first-run budget", () => {
  const skillFiles = markdownFiles(SKILL_DIR);

  it("scans the setup skill and scripts", () => {
    expect(skillFiles.length).toBeGreaterThan(0);
    for (const script of SETUP_SCRIPTS) {
      expect(readFileSync(script, "utf-8").length).toBeGreaterThan(0);
    }
  });

  it(`keeps at most ${MAX_QUESTION_PROMPTS} wizard prompts`, () => {
    expect(countMatchingLines(skillFiles, /\*\*Question/)).toBeLessThanOrEqual(MAX_QUESTION_PROMPTS);
  });

  it(`keeps at most ${MAX_JQ_LINES} jq lines in the setup skill and scripts`, () => {
    expect(countMatchingLines([...skillFiles, ...SETUP_SCRIPTS], /\bjq\b/)).toBeLessThanOrEqual(
      MAX_JQ_LINES,
    );
  });
});
