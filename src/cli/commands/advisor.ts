/**
 * `omc advisor status|dump` - the session advisor of this project (OMC_ADVISOR=1, scripts/lib/advisor.mjs).
 *
 * status prints the switch, the stop mode, the session cost limit, the review counters, their cost, the last error and the last
 * notes; `--json` prints the state and the notes as JSON. dump prints every note of the inbox, one JSON object per line. Both only read <omc root>/state/advisor and
 * start no review.
 */

import { Command } from 'commander';
import { existsSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { advisorConfig, advisorDir, advisorEnabled, advisorStopMode, readAdvisorInbox, readAdvisorTotals } from '../../../scripts/lib/advisor.mjs';

export interface AdvisorNote {
  id?: string;
  at: string;
  sessionId: string;
  severity: string;
  note: string;
  read: boolean;
  stopBlocked?: boolean;
}

export interface AdvisorState {
  toolsSinceRun?: number;
  lastRunAt?: number | null;
  offset?: number;
  runs?: number;
  costUsd?: number;
  reservedUsd?: number;
  lastError?: { at: string; message: string } | null;
  lastErrorAt?: number | null;
}

export interface AdvisorView {
  enabled: boolean;
  /** `note` when OMC_ADVISOR_STOP=note, else `block` (a blocker note holds one Stop). */
  stopMode: 'block' | 'note';
  /** The session cost limit (OMC_ADVISOR_SESSION_MAX_USD); null when there is none. */
  sessionMaxUsd: number | null;
  /** The counters of state.json; null before the first counted tool call. */
  state: AdvisorState | null;
  /** Every note of inbox.jsonl, oldest first. */
  notes: AdvisorNote[];
}

const RECENT_NOTES = 5;

export function readAdvisorView(cwd: string, env: NodeJS.ProcessEnv = process.env): AdvisorView {
  const dir = advisorDir(join(getOmcRoot(cwd), 'state'));
  const present = existsSync(dir);
  return {
    enabled: advisorEnabled(env),
    stopMode: advisorStopMode(env),
    sessionMaxUsd: advisorConfig(env).sessionMaxUsd,
    state: present ? (readAdvisorTotals(dir) as AdvisorState | null) : null,
    notes: present ? readAdvisorInbox(dir) : [],
  };
}

/** The dump of the view: one JSON object per note, oldest first. */
export function renderAdvisorDump(view: AdvisorView): string[] {
  return view.notes.map((note) => JSON.stringify(note));
}

/** A note as one terminal line: control characters are shown as spaces. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

export function renderAdvisorStatus(view: AdvisorView): string {
  const lines = [`Advisor: ${view.enabled ? 'enabled' : 'disabled (OMC_ADVISOR is not 1)'}`];
  lines.push(
    view.stopMode === 'note'
      ? 'Stop: note (a blocker note is shown in the Stop message and holds nothing)'
      : 'Stop: block (a blocker note holds one Stop)',
  );
  if (typeof view.sessionMaxUsd === 'number') {
    lines.push(`Session limit: $${view.sessionMaxUsd.toFixed(2)}; reserved: $${(view.state?.reservedUsd ?? 0).toFixed(4)}`);
  } else {
    lines.push('Session limit: none');
  }
  if (view.state === null) {
    lines.push('Reviews: none yet (no counted tool call in this project)');
  } else {
    lines.push(`Tool calls since the last review: ${view.state.toolsSinceRun ?? 0}`);
    lines.push(`Reviews finished: ${view.state.runs ?? 0}; cost: $${(view.state.costUsd ?? 0).toFixed(4)}`);
    lines.push(view.state.lastError ? `Last error: ${view.state.lastError.at} ${oneLine(view.state.lastError.message)}` : 'Last error: none');
  }
  const recent = view.notes.slice(-RECENT_NOTES);
  if (recent.length === 0) lines.push('Last notes: none');
  else lines.push('Last notes:');
  for (const note of recent) {
    lines.push(`  ${note.at} [${note.severity}] ${note.read ? 'read' : 'unread'} ${oneLine(note.note)}`);
  }
  return lines.join('\n');
}

export function advisorCommand(): Command {
  const cmd = new Command('advisor');
  cmd.description('Session advisor of this project: the state of its reviews and their notes (the switch is OMC_ADVISOR=1)');

  cmd
    .command('status')
    .description('Show the switch, the review counters, their cost, the last error and the last notes')
    .option('--json', 'print the state and every note as JSON')
    .action((options: { json?: boolean }) => {
      const view = readAdvisorView(process.cwd());
      console.log(options.json ? JSON.stringify(view, null, 2) : renderAdvisorStatus(view));
    });

  cmd
    .command('dump')
    .description('Print every note of the inbox, one JSON object per line')
    .action(() => {
      for (const line of renderAdvisorDump(readAdvisorView(process.cwd()))) console.log(line);
    });

  return cmd;
}
