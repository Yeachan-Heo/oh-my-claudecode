/**
 * `omc meet` - meetings. Off unless OMC_MEETINGS=1 is set. `transcript` keeps a meeting's spoken lines and writes its
 * notes every few minutes (an isolated `claude -p` run per pass). `join` and `slack-huddle` open the meeting in a browser
 * profile. Errors go to stderr with exit code 1.
 */

import { join } from 'path';
import type { Command } from 'commander';
import { openProfilePage } from '../../meetings/browser.js';
import { joinAsGuest } from '../../meetings/guest-join.js';
import { joinSlackHuddle } from '../../meetings/slack-huddle.js';
import {
  appendUtterance,
  isEnded,
  listMeetings,
  markEnded,
  meetingsDir,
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
    .command('list')
    .description('Meetings with a transcript, newest first, each running or ended: a running meeting is recorded by its id')
    .action(() =>
      runAction(async () => {
        requireEnabled();
        const meetings = listMeetings();
        if (meetings.length === 0) console.log('no meetings');
        for (const meeting of meetings) console.log(`${meeting.id}\t${meeting.ended ? 'ended' : 'running'}`);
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
        const notesWritten = await runTranscriptLoop(id, { notesIntervalMs: minutes * 60_000 });
        if (notesWritten) console.log(`meeting ${id} ended; transcript ${transcriptPath(id)}; notes ${notesPath(id)}`);
        else console.log(`meeting ${id} ended with no lines; no notes written`);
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

  meet
    .command('join <provider> <url>')
    .description('Join a Teams or Zoom meeting as a guest in the browser profile; the browser stays open in the meeting')
    .requiredOption('--name <name>', 'the guest name shown in the meeting')
    .option('--mic <mode>', 'microphone when joining: on or off', 'off')
    .action((provider: string, url: string, options: { name: string; mic: string }) =>
      runAction(async () => {
        requireEnabled();
        if (provider !== 'teams' && provider !== 'zoom') throw new Error(`provider must be teams or zoom, got "${provider}"`);
        if (!/^https:\/\//.test(url)) throw new Error('meeting url must start with https://');
        if (options.mic !== 'on' && options.mic !== 'off') throw new Error(`--mic must be on or off, got "${options.mic}"`);
        const page = await openProfilePage(join(meetingsDir(), 'browser-profile', provider));
        try {
          const result = await joinAsGuest(page, provider, { url, name: options.name, mic: options.mic });
          console.log(JSON.stringify(result));
        } catch (error) {
          await page.close();
          throw error;
        }
      }),
    );

  meet
    .command('slack-huddle <url>')
    .description('Join a Slack huddle muted, in the profile of the dedicated account; the browser stays open in the huddle')
    .action((url: string) =>
      runAction(async () => {
        requireEnabled();
        if (!/^https:\/\//.test(url)) throw new Error('huddle url must start with https://');
        const page = await openProfilePage(join(meetingsDir(), 'browser-profile', 'slack'));
        try {
          console.log(JSON.stringify(await joinSlackHuddle(page, url)));
        } catch (error) {
          await page.close();
          throw error;
        }
      }),
    );
}
