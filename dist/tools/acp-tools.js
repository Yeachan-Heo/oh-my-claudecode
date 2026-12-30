/**
 * acp_run: one prompt to an external coding agent over ACP, as a tool of the acp group (OMC_ENABLE_TOOLS=acp with
 * OMC_ACP=1; see opt-in-tools.ts). The reply is plain text. A reply over ACP_REPLY_MAX_BYTES is clipped, and the full
 * stream stays in .omc/state/acp/<id>.jsonl.
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import { assertAcpEnabled, assertAgentAllowed, loadAcpConfig, resolveAgentSpec } from '../acp/config.js';
import { AcpError } from '../acp/jsonrpc.js';
import { permissionContext } from '../acp/permissions.js';
import { resolveSessionTarget } from '../acp/registry.js';
import { runAcpTurn } from '../acp/turn.js';
export const ACP_REPLY_MAX_BYTES = 8000;
/** A turn without a timeout input is cancelled after this many seconds: the tool call is never left waiting on an adapter forever. */
export const ACP_TOOL_DEFAULT_TIMEOUT_SECONDS = 600;
/** Clips a reply to at most ACP_REPLY_MAX_BYTES, on a character boundary, and names the full stream. */
export function clipReply(text, eventsPath) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= ACP_REPLY_MAX_BYTES)
        return text;
    let end = ACP_REPLY_MAX_BYTES;
    // A UTF-8 continuation byte at the cut means the character straddles it: cut before the character.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80)
        end -= 1;
    return `${bytes.subarray(0, end).toString('utf8')}\n[truncated: the full stream is in ${eventsPath}]`;
}
const schema = {
    agent: z
        .string()
        .min(1)
        .describe('acp.agents alias; project: OMC_TRUST_PROJECT_TOOLS=1'),
    task: z.string().min(1).describe('The prompt'),
    cwd: z.string().optional().describe('Project directory (default: the server working directory)'),
    mode: z.enum(['run', 'session']).optional().describe('run (default) is one-shot; session keeps the agent session for resume'),
    resume: z.string().optional().describe('Continue this session: its id, its label, or the project last session'),
    timeout: z
        .number()
        .positive()
        .optional()
        .describe(`Seconds (default ${ACP_TOOL_DEFAULT_TIMEOUT_SECONDS})`),
};
const acpRunTool = {
    name: 'acp_run',
    description: 'Send one prompt to an external coding agent (ACP) and return its reply. The agent works with its own permissions. Pass mode "session" to keep the session, and resume to continue it.',
    annotations: { openWorldHint: true },
    schema,
    handler: async (args) => {
        try {
            const input = z.object(schema).parse(args);
            assertAcpEnabled();
            const cwd = resolve(input.cwd ?? process.cwd());
            assertAgentAllowed(input.agent, cwd);
            const config = loadAcpConfig(cwd);
            const resumed = input.resume === undefined ? undefined : resolveSessionTarget(cwd, input.resume);
            if (resumed && resumed.alias !== input.agent) {
                throw new AcpError('ACP_CONFIG_INVALID', `session ${resumed.id} belongs to agent "${resumed.alias}", not "${input.agent}"`);
            }
            const result = await runAcpTurn({
                alias: input.agent,
                spec: resolveAgentSpec(config, input.agent),
                cwd,
                task: input.task,
                permission: permissionContext(config, false),
                mode: resumed || input.mode === 'session' ? 'session' : 'run',
                ...(resumed ? { resume: resumed } : {}),
                timeoutMs: Math.round((input.timeout ?? ACP_TOOL_DEFAULT_TIMEOUT_SECONDS) * 1000),
            });
            // A reply that did not end normally (cancelled, refused, max tokens) says so: the text alone reads as a finished answer.
            const stopped = result.stopReason === 'end_turn' ? '' : `\n[stopped: ${result.stopReason}]`;
            return { content: [{ type: 'text', text: `${clipReply(result.text, result.eventsPath)}${stopped}` }] };
        }
        catch (error) {
            return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
    },
};
export const acpTools = [acpRunTool];
