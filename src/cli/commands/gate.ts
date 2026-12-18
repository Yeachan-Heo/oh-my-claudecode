/**
 * `omc gate check` (graph gate nodes). One pass over the open gates of every run:
 * a satisfied gate gets a decision file, which the running graph observes on its
 * next poll, so a suspended run resumes after a rerun. Also updates the gate state
 * of the gated tasks of a task list file. No model takes part, so the command runs
 * from `omc cron`. Registered only with OMC_GRAPH_WAITS=1.
 */

import { readFileSync, writeFileSync } from "fs";

import { Command } from "commander";

import { defaultGhRunner, type GhRunner } from "../../factory/map-ingest.js";
import { evaluateGate, type GateSpec } from "../../graph/gates.js";
import { listOpenGates, writeGateDecision } from "../../graph/runtime/remote-approval.js";

export interface GateCheckOptions {
  readonly runsRoot: string;
  /** Clock in epoch milliseconds (default Date.now). */
  readonly now?: number;
  readonly ghRunner?: GhRunner;
  /** Task list file (`{ items: [...] }`) whose gated tasks get their state written back. */
  readonly tasksFile?: string;
}

export interface GateCheckResult {
  readonly satisfied: { run_id: string; activation_id: string }[];
  /** Graph gates still open (their event has not happened). */
  readonly still_open: number;
  readonly tasks?: { file: string; satisfied: number; open: number };
}

/** The gate of a task list item: the `gate` field of `task_list` (`timer` with `until`, `gh_run` with `id`, `gh_pr` with `number`). */
type TaskGate =
  | { readonly type: "timer"; readonly until: string }
  | { readonly type: "gh_run"; readonly id: string }
  | { readonly type: "gh_pr"; readonly number: number };

/** Satisfied when the event happened, open otherwise (a closed-unmerged pull request stays open here). */
function taskGateState(gate: TaskGate, now: number, ghRunner: GhRunner): "satisfied" | "open" {
  if (gate.type === "timer") return Date.parse(gate.until) <= now ? "satisfied" : "open";
  const spec: GateSpec =
    gate.type === "gh_run" ? { type: "gh_run", run_id: gate.id } : { type: "gh_pr", number: gate.number };
  return evaluateGate({ gate: spec, timeout_ms: Number.MAX_SAFE_INTEGER }, now, now, ghRunner).status === "satisfied"
    ? "satisfied"
    : "open";
}

function checkTasks(file: string, now: number, ghRunner: GhRunner): { file: string; satisfied: number; open: number } {
  const data = JSON.parse(readFileSync(file, "utf8")) as { items?: unknown };
  if (!Array.isArray(data.items)) throw new Error(`task list ${file} has no items array`);
  let satisfied = 0;
  let open = 0;
  for (const item of data.items as Record<string, unknown>[]) {
    const gate = item.gate as TaskGate | undefined;
    if (typeof gate !== "object" || gate === null) continue;
    const state = taskGateState(gate, now, ghRunner);
    item.gate = { ...gate, state };
    if (state === "satisfied") satisfied += 1;
    else open += 1;
  }
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return { file, satisfied, open };
}

/** Checks every open graph gate once and writes a decision for each satisfied one. */
export function runGateCheck(options: GateCheckOptions): GateCheckResult {
  const now = options.now ?? Date.now();
  const ghRunner = options.ghRunner ?? defaultGhRunner;
  const satisfied: { run_id: string; activation_id: string }[] = [];
  let stillOpen = 0;
  for (const gate of listOpenGates(options.runsRoot)) {
    const result = evaluateGate(
      { gate: gate.gate.gate, timeout_ms: gate.gate.timeout_ms },
      now,
      Date.parse(gate.created_at),
      ghRunner,
    );
    if (result.status === "satisfied") {
      writeGateDecision(options.runsRoot, gate.run_id, gate.activation_id, "omc gate check");
      satisfied.push({ run_id: gate.run_id, activation_id: gate.activation_id });
    } else if (result.status === "open") {
      stillOpen += 1;
    }
  }
  const tasks = options.tasksFile === undefined ? undefined : checkTasks(options.tasksFile, now, ghRunner);
  return { satisfied, still_open: stillOpen, ...(tasks !== undefined && { tasks }) };
}

export function gateCommand(): Command {
  const gate = new Command("gate").description("Check the gates of graph runs (gate nodes)");
  gate
    .command("check")
    .description("Satisfy open gates whose event happened; no model is involved, so omc cron can run it")
    .option("--runs-root <dir>", "Directory holding per-run state", ".omc/graph-runs")
    .option("--tasks <file>", "Task list file whose gated tasks get their state written back")
    .option("--json", "Print the result as JSON", false)
    .action((options: { runsRoot: string; tasks?: string; json: boolean }) => {
      const result = runGateCheck({
        runsRoot: options.runsRoot,
        ...(options.tasks !== undefined && { tasksFile: options.tasks }),
      });
      console.log(
        options.json
          ? JSON.stringify(result, null, 2)
          : `satisfied ${result.satisfied.length}, still open ${result.still_open}`,
      );
    });
  return gate;
}
