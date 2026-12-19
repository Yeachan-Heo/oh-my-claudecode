import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const SKILL = readFileSync(
  join(import.meta.dirname, "../..", "skills/deep-interview/SKILL.md"),
  "utf-8"
);

// The section from its heading up to the first Phase 1 heading.
function crystallizeSection(): string {
  const start = SKILL.indexOf("## Crystallize Mode");
  const end = SKILL.indexOf("## Phase 1: Initialize");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return SKILL.slice(start, end);
}

describe("deep-interview --crystallize", () => {
  it("advertises the flag in argument-hint", () => {
    const hint = SKILL.split("\n").find((line) => line.startsWith("argument-hint:"));
    expect(hint).toContain("--crystallize");
  });

  it("places the crystallize section before Phase 1, after Phase 0", () => {
    const phase0 = SKILL.indexOf("## Phase 0:");
    const section = SKILL.indexOf("## Crystallize Mode");
    const phase1 = SKILL.indexOf("## Phase 1: Initialize");
    expect(phase0).toBeGreaterThan(0);
    expect(section).toBeGreaterThan(phase0);
    expect(phase1).toBeGreaterThan(section);
  });

  it("sends the crystallized spec to Phase 4 and keeps Phase 0 blocking", () => {
    const section = crystallizeSection();
    expect(section).toContain("Phase 4");
    expect(section).toContain("Phase 0");
    expect(section).toMatch(/Phase 0[^\n]*still runs/);
  });

  it("marks the spec as conversation-sourced and lists the open assumptions", () => {
    const section = crystallizeSection();
    expect(section).toContain("Source: conversation");
    expect(section).toContain("Open Assumptions");
  });

  it("requires AskUserQuestion approval and records the path and hash in state", () => {
    const section = crystallizeSection();
    expect(section).toContain("AskUserQuestion");
    expect(section).toContain("approved_spec_path");
    expect(section).toContain("approved_spec_sha256");
  });

  it("records the approval in its own spec-approval state, not in the deep-interview state the release write replaces", () => {
    const section = crystallizeSection();
    expect(section).toContain('state_write(mode="spec-approval"');
    expect(section).not.toContain('state_write(mode="deep-interview", session_id=<current_session_id>, state={"approved_spec_path"');
  });
});
