/**
 * `omc meet` - meetings. Off unless OMC_MEETINGS=1 is set. `transcript` keeps a meeting's spoken lines and writes its
 * notes every few minutes (an isolated `claude -p` run per pass). Errors go to stderr with exit code 1.
 */

import type { Command } from 'commander';
import {
  appendUtterance,
  isEnded,
  markEnded,
  notesPath,
  readUtterances,
  runTranscriptLoop,
  transcriptPath,
} from '../../meetings/transcript.js';

const DEFAULT_NOTES_INTERVAL_MINUTES = 5;

function requireEnabled(): void {
  if (process.env.OMC_MEETINGS !== '1') throw new Error('meetings are off: set OMC_MEETINGS=1');
}

function parseIntervalMinutes(raw: string): number {
  const minutes = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`notes interval must be a positive number of minutes, got "${raw}"`);
  }
  return minutes;
}

async function runAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(`omc meet: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

export function registerMeetCommand(program: Command): void {
  const meet = program.command('meet').description('Meetings: transcript with notes (needs OMC_MEETINGS=1)');
  const transcript = meet.command('transcript').description('Spoken lines of one meeting and its notes');

  transcript
    .command('add <id> <speaker> <text...>')
    .description('Append one spoken line to a meeting')
    .action((id: string, speaker: string, text: string[]) =>
      runAction(async () => {
        requireEnabled();
        appendUtterance(id, speaker, text.join(' '));
        console.log(`added to ${id}`);
      }),
    );

  transcript
    .command('start <id>')
    .description('Record a meeting: write the notes every interval until it is stopped, then write them once more')
    .option('--notes-interval <minutes>', 'minutes between notes passes', String(DEFAULT_NOTES_INTERVAL_MINUTES))
    .action((id: string, options: { notesInterval: string }) =>
      runAction(async () => {
        requireEnabled();
        const minutes = parseIntervalMinutes(options.notesInterval);
        console.log(`recording ${id}; notes every ${minutes} min; stop with: omc meet transcript stop ${id}`);
        await runTranscriptLoop(id, { notesIntervalMs: minutes * 60_000 });
        console.log(`meeting ${id} ended; transcript ${transcriptPath(id)}; notes ${notesPath(id)}`);
      }),
    );

  transcript
    .command('stop <id>')
    .description('End a meeting: no more lines, and the recording loop writes its last notes')
    .action((id: string) =>
      runAction(async () => {
        requireEnabled();
        markEnded(id);
        console.log(`stopped ${id}`);
      }),
    );

  transcript
    .command('status <id>')
    .description('Line count and whether the meeting ended')
    .action((id: string) =>
      runAction(async () => {
        requireEnabled();
        console.log(`lines: ${readUtterances(id).length}`);
        console.log(`ended: ${isEnded(id) ? 'yes' : 'no'}`);
      }),
    );
}
