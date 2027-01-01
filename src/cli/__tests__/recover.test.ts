import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHostPluginDir, launchResumed, recoverAutoCommand, recoverListCommand, recoverResumeCommand } from '../commands/recover.js';
import { hostnameNow, machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import type { ProcessLookup, RecoverCandidate } from '../../features/session-recovery/scan.js';

const roots: string[] = [];
const savedEnv = { PATH: process.env.PATH, OMC_FAKE_LOG: process.env.OMC_FAKE_LOG, OMC_RECOVER: process.env.OMC_RECOVER };

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
  bin: string;
  log: string;
}

describe('isHostPluginDir', () => {
  it.skipIf(process.platform === 'win32')('matches a plugin root whose link leads out of the plugins folder, by the path as written', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-recover-plugin-link-'));
    try {
      const host = join(base, 'home', '.claude');
      mkdirSync(join(base, 'dev', 'oh-my-claudecode', '4.5.4'), { recursive: true });
      mkdirSync(join(host, 'plugins', 'cache', 'omc'), { recursive: true });
      symlinkSync(join(base, 'dev', 'oh-my-claudecode'), join(host, 'plugins', 'cache', 'omc', 'oh-my-claudecode'), 'dir');
      expect(isHostPluginDir(join(host, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.5.4'), host)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('with no saved config dir the plugins folder is the one under the home folder, not the CLAUDE_CONFIG_DIR of omc', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-recover-plugin-home-'));
    const savedHome = process.env.HOME;
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    try {
      const pluginRoot = join(base, 'home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.5.4');
      mkdirSync(pluginRoot, { recursive: true });
      process.env.HOME = join(base, 'home');
      process.env.CLAUDE_CONFIG_DIR = join(base, 'other-config');
      expect(isHostPluginDir(pluginRoot, null)).toBe(true);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('matches a plugin root in a plugins folder that a config dir links to the host one', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-recover-plugin-dir-'));
    try {
      const host = join(base, 'home', '.claude');
      const pluginRoot = join(host, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.5.4');
      mkdirSync(pluginRoot, { recursive: true });
      const launch = join(host, '.omc-launch');
      mkdirSync(launch, { recursive: true });
      symlinkSync(join(host, 'plugins'), join(launch, 'plugins'), 'dir');
      expect(isHostPluginDir(pluginRoot, launch)).toBe(true);
      expect(isHostPluginDir(join(launch, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.5.4'), launch)).toBe(true);
      expect(isHostPluginDir(join(base, 'elsewhere'), launch)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// Fake tmux and claude: each call appends its argv, tab-separated, as one line of the log.
const FAKE = [
  '#!/bin/sh',
  '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\n"; } >> "$OMC_FAKE_LOG"',
  'exit 0',
  '',
].join('\n');

// Fake tmux that records the OMC_HEADROOM it is started with, for the new-session call only.
const TMUX_ENV_PROBE = [
  '#!/bin/sh',
  'for a in "$@"; do',
  '  if [ "$a" = new-session ]; then printf "%s\\n" "${OMC_HEADROOM-unset}" >> "$OMC_FAKE_LOG.env"; fi',
  'done',
  'exit 0',
  '',
].join('\n');

// Fake tmux that records the environment it is started with, for the new-session call only: a "--" line, then the variables.
const TMUX_ENV_DUMP = [
  '#!/bin/sh',
  'for a in "$@"; do',
  '  if [ "$a" = new-session ]; then { echo "--"; env; } >> "$OMC_FAKE_LOG.env"; fi',
  'done',
  'exit 0',
  '',
].join('\n');

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-cli-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  const bin = join(base, 'bin');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ['tmux', 'claude']) {
    const file = join(bin, name);
    writeFileSync(file, FAKE);
    chmodSync(file, 0o755);
  }
  const log = join(base, 'calls.log');
  writeFileSync(join(globalRoot, 'recover', 'projects.jsonl'), `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
  return { globalRoot, project, omcRoot, bin, log };
}

// The host process of the session: pid 4242 with start 'HOST'. GONE means it has exited; LIVE means it still runs.
const GONE: ProcessLookup = () => null;
const LIVE: ProcessLookup = () => ({ ppid: 1, start: 'HOST', args: 'claude --resume abc' });

/** One session: a start edge (or an end edge too), an active ralph state, a recover record and a transcript. */
function sessionRow(
  f: Fixture,
  sid: string,
  record: Record<string, unknown> = {},
  opts: { transcript?: boolean; end?: boolean } = {},
): void {
  const runs = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
  const start = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: sid, event: 'start' };
  const end = { ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: sid, event: 'end', outcome: 'completed' };
  const rows = [start, ...(opts.end ? [end] : [])].map((row) => JSON.stringify(row)).join('\n');
  writeFileSync(runs, `${existsSync(runs) ? readFileSync(runs, 'utf-8') : ''}${rows}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, current_phase: 'execution' }));
  const transcript = join(f.project, `${sid}.jsonl`);
  if (opts.transcript !== false) writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    transcript_path: transcript,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: 'HOST',
    machineId: machineIdNow(),
    hostname: hostnameNow(),
    ...record,
  }));
}

// tmuxExec prepends its global flags (-u), so the subcommand is searched for in the argv, not read at a fixed position.
function calls(f: Fixture, name = 'tmux', sub = 'new-session'): string[][] {
  if (!existsSync(f.log)) return [];
  return readFileSync(f.log, 'utf-8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'))
    .filter((argv) => argv[0] === name && argv.includes(sub));
}

/**
 * A new launch of the session writes a new host into its record. That changes the interruption, so the reservation of the earlier
 * resume no longer holds it.
 */
function relaunch(f: Fixture, sid: string, hostPid: number): void {
  const path = join(f.omcRoot, 'state', 'sessions', sid, 'recover.json');
  const record = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...record, hostPid, hostStart: `HOST-${hostPid}` }));
}

/** A plain session (no OMC mode): a recover record with the host gone, and the state of its turn. */
function plainSession(f: Fixture, sid: string, turn: 'started' | 'ended'): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const transcript = join(f.project, `${sid}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'go on' } })}\n`);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    transcript_path: transcript,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: 'HOST',
    machineId: machineIdNow(),
    hostname: hostnameNow(),
  }));
  writeFileSync(join(dir, 'turn.json'), JSON.stringify({ state: turn, ts: '2026-12-16T08:00:00Z' }));
}

