import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const loadLib = () => import(pathToFileURL(join(REPO, 'scripts', 'lib', 'session-recover.mjs')).href);
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Sandbox {
  home: string;
  project: string;
  sessionDir: string;
  pendingAsk: string;
}

function sandbox(): Sandbox {
  const home = mkdtempSync(join(tmpdir(), 'omc-recover-home-'));
  const project = mkdtempSync(join(tmpdir(), 'omc-recover-project-'));
  roots.push(home, project);
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  const sessionDir = join(project, '.omc', 'state', 'sessions', 's1');
  return { home, project, sessionDir, pendingAsk: join(sessionDir, 'pending-ask.json') };
}

function runScript(
  script: string,
  payload: Record<string, unknown>,
  home: string,
  extraEnv: Record<string, string> = {},
): string {
  return execFileSync(process.execPath, [join(REPO, 'scripts', script)], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMC_RECOVER: '1',
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      ...extraEnv,
    },
    timeout: 20000,
  });
}

function additionalContext(stdout: string): string {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

function writeTurn(path: string, body: string | Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf-8');
}

const QUESTION = {
  session_id: 's1',
  hook_event_name: 'PreToolUse',
  tool_name: 'AskUserQuestion',
  tool_use_id: 't1',
  tool_input: {
    questions: [{
      question: 'Which db? key sk-abcdefghijklmnopqrstuvwx',
      options: [{ label: 'pg' }, { label: 'sqlite' }],
    }],
  },
};

describe('session recovery records', () => {
  it('UserPromptSubmit and Stop write the turn state with OMC_RECOVER=1, and nothing without it', () => {
    const { home, project } = sandbox();
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup' }, home);
    const turn = join(project, '.omc', 'state', 'sessions', 's1', 'turn.json');
    runScript('keyword-detector.mjs', { session_id: 's1', cwd: project, prompt: 'just a question' }, home);
    expect(JSON.parse(readFileSync(turn, 'utf-8')).state).toBe('started');
    runScript('persistent-mode.mjs', { session_id: 's1', cwd: project }, home);
    expect(JSON.parse(readFileSync(turn, 'utf-8')).state).toBe('ended');

    const quiet = sandbox();
    runScript('keyword-detector.mjs', { session_id: 's1', cwd: quiet.project, prompt: 'just a question' }, quiet.home, { OMC_RECOVER: '' });
    runScript('persistent-mode.mjs', { session_id: 's1', cwd: quiet.project }, quiet.home, { OMC_RECOVER: '' });
    expect(existsSync(join(quiet.project, '.omc', 'state', 'sessions', 's1', 'turn.json'))).toBe(false);
  });

  it('a session the user ended closes its turn, and a session ended any other way keeps it open', () => {
    const { home, project } = sandbox();
    runScript('session-start.mjs', { session_id: 'u1', cwd: project, source: 'startup' }, home);
    runScript('keyword-detector.mjs', { session_id: 'u1', cwd: project, prompt: 'hi' }, home);
    runScript('session-end.mjs', { session_id: 'u1', cwd: project, reason: 'prompt_input_exit' }, home);
    expect(JSON.parse(readFileSync(join(project, '.omc', 'state', 'sessions', 'u1', 'turn.json'), 'utf-8')).state).toBe('ended');
    runScript('session-start.mjs', { session_id: 'u2', cwd: project, source: 'startup' }, home);
    runScript('keyword-detector.mjs', { session_id: 'u2', cwd: project, prompt: 'hi' }, home);
    runScript('session-end.mjs', { session_id: 'u2', cwd: project, reason: 'other' }, home);
    expect(JSON.parse(readFileSync(join(project, '.omc', 'state', 'sessions', 'u2', 'turn.json'), 'utf-8')).state).toBe('started');
  });

  it('a late session end does not close a turn that started after it began', () => {
    const { home, project } = sandbox();
    runScript('session-start.mjs', { session_id: 'l1', cwd: project, source: 'startup' }, home);
    const turn = join(project, '.omc', 'state', 'sessions', 'l1', 'turn.json');
    writeTurn(turn, { state: 'started', ts: new Date(Date.now() + 60_000).toISOString() });
    runScript('session-end.mjs', { session_id: 'l1', cwd: project, reason: 'resume' }, home);
    expect(JSON.parse(readFileSync(turn, 'utf-8')).state).toBe('started');
  });

  it('a session end that began after the started turn closes it', () => {
    const { home, project } = sandbox();
    runScript('session-start.mjs', { session_id: 'l2', cwd: project, source: 'startup' }, home);
    const turn = join(project, '.omc', 'state', 'sessions', 'l2', 'turn.json');
    writeTurn(turn, { state: 'started', ts: '2000-01-01T00:00:00.000Z' });
    runScript('session-end.mjs', { session_id: 'l2', cwd: project, reason: 'resume' }, home);
    expect(JSON.parse(readFileSync(turn, 'utf-8')).state).toBe('ended');
  });

  it('a session end closes the turn when its record is missing, corrupt, or has no start time', () => {
    const { home, project } = sandbox();
    runScript('session-end.mjs', { session_id: 'm1', cwd: project, reason: 'resume' }, home);
    expect(JSON.parse(readFileSync(join(project, '.omc', 'state', 'sessions', 'm1', 'turn.json'), 'utf-8')).state).toBe('ended');

    for (const [sid, body] of [['m2', '{ not json'], ['m3', JSON.stringify({ state: 'started' })]] as const) {
      const turn = join(project, '.omc', 'state', 'sessions', sid, 'turn.json');
      writeTurn(turn, body);
      runScript('session-end.mjs', { session_id: sid, cwd: project, reason: 'resume' }, home);
      expect(JSON.parse(readFileSync(turn, 'utf-8')).state).toBe('ended');
    }
  });

  it('recordTurnEnd without an end time always writes ended', async () => {
    vi.stubEnv('OMC_RECOVER', '1');
    try {
      const lib = await loadLib();
      const { project } = sandbox();
      const omcRoot = join(project, '.omc');
      writeTurn(join(omcRoot, 'state', 'sessions', 's1', 'turn.json'), { state: 'started', ts: new Date(Date.now() + 60_000).toISOString() });
      lib.recordTurnEnd(omcRoot, 's1');
      expect(lib.readTurnState(omcRoot, 's1')).toBe('ended');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts no turn while the Stop hook is switched off', () => {
    const { home, project } = sandbox();
    runScript('session-start.mjs', { session_id: 'o1', cwd: project, source: 'startup' }, home);
    runScript('keyword-detector.mjs', { session_id: 'o1', cwd: project, prompt: 'hi' }, home, { OMC_SKIP_HOOKS: 'persistent-mode' });
    expect(existsSync(join(project, '.omc', 'state', 'sessions', 'o1', 'turn.json'))).toBe(false);
  });

  it('a session started outside a workspace gets its recover record under the home root', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-recover-home-nowork-'));
    const outside = mkdtempSync(join(tmpdir(), 'omc-recover-outside-'));
    roots.push(home, outside);
    runScript('session-start.mjs', { session_id: 's2', cwd: outside, source: 'startup' }, home);
    const record = JSON.parse(readFileSync(join(home, '.omc', 'state', 'sessions', 's2', 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ cwd: outside });
  });

  it('writes one project index row and the session record, and nothing without OMC_RECOVER', () => {
    const { home, project, sessionDir } = sandbox();
    const payload = {
      session_id: 's1',
      cwd: project,
      source: 'startup',
      permission_mode: 'bypassPermissions',
      model: 'claude-opus',
      transcript_path: join(project, 't.jsonl'),
    };
    runScript('session-start.mjs', payload, home);
    runScript('session-start.mjs', payload, home);

    const index = join(home, '.omc', 'recover', 'projects.jsonl');
    const rows = readFileSync(index, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ projectRoot: project });

    const record = JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({
      cwd: project,
      transcript_path: join(project, 't.jsonl'),
      permission_mode: 'bypassPermissions',
      model: 'claude-opus',
    });
    expect(record.bootTime).toEqual(expect.any(Number));

    const quietHome = mkdtempSync(join(tmpdir(), 'omc-recover-quiet-'));
    roots.push(quietHome);
    runScript('session-start.mjs', payload, quietHome, { OMC_RECOVER: '' });
    expect(existsSync(join(quietHome, '.omc', 'recover', 'projects.jsonl'))).toBe(false);
  });

  it('with the switch off, SessionStart clears the host of an existing record and writes no new file', () => {
    const { home, project, sessionDir } = sandbox();
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'recover.json'), JSON.stringify({ cwd: project, bootTime: 1, hostPid: 2147483646, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: 'm', hostname: 'h', pidNamespace: 'pid:[1]' }));
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup' }, home, { OMC_RECOVER: '' });
    const record = JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ cwd: project, bootTime: 1, hostPid: null, hostStart: null, machineId: null, hostname: null, pidNamespace: null });
    expect(existsSync(join(home, '.omc', 'recover', 'projects.jsonl'))).toBe(false);
  });

  it('SessionStart takes the config dir from OMC_CLAUDE_CONFIG_DIR, or from the transcript path when no config dir variable is set', () => {
    const { home, project, sessionDir } = sandbox();
    const transcript = join(project, '.alt-config', 'projects', 'p', 's1.jsonl');
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: transcript }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: '' });
    expect(JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8')).configDir).toBe(join(project, '.alt-config'));
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: join(project, 'x.jsonl') }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: '/srv/omc-config' });
    expect(JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8')).configDir).toBe('/srv/omc-config');
  });

  it('does not save the default config dir when it is derived from the transcript or OMC_CLAUDE_CONFIG_DIR, and saves an explicit one', () => {
    const { home, project, sessionDir } = sandbox();
    const saved = () => JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8')).configDir;
    const defaultTranscript = join(home, '.claude', 'projects', 'p', 's1.jsonl');
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: defaultTranscript }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: '' });
    expect(saved()).toBeNull();
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: join(project, 'x.jsonl') }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: join(home, '.claude') });
    expect(saved()).toBeNull();
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: defaultTranscript }, home, { CLAUDE_CONFIG_DIR: join(home, '.claude'), OMC_CLAUDE_CONFIG_DIR: '' });
    expect(saved()).toBe(join(home, '.claude'));
  });

  it('does not save a config dir that is a link to ~/.claude', () => {
    const { home, project, sessionDir } = sandbox();
    mkdirSync(join(home, '.claude'), { recursive: true });
    symlinkSync(join(home, '.claude'), join(home, 'claude-link'), 'dir');
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: join(project, 'x.jsonl') }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: join(home, 'claude-link') });
    expect(JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8')).configDir).toBeNull();
  });

  it('takes the config dir from the last /projects/ of the transcript path', () => {
    const { home, project, sessionDir } = sandbox();
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup', transcript_path: '/srv/projects/u/.claude/projects/-work/s1.jsonl' }, home, { CLAUDE_CONFIG_DIR: '', OMC_CLAUDE_CONFIG_DIR: '' });
    expect(JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8')).configDir).toBe('/srv/projects/u/.claude');
  });

  it.skipIf(process.platform !== 'linux')('SessionStart records the machine id and the pid namespace of the hook', () => {
    const { home, project, sessionDir } = sandbox();
    runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup' }, home);
    const record = JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ machineId: expect.any(String), hostname: expect.any(String), pidNamespace: readlinkSync('/proc/self/ns/pid') });
  });
});

