import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

interface McpListRecord {
  schema: number;
  session_id: string;
  source: string;
  recorded_at: string;
  host_pid: number | null;
  config_dir: string | null;
  servers: Record<string, { hash: string; source: string }>;
  disabled: string[];
}

interface HookRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The directories of one test project. Runs on the same fixture share them, as the runs of one user do. */
interface Fixture {
  base: string;
  project: string;
  configDir: string;
  omcHome: string;
}

interface HookRunOptions {
  recording: boolean;
  /** The one variable that names the Claude config directory; the other is unset. */
  configVariable?: 'CLAUDE_CONFIG_DIR' | 'OMC_CLAUDE_CONFIG_DIR';
  /** The session the hook starts. */
  sessionId?: string;
  /** The way the session starts: a fresh start, or a resume of an earlier session in the same process. */
  source?: 'startup' | 'resume';
}

const SESSION_ID = 'mcp-hook-session-1';
const MCP_SERVERS = { linear: { type: 'http', url: 'https://mcp.example.com/linear' } };
const GITHUB_SERVER = { github: { type: 'http', url: 'https://mcp.example.com/github' } };
// Variables that would change what the hooks record, or start the plugin branch, when inherited from the test host.
const UNSET_ENV = [
  'OMC_MCP_LIST_RECORD',
  'OMC_SESSION_OWNER_PID',
  'OMC_TEAM_WORKER',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_CONFIG_DIR',
  'OMC_CLAUDE_CONFIG_DIR',
  'CLAUDE_MCP_CONFIG_PATH',
  'TMUX',
  'TMUX_PANE',
] as const;

const repoRoot = process.cwd();

// The template runs from its installed layout: the hook next to a copy of the shared helpers. The plugin script runs from the repository.
const installed = mkdtempSync(join(tmpdir(), 'omc-mcp-hooks-template-'));
const installedHooks = join(installed, 'templates', 'hooks');
copyHookLibDir(join(installedHooks, 'lib'));
cpSync(join(repoRoot, 'templates', 'hooks'), installedHooks, { recursive: true });
copyFileSync(join(repoRoot, 'package.json'), join(installed, 'package.json'));
provisionStandaloneStateLockBridge(repoRoot, join(installedHooks, 'lib', 'state-lock.mjs'));

const roots: string[] = [];

