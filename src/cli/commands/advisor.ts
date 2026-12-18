/**
 * `omc advisor status|dump` - the session advisor of this project (OMC_ADVISOR=1, scripts/lib/advisor.mjs).
 *
 * status prints the switch, the review counters, their cost, the last error and the last notes; `--json` prints the state and
 * the notes as JSON. dump prints every note of the inbox, one JSON object per line. Both only read <omc root>/state/advisor and
 * start no review.
 */

import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { advisorDir, advisorEnabled, readAdvisorState } from '../../../scripts/lib/advisor.mjs';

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
  lastError?: { at: string; message: string } | null;
  lastErrorAt?: number | null;
}

export interface AdvisorView {
  enabled: boolean;
  /** The counters of state.json; null before the first counted tool call. */
  state: AdvisorState | null;
  /** Every note of inbox.jsonl, oldest first. */
  notes: AdvisorNote[];
}

const RECENT_NOTES = 5;

function readNotes(dir: string): AdvisorNote[] {
  const path = join(dir, 'inbox.jsonl');
  if (!existsSync(path)) return [];
  const notes: AdvisorNote[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      notes.push(JSON.parse(line) as AdvisorNote);
    } catch {
      // A line that does not parse is not a note.
    }
  }
  return notes;
}

export function readAdvisorView(cwd: string, env: NodeJS.ProcessEnv = process.env): AdvisorView {
  const dir = advisorDir(join(getOmcRoot(cwd), 'state'));
  return {
    enabled: advisorEnabled(env),
    state: existsSync(dir) ? (readAdvisorState(dir) as AdvisorState) : null,
    notes: existsSync(dir) ? readNotes(dir) : [],
  };
}

/** A note as one terminal line: control characters are shown as spaces. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

export function renderAdvisorStatus(view: AdvisorView): string {
  const lines = [`Advisor: ${view.enabled ? 'enabled' : 'disabled (OMC_ADVISOR is not 1)'}`];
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
      for (const note of readAdvisorView(process.cwd()).notes) console.log(JSON.stringify(note));
    });

  return cmd;
}
