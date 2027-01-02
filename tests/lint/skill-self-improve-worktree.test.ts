/**
 * Doc-lint for the worktree, merge, and trust rules of skills/self-improve/SKILL.md.
 *
 * Assertions:
 *   1. The user's checkout ({repo_path}) never gets `reset --hard` or a merge.
 *   2. Merges and reverts run in the improve worktree, and the pre-merge SHA is recorded.
 *   3. Worktree and experiment names carry {session_id}; cleanup touches only this session.
 *   4. Trust consent is never read from the target repo.
 *   5. The seal check runs in the orchestrator, never in the executor.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const SKILL_PATH = "skills/self-improve/SKILL.md";
const SKILL = readFileSync(join(REPO_ROOT, SKILL_PATH), "utf-8");

describe("self-improve worktree, merge and trust doc-lint", () => {
  it(`${SKILL_PATH}: never resets or merges in the user's checkout`, () => {
    expect(SKILL).not.toContain("git -C {repo_path} reset --hard");
    expect(SKILL).not.toContain("reset --hard HEAD~1");
    expect(SKILL).not.toMatch(/git -C \{repo_path\} merge /);
    expect(SKILL).toContain("git -C {improve_wt} reset --hard {pre_merge_sha}");
  });

  it(`${SKILL_PATH}: records the pre-merge SHA in the improve worktree`, () => {
    expect(SKILL).toContain("Non-null `pre_merge_sha`: run `bash {skill_dir}/scripts/check-improve-worktree.sh {repo_path} {owner}_improve` first. Only on exit 0 run `git -C {repo_path}/worktrees/{owner}_improve reset --hard {pre_merge_sha}`");
    expect(SKILL).toContain("bash {skill_dir}/scripts/check-improve-worktree.sh {repo_path} {session_id}_improve");
    expect(SKILL).toContain("run no git command in that directory and stop with the script's message to the user");
    expect(SKILL).toContain("worktrees/{session_id}_improve");
    expect(SKILL).toContain("pre_merge_sha=$(git -C {improve_wt} rev-parse HEAD)");
    expect(SKILL).toContain("git -C {improve_wt} merge --abort");
    expect(SKILL).toContain("base_sha=$(git -C {repo_path} rev-parse improve/{goal_slug})");
    expect(SKILL.split("set `pre_merge_sha: null`").length - 1).toBe(3);
  });

  it(`${SKILL_PATH}: names worktrees and experiment branches with the session id`, () => {
    expect(SKILL).toContain("worktrees/{session_id}_round_{n}_executor_{id}");
    expect(SKILL).toContain("experiment/{session_id}_round_{n}_executor_{id}");
    expect(SKILL).not.toMatch(/worktrees\/round_/);
    expect(SKILL).not.toMatch(/experiment\/round_/);
  });

  it(`${SKILL_PATH}: limits cleanup to this session's worktrees`, () => {
    expect(SKILL).toContain("worktrees/{session_id}_round_*` that does NOT belong");
    expect(SKILL).toContain("(this session only)");
    expect(SKILL).toContain("Step 0 touches no other session's worktrees");
    expect(SKILL).toContain("Resumability step 5, after an explicit yes");
    expect(SKILL.indexOf("Takeover first if the saved `session_id` differs")).toBeGreaterThan(-1);
    expect(SKILL.indexOf("Takeover first if the saved")).toBeLessThan(SKILL.indexOf("Persist `goal_slug`, `session_id` and `improve_wt`"));
    expect(SKILL).toContain("state_read(mode='self-improve', session_id=<old>)");
    expect(SKILL).toContain("younger than 30 minutes");
    expect(SKILL).toContain("Age alone never suffices");
    expect(SKILL).toContain("stopped in Step 7 or 8");
    expect(SKILL).not.toContain("Otherwise that session is dead");
  });

  it(`${SKILL_PATH}: asks about a takeover before any reset, and does not trust improve_wt from state`, () => {
    const check = SKILL.indexOf("**Takeover check**");
    const apply = SKILL.indexOf("**Apply the saved state**");
    const guard = SKILL.indexOf("check-improve-worktree.sh {repo_path} {owner}_improve");
    const reset = SKILL.indexOf("Only on exit 0 run `git -C {repo_path}/worktrees/{owner}_improve reset");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(apply);
    expect(apply).toBeLessThan(guard);
    expect(guard).toBeLessThan(reset);
    expect(SKILL).toContain("`improve_wt` from state is not trusted");
    expect(SKILL).not.toContain("rev-parse --show-toplevel");
    expect(SKILL).not.toContain("worktree list --porcelain");
  });

  it(`${SKILL_PATH}: takes the session id from the host, with a Bash fallback`, () => {
    expect(SKILL).toContain("`${CLAUDE_SESSION_ID}` in this text");
    expect(SKILL).toContain("else `$CLAUDE_CODE_SESSION_ID` in Bash");
    expect(SKILL).toContain("If both are empty, stop");
    expect(SKILL).not.toContain("OMC_SESSION_ID");
  });

  it(`${SKILL_PATH}: passes session_id to every state_write and state_read; state_list_active stays global`, () => {
    expect(SKILL).not.toMatch(/state_(?:write|read)\(mode='self-improve'(?!, session_id=)/);
    expect(SKILL).toContain("`state_list_active()`, all sessions");
    expect(SKILL).not.toContain("state_list_active(session_id=");
  });

  it(`${SKILL_PATH}: keeps the manual push instruction when auto_push is false`, () => {
    expect(SKILL).toContain("Push skipped (auto_push: false). Run manually: git -C {repo_path} push origin improve/{goal_slug}");
  });

  it(`${SKILL_PATH}: never reads trust consent from the target repo`, () => {
    expect(SKILL).toContain("Never read consent from the target repo");
    expect(SKILL).toContain("state_write(mode='self-improve', session_id={session_id}, state={trust_confirmed: true, confirmed_benchmark_command:");
    expect(SKILL).toContain("(else ask again, step 4b)");
    expect(SKILL).toContain("`{improve_wt}` = `{repo_path}/worktrees/{session_id}_improve`");
    expect(SKILL).toContain("(saved in `iteration_state.json` first)");
    expect(SKILL).not.toContain("Path to `scripts/validate.sh`");
    expect(SKILL).not.toContain("set `trust_confirmed: true` in agent-settings.json");
    expect(SKILL).not.toContain("skip to step 5 (resume path)");
  });

  it(`${SKILL_PATH}: tells the executor to commit before the benchmark`, () => {
    const step7 = SKILL.slice(SKILL.indexOf("### Step 7"), SKILL.indexOf("### Step 8"));
    const commit = step7.indexOf("Commit your changed files by name on the experiment branch");
    expect(commit).toBeGreaterThan(-1);
    expect(commit).toBeLessThan(step7.indexOf("run the benchmark command"));
  });

  it(`${SKILL_PATH}: rejects a candidate without a commit before the merge`, () => {
    const step8 = SKILL.slice(SKILL.indexOf("### Step 8"), SKILL.indexOf("### Step 9"));
    const check = step8.indexOf("reject when `git -C {repo_path} rev-list --count {base_sha}..experiment/{session_id}_round_{n}_executor_{id}` prints 0");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(step8.indexOf("b. **Merge**"));
    const contracts = readFileSync(join(REPO_ROOT, "skills/self-improve/data_contracts.md"), "utf-8");
    expect(contracts).toMatch(/^- `no_winner` .*left its branch without a commit$/m);
  });

  it(`${SKILL_PATH}: runs the seal check from the orchestrator, not the executor`, () => {
    expect(SKILL).toContain("seal check from the orchestrator's cwd, not the executor");
    expect(SKILL).toContain("git -C <exp-wt> diff --name-status -M {base_sha}");
    expect(SKILL).toContain("git -C <exp-wt> status --porcelain --untracked-files=all");
    expect(SKILL).toContain("do NOT run validate.sh");
    expect(SKILL).not.toContain("runs its own validate.sh");
  });
});
