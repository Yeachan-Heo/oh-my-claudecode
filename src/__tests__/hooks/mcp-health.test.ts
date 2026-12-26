import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  claimMcpHealthRefresh,
  MCP_HEALTH_MAX_AGE_MS,
  MCP_HEALTH_NOTICE_MAX_BYTES,
  MCP_HEALTH_REFRESH_INTERVAL_MS,
  MCP_HEALTH_REFRESH_TIMEOUT_MS,
  mcpHealthNotice,
  mcpListCommands,
  parseMcpList,
  readMcpHealth,
  refreshMcpHealth,
  readRequiredServers,
  requiredMcpServers,
  toolSearchDisabled,
} from '../../../scripts/lib/mcp-health.mjs';
import type { McpHealthRecord, McpServerStatus } from '../../../scripts/lib/mcp-health.mjs';

// spawnSync is a spy that calls the real function unless a test sets its implementation.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const FIXTURE = fileURLToPath(new URL('../fixtures/mcp-list-documented.txt', import.meta.url));
const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const PROBE_SCRIPT = fileURLToPath(new URL('../../../scripts/probe-mcp-list.sh', import.meta.url));
// The CLI runs from the repository root, where `tsx` resolves; `doctor mcp` checks the working directory it is given.
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function fakeClaude(root: string, name: string, body: string): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return bin;
}

describe('parseMcpList', () => {
  it('reads the name and the status of every documented row', () => {
    expect(parseMcpList(readFileSync(FIXTURE, 'utf-8'))).toEqual([
      { name: 'ok', status: 'connected' },
      { name: 'gh', status: 'failed' },
      { name: 'auth', status: 'needs-auth' },
      { name: 'pending', status: 'pending-approval' },
      { name: 'off', status: 'disabled' },
      { name: 'managed', status: 'blocked' },
      { name: 'plugin:tools:docs', status: 'connected' },
    ]);
  });

  it('reads a claude.ai connector whose name holds spaces', () => {
    expect(parseMcpList('claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1 - ✔ Connected')).toEqual([
      { name: 'claude.ai Google Drive', status: 'connected' },
    ]);
  });

  it('reads a connected server without tools as failed, and the not-configured and not-checked rows', () => {
    expect(parseMcpList([
      'gh: npx -y gh-server - ! Connected · tools fetch failed',
      'docs: npx -y docs-server - Not configured',
      'notes: npx -y notes-server - Not checked (folder not trusted; run `claude` here)',
    ].join('\n'))).toEqual([
      { name: 'gh', status: 'failed' },
      { name: 'docs', status: 'not-configured' },
      { name: 'notes', status: 'not-checked' },
    ]);
  });

  it('skips the header line and blank lines', () => {
    expect(parseMcpList('Checking MCP server health...\n\n')).toEqual([]);
  });

  it('skips a line with no status after the last " - ", and reads the status only from that part', () => {
    expect(parseMcpList([
      'Warning: first run takes a while',
      'ok: npx -y example-server - ✔ Connected',
      'gh: npx -y Connected-tool - ✘ Failed to connect',
    ].join('\n'))).toEqual([
      { name: 'ok', status: 'connected' },
      { name: 'gh', status: 'failed' },
    ]);
  });
});

