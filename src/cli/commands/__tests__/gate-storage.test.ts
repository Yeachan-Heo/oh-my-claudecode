// `omc gate check --tasks` on a list written by the task list storage: the gate state it sets survives later list calls, and the gate of a
// task is only read with the switch of gate nodes (OMC_GRAPH_WAITS=1).
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { GhRunner } from "../../../factory/map-ingest.js";
import * as list from "../../../../scripts/lib/jev-task-list.mjs";
import { runGateCheck } from "../gate.js";

const LIST_TOOL = "mcp__plugin_oh-my-claudecode_t__task_list";
const SESSION = "gate-storage-session";
const NOW = Date.parse("2026-12-18T11:00:00.000Z");

let root: string;
let env: NodeJS.ProcessEnv;
let calls = 0;

function call(toolInput: Record<string, unknown>, at = NOW): void {
  calls += 1;
  list.recordListCall(
    { session_id: SESSION, tool_name: LIST_TOOL, tool_input: toolInput, tool_use_id: `tu-${calls}` },
    env,
    at,
  );
}

function taskOf(content: string) {
  return list.readList(SESSION, list.MAIN, env)?.items.find((item) => item.content === content);
}

const mergedPr: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-12-18T10:00:00Z" }), stderr: "" });
const closedPr: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ state: "CLOSED", mergedAt: null }), stderr: "" });

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "omc-gate-storage-"));
  env = { OMC_TASK_LIST_LOG_DIR: join(root, "logs") };
  process.env.OMC_GRAPH_WAITS = "1";
});

afterEach(() => {
  delete process.env.OMC_GRAPH_WAITS;
  rmSync(root, { recursive: true, force: true });
});

describe("omc gate check --tasks on the list storage", () => {
  it("keeps the satisfied state through a later list call", () => {
    call({ items: [{ content: "Merge", status: "pending", gate: { type: "gh_pr", number: 7 } }, { content: "Notes", status: "pending" }] });
    runGateCheck({ runsRoot: join(root, "runs"), now: NOW, ghRunner: mergedPr, tasksFile: list.listPath(SESSION, list.MAIN, env) as string });
    call({ done: [2] });
    expect(taskOf("Merge")?.gate).toEqual({ type: "gh_pr", number: 7, state: "satisfied" });
  });

  it("records a closed pull request as failed, and a failed gate still counts as open work", () => {
    call({ items: [{ content: "Merge", status: "pending", gate: { type: "gh_pr", number: 7 } }] });
    const result = runGateCheck({ runsRoot: join(root, "runs"), now: NOW, ghRunner: closedPr, tasksFile: list.listPath(SESSION, list.MAIN, env) as string });
    expect(result.tasks).toEqual({ file: list.listPath(SESSION, list.MAIN, env), satisfied: 0, open: 1 });
    expect(taskOf("Merge")?.gate?.state).toBe("failed");
  });

  // A call of the last few minutes is not settled into the base yet: it is replayed over the base on every read, and the state must survive the replay.
  it("keeps the state of a fresh call through later reads", () => {
    const fresh = Date.now();
    call({ items: [{ content: "Merge", status: "pending", gate: { type: "gh_pr", number: 7 } }] }, fresh);
    runGateCheck({ runsRoot: join(root, "runs"), now: fresh, ghRunner: closedPr, tasksFile: list.listPath(SESSION, list.MAIN, env) as string });
    expect(taskOf("Merge")?.gate?.state).toBe("failed");
    expect(taskOf("Merge")?.gate?.state).toBe("failed");
    call({ done: [1] }, fresh + 1);
    expect(taskOf("Merge")?.gate?.state).toBe("failed");
  });

  it("keeps the state of a gate sent again with the whole list", () => {
    call({ items: [{ content: "Merge", status: "pending", gate: { type: "gh_pr", number: 7 } }] });
    runGateCheck({ runsRoot: join(root, "runs"), now: NOW, ghRunner: mergedPr, tasksFile: list.listPath(SESSION, list.MAIN, env) as string });
    call({ items: [{ content: "Merge", status: "pending", gate: { type: "gh_pr", number: 7 } }] });
    expect(taskOf("Merge")?.gate?.state).toBe("satisfied");
  });

  it("reads no gate without the switch of gate nodes", () => {
    delete process.env.OMC_GRAPH_WAITS;
    call({ items: [{ content: "Wait", status: "pending", gate: { type: "timer", until: "2020-01-01T00:00:00Z" } }] });
    expect(taskOf("Wait")?.gate).toBeUndefined();
  });

  it("reads no gate whose timer time is not a date", () => {
    call({ items: [{ content: "Wait", status: "pending", gate: { type: "timer", until: "never" } }] });
    expect(taskOf("Wait")?.gate).toBeUndefined();
  });
});
