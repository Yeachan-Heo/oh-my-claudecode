import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  MCP_HEALTH_MAX_AGE_MS,
  MCP_HEALTH_NOTICE_MAX_BYTES,
  mcpHealthNotice,
  parseMcpList,
  readMcpHealth,
  refreshMcpHealth,
  requiredMcpServers,
  toolSearchDisabled,
} from '../../../scripts/lib/mcp-health.mjs';
import type { McpHealthRecord, McpServerStatus } from '../../../scripts/lib/mcp-health.mjs';

const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const FIXTURE = fileURLToPath(new URL('../fixtures/mcp-list-documented.txt', import.meta.url));
const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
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
      { name: 'odd', status: 'unknown' },
    ]);
  });

  it('skips the header line and blank lines', () => {
    expect(parseMcpList('Checking MCP server health...\n\n')).toEqual([]);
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
    expect(record?.servers).toHaveLength(8);
    expect(readMcpHealth(project, MCP_HEALTH_MAX_AGE_MS, NOW)).toEqual(record);
  });

  it('runs claude mcp list in the directory', () => {
    const cwdFile = join(root, 'cwd.txt');
    const bin = fakeClaude(root, 'bin-cwd', `pwd -P > "${cwdFile}"\nexit 0`);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    refreshMcpHealth(project, NOW);
    expect(readFileSync(cwdFile, 'utf-8').trim()).toBe(realpathSync(project));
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
    rmSync(root, { recursive: true, force: true });
  });

  function setConfig(config: Record<string, unknown>): void {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(config));
  }

  function seedHealth(servers: Array<{ name: string; status: string }>, ageMs = 0): void {
    const digest = createHash('sha1').update(resolve(project)).digest('hex');
    const dir = join(root, 'state', 'omc', 'mcp-health');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${digest}.json`),
      JSON.stringify({ checkedAt: new Date(Date.now() - ageMs).toISOString(), servers }),
    );
  }

  function healthFiles(): string[] {
    const dir = join(root, 'state', 'omc', 'mcp-health');
    return existsSync(dir) ? readdirSync(dir) : [];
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
      env: {
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        CLAUDE_CONFIG_DIR: claudeDir,
        OMC_NOTIFY: '0',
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

  it('shows a failed required server in a block of at most 600 bytes, without the connected ones', () => {
    setConfig({ mcp: { required: ['gh'] } });
    seedHealth([{ name: 't', status: 'connected' }, { name: 'gh', status: 'failed' }]);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    const block = /<system-reminder>\n\[OMC\] MCP servers[\s\S]*?<\/system-reminder>/.exec(additionalContext)?.[0] ?? '';
    expect(block).toContain('gh: failed (required)');
    expect(block).toContain('do not assume its tools are available');
    expect(block).not.toContain('- t:');
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(600);
    expect(claudeCalls()).toEqual([]);
  }, 60_000);

  it('stays silent for a failed server that is not required while tool search is on', () => {
    setConfig({});
    seedHealth([{ name: 'gh', status: 'failed' }]);
    expect(runStart({ OMC_MCP_HEALTH: '1' }).additionalContext).not.toContain('gh: failed');
  }, 60_000);

  it('names the failed server when tool search is off, with no required list', () => {
    setConfig({});
    seedHealth([{ name: 't', status: 'connected' }, { name: 'gh', status: 'failed' }]);
    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1', ENABLE_TOOL_SEARCH: 'false' });
    expect(additionalContext).toContain('gh: failed');
    expect(additionalContext).not.toContain('- t:');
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
    seedHealth([{ name: 'gh', status: 'failed' }], MCP_HEALTH_MAX_AGE_MS + HOUR_MS);

    const { additionalContext } = runStart({ OMC_MCP_HEALTH: '1' });
    expect(additionalContext).not.toContain('gh: failed');
    await waitFor(() => healthFiles().some((file) => file.endsWith('.json')) && claudeCalls().length === 1);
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
  function runDoctor(path: string): { status: number | null; stdout: string } {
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
    return { status: result.status, stdout: result.stdout };
  }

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

  it('exits 1 when claude gives no list', () => {
    const empty = join(root, 'no-claude');
    mkdirSync(empty, { recursive: true });
    const { status } = runDoctor(empty);
    expect(status).toBe(1);
  }, 180_000);
});
