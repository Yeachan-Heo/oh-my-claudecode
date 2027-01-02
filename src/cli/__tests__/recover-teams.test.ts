import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverAutoCommand, recoverDismissCommand, recoverListCommand } from '../commands/recover.js';
import { teamCommand } from '../commands/team.js';
import { absPath, TeamPaths } from '../../team/state-paths.js';
import { bootTimeNow, hostnameNow, machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import { hostBootNow } from '../../team/host-boot.js';
import { parkTeamAfterRestart } from '../../team/team-relocate.js';
import { currentProcessStartIdentity } from '../../team/team-owner-epoch.js';
import { beginWakeReport, failWakeReport, type WakeTeamResult, wakeReportPath, wakeTeam } from '../../team/team-wake.js';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';

vi.mock('../../team/team-wake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../team/team-wake.js')>()),
  beginWakeReport: vi.fn(),
  failWakeReport: vi.fn(),
  wakeTeam: vi.fn(),
}));

vi.mock('../../team/team-relocate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../team/team-relocate.js')>()),
  parkTeamAfterRestart: vi.fn(),
}));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60;
/** The boot of this machine: the restart the teams were interrupted by is this boot. */
const BOOT = bootTimeNow();
/** The boot the teams and their leaders were written in: two hours before this one. */
const EARLIER = BOOT - 2 * 60 * 60;
/** A boot id that is not this boot's. */
const EARLIER_BOOT_ID = '00000000-0000-4000-8000-00000000beef';
/** This machine in the boot the teams were written in. A boot id this machine cannot read stays unknown, and the boot times then decide. */
function earlierHost(): Record<string, unknown> {
  const now = hostBootNow();
  return { ...now, boot_id: now.boot_id === null ? null : EARLIER_BOOT_ID, boot_time: EARLIER };
}
const NOW = new Date().toISOString();
/** Alphanumeric, so the tmux session name of its resume is `omc-recover-alphalea`. */
const LEADER = 'alphaleadersession';
const WEB_LEADER = 'betaleadersession';
/** The host process that is gone: a restart ended it. */
const GONE: ProcessLookup = () => null;

// Claude's resume offer with "Resume" focused, the same offer with another option focused, and the conversation up.
const RESUME_OFFER = 'Resume this conversation?\n❯ 1. Resume\n  2. Start a new conversation\n';
const OTHER_OFFER = 'Resume this conversation?\n  1. Resume\n❯ 2. Start a new conversation\n';
const READY = 'done\n❯ ';

/** The socket the fake tmux server reports for every pane, unless OMC_FAKE_SOCKET names another one. */
const FAKE_SOCKET = '/fake/omc-tmux.sock';

// Fake tmux: each call appends its argv, tab-separated, as one NUL-terminated record of the log: an argument may hold newlines. The pane is the file in OMC_PANE_SCREEN; a
// send-keys copies the file in OMC_PANE_AFTER over it, and a capture of a pane that OMC_PANE_GONE marks as gone fails.
const FAKE_TMUX = [
  '#!/bin/sh',
  '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\0"; } >> "$OMC_FAKE_LOG"',
  'for a in "$@"; do',
  '  case "$a" in',
  '    new-session) printf "%s\\n" "%42"; exit 0 ;;',
  '    capture-pane)',
  '      if [ -n "$OMC_PANE_GONE" ]; then echo "can\'t find pane: %42" >&2; exit 1; fi',
  '      cat "$OMC_PANE_SCREEN"; exit 0 ;;',
  '    send-keys) cp "$OMC_PANE_AFTER" "$OMC_PANE_SCREEN"; exit 0 ;;',
  '    display-message) if [ -n "$OMC_FAKE_SOCKET_GONE" ]; then echo "no server running" >&2; exit 1; fi; printf "%s\\n" "$OMC_FAKE_SOCKET"; exit 0 ;;',
  '  esac',
  'done',
  'exit 0',
  '',
].join('\n');

const FAKE_CLAUDE = [
  '#!/bin/sh',
  '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\0"; } >> "$OMC_FAKE_LOG"',
  'exit 0',
  '',
].join('\n');

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
  bin: string;
  log: string;
  screen: string;
  after: string;
}

