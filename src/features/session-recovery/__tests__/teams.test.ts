import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TeamHostBoot } from '../../../team/types.js';
import { type LeaderPaneIo, scanInterruptedTeams, settleLeaderResume } from '../teams.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BOOT_TIME = 2_000_000; // seconds since the epoch
const DAY = 24 * 60 * 60;
const NOW_HOST: TeamHostBoot = { machine_id: 'machine-1', hostname: 'host-1', boot_id: 'boot-now', boot_time: BOOT_TIME };
const EARLIER_HOST: TeamHostBoot = { ...NOW_HOST, boot_id: 'boot-before', boot_time: BOOT_TIME - 3_600 };

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
}

function fixture(): Fixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-recover-teams-')));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  writeFileSync(
    join(globalRoot, 'recover', 'projects.jsonl'),
    `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`,
  );
  return { globalRoot, project, omcRoot };
}

/** Writes a file and sets its modification time, in seconds since the epoch. */
function writeAt(path: string, content: string, mtime: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, mtime, mtime);
}

function writeTeam(f: Fixture, name: string, config: Record<string, unknown>, mtime: number): string {
  const teamRoot = join(f.omcRoot, 'state', 'team', name);
  writeAt(
    join(teamRoot, 'config.json'),
    JSON.stringify({ name, lifecycle_state: 'active', workers: [], host_boot: EARLIER_HOST, ...config }),
    mtime,
  );
  return teamRoot;
}

function scan(f: Fixture) {
  return scanInterruptedTeams({ globalRoot: f.globalRoot, bootTime: BOOT_TIME, hostBoot: NOW_HOST });
}

describe('scanInterruptedTeams', () => {
  it('lists only the active teams that an earlier boot of this machine interrupted', () => {
    const f = fixture();
    writeTeam(f, 'api', { workers: [{ name: 'worker-1' }] }, BOOT_TIME - 60);
    writeTeam(f, 'web', { host_boot: NOW_HOST }, BOOT_TIME - 60);
    writeTeam(f, 'old', { lifecycle_state: 'stopped' }, BOOT_TIME - 60);

    const result = scan(f);

    expect(result.unreadable).toEqual([]);
    expect(result.teams.map((team) => team.name)).toEqual(['api']);
    expect(result.teams[0]).toMatchObject({ projectRoot: f.project, omcRoot: f.omcRoot, cwd: f.project, tooOld: false });
  });

  it('takes the leader cwd of the team when it has one', () => {
    const f = fixture();
    writeTeam(f, 'api', { leader_cwd: join(f.project, 'leader') }, BOOT_TIME - 60);

    expect(scan(f).teams[0]?.cwd).toBe(join(f.project, 'leader'));
  });

  it('marks a team whose newest file is more than a day older than the boot as too old', () => {
    const f = fixture();
    writeTeam(f, 'api', {}, BOOT_TIME - 2 * DAY);
    writeTeam(f, 'web', {}, BOOT_TIME - DAY + 60);

    const { teams } = scan(f);

    expect(teams.find((team) => team.name === 'api')).toMatchObject({ tooOld: true, lastActivityMs: (BOOT_TIME - 2 * DAY) * 1000 });
    expect(teams.find((team) => team.name === 'web')).toMatchObject({ tooOld: false, lastActivityMs: (BOOT_TIME - DAY + 60) * 1000 });
  });

  it.each(['config', 'leader transcript', 'worker transcript', 'status', 'heartbeat'])(
    'counts the %s as activity when it is the newest file of the team',
    (newest) => {
      const f = fixture();
      const when = (source: string) => (source === newest ? BOOT_TIME - 40 : BOOT_TIME - 2 * DAY);
      const teamRoot = writeTeam(f, 'api', { leader_session_id: 'leader-session-1', workers: [{ name: 'worker-1' }] }, when('config'));
      const leaderTranscript = join(f.project, 'leader.jsonl');
      const workerTranscript = join(f.project, 'worker.jsonl');
      writeAt(leaderTranscript, '{}\n', when('leader transcript'));
      writeAt(workerTranscript, '{}\n', when('worker transcript'));
      writeAt(
        join(f.omcRoot, 'state', 'sessions', 'leader-session-1', 'recover.json'),
        JSON.stringify({ transcript_path: leaderTranscript }),
        BOOT_TIME - 2 * DAY,
      );
      writeAt(
        join(teamRoot, 'workers', 'worker-1', 'provider-session.json'),
        JSON.stringify({
          schema_version: 1,
          provider: 'claude',
          session_id: 'worker-session-1',
          transcript_path: workerTranscript,
        }),
        BOOT_TIME - 2 * DAY,
      );
      writeAt(join(teamRoot, 'workers', 'worker-1', 'status.json'), '{}', when('status'));
      writeAt(join(teamRoot, 'workers', 'worker-1', 'heartbeat.json'), '{}', when('heartbeat'));

      const [team] = scan(f).teams;

      expect(team).toMatchObject({ name: 'api', tooOld: false, lastActivityMs: (BOOT_TIME - 40) * 1000 });
    },
  );

  it('notes a broken config.json and still lists the other teams', () => {
    const f = fixture();
    const broken = join(f.omcRoot, 'state', 'team', 'api', 'config.json');
    writeAt(broken, '{ not json', BOOT_TIME - 60);
    writeTeam(f, 'web', {}, BOOT_TIME - 60);

    const result = scan(f);

    expect(result.teams.map((team) => team.name)).toEqual(['web']);
    expect(result.unreadable).toHaveLength(1);
    expect(result.unreadable[0]).toContain(broken);
  });

  it('counts a broken provider-session.json of a helper as no sign of activity, without noting it or hiding the team', () => {
    const f = fixture();
    const teamRoot = writeTeam(f, 'api', { workers: [{ name: 'worker-1' }] }, BOOT_TIME - 60);
    writeAt(join(teamRoot, 'workers', 'worker-1', 'provider-session.json'), '{ not json', BOOT_TIME - 60);

    const result = scan(f);

    expect(result.unreadable).toEqual([]);
    expect(result.teams.map((team) => team.name)).toEqual(['api']);
    expect(result.teams[0]).toMatchObject({ tooOld: false, lastActivityMs: (BOOT_TIME - 60) * 1000 });
  });
});