afterAll(() => {
  rmSync(installed, { recursive: true, force: true });
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Writes the project .mcp.json; a run after a write sees the changed servers. */
function writeProjectServers(fixture: Fixture, servers: Record<string, unknown>): void {
  writeFileSync(join(fixture.project, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
}

/** A fresh project with the MCP server of MCP_SERVERS, and the config and OMC home its runs use. */
function createFixture({ git = true }: { git?: boolean } = {}): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-mcp-hooks-'));
  roots.push(base);
  const fixture: Fixture = {
    base,
    project: join(base, 'project'),
    configDir: join(base, 'claude'),
    omcHome: join(base, 'omc-home'),
  };
  mkdirSync(fixture.project, { recursive: true });
  mkdirSync(fixture.configDir, { recursive: true });
  writeProjectServers(fixture, MCP_SERVERS);
  // A git repository makes the project a workspace, so the hook takes the path that records the list.
  if (git) expect(spawnSync('git', ['init', '-q'], { cwd: fixture.project, encoding: 'utf8' }).status).toBe(0);
  return fixture;
}

/** Runs a SessionStart hook in a fixture, with recording on or off. */
function runHook(script: string, fixture: Fixture, { recording, configVariable = 'CLAUDE_CONFIG_DIR', sessionId = SESSION_ID, source = 'startup' }: HookRunOptions): HookRun {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.base,
    USERPROFILE: fixture.base,
    OMC_HOME: fixture.omcHome,
    OMC_HOOK_BACKGROUND_CHILD: '1',
  };
  for (const name of UNSET_ENV) delete env[name];
  env[configVariable] = fixture.configDir;
  if (recording) env.OMC_MCP_LIST_RECORD = '1';

  const result = spawnSync(process.execPath, [script], {
    cwd: fixture.project,
    env,
    input: JSON.stringify({ session_id: sessionId, source, cwd: fixture.project }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readRecord(fixture: Fixture, sessionId: string): McpListRecord {
  return JSON.parse(readFileSync(join(fixture.omcHome, 'state', 'mcp-lists', `${sessionId}.json`), 'utf8')) as McpListRecord;
}

describe.each([
  ['the plugin script', join(repoRoot, 'scripts', 'session-start.mjs')],
  ['the installed template', join(installedHooks, 'session-start.mjs')],
])('MCP list record written by %s', (_name, script) => {
  it('records the configured servers of the session with OMC_MCP_LIST_RECORD=1', () => {
    const fixture = createFixture();
    const run = runHook(script, fixture, { recording: true });
    expect(run.status, run.stderr).toBe(0);

    const record = readRecord(fixture, SESSION_ID);
    expect(record).toMatchObject({ schema: 1, session_id: SESSION_ID, source: 'startup', disabled: [] });
    // The hook runs as a child of this test process, so its host process is this process.
    expect(record.host_pid).toBe(process.pid);
    expect(Object.keys(record.servers)).toEqual(['linear']);
    expect(record.servers.linear).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{16}$/), source: 'project' });
  }, 60_000);

  it('writes no record without OMC_MCP_LIST_RECORD=1', () => {
    const fixture = createFixture();
    const run = runHook(script, fixture, { recording: false });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(fixture.omcHome, 'state', 'mcp-lists'))).toBe(false);
  }, 60_000);

  it('writes no record for a broken .mcp.json, and prints one JSON the same with recording on or off', () => {
    const recorded = createFixture();
    writeFileSync(join(recorded.project, '.mcp.json'), '{ "mcpServers": ');
    const on = runHook(script, recorded, { recording: true });
    expect(on.status, on.stderr).toBe(0);
    expect(existsSync(join(recorded.omcHome, 'state', 'mcp-lists'))).toBe(false);

    const plain = createFixture();
    writeFileSync(join(plain.project, '.mcp.json'), '{ "mcpServers": ');
    const off = runHook(script, plain, { recording: false });
    expect(off.status, off.stderr).toBe(0);

    // JSON.parse throws when the hook prints more than one JSON value.
    expect(JSON.parse(on.stdout)).toMatchObject({ continue: true });
    expect(off.stdout).toBe(on.stdout);
  }, 60_000);

  it('records the config directory of OMC_CLAUDE_CONFIG_DIR when it is the only one set', () => {
    const fixture = createFixture();
    const run = runHook(script, fixture, { recording: true, configVariable: 'OMC_CLAUDE_CONFIG_DIR' });
    expect(run.status, run.stderr).toBe(0);

    expect(readRecord(fixture, SESSION_ID).config_dir).toBe(fixture.configDir);
  }, 60_000);

  it('records the session of a directory without .git', () => {
    const fixture = createFixture({ git: false });
    const run = runHook(script, fixture, { recording: true });
    expect(run.status, run.stderr).toBe(0);

    expect(Object.keys(readRecord(fixture, SESSION_ID).servers)).toEqual(['linear']);
  }, 60_000);

  it('records the list of a start made after .mcp.json changed', () => {
    const fixture = createFixture();
    const first = runHook(script, fixture, { recording: true, sessionId: 'first-session' });
    expect(first.status, first.stderr).toBe(0);
    writeProjectServers(fixture, { ...MCP_SERVERS, ...GITHUB_SERVER });

    const second = runHook(script, fixture, { recording: true, sessionId: 'second-session' });
    expect(second.status, second.stderr).toBe(0);

    expect(Object.keys(readRecord(fixture, 'second-session').servers).sort()).toEqual(['github', 'linear']);
    expect(Object.keys(readRecord(fixture, 'first-session').servers)).toEqual(['linear']);
  }, 60_000);

  it('keeps the list and recorded_at of the start when a resume gets a new session id', () => {
    const fixture = createFixture();
    const started = runHook(script, fixture, { recording: true, sessionId: 'first-session' });
    expect(started.status, started.stderr).toBe(0);
    const startRecord = readRecord(fixture, 'first-session');
    writeProjectServers(fixture, { ...MCP_SERVERS, ...GITHUB_SERVER });

    const resumed = runHook(script, fixture, { recording: true, sessionId: 'resumed-session', source: 'resume' });
    expect(resumed.status, resumed.stderr).toBe(0);

    // The resume runs in the same process as the start, so it carries the record of that start: the old list and the old time.
    const resumeRecord = readRecord(fixture, 'resumed-session');
    expect(resumeRecord).toMatchObject({ session_id: 'resumed-session', source: 'resume', recorded_at: startRecord.recorded_at });
    expect(Object.keys(resumeRecord.servers)).toEqual(['linear']);
    expect(resumeRecord.servers).toEqual(startRecord.servers);
  }, 60_000);
});
