/**
 * `omc gate check` (graph gate nodes). One pass over the open gates of every run:
 * a satisfied gate gets a decision file, which the running graph observes on its
 * next poll, so a suspended run resumes after a rerun. A failed or expired gate is
 * reported, not decided: the run takes its gate_failed edge when it observes the gate.
 * Also updates the gate state of the gated tasks of a task list file. No model takes
 * part, so the command runs from `omc cron`. Registered only with OMC_GRAPH_WAITS=1.
 */

import { Command } from "commander";

import { defaultGhRunner, type GhRunner } from "../../factory/map-ingest.js";
import { evaluateGate, type GateSpec } from "../../graph/gates.js";
import { listOpenGates, writeGateDecision } from "../../graph/runtime/remote-approval.js";
// The list storage of the task list hooks (scripts/lib/jev-task-list.mjs): the gate state is written there, under the lock of the list.
import { readListFile, setGateStates } from "../../../scripts/lib/jev-task-list.mjs";

export interface GateCheckOptions {
  readonly runsRoot: string;
  /** Clock in epoch milliseconds (default Date.now). */
  readonly now?: number;
  readonly ghRunner?: GhRunner;
  /** Task list file (`<logdir>/lists/<session>/<agent>.json`) whose gated tasks get their state written back. */
  readonly tasksFile?: string;
}

/** A graph gate of a run: the run and the activation of the gate node. */
export interface GateRef {
  readonly run_id: string;
  readonly activation_id: string;
}

/** A gated task whose gh check was inconclusive: the task text and the reason. The list keeps the state it had. */
export interface TaskDiagnosis {
  readonly task: string;
  readonly diagnosis: string;
}

export interface GateCheckResult {
  readonly satisfied: GateRef[];
  /** Graph gates whose event ended without it (a run concluded otherwise, a pull request closed unmerged). */
  readonly failed: GateRef[];
  /** Graph gates whose deadline passed before the event. */
  readonly expired: GateRef[];
  /** Graph gates still open (their event has not happened). */
  readonly still_open: number;
  /** Open graph gates whose check was inconclusive, with the reason (gh unavailable, gh call failed, unreadable output). */
  readonly diagnoses: (GateRef & { readonly diagnosis: string })[];
  readonly tasks?: { file: string; satisfied: number; open: number; diagnoses?: TaskDiagnosis[] };
}

/** The gate of a task list item: the `gate` field of `task_list` (`timer` with `until`, `gh_run` with `id`, `gh_pr` with `number`). */
type TaskGate =
  | { readonly type: "timer"; readonly until: string }
  | { readonly type: "gh_run"; readonly id: string }
  | { readonly type: "gh_pr"; readonly number: number };

/** Satisfied when the event happened, failed when a run or a pull request ended without it, open otherwise. */
type TaskGateState = "satisfied" | "failed" | "open";

/** The check of a gate now. A null state means the check was inconclusive (gh gave a diagnosis): the state the list holds then stays. */
interface TaskGateCheck {
  readonly state: TaskGateState | null;
  readonly diagnosis?: string;
}

function taskGateState(gate: TaskGate, now: number, ghRunner: GhRunner): TaskGateCheck {
  if (gate.type === "timer") return { state: Date.parse(gate.until) <= now ? "satisfied" : "open" };
  const spec: GateSpec =
    gate.type === "gh_run" ? { type: "gh_run", run_id: gate.id } : { type: "gh_pr", number: gate.number };
  const evaluation = evaluateGate({ gate: spec, timeout_ms: Number.MAX_SAFE_INTEGER }, now, now, ghRunner);
  if (evaluation.diagnosis !== undefined) return { state: null, diagnosis: evaluation.diagnosis };
  return { state: evaluation.status === "satisfied" || evaluation.status === "failed" ? evaluation.status : "open" };
}

// The state a gate has in the list, when an earlier check wrote one.
function storedState(gate: object): TaskGateState | undefined {
  const state = (gate as { state?: unknown }).state;
  return state === "satisfied" || state === "failed" || state === "open" ? state : undefined;
}

// The state of a gate is looked up by the gate itself, without a state field that an earlier check may have written.
const gateKey = (gate: object): string => JSON.stringify({ ...gate, state: undefined });

const gateOfItem = (item: { gate?: unknown }): object | null =>
  typeof item.gate === "object" && item.gate !== null ? item.gate : null;