function captured(): { lines: string[]; out: (line: string) => void } {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line) };
}

beforeEach(() => {
  process.env.OMC_RECOVER = '';
});

afterEach(() => {
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

function useFake(f: Fixture): void {
  process.env.PATH = `${f.bin}:${savedEnv.PATH ?? ''}`;
  process.env.OMC_FAKE_LOG = f.log;
}

/** Sets each variable, deleting one given as undefined. The returned function puts the values back as they were. */
function setEnv(vars: Record<string, string | undefined>): () => void {
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  const put = (values: Record<string, string | undefined>): void => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  put(vars);
  return () => put(before);
}

/** The environment of each new-session call that the fake tmux recorded, one object per call. */
function tmuxEnvBlocks(f: Fixture): Array<Record<string, string>> {
  return readFileSync(`${f.log}.env`, 'utf-8')
    .split('--\n')
    .filter((block) => block !== '')
    .map((block) => {
      const env: Record<string, string> = {};
      for (const line of block.split('\n')) {
        const at = line.indexOf('=');
        if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
      }
      return env;
    });
}

const BOOT = 5000;

// Fake tmux that answers the new-session call with a pane id, as `-P -F '#{pane_id}'` makes it print.
const PANE_FAKE = [
  '#!/bin/sh',
  '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\n"; } >> "$OMC_FAKE_LOG"',
  'for a in "$@"; do if [ "$a" = -P ]; then printf "%s\\n" "%42"; fi; done',
  'exit 0',
  '',
].join('\n');

describe('launchResumed', () => {
  const candidate = (f: Fixture): RecoverCandidate => ({
    sessionId: 'abc',
    interruption: 'test-interruption',
    bootTime: BOOT,
    kind: 'interrupted_turn',
    reason: 'boot-changed',
    projectRoot: f.project,
    omcRoot: f.omcRoot,
    cwd: f.project,
    permissionMode: 'default',
    pluginRoot: null,
    configDir: null,
  });

  it('returns the id of the new pane and passes the extra variables to the resumed session', () => {
    const f = fixture();
    writeFileSync(join(f.bin, 'tmux'), PANE_FAKE);
    useFake(f);
    const paneId = launchResumed(candidate(f), 'check the mode', { OMC_TEST_EXTRA: 'from-leader' }, false);
    expect(paneId).toBe('%42');
    const [argv] = calls(f);
    expect(argv[argv.indexOf('-P') + 1]).toBe('-F');
    expect(argv[argv.indexOf('-F') + 1]).toBe('#{pane_id}');
    const command = argv[argv.length - 1];
    expect(command).toContain('OMC_TEST_EXTRA=from-leader');
    expect(command).toContain("'check the mode'");
  });

  it('the recover marker of the resumed session wins over an extra variable of the same name', () => {
    const f = fixture();
    writeFileSync(join(f.bin, 'tmux'), PANE_FAKE);
    useFake(f);
    launchResumed(candidate(f), 'check the mode', { OMC_RECOVER: '0' }, false);
    const command = calls(f)[0][calls(f)[0].length - 1];
    expect(command).toContain('OMC_RECOVER=1');
    expect(command).not.toContain('OMC_RECOVER=0');
  });

  it('the service markers of this process stay out of the tmux server, and come back after the launch', () => {
    const f = fixture();
    writeFileSync(join(f.bin, 'tmux'), TMUX_ENV_DUMP);
    useFake(f);
    // Set after this module loaded, so settings.json did not load them: the markers must be kept out of tmux anyway.
    const restore = setEnv({ OMC_SERVICE: '1', OMC_SERVICE_NAME: 'recover', OMC_SERVICE_LAUNCHER: '/launch/service.mjs' });
    try {
      launchResumed(candidate(f), 'check the mode', {}, false);
      const [seen] = tmuxEnvBlocks(f);
      expect(seen.OMC_SERVICE).toBeUndefined();
      expect(seen.OMC_SERVICE_NAME).toBeUndefined();
      expect(seen.OMC_SERVICE_LAUNCHER).toBeUndefined();
      expect(process.env.OMC_SERVICE).toBe('1');
      expect(process.env.OMC_SERVICE_NAME).toBe('recover');
      expect(process.env.OMC_SERVICE_LAUNCHER).toBe('/launch/service.mjs');
    } finally {
      restore();
    }
  });
});

describe('omc recover', () => {
  it('lists the killed ralph session and the plain session killed mid-turn, not a plain session whose turn ended', async () => {
    const f = fixture();
    sessionRow(f, 'ralph1');
    plainSession(f, 'mid', 'started');
    plainSession(f, 'done', 'ended');
    const io = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, json: true }, io.out)).toBe(0);
    const listed = (JSON.parse(io.lines.join('\n')) as Array<{ sessionId: string; kind: string }>).map((c) => c.sessionId).sort();
    expect(listed).toEqual(['mid', 'ralph1']);
  });

  it('an unknown session is listed as unknown, and neither resume nor auto takes it', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { hostPid: null, hostStart: null, hostUnreadable: true, bootTime: BOOT });
    useFake(f);
    const list = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, list.out)).toBe(0);
    expect(list.lines).toEqual([`abc  unknown  host-unreadable  ${f.project}`]);
    const resume = captured();
    expect(await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, resume.out)).toBe(2);
    expect(resume.lines).toEqual(['abc: host could not be read; not resumed']);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines).toEqual(['abc: host could not be read; not resumed']);
    expect(calls(f)).toHaveLength(0);
  });

  it('list --json prints the interrupted sessions', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const io = captured();
    const code = await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, json: true }, io.out);
    expect(code).toBe(0);
    expect(JSON.parse(io.lines.join('\n'))).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_turn', reason: 'boot-changed' }]);
  });

  it('a session whose host still runs is not listed and not resumed', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const list = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: LIVE }, list.out)).toBe(0);
    expect(list.lines).toEqual(['no interrupted sessions']);
    const io = captured();
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: LIVE }, io.out);
    expect(code).toBe(2);
    expect(io.lines).toEqual(['abc: not an interrupted session']);
    expect(calls(f)).toHaveLength(0);
  });

  it('a session whose ledger has an end edge is not listed', async () => {
    const f = fixture();
    sessionRow(f, 'abc', {}, { end: true });
    const io = captured();
    await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, io.out);
    expect(io.lines).toEqual(['no interrupted sessions']);
  });

  it('resume starts a detached tmux session named from the id, in the saved cwd, with --resume and the prompt', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const io = captured();
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, prompt: 'check the mode' }, io.out);
    expect(code).toBe(0);
    const [argv] = calls(f);
    expect(argv).toBeDefined();
    expect(argv).toContain('-d');
    expect(argv[argv.indexOf('-s') + 1]).toBe('omc-recover-abc');
    expect(argv[argv.indexOf('-c') + 1]).toBe(f.project);
    const command = argv[argv.length - 1];
    expect(command).toContain("'--resume' 'abc'");
    expect(command).toContain("'check the mode'");
  });

  it('the saved config dir is passed to the resumed session', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { configDir: '/srv/claude-config' });
    useFake(f);
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    const command = calls(f)[0][calls(f)[0].length - 1];
    expect(command).toContain('CLAUDE_CONFIG_DIR');
    expect(command).toContain('/srv/claude-config');
  });

  it('a session with no recorded permission mode says so and resumes in the default mode', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { permission_mode: null });
    useFake(f);
    const io = captured();
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, io.out);
    expect(io.lines.join('\n')).toContain('permission mode not recorded');
    expect(calls(f)[0][calls(f)[0].length - 1]).not.toContain('--dangerously-skip-permissions');
  });

  it('a bypass-mode session gets no skip flag without --allow-bypass and says so', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { permission_mode: 'bypassPermissions' });
    useFake(f);
    const io = captured();
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, io.out);
    expect(io.lines.join('\n')).toContain('permission mode not restored');
    expect(calls(f)[0][calls(f)[0].length - 1]).not.toContain('--dangerously-skip-permissions');
  });

  it('--allow-bypass passes the skip flag for a bypass-mode session', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { permission_mode: 'bypassPermissions' });
    useFake(f);
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, allowBypass: true }, captured().out);
    expect(code).toBe(0);
    expect(calls(f)[0][calls(f)[0].length - 1]).toContain('--dangerously-skip-permissions');
  });

  it('resume sets OMC_RECOVER=1 in the tmux session, so the resumed session records its host again', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    expect(calls(f)[0][calls(f)[0].length - 1]).toContain("'OMC_RECOVER=1'");
  });

  it('a saved plugin root inside the plugin folder of the saved config dir is not passed again', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { configDir: '/srv/claude-config', pluginRoot: '/srv/claude-config/plugins/omc' });
    useFake(f);
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    expect(calls(f)[0][calls(f)[0].length - 1]).not.toContain('--plugin-dir');
  });

  it('a saved plugin root outside the host plugin folder is passed as --plugin-dir', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { pluginRoot: '/tmp/dev-omc' });
    useFake(f);
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    expect(calls(f)[0][calls(f)[0].length - 1]).toContain("'--plugin-dir' '/tmp/dev-omc'");
  });

  it('the fourth resume of one session within five minutes exits 3 and records operator_required', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) relaunch(f, 'abc', 4242 + i);
      codes.push(await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out));
    }
    expect(codes).toEqual([0, 0, 0, 3]);
    expect(calls(f)).toHaveLength(3);
    const rows = readFileSync(join(f.globalRoot, 'recover', 'resumes.jsonl'), 'utf-8');
    expect(rows).toContain('operator_required');
  });

  it('resume takes at most --max sessions and lists the rest as skipped', async () => {
    const f = fixture();
    const sids = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, '0')}`);
    for (const sid of sids) sessionRow(f, sid);
    useFake(f);
    const io = captured();
    const code = await recoverResumeCommand(sids, { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, max: 10 }, io.out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(10);
    expect(io.lines.filter((line) => line.includes('skipped'))).toHaveLength(2);
  });

  it('a degraded_history session exits 2 without a launch', async () => {
    const f = fixture();
    sessionRow(f, 'abc', {}, { transcript: false });
    useFake(f);
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    expect(code).toBe(2);
    expect(calls(f)).toHaveLength(0);
  });

  it('--dry-run prints the command and launches nothing', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const io = captured();
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, dryRun: true }, io.out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(0);
    expect(io.lines.join('\n')).toContain("'--resume' 'abc'");
  });

  it('resume without a saved config dir removes CLAUDE_CONFIG_DIR from the environment of omc', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(f.project, 'other-config');
    try {
      const io = captured();
      const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, dryRun: true }, io.out);
      expect(code).toBe(0);
      expect(io.lines.join('\n')).toContain("'-u' 'CLAUDE_CONFIG_DIR'");
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });

  it('resume does not pass a switch that only the default settings.json sets to the tmux server', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const configDir = join(f.project, 'claude-config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_HEADROOM: '1' } }));
    writeFileSync(join(f.bin, 'tmux'), TMUX_ENV_PROBE);
    useFake(f);
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const savedHeadroom = process.env.OMC_HEADROOM;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.OMC_HEADROOM;
    try {
      // The switches are read when settings-env.ts loads, so both modules are loaded again after the settings file is written.
      vi.resetModules();
      const recover = await import('../commands/recover.js');
      const settings = await import('../settings-env.js');
      expect(settings.loadedFromSettings.get('OMC_HEADROOM')).toBe('1');
      const code = await recover.recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
      expect(code).toBe(0);
      expect(readFileSync(`${f.log}.env`, 'utf-8')).toBe('unset\n');
    } finally {
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      if (savedHeadroom === undefined) delete process.env.OMC_HEADROOM;
      else process.env.OMC_HEADROOM = savedHeadroom;
    }
  });

  it('under a service, the tmux server gets no token, switch or service marker of settings.json, and keeps the shell variables', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const configDir = join(f.project, 'claude-config');
    const stateDir = join(f.project, 'service-state');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({ env: { OMC_HEADROOM: '1', OMC_STATE_DIR: stateDir, OMC_INVENTED_SERVICE_TOKEN: 'token-from-settings' } }),
    );
    writeFileSync(join(f.bin, 'tmux'), TMUX_ENV_DUMP);
    useFake(f);
    // The service launcher has put the settings.json values into the environment of this process.
    const restore = setEnv({
      CLAUDE_CONFIG_DIR: configDir,
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'recover',
      OMC_HEADROOM: '1',
      OMC_STATE_DIR: stateDir,
      OMC_INVENTED_SERVICE_TOKEN: 'token-from-settings',
      OMC_INVENTED_SHELL_VAR: 'from-shell',
    });
    try {
      // The switches are read when settings-env.ts loads, so both modules are loaded again after the environment is set.
      vi.resetModules();
      const recover = await import('../commands/recover.js');
      const settings = await import('../settings-env.js');
      expect(settings.loadedFromSettings.get('OMC_INVENTED_SERVICE_TOKEN')).toBe('token-from-settings');
      expect(await recover.recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out)).toBe(0);
      const [seen] = tmuxEnvBlocks(f);
      expect(seen.OMC_HEADROOM).toBeUndefined();
      expect(seen.OMC_STATE_DIR).toBeUndefined();
      expect(seen.OMC_INVENTED_SERVICE_TOKEN).toBeUndefined();
      expect(seen.OMC_SERVICE).toBeUndefined();
      expect(seen.OMC_SERVICE_NAME).toBeUndefined();
      expect(seen.OMC_INVENTED_SHELL_VAR).toBe('from-shell');
    } finally {
      restore();
    }
  });

  it('under a service, after a resume this process has its settings.json values again, so the next resume keeps them from tmux', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    sessionRow(f, 'def');
    const configDir = join(f.project, 'claude-config');
    const stateDir = join(f.project, 'service-state');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: stateDir } }));
    writeFileSync(join(f.bin, 'tmux'), TMUX_ENV_DUMP);
    useFake(f);
    const restore = setEnv({ CLAUDE_CONFIG_DIR: configDir, OMC_SERVICE: '1', OMC_STATE_DIR: stateDir });
    try {
      vi.resetModules();
      const recover = await import('../commands/recover.js');
      const options = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
      expect(await recover.recoverResumeCommand(['abc'], options, captured().out)).toBe(0);
      expect(process.env.OMC_STATE_DIR).toBe(stateDir);
      expect(await recover.recoverResumeCommand(['def'], options, captured().out)).toBe(0);
      expect(process.env.OMC_STATE_DIR).toBe(stateDir);
      const blocks = tmuxEnvBlocks(f);
      expect(blocks).toHaveLength(2);
      for (const seen of blocks) expect(seen.OMC_STATE_DIR).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('auto needs OMC_RECOVER=1 and resumes only the boot-changed sessions', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out)).toBe(1);
    expect(calls(f)).toHaveLength(0);

    process.env.OMC_RECOVER = '1';
    const code = await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });

  it('auto takes the last activity of a plain session from its turn state: a fresh turn keeps an old transcript inside the 24 h limit', async () => {
    const f = fixture();
    const boot = Math.floor(Date.now() / 1000);
    plainSession(f, 'mid', 'started');
    utimesSync(join(f.project, 'mid.jsonl'), boot - 25 * 3600, boot - 25 * 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const io = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, io.out)).toBe(0);
    expect(io.lines).toEqual([`mid: resumed in tmux session omc-recover-mid (cwd ${f.project})`]);
    expect(calls(f)).toHaveLength(1);
  });

  it('auto leaves a host-exited session in the same boot to a manual resume', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const io = captured();
    const code = await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: 1000, processInfo: GONE }, io.out);
    expect(code).toBe(0);
    expect(io.lines).toEqual([]);
    expect(calls(f)).toHaveLength(0);
  });
});
