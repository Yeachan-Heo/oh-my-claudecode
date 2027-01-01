import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { installExternalPushGuard } from '../external-push-guard.js';
import type { CliAgentType } from '../model-contract.js';
import { buildRemoteAgentLaunch, type RemoteAgentLaunch } from '../remote-exec-launch.js';
import { remoteWorkerDir, workerStateRoot } from '../remote-host-store.js';
import { remoteWorkerId, type RemoteStart, type RemoteWorkerSpec } from '../remote-protocol.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

const TEAM = 'team-a';
const WORKER = 'w1';
const GRANT = 'grant-a';
const ATTEMPT = 'attempt-1';
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE'] as const;
const savedEnv = new Map<string, string | undefined>();

let root: string;
let home: string;
let worktree: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-launch-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  const userHome = join(root, 'home');
  mkdirSync(userHome);
  process.env.HOME = userHome;
  process.env.USERPROFILE = userHome;
  home = remoteWorkerDir(ID);
  worktree = join(home, 'worktree');
  mkdirSync(worktree, { recursive: true });
  execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  removeWithPushGuards(root);
});

function binaryOf(agentType: CliAgentType): string {
  return join(root, 'bin', agentType);
}

function stateRoot(): string {
  return workerStateRoot(ID, TEAM);
}

interface BuildOptions {
  initialPrompt?: string;
  resume?: string;
  env?: NodeJS.ProcessEnv;
  installPushGuard?: typeof installExternalPushGuard;
}

function build(agent: CliAgentType, options: BuildOptions = {}): RemoteAgentLaunch {
  const spec: RemoteWorkerSpec = {
    grant: GRANT,
    repo: join(root, 'repo'),
    team: TEAM,
    worker: WORKER,
    agent,
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
    ...(options.initialPrompt === undefined ? {} : { initial_prompt: options.initialPrompt }),
  };
  const start: RemoteStart = { launch_attempt_id: ATTEMPT, resume_session_id: options.resume };
  return buildRemoteAgentLaunch({
    home,
    spec,
    start,
    env: { PATH: process.env.PATH ?? '', ...options.env },
    deps: {
      resolveBinary: binaryOf,
      installPushGuard: options.installPushGuard ?? installExternalPushGuard,
    },
  });
}

function writeProviderSession(record: Record<string, unknown>): void {
  const dir = join(stateRoot(), 'workers', WORKER);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'provider-session.json'), JSON.stringify(record));
}

describe('buildRemoteAgentLaunch', () => {
  it('keeps the team state under the worker home and drops the leader state directory', () => {
    const launch = build('codex', {
      env: {
        OMC_STATE_DIR: join(root, 'leader-state'),
        OMC_TEAM_LEADER_CWD: root,
        OMC_TEAM_EXECUTION_BACKEND: 'docker',
      },
    });

    expect(launch.env.OMC_TEAM_STATE_ROOT).toBe(stateRoot());
    expect(launch.env).not.toHaveProperty('OMC_STATE_DIR');
    expect(launch.env).not.toHaveProperty('OMC_TEAM_LEADER_CWD');
    expect(launch.env.OMC_TEAM_EXECUTION_BACKEND).toBe('host');
    expect(launch.env.OMC_TEAM_REMOTE_HOME).toBe(home);
    expect(launch.env.OMC_WORKER_LAUNCH_ATTEMPT_ID).toBe(ATTEMPT);
    expect(launch.env.PATH?.split(delimiter)[0]).toBe(join(home, 'bin'));
    expect(launch.cwd).toBe(worktree);
    expect(launch.binary).toBe(binaryOf('codex'));
    expect(launch.fresh).toBe(true);
  });

  it('gives a one-shot agent the absolute inbox path in place of the state-root placeholder', () => {
    const inbox = join(stateRoot(), 'workers', WORKER, 'inbox.md');
    mkdirSync(dirname(inbox), { recursive: true });
    writeFileSync(inbox, 'Task ID: 1\n');

    const launch = build('gemini', { initialPrompt: 'Open $OMC_TEAM_STATE_ROOT/workers/w1/inbox.md and start.' });

    const prompt = launch.args[launch.args.indexOf('-p') + 1] ?? '';
    expect(prompt).toContain(inbox);
    expect(prompt).not.toContain('$OMC_TEAM_STATE_ROOT');
    expect(existsSync(inbox)).toBe(true);
    expect(inbox.startsWith(home)).toBe(true);
  });

  it('resumes a Claude conversation whose transcript the worker record names', () => {
    const transcript = join(root, 'transcripts', 'sess-1.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{}\n');
    writeProviderSession({ schema_version: 1, provider: 'claude', session_id: 'sess-1', transcript_path: transcript });

    const launch = build('claude', { resume: 'sess-1' });

    expect(launch.args.slice(0, 2)).toEqual(['--resume', 'sess-1']);
    expect(launch.fresh).toBe(false);
  });

  it('starts a fresh Claude conversation when the transcript is missing', () => {
    writeProviderSession({
      schema_version: 1,
      provider: 'claude',
      session_id: 'sess-1',
      transcript_path: join(root, 'transcripts', 'gone.jsonl'),
    });

    const launch = build('claude', { resume: 'sess-1' });

    expect(launch.args).not.toContain('--resume');
    expect(launch.fresh).toBe(true);
  });

  it('resumes a Codex conversation with exactly one rollout of its id in the host Codex home', () => {
    const codexHome = join(root, 'codex-home');
    const rollout = join(codexHome, 'sessions', '2026', '01', '01', 'rollout-2026-01-01T00-00-00-sess-2.jsonl');
    mkdirSync(dirname(rollout), { recursive: true });
    writeFileSync(rollout, '{}\n');

    const launch = build('codex', { resume: 'sess-2', env: { CODEX_HOME: codexHome } });

    expect(launch.args.slice(-2)).toEqual(['resume', 'sess-2']);
    expect(launch.fresh).toBe(false);
  });

  it('starts a fresh Codex conversation when two rollouts of its id exist', () => {
    const codexHome = join(root, 'codex-home');
    for (const day of ['01', '02']) {
      const dir = join(codexHome, 'sessions', '2026', '01', day);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'rollout-2026-01-01T00-00-00-sess-2.jsonl'), '{}\n');
    }

    const launch = build('codex', { resume: 'sess-2', env: { CODEX_HOME: codexHome } });

    expect(launch.args).not.toContain('resume');
    expect(launch.fresh).toBe(true);
  });

  it('starts fresh when the leader names no conversation', () => {
    const launch = build('codex', { env: { CODEX_HOME: join(root, 'codex-home') } });

    expect(launch.args).not.toContain('resume');
    expect(launch.fresh).toBe(true);
  });

  it('installs the push guard for an agent other than Claude and not for Claude', () => {
    const guard = vi.fn(installExternalPushGuard);
    const guardDir = join(stateRoot(), 'external-push-guard', WORKER);

    const codex = build('codex', { installPushGuard: guard });
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ worktree, guardDir }));
    expect(codex.env.GIT_CONFIG_COUNT).toBeDefined();
    expect(Object.values(codex.env)).toContain(guardDir);
    expect(existsSync(join(guardDir, 'pre-push'))).toBe(true);
    expect(readdirSync(guardDir).length).toBeGreaterThan(0);

    guard.mockClear();
    const claude = build('claude', { installPushGuard: guard });
    expect(guard).not.toHaveBeenCalled();
    expect(claude.env).not.toHaveProperty('GIT_CONFIG_COUNT');
  });
});