describe('claude host process', () => {
  it('isClaudeHost names the claude binary and node running claude-code, never a shell or a plugin script', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('/home/u/.local/bin/claude --resume abc')).toBe(true);
    expect(lib.isClaudeHost('node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume abc')).toBe(true);
    expect(lib.isClaudeHost('/bin/sh -c node /home/u/.claude/plugins/omc/scripts/session-start.mjs')).toBe(false);
    expect(lib.isClaudeHost('node /home/u/.claude/plugins/omc/scripts/run.cjs claude')).toBe(false);
  });

  it('isClaudeHost names the app binary under ~/.claude/remote/ccd-cli and the native install under ~/.local/share/claude/versions', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('/root/.claude/remote/ccd-cli/2.1.354-1fe26167134f --output-format stream-json --verbose')).toBe(true);
    expect(lib.isClaudeHost('/root/.local/share/claude/versions/2.1.353 --resume abc')).toBe(true);
  });

  it('isClaudeHost rejects the remote server, an MCP server, and a shell whose argument names claude', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('/root/.claude/remote/srv/3f9a1c/server --port 7000')).toBe(false);
    expect(lib.isClaudeHost('node /root/.claude/plugins/cache/oh-my-claudecode/5.27.0/bridge/mcp-server.cjs --stdio')).toBe(false);
    expect(lib.isClaudeHost('/bin/bash -c claude --resume abc')).toBe(false);
  });

  it('psEnvironment fixes the locale and the zone of the ps call, whatever the caller has', async () => {
    const lib = await loadLib();
    const env = lib.psEnvironment({ LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LC_TIME: 'de_DE.UTF-8', TZ: 'Europe/Warsaw', PATH: '/usr/bin' });
    expect(env).toMatchObject({ LANG: 'C', LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin' });
  });

  it.skipIf(process.platform === 'win32')('processInfo reads the same start time under another locale and zone, and a host recorded earlier still matches', async () => {
    const lib = await loadLib();
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, TZ: process.env.TZ };
    try {
      process.env.TZ = 'UTC';
      const plain = lib.processInfo(process.pid);
      expect(plain?.start).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/);
      process.env.LANG = 'de_DE.UTF-8';
      process.env.LC_ALL = 'de_DE.UTF-8';
      process.env.TZ = 'Pacific/Kiritimati';
      const other = lib.processInfo(process.pid);
      expect(other?.start).toBe(plain?.start);
      expect(lib.hostAlive({ hostPid: process.pid, hostStart: plain?.start, machineId: lib.machineIdNow(), hostname: lib.hostnameNow() }, lib.processInfo)).toBe(true);
    } finally {
      for (const key of Object.keys(saved) as (keyof typeof saved)[]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it.skipIf(process.platform !== 'linux')('hostAlive is null for a record from another pid namespace: its pid says nothing about this process table', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow(), pidNamespace: 'pid:[0]' };
    expect(lib.hostAlive(record, () => null)).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('hostAlive is null for a record from another machine, whatever the process table says', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: '0'.repeat(32) };
    expect(lib.hostAlive(record, () => null)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('processInfo reads a process this user cannot signal (EPERM) through ps', async () => {
    const lib = await loadLib();
    // pid 1 belongs to root: a signal from another user gives EPERM, and ps still reads its parent, start time and command line.
    expect(lib.processInfo(1)).toEqual({
      ppid: expect.any(Number),
      start: expect.stringMatching(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/),
      args: expect.any(String),
    });
  });

  it.skipIf(process.platform === 'win32')('processInfo keeps the whole command line when COLUMNS is narrow', async () => {
    const lib = await loadLib();
    const saved = process.env.COLUMNS;
    process.env.COLUMNS = '20';
    try {
      expect(lib.processInfo(process.pid)?.args.length).toBeGreaterThan(20);
    } finally {
      if (saved === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = saved;
    }
  });

  it('hostProcess walks from the hook up to the first ancestor that is the claude host', async () => {
    const lib = await loadLib();
    const tree: Record<number, { ppid: number; start: string; args: string }> = {
      [process.ppid]: { ppid: 77, start: 'Tue Dec 22 10:00:00 2026', args: 'node run.cjs session-start.mjs' },
      77: { ppid: 88, start: 'Tue Dec 22 09:00:00 2026', args: '/home/u/.local/bin/claude --model x' },
    };
    expect(lib.hostProcess(process.ppid, (pid: number) => tree[pid] ?? null)).toEqual({ pid: 77, start: 'Tue Dec 22 09:00:00 2026' });
  });

  it('hostAlive is false only with proof: the process is gone, or its pid belongs to another process', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    expect(lib.hostAlive({ bootTime: 1 })).toBe(null);
    expect(lib.hostAlive(record, () => null)).toBe(false);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 09:00:00 2026', args: 'claude' }))).toBe(true);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Mon Dec 21 08:00:00 2026', args: 'bash' }))).toBe(false);
    expect(lib.hostAlive(record, () => { throw new Error('ps cannot run'); })).toBe(null);
  });

  it('hostAlive tolerates a start time one second off, which a clock step gives', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 09:00:01 2026', args: 'bash' }))).toBe(true);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 08:59:59 2026', args: 'bash' }))).toBe(true);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 09:00:30 2026', args: 'bash' }))).toBe(false);
  });

  it('hostAlive is never false for a claude host at the recorded pid, whatever its start time', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Mon Dec 21 08:00:00 2026', args: '/root/.local/share/claude/versions/2.1.353 --resume abc' }))).toBe(true);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Mon Dec 21 08:00:00 2026', args: '/root/.claude/remote/ccd-cli/2.1.354-1fe26167134f --output-format stream-json' }))).toBe(true);
  });

  it('hostAlive is false when the recorded pid now runs another program that started at another time', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() };
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 11:30:00 2026', args: '/usr/bin/vim notes.md' }))).toBe(false);
  });

  it('hostAlive is null, not false, when a start time does not read', async () => {
    const lib = await loadLib();
    expect(lib.hostAlive({ hostPid: 77, hostStart: 'HOST', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() }, () => ({ ppid: 1, start: 'Tue Dec 22 09:00:00 2026', args: 'bash' }))).toBe(null);
    expect(lib.hostAlive({ hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow() }, () => ({ ppid: 1, start: 'Dienstag', args: 'bash' }))).toBe(null);
  });

  it('the earlier host stays in the record while the read runs: a read that stops keeps it, and a finished read replaces it', async () => {
    const lib = await loadLib();
    const globalRoot = mkdtempSync(join(tmpdir(), 'omc-recover-earlier-global-'));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-earlier-omc-'));
    roots.push(globalRoot, omcRoot);
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recover.json'), JSON.stringify({ hostPid: 2147483646, hostStart: 'Tue Dec 22 09:00:00 2026', hostUnreadable: false }));
    let hostDuringRead: unknown;
    lib.recordSessionForRecovery({
      omcRoot,
      directory: omcRoot,
      data: {},
      sessionId: 's1',
      env: { OMC_RECOVER: '1', OMC_STATE_DIR: globalRoot },
      lookup: () => {
        hostDuringRead = JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8')).hostPid;
        return null;
      },
    });
    expect(hostDuringRead).toBe(2147483646);
    expect(JSON.parse(readFileSync(join(dir, 'recover.json'), 'utf-8'))).toMatchObject({ hostPid: null, hostUnreadable: false });
  });

  it('hostAlive is null for a record from another host name, whatever the boot time', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: 'omc-other-host', bootTime: lib.bootTimeNow() };
    expect(lib.hostAlive(record, () => null)).toBeNull();
    expect(lib.hostAlive({ ...record, bootTime: lib.bootTimeNow() - 3600 }, () => null)).toBeNull();
  });

  it('hostAlive is null for a record without a host name, even when its machine id and boot time match', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow() };
    expect(lib.hostAlive(record, () => null)).toBeNull();
  });

  it('hostAlive is null for a record without a machine id, whatever the process table says', async () => {
    const lib = await loadLib();
    expect(lib.hostAlive({ hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026' }, () => null)).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('hostAlive reads a record of a restarted container: same machine, other boot, other pid namespace', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow(), bootTime: lib.bootTimeNow() - 3600, pidNamespace: 'pid:[0]' };
    expect(lib.hostAlive(record, () => null)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('hostAlive still treats another pid namespace of the same boot as foreign', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', machineId: lib.machineIdNow(), hostname: lib.hostnameNow(), bootTime: lib.bootTimeNow(), pidNamespace: 'pid:[0]' };
    expect(lib.hostAlive(record, () => null)).toBeNull();
  });

  it('the SessionStart record names the claude host and the config dir when one is set', async () => {
    const lib = await loadLib();
    const globalRoot = mkdtempSync(join(tmpdir(), 'omc-recover-host-global-'));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-host-omc-'));
    roots.push(globalRoot, omcRoot);
    const tree: Record<number, { ppid: number; start: string; args: string }> = {
      [process.ppid]: { ppid: 77, start: 'Tue Dec 22 10:00:00 2026', args: 'node run.cjs session-start.mjs' },
      77: { ppid: 88, start: 'Tue Dec 22 09:00:00 2026', args: 'claude --model x' },
    };
    lib.recordSessionForRecovery({
      omcRoot,
      directory: omcRoot,
      data: { transcript_path: join(omcRoot, 't.jsonl') },
      sessionId: 's9',
      env: { OMC_RECOVER: '1', OMC_STATE_DIR: globalRoot, CLAUDE_CONFIG_DIR: '/srv/claude-config' },
      lookup: (pid: number) => tree[pid] ?? null,
    });
    const record = JSON.parse(readFileSync(join(omcRoot, 'state', 'sessions', 's9', 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', configDir: '/srv/claude-config' });
  });
});

describe('pending AskUserQuestion', () => {
  it('keeps the question until it is answered, interrupted, or resumed', () => {
    const { home, project, pendingAsk } = sandbox();
    const resume = { session_id: 's1', cwd: project, source: 'resume' };

    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    const saved = readFileSync(pendingAsk, 'utf-8');
    expect(saved).toContain('Which db?');
    expect(saved).not.toContain('sk-abcdefghijklmnopqrstuvwx');

    // A plain startup does not take the question.
    const startup = runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup' }, home);
    expect(additionalContext(startup)).not.toContain('Which db?');
    expect(existsSync(pendingAsk)).toBe(true);

    // A resume injects it, once, and clears it.
    const resumed = runScript('session-start.mjs', resume, home);
    const context = additionalContext(resumed);
    expect(context).toContain('Which db?');
    const block = context.match(/<pending-question>([\s\S]*?)<\/pending-question>/);
    expect(block).not.toBeNull();
    expect(Buffer.byteLength(block?.[1] ?? '', 'utf-8')).toBeLessThanOrEqual(1500);
    expect(existsSync(pendingAsk)).toBe(false);
    expect(additionalContext(runScript('session-start.mjs', resume, home))).not.toContain('Which db?');

    // An answer (PostToolUse with the same tool_use_id) clears it before a resume.
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    runScript('post-tool-verifier.mjs', {
      session_id: 's1',
      cwd: project,
      hook_event_name: 'PostToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 't1',
      tool_input: QUESTION.tool_input,
      tool_response: { answer: 'pg' },
    }, home);
    expect(existsSync(pendingAsk)).toBe(false);

    // An interrupt clears it too.
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    runScript('pending-ask.mjs', { session_id: 's1', cwd: project, hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, home);
    expect(existsSync(pendingAsk)).toBe(false);
  });

  it('writes the question only when OMC_RECOVER is on', () => {
    const { home, project, pendingAsk } = sandbox();
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home, { OMC_RECOVER: '' });
    expect(existsSync(pendingAsk)).toBe(false);
  });
});
