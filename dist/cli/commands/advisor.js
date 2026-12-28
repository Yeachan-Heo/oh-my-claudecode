/**
 * `omc advisor status|dump` - the session advisor of this project (OMC_ADVISOR=1, scripts/lib/advisor.mjs).
 *
 * status prints the switch, the review counters, their cost, the last error and the last notes; `--json` prints the state and
 * the notes as JSON. dump prints every note of the inbox, one JSON object per line. Both only read <omc root>/state/advisor and
 * start no review.
 */
import { Command } from 'commander';
import { existsSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { advisorDir, advisorEnabled, readAdvisorInbox, readAdvisorTotals } from '../../../scripts/lib/advisor.mjs';
const RECENT_NOTES = 5;
export function readAdvisorView(cwd, env = process.env) {
    const dir = advisorDir(join(getOmcRoot(cwd), 'state'));
    const present = existsSync(dir);
    return {
        enabled: advisorEnabled(env),
        state: present ? readAdvisorTotals(dir) : null,
        notes: present ? readAdvisorInbox(dir) : [],
    };
}
/** The dump of the view: one JSON object per note, oldest first. */
export function renderAdvisorDump(view) {
    return view.notes.map((note) => JSON.stringify(note));
}
/** A note as one terminal line: control characters are shown as spaces. */
function oneLine(text) {
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}
export function renderAdvisorStatus(view) {
    const lines = [`Advisor: ${view.enabled ? 'enabled' : 'disabled (OMC_ADVISOR is not 1)'}`];
    if (view.state === null) {
        lines.push('Reviews: none yet (no counted tool call in this project)');
    }
    else {
        lines.push(`Tool calls since the last review: ${view.state.toolsSinceRun ?? 0}`);
        lines.push(`Reviews finished: ${view.state.runs ?? 0}; cost: $${(view.state.costUsd ?? 0).toFixed(4)}`);
        lines.push(view.state.lastError ? `Last error: ${view.state.lastError.at} ${oneLine(view.state.lastError.message)}` : 'Last error: none');
    }
    const recent = view.notes.slice(-RECENT_NOTES);
    if (recent.length === 0)
        lines.push('Last notes: none');
    else
        lines.push('Last notes:');
    for (const note of recent) {
        lines.push(`  ${note.at} [${note.severity}] ${note.read ? 'read' : 'unread'} ${oneLine(note.note)}`);
    }
    return lines.join('\n');
}
export function advisorCommand() {
    const cmd = new Command('advisor');
    cmd.description('Session advisor of this project: the state of its reviews and their notes (the switch is OMC_ADVISOR=1)');
    cmd
        .command('status')
        .description('Show the switch, the review counters, their cost, the last error and the last notes')
        .option('--json', 'print the state and every note as JSON')
        .action((options) => {
        const view = readAdvisorView(process.cwd());
        console.log(options.json ? JSON.stringify(view, null, 2) : renderAdvisorStatus(view));
    });
    cmd
        .command('dump')
        .description('Print every note of the inbox, one JSON object per line')
        .action(() => {
        for (const line of renderAdvisorDump(readAdvisorView(process.cwd())))
            console.log(line);
    });
    return cmd;
}
