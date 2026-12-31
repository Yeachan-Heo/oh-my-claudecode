import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { defaultTmuxSocket, findSessionForPane, panePid, respawnPane, sessionMarkerForPane, startClaudeSession, verifySessionLink } from '../session-link.js';
import { fakeClock, makeRepo, TEST_TMUX_SOCKET, writeMarker } from './helpers.js';

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return { ...actual, tmuxExec: vi.fn(), tmuxSpawn: vi.fn() };
});

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');

const tmuxExecMock = vi.mocked(tmuxExec);

/** The arguments of a tmux call without its `-S <socket>` prefix. */
function withoutSocket(args: string[]): string[] {
  return args[0] === '-S' ? args.slice(2) : args;
}

describe('SessionStart marker carries the tmux pane', () => {
  let repo: string;
  let home: string;

  beforeAll(() => {
    repo = makeRepo('session-start');
    home = makeRepo('session-start-home');
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function runSessionStart(sessionId: string, transcriptPath: string, tmuxPane: string | undefined, tmux?: string): void {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env.OMC_STATE_DIR;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.TMUX_PANE;
    delete env.TMUX;
    env.HOME = home;
    env.USERPROFILE = home;
    if (tmuxPane !== undefined) env.TMUX_PANE = tmuxPane;
    if (tmux !== undefined) env.TMUX = tmux;
    execFileSync(process.execPath, [SESSION_START], {
      cwd: repo,
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: repo,
        source: 'startup',
      }),
      env,
      encoding: 'utf-8',
      timeout: 30000,
    });
  }

  it('writes tmux_pane and transcript_path from TMUX_PANE into the marker', () => {
    const transcript = join(repo, 'transcript-7.jsonl');
    runSessionStart('sess-pane-7', transcript, '%7', '/tmp/tmux-1000/default,4242,0');
    const markerPath = join(getOmcRoot(repo), 'state', 'sessions', 'sess-pane-7', 'session-started.json');
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker.tmux_pane).toBe('%7');
    expect(marker.transcript_path).toBe(transcript);
  });

  it('records the tmux server socket from TMUX next to the pane, since a pane id repeats on another server', () => {
    runSessionStart('sess-pane-socket', join(repo, 'transcript-socket.jsonl'), '%7', '/tmp/tmux-1000/work,4242,0');
    const markerPath = join(getOmcRoot(repo), 'state', 'sessions', 'sess-pane-socket', 'session-started.json');
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker.tmux_pane).toBe('%7');
    expect(marker.tmux_socket).toBe('/tmp/tmux-1000/work');
  });

  it('omits tmux_pane when the session has no tmux pane', () => {
    runSessionStart('sess-no-pane', join(repo, 'transcript-none.jsonl'), undefined);
    const markerPath = join(getOmcRoot(repo), 'state', 'sessions', 'sess-no-pane', 'session-started.json');
    expect(existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker).not.toHaveProperty('tmux_pane');
  });

  it('omits tmux_pane when TMUX names no tmux server, since a pane id alone does not say which server it is on', () => {
    runSessionStart('sess-no-socket', join(repo, 'transcript-nosock.jsonl'), '%7');
    const markerPath = join(getOmcRoot(repo), 'state', 'sessions', 'sess-no-socket', 'session-started.json');
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker).not.toHaveProperty('tmux_pane');
    expect(marker).not.toHaveProperty('tmux_socket');
  });
});

