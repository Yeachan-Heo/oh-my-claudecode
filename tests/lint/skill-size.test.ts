/**
 * Size lint for skills whose SKILL.md is loaded in one piece. Each row names
 * one skill. `maxLines` caps the SKILL.md line count, so the file stays small
 * enough to re-read after a compaction. The stop-rule section (closed by
 * `stopRulesEnd`) must end within STOP_RULES_BYTE_LIMIT bytes, because the
 * text past the truncation boundary is lost.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");

const STOP_RULES_BYTE_LIMIT = 19_000;

type SkillSizeRow = {
  skill: string;
  path: string;
  maxLines: number;
  maxBytes?: number;
  stopRulesEnd?: string;
};

const SKILL_SIZE_ROWS: SkillSizeRow[] = [
  {
    skill: "deep-interview",
    path: "skills/deep-interview/SKILL.md",
    maxLines: 520,
    stopRulesEnd: "</Escalation_And_Stop_Conditions>",
  },
  {
    skill: "ultragoal",
    path: "skills/ultragoal/SKILL.md",
    maxLines: 120,
    maxBytes: 9_786,
  },
  {
    skill: "remember",
    path: "skills/remember/SKILL.md",
    maxLines: 90,
    maxBytes: 6_000,
  },
  {
    skill: "mem-search",
    path: "skills/mem-search/SKILL.md",
    maxLines: 28,
    maxBytes: 2_700,
  },
];

function countLines(text: string): number {
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

describe("skill size limits", () => {
  for (const row of SKILL_SIZE_ROWS) {
    const text = readFileSync(join(REPO_ROOT, row.path), "utf-8");

    it(`${row.skill}: SKILL.md has at most ${row.maxLines} lines`, () => {
      expect(
        countLines(text),
        `${row.path} has ${countLines(text)} lines, limit ${row.maxLines}`
      ).toBeLessThanOrEqual(row.maxLines);
    });

    if (row.maxBytes !== undefined) {
      it(`${row.skill}: SKILL.md has at most ${row.maxBytes} bytes`, () => {
        const bytes = Buffer.byteLength(text, "utf-8");
        expect(bytes, `${row.path} has ${bytes} bytes, limit ${row.maxBytes}`).toBeLessThanOrEqual(row.maxBytes);
      });
    }

    if (row.stopRulesEnd !== undefined) {
      const stopRulesEnd = row.stopRulesEnd;
      it(`${row.skill}: stop rules end within ${STOP_RULES_BYTE_LIMIT} bytes`, () => {
        const endIndex = text.lastIndexOf(stopRulesEnd);
        expect(endIndex, `${row.path} has no "${stopRulesEnd}"`).toBeGreaterThanOrEqual(0);
        const offset = Buffer.byteLength(
          text.slice(0, endIndex + stopRulesEnd.length),
          "utf-8"
        );
        expect(
          offset,
          `Stop rules of ${row.path} end at byte ${offset}, limit ${STOP_RULES_BYTE_LIMIT}`
        ).toBeLessThanOrEqual(STOP_RULES_BYTE_LIMIT);
      });
    }
  }

  it("ultragoal links its steering and triage references, and both files exist", () => {
    const skillDir = join(REPO_ROOT, "skills", "ultragoal");
    const text = readFileSync(join(skillDir, "SKILL.md"), "utf-8");
    for (const file of ["steering.md", "triage.md"]) {
      expect(text, `SKILL.md links ${file}`).toContain(`(${file})`);
      expect(existsSync(join(skillDir, file)), `${file} exists`).toBe(true);
    }
  });
});