function fixture(): Fixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-recover-teams-cli-')));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  const bin = join(base, 'bin');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of [['tmux', FAKE_TMUX], ['claude', FAKE_CLAUDE]] as const) {
    const file = join(bin, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  }
  writeFileSync(join(globalRoot, 'recover', 'projects.jsonl'), `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
  return { globalRoot, project, omcRoot, bin, log: join(base, 'calls.log'), screen: join(base, 'pane-screen.txt'), after: join(base, 'pane-after.txt') };
}

const SAVED_ENV = {
  PATH: process.env.PATH,
  OMC_FAKE_LOG: process.env.OMC_FAKE_LOG,
  OMC_RECOVER: process.env.OMC_RECOVER,
  OMC_PANE_SCREEN: process.env.OMC_PANE_SCREEN,
  OMC_PANE_AFTER: process.env.OMC_PANE_AFTER,
  OMC_PANE_GONE: process.env.OMC_PANE_GONE,
  OMC_FAKE_SOCKET: process.env.OMC_FAKE_SOCKET,
  OMC_FAKE_SOCKET_GONE: process.env.OMC_FAKE_SOCKET_GONE,
  TMUX_TMPDIR: process.env.TMUX_TMPDIR,
  CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
  RECOVER_TEST_HELPER_VAR: process.env.RECOVER_TEST_HELPER_VAR,
  RECOVER_TEST_PROCESS_VAR: process.env.RECOVER_TEST_PROCESS_VAR,
};

/** Points PATH at the fake tmux and claude, with the pane showing `screen` until a key press shows `after`. */
function useFake(f: Fixture, screen: string, after: string = screen): void {
  writeFileSync(f.screen, screen);
  writeFileSync(f.after, after);
  process.env.PATH = `${f.bin}:${SAVED_ENV.PATH ?? ''}`;
  process.env.OMC_FAKE_LOG = f.log;
  process.env.OMC_PANE_SCREEN = f.screen;
  process.env.OMC_PANE_AFTER = f.after;
  process.env.OMC_FAKE_SOCKET = FAKE_SOCKET;
  process.env.OMC_RECOVER = '1';
}

afterEach(() => {
  for (const [name, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  // A session that runs these tests is not a team's leader unless a test says so.
  delete process.env.CLAUDE_CODE_SESSION_ID;
  vi.mocked(beginWakeReport).mockResolvedValue(undefined);
  vi.mocked(wakeTeam).mockResolvedValue({ code: 0, reason: null, message: 'Team "api": 3 of 3 workers are back.', report: { schema_version: 1 } } as unknown as WakeTeamResult);
  vi.mocked(parkTeamAfterRestart).mockResolvedValue({ ok: true } as never);
});

/** One argv per tmux call, with the tmux global flags first. */
function tmuxCalls(f: Fixture): string[][] {
  if (!existsSync(f.log)) return [];
  return readFileSync(f.log, 'utf8')
    .split('\0')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'))
    .filter((argv) => argv[0] === 'tmux');
}

function newSessions(f: Fixture): string[][] {
  return tmuxCalls(f).filter((argv) => argv.includes('new-session'));
}

function keyPresses(f: Fixture): string[][] {
  return tmuxCalls(f).filter((argv) => argv.includes('send-keys'));
}

function helper(name: string): Record<string, unknown> {
  return { name, index: 1, role: 'executor', worker_cli: 'claude', assigned_tasks: [] };
}

/** An active team of an earlier boot of this machine, led by `leaderId`, with three Claude helpers. */
function team(f: Fixture, name: string, leaderId: string, config: Record<string, unknown> = {}, mtime = BOOT - 60): void {
  const teamRoot = join(f.omcRoot, 'state', 'team', name);
  mkdirSync(join(teamRoot, 'workers'), { recursive: true });
  const path = join(teamRoot, 'config.json');
  writeFileSync(path, JSON.stringify({
    name,
    instance_id: `${name}-instance`,
    lifecycle_state: 'active',
    leader_session_id: leaderId,
    host_boot: earlierHost(),
    workers: ['worker-1', 'worker-2', 'worker-3'].map(helper),
    ...config,
  }));
  utimesSync(path, mtime, mtime);
}

/** The recover record and the transcript of a leader session, which the restart ended. */
function leader(f: Fixture, sid: string, opts: { bootTime?: number; hostname?: string; turnEnded?: number; permissionMode?: string } = {}): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const transcript = join(f.project, `${sid}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  const turnEnded = opts.turnEnded ?? BOOT - 60;
  utimesSync(transcript, turnEnded, turnEnded);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    transcript_path: transcript,
    bootTime: opts.bootTime ?? EARLIER,
    permission_mode: opts.permissionMode ?? 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: 'HOST',
    machineId: machineIdNow(),
    hostname: opts.hostname ?? hostnameNow(),
  }));
}