function checkTasks(
  file: string,
  now: number,
  ghRunner: GhRunner,
): { file: string; satisfied: number; open: number; diagnoses?: TaskDiagnosis[] } {
  const record = readListFile(file);
  if (record === null || !Array.isArray(record.items)) throw new Error(`task list ${file} has no items array`);
  const items = record.items as { content?: unknown; gate?: unknown }[];
  const checked = new Map<string, TaskGateCheck>();
  for (const item of items) {
    const gate = gateOfItem(item);
    if (gate !== null && !checked.has(gateKey(gate))) checked.set(gateKey(gate), taskGateState(gate as TaskGate, now, ghRunner));
  }
  // An inconclusive check (null) writes nothing: a broken gh call does not reopen a gate that was satisfied or failed.
  const stateOf = (gate: object): TaskGateState | undefined => checked.get(gateKey(gate))?.state ?? undefined;
  let satisfied = 0;
  let open = 0;
  const diagnoses: TaskDiagnosis[] = [];
  for (const item of items) {
    const gate = gateOfItem(item);
    if (gate === null) continue;
    if ((stateOf(gate) ?? storedState(gate) ?? "open") === "satisfied") satisfied += 1;
    else open += 1;
    const diagnosis = checked.get(gateKey(gate))?.diagnosis;
    if (diagnosis !== undefined) diagnoses.push({ task: String(item.content ?? ""), diagnosis });
  }
  const missing = items.some((item) => {
    const gate = gateOfItem(item);
    return gate !== null && stateOf(gate) !== undefined && stateOf(gate) !== storedState(gate);
  });
  // setGateStates is false both when nothing changed and when the write was not taken: a state that had to be written and was not is a failure.
  const written = setGateStates(file, stateOf);
  if (missing && !written) {
    throw new Error(`the gate states of ${file} were not written: the list is locked or changed, run the check again`);
  }
  return { file, satisfied, open, ...(diagnoses.length > 0 && { diagnoses }) };
}

/** Checks every open graph gate once and writes a decision for each satisfied one. */
export function runGateCheck(options: GateCheckOptions): GateCheckResult {
  const now = options.now ?? Date.now();
  const ghRunner = options.ghRunner ?? defaultGhRunner;
  // The task list is checked first: a file that cannot be read or written stops the run before any graph decision is written.
  const tasks = options.tasksFile === undefined ? undefined : checkTasks(options.tasksFile, now, ghRunner);
  const satisfied: GateRef[] = [];
  const failed: GateRef[] = [];
  const expired: GateRef[] = [];
  const diagnoses: (GateRef & { readonly diagnosis: string })[] = [];
  let stillOpen = 0;
  for (const gate of listOpenGates(options.runsRoot)) {
    const ref = { run_id: gate.run_id, activation_id: gate.activation_id };
    const result = evaluateGate(
      { gate: gate.gate.gate, timeout_ms: gate.gate.timeout_ms },
      now,
      Date.parse(gate.created_at),
      ghRunner,
    );
    if (result.status === "satisfied") {
      writeGateDecision(options.runsRoot, gate.run_id, gate.activation_id, "omc gate check");
      satisfied.push(ref);
    } else if (result.status === "failed") {
      failed.push(ref);
    } else if (result.status === "expired") {
      expired.push(ref);
    } else {
      stillOpen += 1;
      if (result.diagnosis !== undefined) diagnoses.push({ ...ref, diagnosis: result.diagnosis });
    }
  }
  return { satisfied, failed, expired, still_open: stillOpen, diagnoses, ...(tasks !== undefined && { tasks }) };
}

/** The text of a check: a summary line, then a line for each gate that is not open, each diagnosis, and the task file. */
export function renderGateCheck(result: GateCheckResult): string {
  const lines = [
    `satisfied ${result.satisfied.length}, failed ${result.failed.length}, expired ${result.expired.length}, still open ${result.still_open}`,
  ];
  for (const gate of result.failed) {
    lines.push(`failed: run ${gate.run_id}, activation ${gate.activation_id}; rerun the run with the same run id, it then takes the gate_failed edge or stops`);
  }
  for (const gate of result.expired) {
    lines.push(`expired: run ${gate.run_id}, activation ${gate.activation_id}; rerun the run with the same run id, it then takes the gate_failed edge or stops`);
  }
  for (const gate of result.diagnoses) {
    lines.push(`open, check failed: run ${gate.run_id}, activation ${gate.activation_id}: ${gate.diagnosis}`);
  }
  for (const task of result.tasks?.diagnoses ?? []) {
    lines.push(`open, check failed: task ${task.task}: ${task.diagnosis}`);
  }
  if (result.tasks !== undefined) {
    lines.push(`tasks ${result.tasks.file}: satisfied ${result.tasks.satisfied}, open ${result.tasks.open}`);
  }
  return lines.join("\n");
}

export function gateCommand(): Command {
  const gate = new Command("gate").description("Check the gates of graph runs (gate nodes)");
  gate
    .command("check")
    .description("Satisfy open gates whose event happened; no model is involved, so omc cron can run it")
    .option("--runs-root <dir>", "Directory holding per-run state", ".omc/graph-runs")
    .option(
      "--tasks <file>",
      "Task list file (<logdir>/lists/<session>/<agent>.json) whose gated tasks get their state written back; gh calls resolve the repository from the working directory, so run it inside the repository",
    )
    .option("--json", "Print the result as JSON", false)
    .action((options: { runsRoot: string; tasks?: string; json: boolean }) => {
      let result: GateCheckResult;
      try {
        result = runGateCheck({
          runsRoot: options.runsRoot,
          ...(options.tasks !== undefined && { tasksFile: options.tasks }),
        });
      } catch (error) {
        console.error(`omc gate check: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        return;
      }
      console.log(options.json ? JSON.stringify(result, null, 2) : renderGateCheck(result));
    });
  return gate;
}
