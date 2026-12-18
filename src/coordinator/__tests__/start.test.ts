import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { callCoordinatorTool } from '../tools.js';
import { readRegistry } from '../registry.js';
import { coordinatorStateDir } from '../paths.js';

// A stand-in for the claude command. It logs every argv to ARGV_LOG, prints the sessions of FAKE_AGENTS for `agents --json`,
// prints `backgrounded · <id>` for a start (FAKE_START_ID) and for a resume (the first 8 characters of the session id).
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === 'agents') {
  process.stdout.write(fs.readFileSync(process.env.FAKE_AGENTS, 'utf8'));
} else if (argv[0] === 'stop') {
  process.stdout.write('stopped\\n');
} else if (argv.includes('--bg')) {
  const id = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1].slice(0, 8) : (process.env.FAKE_START_ID || '7c5dcf5d');
  process.stdout.write('backgrounded \\u00b7 ' + id + '\\n');
}
`;

interface HookEntry {
  command: string;
  args: string[];
}
interface SettingsBody {
  hooks: Record<string, Array<{ hooks: HookEntry[] }>>;
}

let root: string;
let project: string;
let configHome: string;
let argvLog: string;
let agentsFile: string;
const saved: Record<string, string | undefined> = {};
const CALL = { mutations: true };

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

function runs(): string[][] {
  if (!existsSync(argvLog)) return [];
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

function startRuns(): string[][] {
  return runs().filter((argv) => argv.includes('--bg'));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-start-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  configHome = join(root, 'config-home');
  mkdirSync(join(configHome, 'claude-omc'), { recursive: true });
  writeFileSync(join(configHome, 'claude-omc', 'config.jsonc'), JSON.stringify({ modelProfiles: { eco: { main: 'sonnet' } } }));
  const claudeConfig = join(root, 'claude-config');
  mkdirSync(claudeConfig, { recursive: true });
  writeFileSync(join(claudeConfig, '.claude.json'), JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }));
  const starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  argvLog = join(root, 'argv.log');
  agentsFile = join(root, 'agents.json');
  writeFileSync(agentsFile, '[]');
  setEnv({
    OMC_HOME: join(root, 'omc-home'),
    XDG_CONFIG_HOME: configHome,
    CLAUDE_CONFIG_DIR: claudeConfig,
    OMC_JEV_SESSION_STARTER: starter,
    OMC_COORDINATOR_MCP_ROOTS: root,
    ARGV_LOG: argvLog,
    FAKE_AGENTS: agentsFile,
  });
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
  writeFileSync(agentsFile, '[]');
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
  setEnv({ OMC_JEV_POOL: '0', OMC_JEV_POOL_MAX_SESSIONS: '0' });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('start_session, stop_session', () => {
  it('starts a session with the permission mode and the settings file, and never with the skip-permissions flag', async () => {
    const result = await callCoordinatorTool('start_session', { cwd: project, prompt: 'write the report', name: 'report', permission_mode: 'acceptEdits' }, CALL);
    expect(result).toMatchObject({ ok: true, operation: 'start_session', data: { id: '7c5dcf5d', name: 'report', cwd: project } });
    const [argv] = startRuns();
    expect(argv.slice(0, 4)).toEqual(['--bg', '--name', 'report', '--permission-mode']);
    expect(argv).toContain('acceptEdits');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(argv.at(-1)).toBe('write the report');
  });

  it('the settings file of a coordinated session runs the register and stop-failure gates through node, not run.cjs', async () => {
    await callCoordinatorTool('start_session', { cwd: project, prompt: 'hooks' }, CALL);
    const [argv] = startRuns();
    const body = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8')) as SettingsBody;
    const register = body.hooks.SessionStart[0].hooks[0];
    expect(register.command).toBe(process.execPath);
    expect(register.args.at(-1)).toBe('register');
    expect(register.args[0]).toMatch(/coordinator-gate\.mjs$/);
    const failure = body.hooks.StopFailure[0].hooks[0];
    expect(failure.args.at(-1)).toBe('stop-failure');
    expect(JSON.stringify(body)).not.toContain('run.cjs');
  });

  it('an optional worktree is passed to claude as --worktree with its name', async () => {
    await callCoordinatorTool('start_session', { cwd: project, prompt: 'in a worktree', worktree: 'feat-x' }, CALL);
    const [argv] = startRuns();
    expect(argv.slice(argv.indexOf('--worktree'), argv.indexOf('--worktree') + 2)).toEqual(['--worktree', 'feat-x']);
  });

  it('writes a settings file with the three coordinator variables and no OMC_COORDINATED', async () => {
    await callCoordinatorTool('start_session', { cwd: project, prompt: 'go', name: 'env-check' }, CALL);
    const [argv] = startRuns();
    const settings = argv[argv.indexOf('--settings') + 1];
    const body = JSON.parse(readFileSync(settings, 'utf8')) as { env: Record<string, string> };
    expect(Object.keys(body.env).sort()).toEqual(['OMC_COORDINATOR_SESSION_KEY', 'OMC_SESSION_COORDINATOR', 'OMC_SESSION_ROLE'].sort());
    expect(body.env.OMC_SESSION_ROLE).toBe('worker');
    expect(body.env).not.toHaveProperty('OMC_COORDINATED');
    expect(readRegistry()[0]).toMatchObject({ settingsPath: settings, cwd: project, id: '7c5dcf5d' });
  });

  it('a directory outside OMC_COORDINATOR_MCP_ROOTS is refused before any start', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'coordinator-outside-'));
    try {
      const result = await callCoordinatorTool('start_session', { cwd: outside, prompt: 'go' }, CALL);
      expect(result).toMatchObject({ ok: false, error: { code: 'root_not_allowed' } });
      expect(startRuns()).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('an untrusted directory is refused with workspace_not_trusted and nothing starts', async () => {
    const untrusted = join(root, 'untrusted');
    mkdirSync(untrusted, { recursive: true });
    const result = await callCoordinatorTool('start_session', { cwd: untrusted, prompt: 'go' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'workspace_not_trusted' } });
    expect(startRuns()).toHaveLength(0);
  });

  it('two calls with one idempotency key start one session and return the same key', async () => {
    const first = await callCoordinatorTool('start_session', { cwd: project, prompt: 'once', idempotency_key: 'job-1' }, CALL);
    const second = await callCoordinatorTool('start_session', { cwd: project, prompt: 'once', idempotency_key: 'job-1' }, CALL);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true, data: { key: (first as { data: { key: string } }).data.key } });
    expect(startRuns()).toHaveLength(1);
  });

  it('refuses an empty prompt, bypassPermissions and an unknown profile with zero starts', async () => {
    expect(await callCoordinatorTool('start_session', { cwd: project, prompt: '' }, CALL)).toMatchObject({ error: { code: 'prompt_required' } });
    expect(await callCoordinatorTool('start_session', { cwd: project, prompt: 'x', permission_mode: 'bypassPermissions' }, CALL)).toMatchObject({ error: { code: 'permission_mode_not_allowed' } });
    expect(await callCoordinatorTool('start_session', { cwd: project, prompt: 'x', profile: 'missing' }, CALL)).toMatchObject({ error: { code: 'profile_not_found' } });
    expect(startRuns()).toHaveLength(0);
  });

  it('a profile sets OMC_MODEL_PROFILE in the settings env and its main model on the argv', async () => {
    await callCoordinatorTool('start_session', { cwd: project, prompt: 'eco run', profile: 'eco' }, CALL);
    const [argv] = startRuns();
    expect(argv).toEqual(expect.arrayContaining(['--model', 'sonnet']));
    const settings = argv[argv.indexOf('--settings') + 1];
    expect(JSON.parse(readFileSync(settings, 'utf8')).env.OMC_MODEL_PROFILE).toBe('eco');
  });

  it('refuses a start at the session ceiling when the pool is on', async () => {
    writeFileSync(agentsFile, JSON.stringify([{ id: 'aaaaaaaa', state: 'working' }]));
    setEnv({ OMC_JEV_POOL: '1', OMC_JEV_POOL_MAX_SESSIONS: '1' });
    const result = await callCoordinatorTool('start_session', { cwd: project, prompt: 'x' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'session_limit' } });
    expect(startRuns()).toHaveLength(0);
    setEnv({ OMC_JEV_POOL: '0', OMC_JEV_POOL_MAX_SESSIONS: '0' });
  });

  it('stop_session stops the short id of a registered session', async () => {
    const started = await callCoordinatorTool('start_session', { cwd: project, prompt: 'x' }, CALL);
    const key = (started as { data: { key: string } }).data.key;
    const stopped = await callCoordinatorTool('stop_session', { session: key }, CALL);
    expect(stopped).toMatchObject({ ok: true, data: { stopped: true, id: '7c5dcf5d' } });
    expect(runs().at(-1)).toEqual(['stop', '7c5dcf5d']);
  });

  it('the coordinator state lives under the global state root, one file per session', async () => {
    await callCoordinatorTool('start_session', { cwd: project, prompt: 'x' }, CALL);
    expect(existsSync(join(coordinatorStateDir(), 'sessions.json'))).toBe(true);
    expect(readdirSync(coordinatorStateDir())).toEqual(expect.arrayContaining(['sessions.json']));
  });
});