/** A session that was running when the restart came: its run ledger has a start, and its mode state is active. */
function runningSession(f: Fixture, sid: string): void {
  appendFileSync(join(f.omcRoot, 'state', 'runs', 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: sid, event: 'start' })}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, current_phase: 'execution' }));
}

/** The record as a SessionStart without OMC_RECOVER=1 leaves it: the host is forgotten, the boot time is kept. */
function forgetHost(f: Fixture, sid: string): void {
  const path = join(f.omcRoot, 'state', 'sessions', sid, 'recover.json');
  const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({
    ...record,
    hostPid: null,
    hostStart: null,
    hostUnreadable: false,
    machineId: null,
    machineIdUnreadable: false,
    hostname: null,
    pidNamespace: null,
  }));
}

function sleepOf(phase: string, reason: string): Record<string, unknown> {
  return { phase, reason, owner: { pid: 4242, process_started_at: 'HOST' }, requested_at: NOW, updated_at: NOW };
}

async function runAuto(f: Fixture, extra: Partial<Parameters<typeof recoverAutoCommand>[0]> = {}): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, ...extra }, (line) => lines.push(line));
  return { code, lines };
}

describe('omc recover auto: interrupted teams', () => {
  it('resumes the leader once, with its own wake report begun first, and wakes the team with the leader pane', async () => {
    const f = fixture();
    leader(f, LEADER);
    runningSession(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    let leaderStartedBeforeReport = true;
    vi.mocked(beginWakeReport).mockImplementationOnce(async () => {
      leaderStartedBeforeReport = newSessions(f).length > 0;
    });

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(leaderStartedBeforeReport).toBe(false);
    expect(newSessions(f)).toHaveLength(1);
    expect(newSessions(f)[0]).toContain('omc-recover-alphalea');
    expect((newSessions(f)[0] ?? []).join(' ')).toContain('omc team wake api --report --wait 100');
    expect(beginWakeReport).toHaveBeenCalledWith('api', f.project, 'restart');
    expect(wakeTeam).toHaveBeenCalledTimes(1);
    expect(wakeTeam).toHaveBeenCalledWith('api', f.project, { host: { paneId: '%42', socketPath: FAKE_SOCKET, leader: 'ready' } });
    expect(failWakeReport).not.toHaveBeenCalled();
    expect(lines).toContain('Team "api": 3 of 3 workers are back.');
    // The leader may be a session candidate too; the team resumed it, so no session line names it.
    expect(lines.filter((line) => line.startsWith(LEADER))).toEqual([]);
  });

  it('starts the resumed leader with a prompt that has no CR or LF, since a Windows tmux command cannot carry one', async () => {
    const f = fixture();
    leader(f, LEADER);
    runningSession(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);

    await runAuto(f);

    expect(newSessions(f)).toHaveLength(1);
    for (const arg of newSessions(f)[0] ?? []) expect(arg).not.toMatch(/[\r\n]/);
    expect((newSessions(f)[0] ?? []).join(' ')).toContain('omc team wake api --report --wait 100');
  });

  it('brings a team back when its leader ended the turn two hours before the restart and a helper worked to the end', async () => {
    const f = fixture();
    leader(f, LEADER, { turnEnded: EARLIER });
    team(f, 'api', LEADER, {}, BOOT - 60);
    useFake(f, READY);

    const { code } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
  });

  it('sends one Enter to a focused Resume offer and wakes the team once the leader is ready', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, RESUME_OFFER, READY);

    const { code } = await runAuto(f);

    expect(code).toBe(0);
    expect(keyPresses(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledWith('api', f.project, { host: expect.objectContaining({ paneId: '%42', leader: 'ready' }) });
  });

  it('sends no key to another focused option, wakes the helpers and names the leader as waiting', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, OTHER_OFFER);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(keyPresses(f)).toHaveLength(0);
    expect(wakeTeam).toHaveBeenCalledWith('api', f.project, {
      host: { paneId: '%42', socketPath: FAKE_SOCKET, leader: 'waiting', attach: `Attach with: tmux -S '${FAKE_SOCKET}' attach -t omc-recover-alphalea` },
    });
    expect(lines).toContain(`team api: the leader may be waiting for an answer; attach with tmux -S '${FAKE_SOCKET}' attach -t omc-recover-alphalea`);
  });

  // The default socket of the user is found under TMUX_TMPDIR, which the test points at its fixture so the host's /tmp does not matter.
  it.skipIf(process.getuid?.() === undefined)('attaches with the plain tmux command when the leader pane is on the default socket', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, OTHER_OFFER);
    const tmpdir = dirname(f.globalRoot);
    process.env.TMUX_TMPDIR = tmpdir;
    process.env.OMC_FAKE_SOCKET = join(tmpdir, `tmux-${process.getuid?.()}`, 'default');

    const { lines } = await runAuto(f);

    expect(wakeTeam).toHaveBeenCalledWith('api', f.project, {
      host: expect.objectContaining({ paneId: '%42', leader: 'waiting', attach: 'Attach with: tmux attach -t omc-recover-alphalea' }),
    });
    expect(lines).toContain('team api: the leader may be waiting for an answer; attach with tmux attach -t omc-recover-alphalea');
  });

  it('does not report the leader as not resumed when the socket of its pane cannot be read, and uses the default socket', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    process.env.OMC_FAKE_SOCKET_GONE = '1';

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(failWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).toHaveBeenCalledWith('api', f.project, { host: { paneId: '%42', leader: 'ready' } });
    expect(lines.some((line) => line.startsWith('team api: the socket of the leader pane could not be read'))).toBe(true);
    expect(lines.some((line) => line.includes('not resumed') || line.includes('could not be resumed'))).toBe(false);
    expect(lines).toContain('Team "api": 3 of 3 workers are back.');
  });

  it('ends the wake report with leader_not_resumed and wakes nothing when the leader pane is gone', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    process.env.OMC_PANE_GONE = '1';

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(failWakeReport).toHaveBeenCalledWith('api', f.project, 'leader_not_resumed');
    expect(wakeTeam).not.toHaveBeenCalled();
    const offers = JSON.parse(readFileSync(join(f.globalRoot, 'recover', 'offers.json'), 'utf8')) as { offers: Array<{ session_id: string; state: string }> };
    expect(offers.offers.find((offer) => offer.session_id === LEADER)?.state).toBe('failed');
    expect(lines).toContain('team api: leader session not resumed; open claude in the project and run omc team takeover api');
  });

  it('wakes nothing and names the takeover when the leader was resumed three times in five minutes', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    const now = new Date().toISOString();
    writeFileSync(join(f.globalRoot, 'recover', 'resumes.jsonl'), [1, 2, 3].map(() => JSON.stringify({ ts: now, sessionId: LEADER, event: 'resume' })).join('\n') + '\n');

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(failWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: leader session not resumed; open claude in the project and run omc team takeover api');
  });

  it('ends no wake report it did not begin, when the report cannot be begun', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    vi.mocked(beginWakeReport).mockRejectedValueOnce(new Error('team_not_active'));

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(failWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: leader session not resumed; open claude in the project and run omc team takeover api');
  });

  it('does not resume the team when its leader has no restart record', async () => {
    const f = fixture();
    team(f, 'api', LEADER);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: leader session not resumed; open claude in the project and run omc team takeover api');
  });

  it('takes a leader whose host was renamed when the record has the team boot time', async () => {
    const f = fixture();
    leader(f, LEADER, { hostname: 'renamed-host', bootTime: EARLIER });
    team(f, 'api', LEADER);
    useFake(f, READY);

    await runAuto(f);

    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
  });

  it('does not take a leader whose host was forgotten, though its boot time matches the team boot time', async () => {
    const f = fixture();
    leader(f, LEADER);
    forgetHost(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain(`${LEADER}: no restart record on this machine; not resumed`);
  });

  it('does not take a leader whose host was renamed and whose boot time differs from the team boot time', async () => {
    const f = fixture();
    leader(f, LEADER, { hostname: 'renamed-host', bootTime: EARLIER + 60 * 60 });
    team(f, 'api', LEADER);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: leader session not resumed; open claude in the project and run omc team takeover api');
  });

  it('leaves an asleep team alone: no resume, no park, no wake', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER, { sleep: sleepOf('asleep', 'user') });
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(parkTeamAfterRestart).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: asleep; wake it with omc team wake api');
  });

  it('resumes the leader of an asleep team as a session when the restart interrupted it', async () => {
    const f = fixture();
    leader(f, LEADER);
    runningSession(f, LEADER);
    team(f, 'api', LEADER, { sleep: sleepOf('asleep', 'user') });
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(newSessions(f)[0]).toContain('omc-recover-alphalea');
    expect(lines).toContain('team api: asleep; wake it with omc team wake api');
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
  });

  it('parks a partly asleep team as asleep and wakes nothing', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER, { sleep: sleepOf('partial', 'leader_gone') });
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(parkTeamAfterRestart).toHaveBeenCalledWith('api', f.project, 'api-instance', 'asleep');
    expect(newSessions(f)).toHaveLength(0);
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: asleep; wake it with omc team wake api');
  });

  it('wakes a team that was waking when the restart came', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER, { sleep: sleepOf('waking', 'restart') });
    useFake(f, READY);

    const { code } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
  });

  it('leaves a team too old for the day before the restart alone', async () => {
    const f = fixture();
    leader(f, LEADER, { turnEnded: BOOT - 2 * DAY });
    team(f, 'api', LEADER, {}, BOOT - 2 * DAY);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(0);
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain('team api: too old; not resumed');
  });

  it('does not resume the leader of a team too old for the day before the restart as a session, though its turn is open', async () => {
    const f = fixture();
    leader(f, LEADER, { turnEnded: BOOT - 2 * DAY });
    team(f, 'api', LEADER, {}, BOOT - 2 * DAY);
    const turn = join(f.omcRoot, 'state', 'sessions', LEADER, 'turn.json');
    writeFileSync(turn, JSON.stringify({ state: 'started', ts: new Date((BOOT - 2 * DAY) * 1000).toISOString() }));
    utimesSync(turn, BOOT - 2 * DAY, BOOT - 2 * DAY);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(lines).toContain('team api: too old; not resumed');
    expect(newSessions(f)).toHaveLength(0);
    expect(wakeTeam).not.toHaveBeenCalled();
  });

  it('keeps the next team going when one team fails', async () => {
    const f = fixture();
    leader(f, LEADER);
    leader(f, WEB_LEADER);
    team(f, 'api', LEADER, { sleep: sleepOf('partial', 'leader_gone') });
    team(f, 'web', WEB_LEADER);
    useFake(f, READY);
    vi.mocked(parkTeamAfterRestart).mockRejectedValueOnce(new Error('disk full'));

    const { code, lines } = await runAuto(f);

    expect(code).toBe(1);
    expect(lines).toContain('team api: disk full');
    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
    expect(wakeTeam).toHaveBeenCalledWith('web', f.project, expect.anything());
  });

  it('ends the wake report with the refusal reason when wakeTeam refuses', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    vi.mocked(wakeTeam).mockResolvedValueOnce({ code: 2, reason: 'preflight_failed', message: 'A helper cannot be launched.', report: null });

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(failWakeReport).toHaveBeenCalledWith('api', f.project, 'preflight_failed');
    expect(lines).toContain('A helper cannot be launched.');
  });

  it('ends the wake report with the error and exits 2 when wakeTeam throws', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    vi.mocked(wakeTeam).mockRejectedValueOnce(new Error('boom'));

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(failWakeReport).toHaveBeenCalledWith('api', f.project, 'boom');
    expect(lines).toContain('team api: could not be woken: boom');
  });

  it('tells the operator to wake the team in a leader that already runs since the restart', async () => {
    const f = fixture();
    leader(f, LEADER, { bootTime: BOOT });
    team(f, 'api', LEADER);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
    expect(lines).toContain(`${LEADER}: already running since this restart; run omc team wake api in it`);
  });

  it('names the permission mode that is not restored when the leader was bypassing permissions', async () => {
    const f = fixture();
    leader(f, LEADER, { permissionMode: 'bypassPermissions' });
    team(f, 'api', LEADER);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(lines).toContain(`${LEADER}: permission mode not restored (bypassPermissions); pass --allow-bypass to pass the skip flag`);
  });

  it('does not resume a team that changed after the scan, and leaves its leader out of the sessions too', async () => {
    const f = fixture();
    leader(f, LEADER);
    leader(f, WEB_LEADER);
    runningSession(f, WEB_LEADER);
    team(f, 'api', LEADER);
    team(f, 'web', WEB_LEADER);
    useFake(f, READY);
    let changed = '';
    vi.mocked(wakeTeam).mockImplementationOnce(async (name) => {
      changed = name === 'api' ? 'web' : 'api';
      team(f, changed, changed === 'api' ? LEADER : WEB_LEADER, { sleep: sleepOf('asleep', 'user') });
      return { code: 0, reason: null, message: `Team "${name}": 3 of 3 workers are back.`, report: { schema_version: 1 } } as unknown as WakeTeamResult;
    });

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(changed).not.toBe('');
    expect(wakeTeam).toHaveBeenCalledTimes(1);
    expect(newSessions(f)).toHaveLength(1);
    expect(lines).toContain(`team ${changed}: changed since the scan; not resumed`);
  });

  it('refuses a team whose leader is another Claude session, and starts nothing, not even the leader as a session', async () => {
    const f = fixture();
    leader(f, LEADER);
    runningSession(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    process.env.CLAUDE_CODE_SESSION_ID = WEB_LEADER;

    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(lines).toContain('team api: this Claude session is not its leader; run omc recover auto from a plain terminal. Nothing resumed.');
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
  });

  it('resumes the leader when the Claude session that runs auto is the leader itself', async () => {
    const f = fixture();
    leader(f, LEADER);
    runningSession(f, LEADER);
    team(f, 'api', LEADER);
    useFake(f, READY);
    process.env.CLAUDE_CODE_SESSION_ID = LEADER;

    const { code } = await runAuto(f);

    expect(code).toBe(0);
    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
  });

  it('brings a team back on a fresh heartbeat of a helper, though its files and its leader turn are older than the day limit', async () => {
    const f = fixture();
    leader(f, LEADER, { turnEnded: BOOT - 2 * DAY });
    team(f, 'api', LEADER, {}, BOOT - 2 * DAY);
    const heartbeat = join(f.omcRoot, 'state', 'team', 'api', 'workers', 'worker-1', 'heartbeat.json');
    mkdirSync(dirname(heartbeat), { recursive: true });
    writeFileSync(heartbeat, JSON.stringify({ ts: NOW }));
    utimesSync(heartbeat, BOOT - 60, BOOT - 60);
    useFake(f, READY);

    const { code, lines } = await runAuto(f);

    expect(code).toBe(0);
    expect(lines).not.toContain('team api: too old; not resumed');
    expect(newSessions(f)).toHaveLength(1);
    expect(wakeTeam).toHaveBeenCalledTimes(1);
  });

  it('gives the resumed leader the launch variables of the first Claude helper, but not a variable this process already sets', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER, {
      workers: [
        { ...helper('worker-1'), launch_env: { RECOVER_TEST_HELPER_VAR: 'from-first-helper', RECOVER_TEST_PROCESS_VAR: 'from-first-helper' } },
        { ...helper('worker-2'), launch_env: { RECOVER_TEST_HELPER_VAR: 'from-second-helper' } },
        helper('worker-3'),
      ],
    });
    useFake(f, READY);
    process.env.RECOVER_TEST_PROCESS_VAR = 'set-in-process';

    await runAuto(f);

    const command = (newSessions(f)[0] ?? []).join(' ');
    expect(command).toContain('RECOVER_TEST_HELPER_VAR=from-first-helper');
    expect(command).not.toContain('from-second-helper');
    expect(command).not.toContain('RECOVER_TEST_PROCESS_VAR=from-first-helper');
  });
});

