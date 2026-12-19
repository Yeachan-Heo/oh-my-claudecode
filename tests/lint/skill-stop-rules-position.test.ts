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

const ESCALATION_OPEN = "<Escalation_And_Stop_Conditions>";
const ESCALATION_CLOSE = "</Escalation_And_Stop_Conditions>";

type StopSection = { path: string; start: string; end: string };

const LOOP_SKILLS: Record<string, StopSection> = {
  ralph: { path: "skills/ralph/SKILL.md", start: ESCALATION_OPEN, end: ESCALATION_CLOSE },
  plan: { path: "skills/plan/SKILL.md", start: ESCALATION_OPEN, end: ESCALATION_CLOSE },
  "deep-interview": {
    path: "skills/deep-interview/SKILL.md",
    start: ESCALATION_OPEN,
    end: ESCALATION_CLOSE,
  },
  autopilot: { path: "skills/autopilot/SKILL.md", start: ESCALATION_OPEN, end: ESCALATION_CLOSE },
  team: {
    path: "skills/team/SKILL.md",
    start: "### Verify/Fix Loop and Stop Conditions",
    end: "### Stage Handoff Convention",
  },
  "self-improve": {
    path: "skills/self-improve/SKILL.md",
    start: "### Step 11 — Stop Condition Check",
    end: "## Resumability",
  },
};

/**
 * Character indexes of lines whose trimmed content is exactly `marker`.
 * Exact-line matching keeps inline mentions (for example in prose or a code
 * span) from being mistaken for the section marker.
 */
function markerLineIndexes(text: string, marker: string): number[] {
  const indexes: number[] = [];
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    if (line.trim() === marker) {
      indexes.push(lineStart + line.indexOf(marker));
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return indexes;
}

/**
 * UTF-8 byte offset where the last stop-rule section closes. Throws when a
 * marker is missing, unmatched, or out of order so a skill cannot pass by
 * losing its stop rules.
 */
function stopSectionEndByteOffset(text: string, start: string, end: string): number {
  const starts = markerLineIndexes(text, start);
  const ends = markerLineIndexes(text, end);
  if (starts.length === 0) {
    throw new Error(`Start marker "${start}" not found on its own line`);
  }
  if (ends.length === 0) {
    throw new Error(`End marker "${end}" not found on its own line`);
  }
  if (starts.length !== ends.length) {
    throw new Error(
      `Unmatched stop-rule markers: ${starts.length} "${start}" and ${ends.length} "${end}"`
    );
  }
  let lastEnd = -1;
  for (let i = 0; i < starts.length; i++) {
    if (ends[i] <= starts[i]) {
      throw new Error(`End marker "${end}" must come after its "${start}"`);
    }
    lastEnd = Math.max(lastEnd, ends[i]);
  }
  return Buffer.byteLength(text.slice(0, lastEnd), "utf-8");
}

describe("loop skill stop-rule position", () => {
  for (const [skillName, { path, start, end }] of Object.entries(LOOP_SKILLS)) {
    it(`${skillName}: stop-rule section ends within ${LIMIT_BYTES} bytes`, () => {
      const text = readFileSync(join(REPO_ROOT, path), "utf-8");
      const offset = stopSectionEndByteOffset(text, start, end);
      expect(
        offset,
        `Stop rules of ${path} end at byte ${offset}, limit ${LIMIT_BYTES}`
      ).toBeLessThanOrEqual(LIMIT_BYTES);
    });
  }
});

describe("stop-rule position helper", () => {
  it("counts UTF-8 bytes rather than UTF-16 code units or characters", () => {
    const section = `${ESCALATION_OPEN}\n- rule\n${ESCALATION_CLOSE}`;
    const text = `é😀\n${section}`;
    const expected = Buffer.byteLength(
      text.slice(0, text.lastIndexOf(ESCALATION_CLOSE)),
      "utf-8"
    );
    expect(stopSectionEndByteOffset(text, ESCALATION_OPEN, ESCALATION_CLOSE)).toBe(expected);
    expect(expected).toBeGreaterThan(text.lastIndexOf(ESCALATION_CLOSE));

    // 9,500 two-byte characters are 19,000 bytes but only ~9,500 characters;
    // the close marker after them must be rejected as past the byte limit.
    const multibyte = `${"é".repeat(9_500)}\n${section}`;
    expect(
      stopSectionEndByteOffset(multibyte, ESCALATION_OPEN, ESCALATION_CLOSE)
    ).toBeGreaterThan(LIMIT_BYTES);
  });

  it("ignores inline marker mentions and accepts indented closing tags", () => {
    const text = [
      `Prose mentioning ${ESCALATION_CLOSE} inline.`,
      ESCALATION_OPEN,
      "- rule",
      `  ${ESCALATION_CLOSE}`,
    ].join("\n");
    const inlineEnd = text.indexOf(ESCALATION_CLOSE);
    const offset = stopSectionEndByteOffset(text, ESCALATION_OPEN, ESCALATION_CLOSE);
    expect(offset).toBeGreaterThan(inlineEnd);
    expect(offset).toBe(
      Buffer.byteLength(text.slice(0, text.lastIndexOf(ESCALATION_CLOSE)), "utf-8")
    );
  });

  it("measures the last of multiple stop-rule sections", () => {
    const first = `${ESCALATION_OPEN}\n- one\n${ESCALATION_CLOSE}`;
    const second = `${ESCALATION_OPEN}\n- two\n${ESCALATION_CLOSE}`;
    const text = [first, "", second].join("\n");
    const lastEnd = text.lastIndexOf(ESCALATION_CLOSE);
    expect(stopSectionEndByteOffset(text, ESCALATION_OPEN, ESCALATION_CLOSE)).toBe(
      Buffer.byteLength(text.slice(0, lastEnd), "utf-8")
    );
  });

  it("rejects missing, unmatched, and out-of-order markers", () => {
    expect(() =>
      stopSectionEndByteOffset("no markers", ESCALATION_OPEN, ESCALATION_CLOSE)
    ).toThrow(/Start marker/);
    expect(() =>
      stopSectionEndByteOffset(`${ESCALATION_OPEN}\n- rule`, ESCALATION_OPEN, ESCALATION_CLOSE)
    ).toThrow(/End marker/);
    expect(() =>
      stopSectionEndByteOffset(
        `${ESCALATION_OPEN}\n${ESCALATION_CLOSE}\n${ESCALATION_OPEN}`,
        ESCALATION_OPEN,
        ESCALATION_CLOSE
      )
    ).toThrow(/Unmatched/);
    expect(() =>
      stopSectionEndByteOffset(
        `${ESCALATION_CLOSE}\n${ESCALATION_OPEN}`,
        ESCALATION_OPEN,
        ESCALATION_CLOSE
      )
    ).toThrow(/must come after/);
  });
});
