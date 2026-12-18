import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recoverAutoCommand, recoverListCommand, recoverResumeCommand } from '../commands/recover.js';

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

// Fake tmux and claude: each call appends its argv, tab-separated, as one line of the log.
const FAKE = [
  '#!/bin/sh',
  '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\n"; } >> "$OMC_FAKE_LOG"',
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

function sessionRow(f: Fixture, sid: string, record: Record<string, unknown> = {}, opts: { transcript?: boolean; end?: boolean } = {}): void {
  const runs = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
  const start = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: sid, event: 'start', bootTime: 1000 };
  const end = { ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: sid, event: 'end', outcome: 'completed' };
  const rows = [start, ...(opts.end ? [end] : [])].map((row) => JSON.stringify(row)).join('\n');
  writeFileSync(runs, `${existsSync(runs) ? readFileSync(runs, 'utf-8') : ''}${rows}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const transcript = join(f.project, `${sid}.jsonl`);
  if (opts.transcript !== false) writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    transcript_path: transcript,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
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

const BOOT = 5000;

describe('omc recover (E11-02b, E11-02c)', () => {
  it('list --json prints the interrupted sessions', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const io = captured();
    const code = await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, json: true }, io.out);
    expect(code).toBe(0);
    expect(JSON.parse(io.lines.join('\n'))).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_turn', reason: 'boot-changed' }]);
  });

  it('resume starts a detached tmux session in the saved cwd with --resume and the prompt', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const io = captured();
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, prompt: 'check the mode' }, io.out);
    expect(code).toBe(0);
    const [argv] = calls(f);
    expect(argv).toBeDefined();
    expect(argv).toContain('-d');
    expect(argv[argv.indexOf('-c') + 1]).toBe(f.project);
    const command = argv[argv.length - 1];
    expect(command).toContain("'--resume' 'abc'");
    expect(command).toContain("'check the mode'");
  });

  it('a bypass-mode session gets no skip flag without --allow-bypass and says so', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { permission_mode: 'bypassPermissions' });
    useFake(f);
    const io = captured();
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT }, io.out);
    expect(io.lines.join('\n')).toContain('permission mode not restored');
    expect(calls(f)[0][calls(f)[0].length - 1]).not.toContain('--dangerously-skip-permissions');
  });

  it('--allow-bypass passes the skip flag for a bypass-mode session', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { permission_mode: 'bypassPermissions' });
    useFake(f);
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, allowBypass: true }, captured().out);
    expect(code).toBe(0);
    expect(calls(f)[0][calls(f)[0].length - 1]).toContain('--dangerously-skip-permissions');
  });

  it('a saved plugin root outside the host plugin folder is passed as --plugin-dir', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { pluginRoot: '/tmp/dev-omc' });
    useFake(f);
    await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT }, captured().out);
    expect(calls(f)[0][calls(f)[0].length - 1]).toContain("'--plugin-dir' '/tmp/dev-omc'");
  });

  it('the fourth resume of one session within five minutes exits 3 and records operator_required', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      codes.push(await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT }, captured().out));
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
    const code = await recoverResumeCommand(sids, { globalRoot: f.globalRoot, bootTime: BOOT, max: 10 }, io.out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(10);
    expect(io.lines.filter((line) => line.includes('skipped'))).toHaveLength(2);
  });

  it('a degraded_history session exits 2 without a launch', async () => {
    const f = fixture();
    sessionRow(f, 'abc', {}, { transcript: false });
    useFake(f);
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT }, captured().out);
    expect(code).toBe(2);
    expect(calls(f)).toHaveLength(0);
  });

  it('--dry-run prints the command and launches nothing', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const io = captured();
    const code = await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, dryRun: true }, io.out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(0);
    expect(io.lines.join('\n')).toContain("'--resume' 'abc'");
  });

  it('auto needs OMC_RECOVER=1 and resumes only the boot-changed sessions', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT }, captured().out)).toBe(1);
    expect(calls(f)).toHaveLength(0);

    process.env.OMC_RECOVER = '1';
    const code = await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT }, captured().out);
    expect(code).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });
});