/** A pane that shows `screen(enters)` on every read: an Error is thrown instead of a screen. The clock moves 500 ms per sleep. */
function fakePane(screen: (enters: number) => string | Error): { io: LeaderPaneIo; keys: string[] } {
  let clock = 0;
  const keys: string[] = [];
  const io: LeaderPaneIo = {
    capture: () => {
      const shown = screen(keys.length);
      if (shown instanceof Error) throw shown;
      return shown;
    },
    enter: () => {
      keys.push('Enter');
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  return { io, keys };
}

const RESUME_OFFER = 'Resume this conversation?\n❯ 1. Resume\n  2. Start a new conversation\n';
const OTHER_OFFER = 'Resume this conversation?\n  1. Resume\n❯ 2. Start a new conversation\n';
const READY = 'done\n❯ ';
const BUSY = '⏺ Working\n✶ Thinking… (esc to interrupt)\n';
const STARTING = 'starting up\n';

describe('settleLeaderResume', () => {
  it('sends one Enter to a focused Resume and is ready once the conversation is up', async () => {
    const { io, keys } = fakePane((enters) => (enters === 0 ? RESUME_OFFER : READY));

    await expect(settleLeaderResume('%7', io)).resolves.toBe('ready');
    expect(keys).toEqual(['Enter']);
  });

  it('is waiting, with no key, when another option is focused', async () => {
    const { io, keys } = fakePane(() => OTHER_OFFER);

    await expect(settleLeaderResume('%7', io)).resolves.toBe('waiting');
    expect(keys).toEqual([]);
  });

  it('is waiting when the Resume offer is still drawn 5 s after its Enter, with no second key', async () => {
    const { io, keys } = fakePane(() => RESUME_OFFER);

    await expect(settleLeaderResume('%7', io)).resolves.toBe('waiting');
    expect(keys).toEqual(['Enter']);
  });

  it('is ready at once for a pane that shows a busy conversation, with no key', async () => {
    const { io, keys } = fakePane(() => BUSY);

    await expect(settleLeaderResume('%7', io)).resolves.toBe('ready');
    expect(keys).toEqual([]);
  });

  it('is gone when tmux cannot find the pane, before or after the Enter', async () => {
    const before = fakePane(() => new Error("can't find pane %7"));
    await expect(settleLeaderResume('%7', before.io)).resolves.toBe('gone');
    expect(before.keys).toEqual([]);

    const after = fakePane((enters) => (enters === 0 ? RESUME_OFFER : new Error("can't find pane %7")));
    await expect(settleLeaderResume('%7', after.io)).resolves.toBe('gone');
    expect(after.keys).toEqual(['Enter']);
  });

  it('is unknown when the pane cannot be read for another reason', async () => {
    const { io, keys } = fakePane(() => new Error('server exited unexpectedly'));

    await expect(settleLeaderResume('%7', io)).resolves.toBe('unknown');
    expect(keys).toEqual([]);
  });

  it('is unknown after 60 s of a pane that never settles, with no key', async () => {
    const { io, keys } = fakePane(() => STARTING);

    await expect(settleLeaderResume('%7', io)).resolves.toBe('unknown');
    expect(keys).toEqual([]);
  });
});
