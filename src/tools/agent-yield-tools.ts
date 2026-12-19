/**
 * MCP tool `agent_yield`: the structured result of a subagent (opt-in: OMC_AGENT_YIELD=1). The call names its
 * outcome: data for a terminal result, a section name in type, a workpool key, or error for a failure. The shape of
 * the call is checked here; the PreToolUse hook (scripts/pre-tool-enforcer.mjs) checks its order and the schema the
 * parent declared, and records the accepted value on the agent's record (scripts/lib/agent-yield.mjs).
 */

import { z } from 'zod';
import { classifyYield } from '../../scripts/lib/agent-yield-shape.mjs';

const agentYieldSchema = {
  data: z.unknown().optional().describe('The output: the terminal result, a section named in type, or a workpool item. Never together with error.'),
  error: z.string().optional().describe('Failure reason of the terminal result or of a workpool item. Never together with data.'),
  type: z.unknown().optional().describe('A section name, or an array of section names, with data; "result" without data finalizes the sections. Omit for the terminal result.'),
  key: z.number().int().optional().describe('The 1-based number of a workpool item; one item per call.'),
};

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function agentYieldHandler(args: unknown): ToolReply {
  const shape = classifyYield(args ?? {});
  if (!shape.ok) return { content: [{ type: 'text', text: shape.reason }], isError: true };
  if (shape.kind === 'item') {
    return { content: [{ type: 'text', text: `Accepted: workpool item ${shape.key}${shape.failed ? ' as a failure' : ''}.` }] };
  }
  if (shape.kind === 'section') {
    return { content: [{ type: 'text', text: `Accepted: section ${(shape.names ?? []).join(', ')}.` }] };
  }
  if (shape.kind === 'result') {
    return { content: [{ type: 'text', text: 'Accepted: the sections are finalized.' }] };
  }
  return { content: [{ type: 'text', text: shape.failed ? 'Accepted: the terminal failure.' : 'Accepted: the terminal result.' }] };
}

export const agentYieldTool = {
  name: 'agent_yield',
  description:
    'Submit the structured result of your assignment. Send {"data": <output>} for the terminal result or {"error": "message"} for a failure, never both. '
    + 'For a workpool, send one item as {"key": N, "data": ...} or {"key": N, "error": ...}. type names a non-terminal section sent with data; {"type": "result"} finalizes the sections. '
    + 'Calls are refused when they do not match the schema or order the parent declared; the reply then says why.',
  schema: agentYieldSchema,
  handler: async (args: unknown) => agentYieldHandler(args),
};
