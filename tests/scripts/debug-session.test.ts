import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(REPO_ROOT, 'skills', 'attach-debugger');
const SCRIPT = join(SKILL_DIR, 'scripts', 'debug-session.sh');
const FIXTURE = 'tests/fixtures/attach-debugger/buggy.py';
const SOCKET = 'omc-dbg';
const WAIT_MS = 15000;

function hasCommand(name: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${name}`]).status === 0;
}

const HAS_LIVE_TOOLS = hasCommand('tmux') && hasCommand('python3');

// Session names started by a test; afterEach stops them even when an assertion failed.
const startedNames: string[] = [];

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OMC_PROVIDER;
  const result = spawnSync(SCRIPT, args, {
    cwd: REPO_ROOT,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: WAIT_MS,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function screen(name: string): string {
  return run(['capture', name]).stdout;
}

function listSessions(): string[] {
  const result = spawnSync('tmux', ['-L', SOCKET, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
  return (result.stdout ?? '').split('\n').filter((line) => line.length > 0);
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the debugger session');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

afterEach(() => {
  for (const name of startedNames.splice(0)) run(['stop', name]);
});

describe('debug-session.sh input validation', () => {
  it('exits 2 on an unknown command, a missing name, or an unsafe name', () => {
    expect(run(['bogus', 't1']).status).toBe(2);
    expect(run(['start']).status).toBe(2);
    expect(run(['start', 'a:b', 'python3 -V']).status).toBe(2);
    expect(run(['start', 'a.b', 'python3 -V']).status).toBe(2);
  });
});

describe('debug-session.sh in a provider session', () => {
  it('refuses with exit 3 and starts no session', () => {
    const result = run(['start', 't2', 'python3 -V'], { OMC_PROVIDER: 'x' });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('provider session: use the script mode (cdp-break.mjs, pdb -c)');
    expect(listSessions().filter((name) => name.startsWith('omc-dbg-t2-'))).toEqual([]);
  });
});

/** A tmux stand-in on PATH: every call is logged, and new-session prints FAKE_ID and exits with FAKE_STATUS. */
function fakeTmux(id: string, status: number): { dir: string; log: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'omc-fake-tmux-'));
  const log = join(dir, 'calls.log');
  writeFileSync(
    join(dir, 'tmux'),
    '#!/bin/sh\necho "$*" >> "$FAKE_LOG"\ncase "$*" in\n  *new-session*) echo "$FAKE_ID"; exit "$FAKE_STATUS" ;;\nesac\nexit 0\n',
    { mode: 0o755 },
  );
  return {
    dir,
    log,
    env: { PATH: `${dir}:${process.env.PATH ?? ''}`, FAKE_LOG: log, FAKE_ID: id, FAKE_STATUS: String(status) },
  };
}

describe('debug-session.sh start when new-session fails', () => {
  it('kills nothing when the name is a duplicate and new-session prints no id', () => {
    const fake = fakeTmux('', 1);
    try {
      expect(run(['start', 't4', 'python3 -V'], fake.env).status).toBe(1);
      expect(readFileSync(fake.log, 'utf8')).toContain('new-session');
      expect(readFileSync(fake.log, 'utf8')).not.toContain('kill-session');
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it('kills the session it created when the chained set-option fails', () => {
    const fake = fakeTmux('$3', 1);
    try {
      expect(run(['start', 't4', 'python3 -V'], fake.env).status).toBe(1);
      expect(readFileSync(fake.log, 'utf8')).toContain('kill-session -t $3');
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_LIVE_TOOLS)('debug-session.sh live pdb session', () => {
  it('drives pdb, reads a value at the breakpoint, and kills the session on stop', async () => {
    const started = run(['start', 't1', `python3 -m pdb ${FIXTURE}`]);
    expect(started.status).toBe(0);
    startedNames.push('t1');
    const session = started.stdout.trim();
    expect(session).toMatch(/^omc-dbg-t1-\d{14}$/);

    await waitFor(() => screen('t1').includes('(Pdb)'));
    expect(run(['send', 't1', 'b 7', 'c', 'p total']).status).toBe(0);
    await waitFor(() => /^12\s*$/m.test(screen('t1')));

    expect(run(['stop', 't1']).status).toBe(0);
    const has = spawnSync('tmux', ['-L', SOCKET, 'has-session', '-t', session]);
    expect(has.status).not.toBe(0);
  });

  it('keeps the screen of a command that exits at once, so its last output can be read', async () => {
    const started = run(['start', 't3', `python3 -c "print('boom-marker'); raise SystemExit(3)"`]);
    expect(started.status).toBe(0);
    startedNames.push('t3');
    const session = started.stdout.trim();

    await waitFor(() => spawnSync('tmux', ['-L', SOCKET, 'list-panes', '-t', session, '-F', '#{pane_dead}'], { encoding: 'utf8' }).stdout.trim() === '1');
    expect(screen('t3')).toContain('boom-marker');
    expect(run(['stop', 't3']).status).toBe(0);
  });
});

describe('attach-debugger SKILL.md live session', () => {
  it('names the script, the cleanup rule before commit, and PYTHONBREAKPOINT=0', () => {
    const text = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(text).toContain('debug-session.sh');
    expect(text).toContain('PYTHONBREAKPOINT=0');
    expect(text).toMatch(/before commit/i);
    expect(text).toContain("rg -n 'breakpoint\\(|pdb\\.set_trace|debugpy\\.' --type py");
  });
});