describe('readMcpHealth', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-mcp-read-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_STATE_HOME', join(home, 'state'));
    vi.stubEnv('OMC_HOME', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const cwd = '/work/project';

  function seed(record: unknown): void {
    const digest = createHash('sha1').update(resolve(cwd)).digest('hex');
    const dir = join(home, 'state', 'omc', 'mcp-health');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${digest}.json`), JSON.stringify(record));
  }

  it('returns a fresh record', () => {
    seed({ checkedAt: new Date(NOW - HOUR_MS).toISOString(), servers: [{ name: 'gh', status: 'failed' }] });
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)?.servers).toEqual([{ name: 'gh', status: 'failed' }]);
  });

  it('refuses a record older than 24 hours', () => {
    seed({ checkedAt: new Date(NOW - 25 * HOUR_MS).toISOString(), servers: [{ name: 'gh', status: 'failed' }] });
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)).toBeNull();
  });

  it('refuses a record dated in the future and one without a time', () => {
    seed({ checkedAt: new Date(NOW + HOUR_MS).toISOString(), servers: [] });
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)).toBeNull();
    seed({ servers: [{ name: 'gh', status: 'failed' }] });
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)).toBeNull();
  });

  it('drops entries whose status is not a known one', () => {
    seed({
      checkedAt: new Date(NOW).toISOString(),
      servers: [{ name: 'gh', status: 'failed' }, { name: 'x', status: 'bogus' }, { status: 'failed' }],
    });
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)?.servers).toEqual([{ name: 'gh', status: 'failed' }]);
  });

  it('returns null when there is no record', () => {
    expect(readMcpHealth(cwd, MCP_HEALTH_MAX_AGE_MS, NOW)).toBeNull();
  });
});

describe('refreshMcpHealth', () => {
  let root: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-refresh-'));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    vi.stubEnv('HOME', root);
    vi.stubEnv('XDG_STATE_HOME', join(root, 'state'));
    vi.stubEnv('OMC_HOME', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('stores the parsed list of the claude output for the directory', () => {
    const bin = fakeClaude(root, 'bin-ok', `cat "${FIXTURE}"\nexit 0`);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    const record = refreshMcpHealth(project, NOW);
    expect(record?.servers).toHaveLength(7);
    expect(readMcpHealth(project, MCP_HEALTH_MAX_AGE_MS, NOW)).toEqual(record);
  });

  it('runs claude mcp list in the directory', () => {
    const cwdFile = join(root, 'cwd.txt');
    const bin = fakeClaude(root, 'bin-cwd', `pwd -P > "${cwdFile}"\nexit 0`);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    refreshMcpHealth(project, NOW);
    expect(readFileSync(cwdFile, 'utf-8').trim()).toBe(realpathSync(project));
  });

  it('keys the record and runs claude in the subdirectory, which has its own record apart from the repository root', () => {
    mkdirSync(join(project, '.git'));
    const sub = join(project, 'src');
    mkdirSync(sub);
    const cwdFile = join(root, 'cwd-sub.txt');
    const bin = fakeClaude(root, 'bin-sub', `pwd -P > "${cwdFile}"\ncat "${FIXTURE}"\nexit 0`);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    const record = refreshMcpHealth(sub, NOW);
    expect(record?.servers).toHaveLength(7);
    expect(readFileSync(cwdFile, 'utf-8').trim()).toBe(realpathSync(sub));
    expect(readMcpHealth(sub, MCP_HEALTH_MAX_AGE_MS, NOW)).toEqual(record);
    expect(readMcpHealth(project, MCP_HEALTH_MAX_AGE_MS, NOW)).toBeNull();
  });

  it('stores nothing and returns null when claude exits non-zero', () => {
    const bin = fakeClaude(root, 'bin-fail', 'echo "boom" >&2\nexit 3');
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    expect(refreshMcpHealth(project, NOW)).toBeNull();
    expect(existsSync(join(root, 'state', 'omc', 'mcp-health'))).toBe(false);
  });

  it('stores nothing and returns null when claude is missing', () => {
    const empty = join(root, 'no-claude');
    mkdirSync(empty, { recursive: true });
    vi.stubEnv('PATH', empty);
    expect(refreshMcpHealth(project, NOW)).toBeNull();
  });

  it('stores nothing and returns null when the output has rows in a shape the parser does not read', () => {
    const bin = fakeClaude(root, 'bin-unknown-shape', [
      "printf '%s\\n' 'Checking MCP server health...' ''",
      "printf '%s\\n' 'gh: npx -y gh-server - Linked to the vault' 'auth: https://example.invalid/mcp | Waiting'",
      'exit 0',
    ].join('\n'));
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    expect(refreshMcpHealth(project, NOW)).toBeNull();
    expect(existsSync(join(root, 'state', 'omc', 'mcp-health'))).toBe(false);
  });

  it('stores an empty record when claude says no MCP server is configured', () => {
    const bin = fakeClaude(root, 'bin-no-servers', "printf '%s\\n' 'No MCP servers configured. Use `claude mcp add` to add a server.'\nexit 0");
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    expect(refreshMcpHealth(project, NOW)?.servers).toEqual([]);
  });

  it('stores an empty record when the output is only the progress header', () => {
    const bin = fakeClaude(root, 'bin-header-only', "printf '%s\\n' 'Checking MCP server health...'\nexit 0");
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    expect(refreshMcpHealth(project, NOW)?.servers).toEqual([]);
  });
});

describe('MCP_HEALTH_REFRESH_TIMEOUT_MS', () => {
  it('is longer than the 30 s MCP startup limit of claude, so that the refresh does not cut a slow server short', () => {
    expect(MCP_HEALTH_REFRESH_TIMEOUT_MS).toBeGreaterThan(30_000);
  });
});

describe('mcpListCommands', () => {
  const cmdAttempt = { command: 'cmd.exe', args: ['/d', '/s', '/c', 'claude mcp list'], verbatim: true, viaShell: true };
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-list-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes claude.exe from PATH by its full path first on Windows, and cmd.exe second', () => {
    const exe = join(dir, 'claude.exe');
    writeFileSync(exe, '');
    chmodSync(exe, 0o755);
    expect(mcpListCommands('win32', { PATH: dir })).toEqual([
      { command: exe, args: ['mcp', 'list'], verbatim: false, viaShell: false },
      cmdAttempt,
    ]);
  });

  it('never runs a bare claude, so the current directory is not searched, and cmd.exe alone when claude.exe is not on PATH', () => {
    expect(mcpListCommands('win32', { PATH: '' })).toEqual([cmdAttempt]);
    expect(mcpListCommands('win32', {})).toEqual([cmdAttempt]);
    expect(mcpListCommands('linux', {})).toEqual([{ command: 'claude', args: ['mcp', 'list'], verbatim: false, viaShell: false }]);
  });
});

describe('readRequiredServers', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-mcp-required-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // The message of the error that fn throws, or 'no error'.
  function messageOf(fn: () => unknown): string {
    try {
      fn();
    } catch (error) {
      return (error as Error).message;
    }
    return 'no error';
  }

  it('reads mcp.required from a file that starts with a byte order mark', () => {
    const path = join(dir, '.omc-config.json');
    writeFileSync(path, `\uFEFF${JSON.stringify({ mcp: { required: ['gh'] } })}`);
    expect(readRequiredServers(path)).toEqual(['gh']);
  });

  it('returns an empty list when the file is missing or has no mcp.required', () => {
    const path = join(dir, '.omc-config.json');
    expect(readRequiredServers(path)).toEqual([]);
    writeFileSync(path, '{}');
    expect(readRequiredServers(path)).toEqual([]);
  });

  it('throws with the path only when the file is not valid JSON', () => {
    const path = join(dir, '.omc-config.json');
    writeFileSync(path, '{"mcp": ');
    expect(messageOf(() => readRequiredServers(path))).toBe(path);
  });

  it('throws with the path only when mcp.required is not a list of names', () => {
    const path = join(dir, '.omc-config.json');
    writeFileSync(path, JSON.stringify({ mcp: { required: 'gh' } }));
    expect(messageOf(() => readRequiredServers(path))).toBe(path);
    writeFileSync(path, JSON.stringify({ mcp: { required: ['gh', 3] } }));
    expect(messageOf(() => readRequiredServers(path))).toBe(path);
  });
});

describe('refreshMcpHealth on win32', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const notFound = Object.assign(new Error('spawnSync claude ENOENT'), { code: 'ENOENT' });

  let pathDir: string;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(spawnSync).mockReset();
    pathDir = mkdtempSync(join(tmpdir(), 'mcp-health-win32-'));
    vi.stubEnv('PATH', pathDir);
  });

  afterEach(() => {
    // mockReset restores the implementation given to vi.fn(actual.spawnSync), so the mockReturnValue of one test does not reach later tests.
    vi.mocked(spawnSync).mockReset();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    vi.unstubAllEnvs();
    rmSync(pathDir, { recursive: true, force: true });
  });

  // A native install puts claude.exe on PATH: an executable file in a PATH directory.
  function putClaudeExeOnPath(): string {
    const exe = join(pathDir, 'claude.exe');
    writeFileSync(exe, '');
    chmodSync(exe, 0o755);
    return exe;
  }

  function commandsRun(): unknown[] {
    return vi.mocked(spawnSync).mock.calls.map((call) => call[0]);
  }

  it('runs claude.exe from PATH, and cmd.exe only when claude.exe is not found', () => {
    const exe = putClaudeExeOnPath();
    vi.mocked(spawnSync).mockImplementation(((command: string) => (
      command === exe ? { error: notFound, status: null, stdout: '' } : { error: undefined, status: 1, stdout: '' }
    )) as never);
    expect(refreshMcpHealth('C:\\work\\project')).toBeNull();
    expect(commandsRun()).toEqual([exe, process.env.COMSPEC || 'cmd.exe']);
  });

  it('runs only cmd.exe when claude.exe is not on PATH, and never a bare claude', () => {
    vi.mocked(spawnSync).mockReturnValue({ error: undefined, status: 1, stdout: '' } as never);
    expect(refreshMcpHealth('C:\\work\\project')).toBeNull();
    expect(commandsRun()).toEqual([process.env.COMSPEC || 'cmd.exe']);
  });

  it('does not run cmd.exe when claude.exe runs', () => {
    const exe = putClaudeExeOnPath();
    vi.mocked(spawnSync).mockReturnValue({ error: undefined, status: 1, stdout: '' } as never);
    expect(refreshMcpHealth('C:\\work\\project')).toBeNull();
    expect(commandsRun()).toEqual([exe]);
  });

  it('runs nothing through cmd.exe when cwd is a UNC path', () => {
    const exe = putClaudeExeOnPath();
    vi.mocked(spawnSync).mockReturnValue({ error: notFound, status: null, stdout: '' } as never);
    expect(refreshMcpHealth('\\\\server\\share\\project')).toBeNull();
    expect(commandsRun()).toEqual([exe]);
  });

  it('gives the child a MCP_TIMEOUT below the spawnSync limit', () => {
    vi.stubEnv('MCP_TIMEOUT', '120000');
    vi.mocked(spawnSync).mockReturnValue({ error: undefined, status: 1, stdout: '' } as never);
    refreshMcpHealth('C:\\work\\project');
    const options = vi.mocked(spawnSync).mock.calls[0][2] as { env: Record<string, string>; timeout: number };
    expect(Number(options.env.MCP_TIMEOUT)).toBeLessThan(options.timeout);
  });
});

describe('spawnSync after the win32 tests', () => {
  it('is the real function again, so a later test spawns a real process', () => {
    expect(spawnSync(process.execPath, ['-e', ''], { encoding: 'utf-8' }).status).toBe(0);
  });
});

describe('scripts/probe-mcp-list.sh', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-probe-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('saves a relative output path under the directory the script was run from, not under the project', () => {
    const project = join(root, 'project');
    const caller = join(root, 'caller');
    mkdirSync(project, { recursive: true });
    mkdirSync(caller, { recursive: true });
    const bin = fakeClaude(root, 'bin-probe', `cat "${FIXTURE}"\nexit 0`);
    const result = spawnSync('sh', [PROBE_SCRIPT, project, 'mcp-list.txt'], {
      cwd: caller,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
      encoding: 'utf-8',
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(caller, 'mcp-list.txt'), 'utf-8')).toBe(readFileSync(FIXTURE, 'utf-8'));
    expect(existsSync(join(project, 'mcp-list.txt'))).toBe(false);
  });
});

describe('claimMcpHealthRefresh', () => {
  let root: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-claim-'));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    vi.stubEnv('HOME', root);
    vi.stubEnv('XDG_STATE_HOME', join(root, 'state'));
    vi.stubEnv('OMC_HOME', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts one refresh per interval, counting a failed one too', () => {
    expect(claimMcpHealthRefresh(project, NOW)).toBe(true);
    expect(claimMcpHealthRefresh(project, NOW + MCP_HEALTH_REFRESH_INTERVAL_MS - 1)).toBe(false);
    expect(claimMcpHealthRefresh(project, NOW + MCP_HEALTH_REFRESH_INTERVAL_MS)).toBe(true);
  });
});

describe('requiredMcpServers and toolSearchDisabled', () => {
  it('reads mcp.required and ignores anything else', () => {
    expect(requiredMcpServers({ mcp: { required: ['gh', '', 3, 'docs'] } })).toEqual(['gh', 'docs']);
    expect(requiredMcpServers({ mcp: { required: 'gh' } })).toEqual([]);
    expect(requiredMcpServers(null)).toEqual([]);
  });

  it('reads tool search as off only for ENABLE_TOOL_SEARCH=false or the experimental-betas switch', () => {
    expect(toolSearchDisabled({})).toBe(false);
    expect(toolSearchDisabled({ ENABLE_TOOL_SEARCH: 'true' })).toBe(false);
    expect(toolSearchDisabled({ ENABLE_TOOL_SEARCH: 'false' })).toBe(true);
    expect(toolSearchDisabled({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' })).toBe(true);
  });
});

describe('mcpHealthNotice', () => {
  const health: McpHealthRecord = {
    checkedAt: new Date(NOW).toISOString(),
    servers: [
      { name: 't', status: 'connected' },
      { name: 'gh', status: 'failed' },
      { name: 'docs', status: 'needs-auth' },
    ],
  };

  it('names a failed required server and says not to assume its tools', () => {
    const notice = mcpHealthNotice(health, { required: ['gh'], toolSearchOff: false }) ?? '';
    expect(notice).toContain('gh: failed (required)');
    expect(notice).toContain('do not assume its tools are available');
    expect(notice).not.toContain('docs');
    expect(notice).not.toContain('- t:');
    expect(Buffer.byteLength(notice)).toBeLessThanOrEqual(MCP_HEALTH_NOTICE_MAX_BYTES);
  });

  it('stays silent for a failed server that is not required while tool search is on', () => {
    expect(mcpHealthNotice(health, { required: [], toolSearchOff: false })).toBeNull();
  });

  it('names every failed server when tool search is off', () => {
    const notice = mcpHealthNotice(health, { required: [], toolSearchOff: true }) ?? '';
    expect(notice).toContain('gh: failed');
    expect(notice).toContain('docs: needs-auth');
    expect(notice).not.toContain('- t:');
    expect(notice).toContain('Tool search is off');
  });

  it('reports a required server that the list does not name as not listed', () => {
    expect(mcpHealthNotice(health, { required: ['missing'] }) ?? '').toContain('missing: not listed (required)');
  });

  it('returns null when every required server is connected', () => {
    expect(mcpHealthNotice(health, { required: ['t'] })).toBeNull();
  });

  it('cuts a long notice to the byte cap and marks the cut', () => {
    const long = Array.from({ length: 20 }, (_, i): McpServerStatus => ({ name: `server-${i}-${'x'.repeat(90)}`, status: 'failed' }));
    const notice = mcpHealthNotice(
      { checkedAt: health.checkedAt, servers: long },
      { required: long.map((server) => server.name) },
    ) ?? '';
    expect(Buffer.byteLength(notice)).toBeLessThanOrEqual(MCP_HEALTH_NOTICE_MAX_BYTES);
    expect(notice).toContain('[OMC] notice cut');
    expect(notice.endsWith('</system-reminder>')).toBe(true);
  });

  it('keeps names to plain ASCII and drops other characters', () => {
    const name = 'a\u001b[31mb';
    const notice = mcpHealthNotice(
      { checkedAt: health.checkedAt, servers: [{ name, status: 'failed' }] },
      { required: [name] },
    ) ?? '';
    expect(notice).toContain('a__31mb: failed (required)');
    expect(notice).not.toContain('\u001b');
  });
});

describe('MCP health notice at session start (session-start.mjs)', () => {
  let root: string;
  let project: string;
  let claudeDir: string;
  let marker: string;
  let binDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-start-'));
    project = join(root, 'project');
    claudeDir = join(root, '.claude');
    marker = join(root, 'claude-calls.txt');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    // A fresh update-check cache with no update keeps the hook off the network.
    writeFileSync(join(claudeDir, '.omc', 'update-check.json'), JSON.stringify({
      timestamp: Date.now(),
      updateAvailable: false,
      latestVersion: '0.0.0',
      source: 'npm',
    }));
    // Fake claude: records each call with its arguments and prints the documented list.
    binDir = fakeClaude(root, 'bin-claude', `echo "$@" >> "${marker}"\ncat "${FIXTURE}"\nexit 0`);
  });

  afterEach(() => {
    // Retries only cover a slow filesystem; the detached children that session start leaves are switched off or have finished.
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function setConfig(config: Record<string, unknown>): void {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(config));
  }

  function seedHealth(servers: Array<{ name: string; status: string }>, ageMs = 0): string {
    const digest = createHash('sha1').update(resolve(project)).digest('hex');
    const dir = join(root, 'state', 'omc', 'mcp-health');
    const checkedAt = new Date(Date.now() - ageMs).toISOString();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${digest}.json`), JSON.stringify({ checkedAt, servers }));
    return checkedAt;
  }

  function healthFiles(): string[] {
    const dir = join(root, 'state', 'omc', 'mcp-health');
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  function storedRecord(): { checkedAt: string; servers: unknown[] } | null {
    const file = healthFiles().find((name) => name.endsWith('.json'));
    return file ? JSON.parse(readFileSync(join(root, 'state', 'omc', 'mcp-health', file), 'utf-8')) : null;
  }

  // Waits until the background refresh has written a record other than the one seeded (checkedAt previousCheckedAt).
  async function waitForRefresh(previousCheckedAt?: string): Promise<void> {
    await waitFor(() => {
      const record = storedRecord();
      return record !== null && record.checkedAt !== previousCheckedAt;
    });
  }

  function claudeCalls(): string[] {
    return existsSync(marker)
      ? readFileSync(marker, 'utf-8').split('\n').filter((line) => line.includes('mcp list'))
      : [];
  }

  function runStart(env: Record<string, string> = {}): { additionalContext: string } {
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'mcp-health', cwd: project, source: 'startup' }),
      encoding: 'utf-8',
      // An explicit environment: nothing is inherited, so no ENABLE_TOOL_SEARCH or OMC_MCP_HEALTH leaks in.
      // NODE_ENV=test keeps session-start from starting the detached tool-failure stabilization helper, which
      // writes project/.omc/state for 30 seconds after the test ends. The MCP refresh does not depend on NODE_ENV.
      env: {
        NODE_ENV: 'test',
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        CLAUDE_CONFIG_DIR: claudeDir,
        OMC_NOTIFY: '0',
        // Without a test window, session start leaves a detached tool-failure stabilizer that takes a lock in
        // <project>/.omc/state and holds it for 30 seconds, racing afterEach. This is the switch that
        // session-start-script-context.test.ts uses to keep that child from starting.
        OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
        PATH: [binDir, process.env.PATH ?? ''].join(delimiter),
        ...env,
      },
      timeout: 30_000,
    });
    const out = JSON.parse(stdout);
    return { additionalContext: out.hookSpecificOutput?.additionalContext ?? '' };
  }

  async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the background refresh');
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }

  it('reads a config that starts with a byte order mark', async () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), `\uFEFF${JSON.stringify({ mcp: { required: ['gh'] } })}`);
    const seeded = seedHealth([{ name: 'gh', status: 'failed' }]);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).toContain('gh: failed (required)');
    await waitForRefresh(seeded);
  }, 60_000);

  it('names the config path and shows no MCP notice when the config is not valid JSON', () => {
    const configPath = join(claudeDir, '.omc-config.json');
    writeFileSync(configPath, '{"mcp": ');
    seedHealth([{ name: 'gh', status: 'failed' }]);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).toContain(`cannot read mcp.required from ${configPath}`);
    expect(additionalContext).not.toContain('gh: failed');
  });

  it('shows a failed required server in a block of at most 600 bytes, without the connected ones', async () => {
    setConfig({ mcp: { required: ['gh'] } });
    const seeded = seedHealth([{ name: 't', status: 'connected' }, { name: 'gh', status: 'failed' }]);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    const block = /<system-reminder>\n\[OMC\] MCP servers[\s\S]*?<\/system-reminder>/.exec(additionalContext)?.[0] ?? '';
    expect(block).toContain('gh: failed (required)');
    expect(block).toContain('do not assume its tools are available');
    expect(block).not.toContain('- t:');
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(600);
    await waitForRefresh(seeded);
    expect(claudeCalls()).toHaveLength(1);
  }, 60_000);

  it('shows a notice from a six-hour-old record with its check time, and refreshes it in the background', async () => {
    setConfig({ mcp: { required: ['gh'] } });
    const seeded = seedHealth([{ name: 'gh', status: 'failed' }], 6 * HOUR_MS);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).toContain('gh: failed (required)');
    expect(additionalContext).toContain(seeded);
    await waitForRefresh(seeded);
    expect(claudeCalls()).toHaveLength(1);
  }, 60_000);

  it('does not refresh a record younger than an hour that shows no notice', () => {
    setConfig({});
    seedHealth([{ name: 't', status: 'connected' }], HOUR_MS / 2);
    runStart({ OMC_MCP_HEALTH: '1' });
    expect(healthFiles().some((file) => file.endsWith('.attempt'))).toBe(false);
  }, 60_000);

  it('does not start a second refresh within an hour of a failed one', async () => {
    setConfig({ mcp: { required: ['gh'] } });
    const failBin = fakeClaude(root, 'bin-fail', `echo "$@" >> "${marker}"\nexit 3`);
    const env = { OMC_MCP_HEALTH: '1', PATH: [failBin, process.env.PATH ?? ''].join(delimiter) };

    runStart(env);
    await waitFor(() => claudeCalls().length === 1);
    runStart(env);
    await new Promise((resolveWait) => setTimeout(resolveWait, 3_000));
    expect(claudeCalls()).toHaveLength(1);
  }, 60_000);

  it('stays silent for a failed server that is not required while tool search is on', () => {
    setConfig({});
    seedHealth([{ name: 'gh', status: 'failed' }]);
    expect(runStart({ OMC_MCP_HEALTH: '1' }).additionalContext).not.toContain('gh: failed');
  }, 60_000);

  it('names the failed server when tool search is off, with no required list', async () => {
    setConfig({});
    const seeded = seedHealth([{ name: 't', status: 'connected' }, { name: 'gh', status: 'failed' }]);
    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1', ENABLE_TOOL_SEARCH: 'false' });
    expect(additionalContext).toContain('gh: failed');
    expect(additionalContext).not.toContain('- t:');
    await waitForRefresh(seeded);
  }, 60_000);

  it('stays silent and runs no claude call without the switch', () => {
    setConfig({ mcp: { required: ['gh'] } });
    seedHealth([{ name: 'gh', status: 'failed' }]);
    const { additionalContext } = runStart({});
    expect(additionalContext).not.toContain('gh: failed');
    expect(claudeCalls()).toEqual([]);
  }, 60_000);

  it('refreshes a day-old record in the background and shows nothing this session', async () => {
    setConfig({ mcp: { required: ['gh'] } });
    const seeded = seedHealth([{ name: 'gh', status: 'failed' }], MCP_HEALTH_MAX_AGE_MS + HOUR_MS);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).not.toContain('gh: failed');
    await waitForRefresh(seeded);
    // The fixture gives seven parsed servers: the refresh replaced the seeded record with the list of claude, not with the seed.
    expect(storedRecord()?.servers).toHaveLength(7);
    expect(claudeCalls()).toHaveLength(1);
  }, 60_000);

  it('refreshes a missing record in the background, then shows it at the next session', async () => {
    setConfig({ mcp: { required: ['gh'] } });

    expect(runStart({ OMC_MCP_HEALTH: '1' }).additionalContext).not.toContain('gh: failed');
    await waitFor(() => healthFiles().some((file) => file.endsWith('.json')));

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).toContain('gh: failed (required)');
    expect(claudeCalls()).toHaveLength(1);
  }, 60_000);
});

