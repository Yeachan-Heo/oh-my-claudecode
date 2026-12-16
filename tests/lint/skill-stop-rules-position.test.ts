/**
 * Position lint: the stop rules of each loop skill must end within the first
 * LIMIT_BYTES bytes of its SKILL.md. After a compaction the skill text past the
 * truncation boundary is lost, so the stop rules have to come before it.
 *
 * Each entry names the marker that starts the text right after the stop-rule
 * section. The test measures the UTF-8 byte offset of that marker.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");

// The documented skill limit is in tokens; this lint counts bytes with a margin.
const LIMIT_BYTES = 19_000;

const ESCALATION_CLOSE = "</Escalation_And_Stop_Conditions>";

const LOOP_SKILLS: Record<string, { path: string; sectionEnd: string }> = {
  ralph: { path: "skills/ralph/SKILL.md", sectionEnd: ESCALATION_CLOSE },
  plan: { path: "skills/plan/SKILL.md", sectionEnd: ESCALATION_CLOSE },
  "deep-interview": { path: "skills/deep-interview/SKILL.md", sectionEnd: ESCALATION_CLOSE },
  autopilot: { path: "skills/autopilot/SKILL.md", sectionEnd: ESCALATION_CLOSE },
  team: { path: "skills/team/SKILL.md", sectionEnd: "### Stage Handoff Convention" },
  "self-improve": { path: "skills/self-improve/SKILL.md", sectionEnd: "## Resumability" },
};

describe("loop skill stop-rule position", () => {
  for (const [skillName, { path, sectionEnd }] of Object.entries(LOOP_SKILLS)) {
    it(`${skillName}: stop-rule section ends within ${LIMIT_BYTES} bytes`, () => {
      const text = readFileSync(join(REPO_ROOT, path), "utf-8");
      const index = text.indexOf(sectionEnd);
      expect(index, `Marker "${sectionEnd}" not found in ${path}`).toBeGreaterThan(-1);
      const offset = Buffer.byteLength(text.slice(0, index), "utf-8");
      expect(
        offset,
        `Stop rules of ${path} end at byte ${offset}, limit ${LIMIT_BYTES}`
      ).toBeLessThanOrEqual(LIMIT_BYTES);
    });
  }
});
