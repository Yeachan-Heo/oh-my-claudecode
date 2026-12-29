/**
 * MCP tool `report_stuck` (OMC_REPORT_STUCK=1, registered in src/mcp/tool-registry.ts): an agent that is blocked and cannot get
 * out of it names a category and one factual sentence. The report is kept as one row in the session's stuck-reports.jsonl; it never
 * changes the work or a decision. The idea and the category list come from failproofai's self reports
 * (failproofai/docs/self-reports.mdx, MIT); the code is our own.
 */
import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { offRecordSwitchOn } from '../../scripts/lib/off-record-gate.mjs';
import { resolveSessionId } from '../lib/session-id.js';
import { getOmcRoot, getSessionStateDir, getWorktreeRoot } from '../lib/worktree-paths.js';
const STUCK_CATEGORIES = [
    'looping',
    'cannot_do_request',
    'invalid_tool_or_credential',
    'missing_context',
    'repeated_tool_failure',
    'task_failure',
];
const STUCK_DETAIL_MAX = 300;
// Owner notices already sent (or being sent) in this server process, as `<session>\n<category>`.
const notifiedStuck = new Set();
const stuckReportInput = z.object({
    category: z.enum(STUCK_CATEGORIES).describe('looping: you keep repeating the same or circular steps without making progress. ' +
        'cannot_do_request: the user asked for something you cannot do here: a missing capability, tool or permission, or it is only possible by cheating. ' +
        'invalid_tool_or_credential: a tool, MCP server, plugin, API key or token you need is broken, invalid, expired or rejected. ' +
        'missing_context: information or access you need is missing and you cannot get it yourself. Not for normal clarifying questions. ' +
        'repeated_tool_failure: a command or tool failed on several distinct attempts and is blocking you. A single error is not enough. ' +
        'task_failure: you genuinely tried and could not complete the task, or something else blocks you that no other category describes. Not for refusals or policy blocks.'),
    detail: z.string().optional().describe('One factual sentence about the block. Cut to 300 characters at a word boundary.'),
});
/**
 * The detail cut to at most STUCK_DETAIL_MAX characters. A cut that lands inside a word drops that whole word; a single token
 * with no space before the limit is cut at the limit.
 */
export function cutStuckDetail(detail) {
    const chars = [...detail];
    if (chars.length <= STUCK_DETAIL_MAX)
        return detail;
    const head = chars.slice(0, STUCK_DETAIL_MAX).join('');
    if (/\s/.test(chars[STUCK_DETAIL_MAX]))
        return head.trimEnd();
    const lastSpace = head.search(/\s\S*$/);
    return lastSpace > 0 ? head.slice(0, lastSpace).trimEnd() : head;
}
export const stuckReportTool = {
    name: 'report_stuck',
    description: 'Report that you are stuck and cannot make progress on your own: one category and one factual sentence. The report is recorded for the owner; it does not change the work or any decision.',
    schema: stuckReportInput.shape,
    handler: async (args) => {
        const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
        const parsed = stuckReportInput.safeParse(args ?? {});
        if (!parsed.success)
            return fail(`category: one of ${STUCK_CATEGORIES.join(', ')}.`);
        // An MCP server gets no session id from Claude Code. Without OMC_SESSION_ID the row goes to the global state dir.
        const sessionId = resolveSessionId({ context: 'cli' });
        const { category } = parsed.data;
        const detail = cutStuckDetail(parsed.data.detail ?? '');
        try {
            const dir = sessionId ? getSessionStateDir(sessionId) : join(getOmcRoot(), 'state');
            mkdirSync(dir, { recursive: true });
            // The global file has no session id, so the row names the process that started the server (the Claude Code session).
            const row = sessionId
                ? { ts: new Date().toISOString(), category, detail }
                : { ts: new Date().toISOString(), category, detail, ppid: process.ppid };
            appendFileSync(join(dir, 'stuck-reports.jsonl'), `${JSON.stringify(row)}\n`);
        }
        catch (error) {
            return fail(`Not recorded: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Off-record with no session id: the off-record marker cannot be checked for this report, so the owner notice is not
        // sent (fail closed). The row above stays. The answer says so.
        if (!sessionId && offRecordSwitchOn()) {
            return { content: [{ type: 'text', text: 'Recorded. Not sent to the owner: off-record mode and no session id.' }] };
        }
        // The owner hears about the report only when the agent-stuck event is enabled explicitly in the notification profile that
        // notify selects; notify checks that. The report is already recorded, so a notification failure never changes the answer.
        // Without a session id the notice names the session 'unknown'. At most one notice per session and category per server
        // process. A notice that was not sent (not enabled, failed delivery) frees its slot, so a later report can still reach the owner.
        const key = `${sessionId ?? 'unknown'}\n${category}`;
        if (!notifiedStuck.has(key)) {
            notifiedStuck.add(key);
            let sent = false;
            try {
                const { notify } = await import('../notifications/index.js');
                const projectPath = getWorktreeRoot() ?? process.cwd();
                const result = await notify('agent-stuck', { sessionId: sessionId ?? 'unknown', projectPath, stuckReport: { category, detail } });
                sent = result?.anySuccess === true;
            }
            catch {
                // fail-open: see above
            }
            if (!sent)
                notifiedStuck.delete(key);
        }
        return { content: [{ type: 'text', text: 'Recorded.' }] };
    },
};