describe('omc doctor mcp', () => {
  let root: string;
  let claudeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-doctor-mcp-'));
    claudeDir = join(root, '.claude');
    mkdirSync(claudeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // The fake claude shadows any real one because it comes first. Without it, PATH is an empty directory.
  function runDoctor(path: string): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, 'doctor', 'mcp'], {
      cwd: REPO_ROOT,
      env: {
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        CLAUDE_CONFIG_DIR: claudeDir,
        PATH: path,
      },
      encoding: 'utf-8',
      timeout: 120_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('names the removal command for an orphaned omc-browser entry, and keeps exit 0 for it', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify({}));
    const bin = fakeClaude(root, 'bin-doctor-orphan', "printf '%s\\n' 'Checking MCP server health...' 'omc-browser: node /old/browser-mcp.mjs run - ✘ Failed to connect'\nexit 0");
    const { status, stdout } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(0);
    expect(stdout).toContain('claude mcp remove --scope user omc-browser');
  }, 180_000);

  it('exits 1 and prints the table when a required server failed', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify({ mcp: { required: ['gh'] } }));
    const bin = fakeClaude(root, 'bin-doctor', `cat "${FIXTURE}"\nexit 0`);
    const { status, stdout } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(1);
    expect(stdout).toContain('gh');
    expect(stdout).toContain('failed');
    expect(stdout).toContain('(required)');
  }, 180_000);

  it('exits 0 when only non-required servers failed', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify({}));
    const bin = fakeClaude(root, 'bin-doctor-ok', `cat "${FIXTURE}"\nexit 0`);
    const { status, stdout } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(0);
    expect(stdout).toContain('gh');
  }, 180_000);

  it('exits 1 and names the config file when .omc-config.json does not parse', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), '{"mcp":{"required":["gh"]},}');
    const bin = fakeClaude(root, 'bin-doctor-bad-json', `cat "${FIXTURE}"\nexit 0`);
    const { status, stderr } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(1);
    expect(stderr).toContain('.omc-config.json');
  }, 180_000);

  it('exits 1 when mcp.required is not a list of names', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify({ mcp: { required: 'gh' } }));
    const bin = fakeClaude(root, 'bin-doctor-bad-type', `cat "${FIXTURE}"\nexit 0`);
    const { status, stderr } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(1);
    expect(stderr).toContain('mcp.required');
  }, 180_000);

  it('reads a config that starts with a byte order mark', () => {
    writeFileSync(join(claudeDir, '.omc-config.json'), `\uFEFF${JSON.stringify({ mcp: { required: ['gh'] } })}`);
    const bin = fakeClaude(root, 'bin-doctor-bom', `cat "${FIXTURE}"\nexit 0`);
    const { status, stdout } = runDoctor([bin, process.env.PATH ?? ''].join(delimiter));
    expect(status).toBe(1);
    expect(stdout).toContain('(required)');
  }, 180_000);

  it('exits 1 when claude gives no list', () => {
    const empty = join(root, 'no-claude');
    mkdirSync(empty, { recursive: true });
    const { status } = runDoctor(empty);
    expect(status).toBe(1);
  }, 180_000);
});
