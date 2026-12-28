import { mkdtempSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMeetCommand } from '../commands/meet.js';
import { isEnded, readUtterances, transcriptPath } from '../../meetings/transcript.js';

const browser = vi.hoisted(() => ({ openProfilePage: vi.fn() }));
vi.mock('../../meetings/browser.js', () => browser);
vi.mock('../../meetings/guest-join.js', () => ({ joinAsGuest: vi.fn() }));
vi.mock('../../meetings/slack-huddle.js', () => ({ joinSlackHuddle: vi.fn() }));

let root: string;
const savedMeetings = process.env.OMC_MEETINGS;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-meet-cli-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  delete process.env.OMC_MEETINGS;
  process.exitCode = undefined;
  browser.openProfilePage.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (savedMeetings === undefined) delete process.env.OMC_MEETINGS;
  else process.env.OMC_MEETINGS = savedMeetings;
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

/** Runs one `omc meet` command and returns its exit code, 0 when it set none. */
async function meet(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  const program = new Command();
  program.exitOverride();
  registerMeetCommand(program);
  await program.parseAsync(['node', 'omc', 'meet', ...args]);
  return Number(process.exitCode ?? 0);
}

describe('omc meet switch and arguments', () => {
  it('refuses every transcript command while OMC_MEETINGS is unset', async () => {
    expect(await meet('transcript', 'add', 'm1', 'Ana', 'hi')).toBe(1);
    expect(await meet('transcript', 'stop', 'm1')).toBe(1);
    expect(await meet('transcript', 'start', 'm1')).toBe(1);
    expect(await meet('transcript', 'status', 'm1')).toBe(1);
    expect(await meet('transcript', 'list')).toBe(1);
    expect(readUtterances('m1')).toEqual([]);
    expect(isEnded('m1')).toBe(false);
  });

  it('refuses join and slack-huddle while OMC_MEETINGS is unset, before any browser profile opens', async () => {
    expect(await meet('join', 'teams', 'https://example.com/m', '--name', 'Omc')).toBe(1);
    expect(await meet('slack-huddle', 'https://example.com/h')).toBe(1);
    expect(browser.openProfilePage).not.toHaveBeenCalled();
  });

  it('checks join arguments before a browser profile opens', async () => {
    process.env.OMC_MEETINGS = '1';
    expect(await meet('join', 'slack', 'https://example.com/m', '--name', 'Omc')).toBe(1);
    expect(await meet('join', 'zoom', 'http://example.com/m', '--name', 'Omc')).toBe(1);
    expect(await meet('join', 'zoom', 'https://example.com/m', '--name', 'Omc', '--mic', 'maybe')).toBe(1);
    expect(browser.openProfilePage).not.toHaveBeenCalled();
  });

  it('rejects a notes interval that is not a positive number before recording starts', async () => {
    process.env.OMC_MEETINGS = '1';
    expect(await meet('transcript', 'start', 'm1', '--notes-interval', '0')).toBe(1);
    expect(await meet('transcript', 'start', 'm1', '--notes-interval', 'soon')).toBe(1);
  });

  it('lists the meetings with a transcript and whether each one ended, while OMC_MEETINGS=1', async () => {
    process.env.OMC_MEETINGS = '1';
    expect(await meet('transcript', 'list')).toBe(0);
    expect(console.log).toHaveBeenCalledWith('no meetings');
    expect(await meet('transcript', 'add', 'discord-c1-a', 'Ana', 'hello')).toBe(0);
    expect(await meet('transcript', 'add', 'discord-c1-b', 'Ana', 'hi')).toBe(0);
    expect(await meet('transcript', 'stop', 'discord-c1-b')).toBe(0);
    expect(await meet('transcript', 'list')).toBe(0);
    expect(console.log).toHaveBeenCalledWith('discord-c1-a\trunning');
    expect(console.log).toHaveBeenCalledWith('discord-c1-b\tended');
  });

  it('lists the meeting with the newest transcript first, whatever the order of the names', async () => {
    process.env.OMC_MEETINGS = '1';
    expect(await meet('transcript', 'add', 'm-a', 'Ana', 'older')).toBe(0);
    expect(await meet('transcript', 'add', 'm-b', 'Ana', 'newer')).toBe(0);
    utimesSync(transcriptPath('m-a'), new Date('2026-01-01T10:00:00Z'), new Date('2026-01-01T10:00:00Z'));
    utimesSync(transcriptPath('m-b'), new Date('2026-06-01T10:00:00Z'), new Date('2026-06-01T10:00:00Z'));
    vi.mocked(console.log).mockClear();
    expect(await meet('transcript', 'list')).toBe(0);
    expect(vi.mocked(console.log).mock.calls.map((args) => args[0])).toEqual(['m-b\trunning', 'm-a\trunning']);
  });

  it('adds a line and stops the meeting while OMC_MEETINGS=1', async () => {
    process.env.OMC_MEETINGS = '1';
    expect(await meet('transcript', 'add', 'm2', 'Ana', 'hello', 'there')).toBe(0);
    expect(readUtterances('m2').map((u) => u.text)).toEqual(['hello there']);
    expect(await meet('transcript', 'stop', 'm2')).toBe(0);
    expect(isEnded('m2')).toBe(true);
  });
});