describe('omc recover list: interrupted teams', () => {
  it('prints a row for each interrupted team', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    const lines: string[] = [];

    const code = await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, (line) => lines.push(line));

    expect(code).toBe(0);
    expect(lines).toContain(`team api  interrupted  3 workers  ${f.project}`);
  });

  it('keeps the JSON of the sessions unless --teams asks for the teams', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    const sessions: string[] = [];
    const teams: string[] = [];

    await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, json: true }, (line) => sessions.push(line));
    await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, json: true, teams: true }, (line) => teams.push(line));

    const listedSessions = JSON.parse(sessions[0] ?? '[]') as Array<{ sessionId: string }>;
    expect(listedSessions.map((session) => session.sessionId)).not.toContain(LEADER);
    expect(JSON.parse(teams[0] ?? '[]')).toEqual([expect.objectContaining({ name: 'api', workers: 3, tooOld: false })]);
  });
});

describe('omc recover dismiss: interrupted teams', () => {
  it('dismisses the leader of an interrupted team: auto does not resume the team, list leaves it out, and its files stay', async () => {
    const f = fixture();
    leader(f, LEADER);
    team(f, 'api', LEADER);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const dismissed: string[] = [];

    expect(await recoverDismissCommand([LEADER], settings, (line) => dismissed.push(line))).toBe(0);
    expect(dismissed).toEqual([`${LEADER}: dismissed`]);
    expect(existsSync(join(f.omcRoot, 'state', 'team', 'api', 'config.json'))).toBe(true);

    const listed: string[] = [];
    expect(await recoverListCommand({ ...settings, teams: true }, (line) => listed.push(line))).toBe(0);
    expect(listed).toEqual(['no interrupted sessions']);

    useFake(f, READY);
    const { code, lines } = await runAuto(f);

    expect(code).toBe(2);
    expect(lines).toContain(`${LEADER}: dismissed or failed earlier; not resumed`);
    expect(newSessions(f)).toHaveLength(0);
    expect(beginWakeReport).not.toHaveBeenCalled();
    expect(wakeTeam).not.toHaveBeenCalled();
  });
});

