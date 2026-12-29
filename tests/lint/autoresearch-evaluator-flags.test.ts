/**
 * Content guards for flagging suspicious autoresearch iterations.
 *
 * The autoresearch skill is prose-driven, so these guards check that the
 * shipped text keeps the flag contract: optional `flagged` / `flag_reason`
 * fields in the evaluation JSON, a best result that excludes flagged
 * iterations, the protected-path check, and the report that lists flags.
 * deep-interview must set `protected_paths` in evaluator.json, because the
 * autoresearch check depends on it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");

const read = (relativePath: string): string =>
  readFileSync(join(REPO_ROOT, relativePath), "utf-8");

const section = (text: string, tag: string): string => {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  const end = text.indexOf(close);
  if (start < 0 || end < start) {
    throw new Error(`section <${tag}> missing or unmatched`);
  }
  return text.slice(start, end + close.length);
};

describe("cancel: autoresearch cron job is removed separately", () => {
  const cancel = read("skills/cancel/SKILL.md");

  it("says cancel leaves the mission's cron job in place", () => {
    expect(cancel).toContain("A cron job that reruns the mission");
    expect(cancel).toContain("is not removed by cancel: remove that job separately");
    expect(cancel).toContain("Its cron job, if one was set up, is not touched: remove it separately.");
  });
});

describe("autoresearch: flagged iterations and best result", () => {
  const skill = read("skills/autoresearch/SKILL.md");

  it("defines the best result over unflagged passing iterations", () => {
    expect(skill).toContain("best result");
    expect(skill).toContain("excluding flagged");
    expect(skill).toContain("pass: true");
  });

  it("keeps flagged and flag_reason optional in the evaluation contract", () => {
    const contract = section(skill, "Contract");
    expect(contract).toContain("flagged");
    expect(contract).toContain("flag_reason");
    expect(contract).toContain("optional");
    // The pass/score contract stays as it was: pass is required, score optional.
    expect(contract).toContain("required boolean `pass`");
    expect(contract).toContain("optional numeric `score`");
  });

  it("records best_iteration and best_score from unflagged iterations", () => {
    expect(skill).toContain("best_iteration");
    expect(skill).toContain("best_score");
  });

  it("checks protected paths with git diff before each new iteration", () => {
    const workflow = section(skill, "Workflow");
    expect(workflow).toContain("protected_paths");
    expect(workflow).toContain("git diff --name-only");
    expect(workflow).toContain("flagged");
    expect(workflow).toContain("flag_reason");
  });

  it("writes the flag reasons to the final report and decision log without stopping the loop", () => {
    const workflow = section(skill, "Workflow");
    expect(workflow).toContain("decision-log.md");
    expect(workflow).toMatch(/[Ff]lags? (do(es)? )?not stop/);
  });
});

describe("deep-interview: evaluator.json carries protected_paths", () => {
  it("collects protected_paths next to the evaluator command", () => {
    const content = read("skills/deep-interview/SKILL.md");
    expect(content).toContain("protected_paths");
    expect(content).toContain("evaluator.json");
  });
});
