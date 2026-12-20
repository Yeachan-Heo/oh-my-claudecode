/**
 * The output of a graph run, read from its journal. The runtime records each node's output_summary in the journal
 * transition that commits the node, so the output survives the process that ran the graph and works for a run that
 * was resumed. Read-only: nothing on disk is created or changed.
 */

import { join } from "node:path";
import { RUN_ID_PATTERN } from "./run-dir.js";
import { classifyRunFiles } from "./run-state.js";
import { readRunFiles } from "./run-status.js";

/** A run whose directory is missing or cannot be read as a run. */
export class RunOutputError extends Error {}

/**
 * The output the run recorded for the named node (its last successful attempt), or, without a node, for the last
 * node that succeeded. Undefined when that node recorded no output. Throws RunOutputError when the run does not exist
 * or its files are not a readable run.
 */
export function readRunOutput(options: { readonly runsRoot: string; readonly runId: string; readonly nodeId?: string }): string | undefined {
  const { runId } = options;
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new RunOutputError(`invalid run_id ${runId}`);
  }
  const files = readRunFiles(join(options.runsRoot, runId), undefined);
  if (files === null) {
    throw new RunOutputError(`run ${runId} has no directory under ${options.runsRoot}`);
  }
  const verdict = classifyRunFiles(runId, files);
  if (verdict.state === "unreadable") {
    throw new RunOutputError(`run ${runId} is unreadable: ${verdict.detail}`);
  }
  let output: string | undefined;
  for (const record of verdict.records) {
    const { transition } = record;
    if (transition.outcome !== "succeeded") continue;
    if (options.nodeId !== undefined && transition.node_id !== options.nodeId) continue;
    output = transition.output_summary;
  }
  return output;
}
