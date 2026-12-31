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
  host_pid: number | null;
  config_dir: string | null;
  servers: Record<string, { hash: string; source: string }>;
  disabled: string[];
}

interface HookRun {
  status: number | null;
  stderr: string;
  omcHome: string;
  configDir: string;
}

interface HookRunOptions {
  recording: boolean;
  /** The one variable that names the Claude config directory; the other is unset. */
  configVariable?: 'CLAUDE_CONFIG_DIR' | 'OMC_CLAUDE_CONFIG_DIR';
  /** Whether the project is a git repository. */
  git?: boolean;
}

const SESSION_ID = 'mcp-hook-session-1';
const MCP_SERVERS = { linear: { type: 'http', url: 'https://mcp.example.com/linear' } };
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

/** Runs a SessionStart hook for a fresh project that has one project-scope MCP server, with recording on or off. */
function runHook(script: string, { recording, configVariable = 'CLAUDE_CONFIG_DIR', git = true }: HookRunOptions): HookRun {
  const base = mkdtempSync(join(tmpdir(), 'omc-mcp-hooks-'));
  roots.push(base);
  const project = join(base, 'project');
  const configDir = join(base, 'claude');
  const omcHome = join(base, 'omc-home');
  mkdirSync(project, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: MCP_SERVERS }));
  // A git repository makes the project a workspace, so the hook takes the path that records the list.
  if (git) expect(spawnSync('git', ['init', '-q'], { cwd: project, encoding: 'utf8' }).status).toBe(0);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: base,
    USERPROFILE: base,
    OMC_HOME: omcHome,
    OMC_HOOK_BACKGROUND_CHILD: '1',
  };
  for (const name of UNSET_ENV) delete env[name];
  env[configVariable] = configDir;
  if (recording) env.OMC_MCP_LIST_RECORD = '1';

  const result = spawnSync(process.execPath, [script], {
    cwd: project,
    env,
    input: JSON.stringify({ session_id: SESSION_ID, source: 'startup', cwd: project }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, stderr: result.stderr, omcHome, configDir };
}

describe.each([
  ['the plugin script', join(repoRoot, 'scripts', 'session-start.mjs')],
  ['the installed template', join(installedHooks, 'session-start.mjs')],
])('MCP list record written by %s', (_name, script) => {
  it('records the configured servers of the session with OMC_MCP_LIST_RECORD=1', () => {
    const run = runHook(script, { recording: true });
    expect(run.status, run.stderr).toBe(0);

    const recordPath = join(run.omcHome, 'state', 'mcp-lists', `${SESSION_ID}.json`);
    expect(existsSync(recordPath)).toBe(true);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as McpListRecord;
    expect(record).toMatchObject({ schema: 1, session_id: SESSION_ID, source: 'startup', disabled: [] });
    // The hook runs as a child of this test process, so its host process is this process.
    expect(record.host_pid).toBe(process.pid);
    expect(Object.keys(record.servers)).toEqual(['linear']);
    expect(record.servers.linear).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{16}$/), source: 'project' });
  }, 60_000);

  it('writes no record without OMC_MCP_LIST_RECORD=1', () => {
    const run = runHook(script, { recording: false });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(run.omcHome, 'state', 'mcp-lists'))).toBe(false);
  }, 60_000);

  it('records the config directory of OMC_CLAUDE_CONFIG_DIR when it is the only one set', () => {
    const run = runHook(script, { recording: true, configVariable: 'OMC_CLAUDE_CONFIG_DIR' });
    expect(run.status, run.stderr).toBe(0);

    const recordPath = join(run.omcHome, 'state', 'mcp-lists', `${SESSION_ID}.json`);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as McpListRecord;
    expect(record.config_dir).toBe(run.configDir);
  }, 60_000);

  it('records the session of a directory without .git', () => {
    const run = runHook(script, { recording: true, git: false });
    expect(run.status, run.stderr).toBe(0);

    const recordPath = join(run.omcHome, 'state', 'mcp-lists', `${SESSION_ID}.json`);
    expect(existsSync(recordPath)).toBe(true);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as McpListRecord;
    expect(Object.keys(record.servers)).toEqual(['linear']);
  }, 60_000);
});
