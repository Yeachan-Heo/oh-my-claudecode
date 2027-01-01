import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepoStatus, type RuleStatus, unreadGap } from '../repo-status.js';

const REPO = 'acme/shop';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-31T12:00:00.000Z');

let dir: string;
let file: string;
let lines: string[];

const log = (line: string): void => {
  lines.push(line);
};

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'repo-status-'));
  file = join(dir, 'rule-status.json');
  lines = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const iso = (ms: number): string => new Date(ms).toISOString();
const saved = (): RuleStatus => JSON.parse(readFileSync(file, 'utf8')) as RuleStatus;

describe('unreadGap', () => {
  it('gives the 6 h between a read 30 h ago and the 24 h mark', () => {
    expect(unreadGap(NOW - 30 * HOUR, [NOW - 60 * HOUR], NOW)).toEqual({ from: NOW - 30 * HOUR, to: NOW - DAY });
  });

  it('is null for a rule enabled less than 24 h ago and never read', () => {
    expect(unreadGap(undefined, [NOW - HOUR], NOW)).toBeNull();
  });

  it('gives 24 h for a rule enabled 48 h ago and never read', () => {
    expect(unreadGap(undefined, [NOW - 2 * DAY], NOW)).toEqual({ from: NOW - 2 * DAY, to: NOW - DAY });
  });

  it('is null when no rule is enabled', () => {
    expect(unreadGap(NOW - 30 * HOUR, [], NOW)).toBeNull();
  });
});

describe('createRepoStatus', () => {
  it('does not throw when the status cannot be written, and logs it', () => {
    // The parent is a regular file, so the write fails on Linux, macOS and Windows alike, also for root.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '');
    const status = createRepoStatus(join(blocker, 'rule-status.json'), log);

    expect(() => status.readOk(REPO, NOW, true)).not.toThrow();
    expect(() => status.readFailed(REPO, 'gh is not logged in', NOW)).not.toThrow();
    expect(status.lastReadMs(REPO)).toBe(NOW);
    expect(() => status.keepOnly(new Set())).not.toThrow();
    expect(lines).toContainEqual(expect.stringContaining('cannot write'));
  });

  it('writes two reads within 10 minutes once, and writes when asked', () => {
    const status = createRepoStatus(file, log);

    status.readOk(REPO, NOW, false);
    expect(saved().read[REPO]).toBe(iso(NOW));

    status.readOk(REPO, NOW + 5 * MIN, false);
    expect(saved().read[REPO]).toBe(iso(NOW));
    expect(status.lastReadMs(REPO)).toBe(NOW + 5 * MIN);

    status.readOk(REPO, NOW + 6 * MIN, true);
    expect(saved().read[REPO]).toBe(iso(NOW + 6 * MIN));
  });

  it('writes a read again once 10 minutes have passed since the last write', () => {
    const status = createRepoStatus(file, log);
    status.readOk(REPO, NOW, false);
    status.readOk(REPO, NOW + 10 * MIN, false);
    expect(saved().read[REPO]).toBe(iso(NOW + 10 * MIN));
  });

  it('writes at once when the error of a repository clears', () => {
    const status = createRepoStatus(file, log);
    status.readOk(REPO, NOW, true);
    status.readFailed(REPO, 'gh is not logged in', NOW + MIN);
    expect(saved().repos[REPO]).toEqual({ error: 'gh is not logged in', at: iso(NOW + MIN) });

    status.readOk(REPO, NOW + 2 * MIN, false);
    expect(saved().repos[REPO]).toBeUndefined();
  });

  it('keeps the reads and errors across a restart', () => {
    createRepoStatus(file, log).readOk(REPO, NOW, true);
    const restarted = createRepoStatus(file, log);
    expect(restarted.lastReadMs(REPO)).toBe(NOW);
  });

  it('treats an unparsable status file as no record, and logs why', () => {
    writeFileSync(file, '{not json');
    const status = createRepoStatus(file, log);
    expect(status.lastReadMs(REPO)).toBeUndefined();
    expect(lines).toEqual([`[event-rules] ignoring ${file}: not valid JSON`]);
    expect(() => status.readOk(REPO, NOW, true)).not.toThrow();
  });

  it('treats a status file that is not a JSON object as no record, and logs why', () => {
    writeFileSync(file, '[]');
    const status = createRepoStatus(file, log);
    expect(status.lastReadMs(REPO)).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining('not a JSON object')]);
  });

  it('treats a missing status file as no record, without a log line', () => {
    const status = createRepoStatus(file, log);
    expect(status.lastReadMs(REPO)).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('forgets the repositories that are not kept', () => {
    const status = createRepoStatus(file, log);
    status.readOk(REPO, NOW, true);
    status.readOk('acme/old', NOW, true);

    status.keepOnly(new Set([REPO]));

    expect(status.lastReadMs('acme/old')).toBeUndefined();
    expect(saved().read).toEqual({ [REPO]: iso(NOW) });
  });
});
