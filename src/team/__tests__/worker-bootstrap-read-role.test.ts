import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateRoleBash } from '../../../scripts/lib/role-bash-guard.mjs';
import { generateWorkerOverlay, writeWorkerOverlay, type WorkerBootstrapParams } from '../worker-bootstrap.js';
import { readShutdownAck } from '../monitor.js';
import { teamReadWorkerHeartbeat, teamReadWorkerStatus } from '../team-ops.js';
import { teamStateRoot } from '../state-paths.js';

const TEAM = 'read-team';
const WORKER = 'worker-1';
const TEAM_API_COMMAND = /`((?:omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api [^`]*)`/g;
// The overlay prints this placeholder for the allowed surface. It is a pattern, not a command, so it is skipped.
const TEAM_API_PLACEHOLDER = /^(?:omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api \.\.\. --json$/;
const TEAM_API_VERBS = [
  'claim-task',
  'mailbox-list',
  'mailbox-mark-delivered',
  'read-task',
  'release-task-claim',
  'renew-task-claim',
  'send-message',
  'transition-task-status',
  'write-task-checkpoint',
];

const SAVED_ENV = ['PATH', 'CLAUDE_PLUGIN_ROOT'] as const;

function readParams(cwd: string, overrides: Partial<WorkerBootstrapParams> = {}): WorkerBootstrapParams {
  return {
    teamName: TEAM,
    workerName: WORKER,
    agentType: 'claude',
    tasks: [{ id: '1', subject: 'Review the change', description: 'Read the diff and write a verdict' }],
    cwd,
    readOnlyRole: true,
    ...overrides,
  };
}

// The placeholders a worker replaces with values. A checkpoint's numbers and payload are not quoted, so its command reads
// as a command only once they hold values.
const PLACEHOLDER_VALUES: Record<string, string> = {
  '<id>': '1',
  '<claim_token>': 'claim-token',
  '<current_task_version>': '1',
  '<next_sequence>': '1',
  '<safe_boundary_json>': '{}',
};

/** Every team API command of the overlay: the inline ones, and the bash blocks with their placeholders filled in. */
function teamApiCommands(overlay: string): string[] {
  const inline = [...overlay.matchAll(TEAM_API_COMMAND)].map((match) => match[1]).filter((command) => !TEAM_API_PLACEHOLDER.test(command));
  const blocks = [...overlay.matchAll(/```bash\n([\s\S]*?)\n```/g)]
    .map((match) => match[1]!)
    .filter((block) => block.includes('team api'))
    .map((block) => block.replace(/<(?:id|claim_token|current_task_version|next_sequence|safe_boundary_json)>/g, (placeholder) => PLACEHOLDER_VALUES[placeholder]!));
  return [...inline, ...blocks];
}

function teamApiVerb(command: string): string {
  return command.match(/ team api (\S+)/)?.[1] ?? '';
}

describe('read-role worker overlay', () => {
  let cwd: string;
  let omcDir: string;
  const saved = new Map<string, string | undefined>();

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-read-role-'));
    omcDir = await mkdtemp(join(tmpdir(), 'omc-read-role-bin-'));
    await writeFile(join(omcDir, 'omc'), '#!/bin/sh\nexit 0\n', 'utf-8');
    await chmod(join(omcDir, 'omc'), 0o755);
    for (const key of SAVED_ENV) saved.set(key, process.env[key]);
  });

  afterEach(async () => {
    for (const key of SAVED_ENV) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    // The team state root is not inside cwd (absPath resolves it through getOmcRoot, which honors OMC_STATE_DIR). A status written by one
    // test must not reach the next, so both team roots of this file are removed too.
    await rm(teamStateRoot(cwd, TEAM), { recursive: true, force: true });
    await rm(teamStateRoot(cwd, 'other-team'), { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
    await rm(omcDir, { recursive: true, force: true });
  });

  it('names the protocol files by absolute path for Edit, and has no mkdir or touch', async () => {
    const overlay = generateWorkerOverlay({ ...readParams(cwd), instructionStateRoot: teamStateRoot(cwd, TEAM) });
    const workerDir = join(teamStateRoot(cwd, TEAM), 'workers', WORKER);

    expect(overlay).not.toMatch(/\bmkdir\b/);
    expect(overlay).not.toMatch(/\btouch\b/);
    expect(overlay).toContain(`Edit ${join(workerDir, 'status.json')} (read it first, then replace its content)`);
    expect(overlay).toContain(`Edit ${join(workerDir, 'heartbeat.json')} (read it first, then replace its content)`);
    expect(overlay).toContain(`Edit ${join(workerDir, 'shutdown-ack.json')} (read it first, then replace its content) with your decision`);
    expect(overlay).toContain(`- ready sentinel: ${join(workerDir, '.ready')}`);
    expect(overlay).not.toMatch(/Write to |Update \//);
  });

  it('lets every team API command of the overlay through the read guard, in the bridge form and the omc form', () => {
    process.env.CLAUDE_PLUGIN_ROOT = '/plugin-root';
    process.env.PATH = '';
    const bridge = teamApiCommands(generateWorkerOverlay(readParams(cwd)));
    expect(bridge.length).toBeGreaterThan(5);
    expect(bridge.map(teamApiVerb)).toEqual(expect.arrayContaining(TEAM_API_VERBS));
    expect(bridge.every((command) => command.startsWith('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api '))).toBe(true);
    for (const command of bridge) expect(evaluateRoleBash(command, 'readonly', { teamApi: true }).ok).toBe(true);

    process.env.PATH = `${omcDir}:${saved.get('PATH') ?? ''}`;
    const omc = teamApiCommands(generateWorkerOverlay(readParams(cwd)));
    expect(omc.length).toBe(bridge.length);
    expect(omc.map(teamApiVerb)).toEqual(expect.arrayContaining(TEAM_API_VERBS));
    expect(omc.every((command) => command.startsWith('omc team api '))).toBe(true);
    for (const command of omc) expect(evaluateRoleBash(command, 'readonly', { teamApi: true }).ok).toBe(true);
  });

  it('creates the protocol files before the launch and keeps the content of a file that exists', async () => {
    await writeWorkerOverlay(readParams(cwd));
    const workerDir = join(teamStateRoot(cwd, TEAM), 'workers', WORKER);

    expect(await readFile(join(workerDir, '.ready'), 'utf-8')).toBe('');
    expect(JSON.parse(await readFile(join(workerDir, 'status.json'), 'utf-8'))).toEqual({ state: 'unknown', updated_at: '' });
    expect(JSON.parse(await readFile(join(workerDir, 'heartbeat.json'), 'utf-8'))).toEqual({});
    expect(JSON.parse(await readFile(join(workerDir, 'shutdown-ack.json'), 'utf-8')).status).toBe('pending');

    await writeFile(join(workerDir, 'status.json'), '{"state":"working"}\n', 'utf-8');
    await writeWorkerOverlay(readParams(cwd));
    expect(await readFile(join(workerDir, 'status.json'), 'utf-8')).toBe('{"state":"working"}\n');
  });

  it('reads the placeholders as no state: no heartbeat, no ack and the unknown status', async () => {
    await writeWorkerOverlay(readParams(cwd));

    expect(await teamReadWorkerHeartbeat(TEAM, WORKER, cwd)).toBeNull();
    expect(await readShutdownAck(TEAM, WORKER, cwd)).toBeNull();
    expect(await teamReadWorkerStatus(TEAM, WORKER, cwd)).toMatchObject({ state: 'unknown' });
  });

  it('keeps the ordinary overlay for a role that is not a read role: mkdir and Write as before, no files created', async () => {
    const params = readParams(cwd, { readOnlyRole: false, teamName: 'other-team' });
    const overlay = generateWorkerOverlay({ ...params, instructionStateRoot: '.omc/state' });
    expect(overlay).toContain('mkdir -p');
    expect(overlay).toContain('Write to ');
    await writeWorkerOverlay(params);
    await expect(readFile(join(teamStateRoot(cwd, 'other-team'), 'workers', WORKER, '.ready'), 'utf-8')).rejects.toThrow();
  });
});