describe('session link: stale markers and socket spelling', () => {
  let repo: string;
  let omcRoot: string;

  beforeEach(() => {
    repo = makeRepo('session-link-stale');
    omcRoot = getOmcRoot(repo);
    tmuxExecMock.mockReset().mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const programStarted = Date.parse('2026-06-01T10:00:00.000Z');

  it('refuses a pane whose only marker was written before the program in it started', () => {
    writeMarker(omcRoot, 'sess-ended', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-01-01T10:00:00.000Z' });
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => programStarted });
    expect(found.ok).toBe(false);
    if (!found.ok) expect(found.reason).toContain('no session start marker names pane %7');
  });

  it('links the marker of the session that runs now and ignores the stale one', () => {
    writeMarker(omcRoot, 'sess-ended', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-01-01T10:00:00.000Z' });
    writeMarker(omcRoot, 'sess-now', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-06-01T10:00:05.000Z' });
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => programStarted });
    expect(found).toMatchObject({ ok: true, link: { sessionId: 'sess-now', panePid: '4242' } });
  });

  it('the send check and the marker read drop the stale marker that linking drops, so it does not block a send', () => {
    writeMarker(omcRoot, 'sess-ended', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-01-01T10:00:00.000Z' });
    writeMarker(omcRoot, 'sess-now', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-06-01T10:00:05.000Z' });
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-now', transcriptPath: null };
    // Without the start filter the two markers name two sessions and the check refuses.
    expect(verifySessionLink(omcRoot, link, { programStartedAt: () => null }).ok).toBe(false);
    expect(verifySessionLink(omcRoot, link, { programStartedAt: () => programStarted })).toEqual({ ok: true });
    expect(sessionMarkerForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => programStarted })).toMatchObject({ sessionId: 'sess-now' });
    expect(sessionMarkerForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => null })).toBeNull();
  });

  it('keeps the refusal when two sessions are newer than the program, and when the program start is unknown', () => {
    writeMarker(omcRoot, 'sess-a', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-06-01T10:00:05.000Z' });
    writeMarker(omcRoot, 'sess-b', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-06-01T10:00:06.000Z' });
    const known = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => programStarted });
    expect(known.ok).toBe(false);
    if (!known.ok) expect(known.reason).toContain('several sessions name pane %7');

    writeMarker(omcRoot, 'sess-stale', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-01-01T10:00:00.000Z' });
    const unknown = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => null });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toContain('several sessions name pane %7');
  });

  it('matches a marker whose socket reaches the same tmux server through a symlink', () => {
    const base = mkdtempSync(join(tmpdir(), 'omc-socket-'));
    try {
      mkdirSync(join(base, 'real', 'tmux-1000'), { recursive: true });
      writeFileSync(join(base, 'real', 'tmux-1000', 'default'), '');
      symlinkSync(join(base, 'real'), join(base, 'link'));
      const socket = join(base, 'real', 'tmux-1000', 'default');
      writeMarker(omcRoot, 'sess-link', { tmux_pane: '%7', tmux_socket: join(base, 'link', 'tmux-1000', 'default') });
      const found = findSessionForPane(omcRoot, '%7', socket, { programStartedAt: () => null });
      expect(found).toMatchObject({ ok: true, link: { sessionId: 'sess-link', tmuxSocket: socket } });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('builds the default socket from TMUX_TMPDIR through symlinks, and never throws', () => {
    const previous = process.env.TMUX_TMPDIR;
    const base = mkdtempSync(join(tmpdir(), 'omc-tmpdir-'));
    const uid = process.getuid?.() ?? 0;
    try {
      mkdirSync(join(base, 'real', `tmux-${uid}`), { recursive: true });
      writeFileSync(join(base, 'real', `tmux-${uid}`, 'default'), '');
      symlinkSync(join(base, 'real'), join(base, 'link'));
      process.env.TMUX_TMPDIR = join(base, 'link');
      expect(defaultTmuxSocket()).toBe(realpathSync(join(base, 'real', `tmux-${uid}`, 'default')));
      process.env.TMUX_TMPDIR = join(base, 'missing');
      expect(() => defaultTmuxSocket()).not.toThrow();
      expect(defaultTmuxSocket()).toBe(join(base, 'missing', `tmux-${uid}`, 'default'));
    } finally {
      if (previous === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = previous;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('session link', () => {
  let repo: string;
  let omcRoot: string;

  beforeEach(() => {
    repo = makeRepo('session-link');
    omcRoot = getOmcRoot(repo);
    // Panes are read on the caller's tmux server: the markers of these tests name the test server.
    process.env.TMUX = `${TEST_TMUX_SOCKET},4242,0`;
    tmuxExecMock.mockReset();
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      const body = args[0] === '-S' ? args.slice(2) : args;
      if (body[0] === 'display-message') return '4242\n';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
  });

  it('finds the session whose start marker names the pane (drogi A)', () => {
    writeMarker(omcRoot, 'sess-a', { tmux_pane: '%3', transcript_path: '/t/a.jsonl' });
    writeMarker(omcRoot, 'sess-b', { tmux_pane: '%7', transcript_path: '/t/b.jsonl' });
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET);
    expect(found).toEqual({
      ok: true,
      link: { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-b', transcriptPath: '/t/b.jsonl', cwd: '/unused' },
    });
  });

  it('does not link a marker that names a pane but no tmux socket, since it predates the socket and the pane id alone names no server', () => {
    const dir = join(omcRoot, 'state', 'sessions', 'sess-legacy');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'session-started.json'),
      JSON.stringify({ session_id: 'sess-legacy', started_at: new Date().toISOString(), tmux_pane: '%7', transcript_path: '/t/l.jsonl' }),
    );
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET);
    expect(found.ok).toBe(false);
    expect(found.ok ? '' : found.reason).toContain('no session start marker');
    expect(tmuxExecMock).not.toHaveBeenCalledWith(expect.arrayContaining(['display-message']), expect.anything());
  });

  it('blocks with a reason when no start marker names the pane', () => {
    writeMarker(omcRoot, 'sess-a', { tmux_pane: '%3' });
    const found = findSessionForPane(omcRoot, '%9', TEST_TMUX_SOCKET);
    expect(found.ok).toBe(false);
    expect(found.ok ? '' : found.reason).toContain('no session start marker');
  });

  it('verifies that the marker still names the pane and the pane pid is the saved one', () => {
    writeMarker(omcRoot, 'sess-v', { tmux_pane: '%7' });
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-v', transcriptPath: null };
    expect(verifySessionLink(omcRoot, link)).toEqual({ ok: true });
    expect(panePid('%7')).toBe('4242');
  });

  it('refuses to continue when the pane pid changed', () => {
    writeMarker(omcRoot, 'sess-pid', { tmux_pane: '%7' });
    const link = { paneId: '%7', panePid: '5555', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-pid', transcriptPath: null };
    const check = verifySessionLink(omcRoot, link);
    expect(check.ok).toBe(false);
    expect(check.ok ? '' : check.reason).toContain('pane pid');
  });

  it('refuses to continue when the marker now names another session for the pane', () => {
    writeMarker(omcRoot, 'sess-old', { tmux_pane: '%7', started_at: '2026-01-01T00:00:00.000Z' });
    writeMarker(omcRoot, 'sess-new', { tmux_pane: '%7', started_at: '2026-01-02T00:00:00.000Z' });
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-old', transcriptPath: null };
    // The program start is injected: a real `ps` on a host with a live pid 4242 could drop one of the two markers.
    const check = verifySessionLink(omcRoot, link, { programStartedAt: () => null });
    expect(check.ok).toBe(false);
    expect(check.ok ? '' : check.reason).toContain('sess-new');
  });

  it('continues a respawned pane without asking tmux for the program start, so the marker of the same session is kept', () => {
    // The mock answers the one call a respawn makes. Any other call, such as a question about the program's pid, throws.
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      if (args[0] === 'respawn-pane') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    writeMarker(omcRoot, 'sess-resume', { tmux_pane: '%7', tmux_socket: TEST_TMUX_SOCKET, started_at: '2026-01-01T10:00:00.000Z' });
    respawnPane('%7', 'sess-resume', TEST_TMUX_SOCKET);
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-resume', transcriptPath: null };
    // The marker predates the respawned program, which the start filter would drop. With checkPid false the check must not
    // ask tmux for the program start at all.
    expect(verifySessionLink(omcRoot, link, { checkPid: false })).toEqual({ ok: true });
    expect(tmuxExecMock.mock.calls.some(([args]) => withoutSocket(args).includes('display-message'))).toBe(false);
  });

  it('starts a session in a new pane with --session-id when claude supports the flag (drogi B)', async () => {
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      if (args[0] === 'display-message') return '4242\n';
      if (args[0] === 'new-window') {
        const command = args[args.length - 1];
        const sessionId = /--session-id (\S+)/.exec(command)?.[1];
        if (!sessionId) throw new Error(`no session id in ${command}`);
        writeMarker(omcRoot, sessionId, { tmux_pane: '%9', transcript_path: '/t/new.jsonl' });
        return '%9\n';
      }
      if (args[0] === 'set-option') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    const started = await startClaudeSession({
      cwd: repo,
      omcRoot,
      claudeHelp: () => 'Usage: claude [options]\n  --session-id <uuid>  Use a specific session id\n',
      ...fakeClock(),
      timeoutMs: 30_000,
      pollMs: 1000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.link.paneId).toBe('%9');
    expect(started.link.panePid).toBe('4242');
    expect(started.link.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(started.link.transcriptPath).toBe('/t/new.jsonl');
  });

  it('starts plain claude without the flag and takes the session id from the marker when the flag is missing', async () => {
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      if (args[0] === 'display-message') return '4242\n';
      if (args[0] === 'new-window') {
        expect(args[args.length - 1]).toBe('claude');
        writeMarker(omcRoot, 'sess-flagless', { tmux_pane: '%9' });
        return '%9\n';
      }
      if (args[0] === 'set-option') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    const started = await startClaudeSession({
      cwd: repo,
      omcRoot,
      claudeHelp: () => 'Usage: claude [options]\n',
      ...fakeClock(),
      timeoutMs: 30_000,
      pollMs: 1000,
    });
    expect(started).toMatchObject({ ok: true, link: { paneId: '%9', sessionId: 'sess-flagless' } });
  });

  it('blocks when no start marker for the new pane appears within 30 s', async () => {
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      if (args[0] === 'display-message') return '4242\n';
      if (args[0] === 'new-window') return '%9\n';
      if (args[0] === 'set-option') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    const clock = fakeClock();
    const started = await startClaudeSession({
      cwd: repo,
      omcRoot,
      claudeHelp: () => 'Usage: claude [options]\n',
      ...clock,
      timeoutMs: 30_000,
      pollMs: 1000,
    });
    expect(started.ok).toBe(false);
    expect(started.ok ? '' : started.reason).toContain('no session start marker within 30 s');
  });

  it('keeps the pane of a session it starts after claude exits, so a restart can respawn it', async () => {
    const calls: string[][] = [];
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      calls.push(args);
      if (args[0] === 'display-message') return '4242\n';
      if (args[0] === 'new-window') {
        writeMarker(omcRoot, 'sess-kept', { tmux_pane: '%9' });
        return '%9\n';
      }
      if (args[0] === 'set-option') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    const started = await startClaudeSession({
      cwd: repo,
      omcRoot,
      claudeHelp: () => 'Usage: claude [options]\n',
      ...fakeClock(),
      timeoutMs: 30_000,
      pollMs: 1000,
    });
    expect(started).toMatchObject({ ok: true, link: { paneId: '%9', sessionId: 'sess-kept' } });
    expect(calls).toContainEqual(['set-option', '-w', '-t', '%9', 'remain-on-exit', 'on']);
  });

  it('checks only the marker when the pid is not checked, so a dead pane tmux no longer reports still passes', () => {
    writeMarker(omcRoot, 'sess-dead', { tmux_pane: '%7' });
    tmuxExecMock.mockImplementation(() => {
      throw new Error("can't find pane %7");
    });
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-dead', transcriptPath: null };
    expect(verifySessionLink(omcRoot, link, { checkPid: false })).toEqual({ ok: true });
  });

  it('reads the pid on the tmux server the marker names: the pane id alone does not say which server', () => {
    writeMarker(omcRoot, 'sess-socket', { tmux_pane: '%7', tmux_socket: '/tmp/tmux-1000/work' });
    const found = findSessionForPane(omcRoot, '%7', '/tmp/tmux-1000/work');
    expect(found.ok).toBe(true);
    expect(tmuxExecMock).toHaveBeenCalledWith(
      ['-S', '/tmp/tmux-1000/work', 'display-message', '-t', '%7', '-p', '#{pane_pid}'],
      expect.anything(),
    );
  });

  it('ignores a start marker from an earlier boot when it links a pane (path A)', () => {
    writeMarker(omcRoot, 'sess-old-boot', { tmux_pane: '%7', boot_id: '00000000-0000-4000-8000-000000000000' });
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET);
    expect(found.ok).toBe(false);
    expect(found.ok ? '' : found.reason).toContain('no session start marker');
  });

  it('does not take a marker written before the new pane was launched (path B)', async () => {
    tmuxExecMock.mockImplementation((rawArgs: string[]) => {
      const args = withoutSocket(rawArgs);
      const body = args[0] === '-S' ? args.slice(2) : args;
      if (body[0] === 'display-message') return '4242\n';
      if (body[0] === 'new-window') {
        writeMarker(omcRoot, 'sess-stale-pane', { tmux_pane: '%9', started_at: '2026-01-01T00:00:00.000Z' });
        return '%9\n';
      }
      if (body[0] === 'set-option') return '';
      throw new Error(`unexpected tmux call: ${args.join(' ')}`);
    });
    const started = await startClaudeSession({
      cwd: repo,
      omcRoot,
      claudeHelp: () => 'Usage: claude [options]\n',
      ...fakeClock(Date.parse('2026-06-01T00:00:00Z')),
      timeoutMs: 30_000,
      pollMs: 1000,
    });
    expect(started.ok).toBe(false);
    expect(started.ok ? '' : started.reason).toContain('no session start marker within 30 s');
  });

  it('links only the pane on the tmux server of the caller: the same pane id on another server is another pane', () => {
    writeMarker(omcRoot, 'sess-default', { tmux_pane: '%7', tmux_socket: '/tmp/tmux-1000/default' });
    writeMarker(omcRoot, 'sess-work', { tmux_pane: '%7', tmux_socket: '/tmp/tmux-1000/work' });
    const found = findSessionForPane(omcRoot, '%7', '/tmp/tmux-1000/work');
    expect(found).toMatchObject({ ok: true, link: { sessionId: 'sess-work', tmuxSocket: '/tmp/tmux-1000/work' } });
  });

  it('refuses a pane that two sessions name on the same server, and says why', () => {
    writeMarker(omcRoot, 'sess-one', { tmux_pane: '%7' });
    writeMarker(omcRoot, 'sess-two', { tmux_pane: '%7' });
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET);
    expect(found.ok).toBe(false);
    expect(found.ok ? '' : found.reason).toContain('refusing to choose one');
  });

  it('keeps the link when SessionEnd removed the marker, but not when another session names the pane', () => {
    const link = { paneId: '%7', panePid: '4242', tmuxSocket: TEST_TMUX_SOCKET, sessionId: 'sess-gone', transcriptPath: null };
    expect(verifySessionLink(omcRoot, link, { checkPid: false, allowRemovedMarker: true })).toEqual({ ok: true });
    expect(verifySessionLink(omcRoot, link, { checkPid: false })).toMatchObject({ ok: false });
    writeMarker(omcRoot, 'sess-other', { tmux_pane: '%7' });
    expect(verifySessionLink(omcRoot, link, { checkPid: false, allowRemovedMarker: true })).toMatchObject({ ok: false });
  });

  it('refuses to resume a session id that is not a plain identifier, since it is typed into a shell', () => {
    expect(() => respawnPane('%7', 'sess; rm -rf ~')).toThrow('refusing to resume session id');
    expect(tmuxExecMock).not.toHaveBeenCalled();
  });
});
