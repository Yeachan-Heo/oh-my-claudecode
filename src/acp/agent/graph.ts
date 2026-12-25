/**
 * Graph mode of `omc acp agent --graph`: one prompt is one run of the graph. The prompt becomes the goal of the run,
 * and the response is the output the run recorded for its terminal verification node (readRunOutput reads it from the
 * journal).
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sealGraphDescriptor } from '../../graph/descriptor.js';
import { AgentNodeExecutor } from '../../graph/runtime/executors/agent.js';
import { CommandNodeExecutor } from '../../graph/runtime/executors/command.js';
import { readRunOutput } from '../../graph/runtime/run-output.js';
import { DEFAULT_RUNS_ROOT_SEGMENTS, runGraph } from '../../graph/runtime/runner.js';
import type { HumanApprovalPrompter } from '../../graph/runtime/types.js';
import type { GraphDescriptor } from '../../graph/types.js';
import { AcpError } from '../jsonrpc.js';

/** An approval gate cannot be answered from the editor, and stdin carries the protocol, so every gate is denied. */
const denyApprovals: HumanApprovalPrompter = { prompt: async () => 'denied' };

export interface GraphPromptOptions {
  readonly graph: GraphDescriptor;
  /** Working directory of the session: the runs are stored under its .omc/graph-runs. */
  readonly cwd: string;
  readonly prompt: string;
  /** Aborts the run before its next node starts (session/cancel, session/close). */
  readonly signal?: AbortSignal;
}

/**
 * Runs the graph once for the prompt and returns the output of its terminal verification node ('' when that node
 * recorded none). An aborted run throws, and so does a run that did not succeed.
 */
export async function runGraphPrompt(options: GraphPromptOptions): Promise<string> {
  const runId = `acp-${randomUUID()}`;
  const sealed = sealGraphDescriptor({ ...options.graph, run_id: runId, goal: options.prompt });
  const runsRoot = join(options.cwd, ...DEFAULT_RUNS_ROOT_SEGMENTS);
  const result = await runGraph(sealed, {
    runsRoot,
    executors: [new CommandNodeExecutor(undefined, options.cwd), new AgentNodeExecutor(undefined, options.cwd)],
    prompter: denyApprovals,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.terminal !== 'succeeded') {
    throw new AcpError('ACP_GRAPH_FAILED', `graph run ${runId} failed (exit ${result.exit_code})`);
  }
  return readRunOutput({ runsRoot, runId, nodeId: options.graph.terminal_verification_node_id }) ?? '';
}