describe('omc team wake --report while a wake runs', () => {
  it('does not take the report of an earlier wake as the one a live wake writes', async () => {
    const f = fixture();
    // A config the team reader accepts in full: the helper fixture of the other tests is not one of those.
    const configFile = absPath(f.project, TeamPaths.config('api'));
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, JSON.stringify({
      name: 'api',
      instance_id: '44444444-4444-4444-8444-444444444444',
      lifecycle_state: 'active',
      task: 'wake test',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [helper('worker-1')],
      created_at: NOW,
      tmux_session: 'api:0',
      leader_session_id: LEADER,
      next_task_id: 1,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      state_revision: 1,
      sleep: { phase: 'waking', reason: 'restart', owner: { pid: process.pid, process_started_at: currentProcessStartIdentity() }, requested_at: NOW, updated_at: NOW },
    }));
    const earlier = new Date(Date.now() - 60_000).toISOString();
    const path = wakeReportPath(f.project, 'api');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      schema_version: 1,
      team: 'api',
      reason: 'restart',
      started_at: new Date(Date.now() - 120_000).toISOString(),
      finished_at: earlier,
      error: null,
      leader: 'ready',
      attach: null,
      owner: { pid: 999_999, process_started_at: 'linux:1' },
      workers: [],
    }));
    const logs: string[] = [];
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(f.project);
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await teamCommand(['wake', 'api', '--report', '--wait', '1']);

      expect(logs.at(-1)).toBe('Still waking. Run: omc team wake api --report --wait 100');
      expect(process.exitCode).toBe(4);
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      process.exitCode = previousExitCode;
    }
  });
});
