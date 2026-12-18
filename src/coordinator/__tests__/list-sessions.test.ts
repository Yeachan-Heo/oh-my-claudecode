import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callCoordinatorTool, coordinatorToolDefinitions } from '../tools.js';

// A stand-in for the claude command: `agents --json` prints two sessions in the shape named by FAKE_SHAPE.
const SESSIONS = [
  { id: '7c5dcf5d', sessionId: '7c5dcf5d-1111-4222-8333-444455556666', name: 'alpha', state: 'done', status: 'idle' },
  { id: 'a1b2c3d4', name: 'beta', state: 'working', status: 'busy' },
];
const FAKE = `#!/usr/bin/env node
const shape = process.env.FAKE_SHAPE;
const sessions = ${JSON.stringify(SESSIONS)};
if (process.argv[2] === 'agents' && process.argv[3] === '--json') {
  const body = shape === 'array' ? sessions : shape === 'agents' ? { agents: sessions } : { sessions };
  process.stdout.write(JSON.stringify(body));
}
`;

let root: string;
let starter: string;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-list-'));
  mkdirSync(join(root, 'state'), { recursive: true });
  starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  setEnv({ OMC_HOME: root, OMC_JEV_SESSION_STARTER: starter });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('list_sessions and read_status', () => {
  it.each(['array', 'agents', 'sessions'])('lists the two host sessions in the %s output shape', async (shape) => {
    setEnv({ FAKE_SHAPE: shape });
    const result = await callCoordinatorTool('list_sessions', {});
    expect(result).toMatchObject({ ok: true, operation: 'list_sessions' });
    const sessions = (result as { data: { sessions: Array<{ id: string; state: string; registered: boolean }> } }).data.sessions;
    expect(sessions.map((s) => [s.id, s.state, s.registered])).toEqual([
      ['7c5dcf5d', 'done', false],
      ['a1b2c3d4', 'working', false],
    ]);
  });

  it('reads one session by its short id, and a missing session gives session_not_found', async () => {
    setEnv({ FAKE_SHAPE: 'agents' });
    const found = await callCoordinatorTool('read_status', { session: 'a1b2c3d4' });
    expect(found).toMatchObject({ ok: true, data: { session: { id: 'a1b2c3d4', state: 'working' } } });
    const missing = await callCoordinatorTool('read_status', { session: 'nope' });
    expect(missing).toMatchObject({ ok: false, operation: 'read_status', error: { code: 'session_not_found' } });
  });

  it('reports a failing host read as an envelope error, not a thrown exception', async () => {
    setEnv({ OMC_JEV_SESSION_STARTER: join(root, 'no-such-claude') });
    const result = await callCoordinatorTool('list_sessions', {});
    expect(result).toMatchObject({ ok: false, operation: 'list_sessions', error: { code: 'host_read_failed' } });
    setEnv({ OMC_JEV_SESSION_STARTER: starter });
  });

  it('the listed tools are read-only without OMC_COORDINATOR_MCP_MUTATIONS, and a change tool is refused without it', async () => {
    const names = coordinatorToolDefinitions({ mutations: false }).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['omc_coordinator_list_sessions', 'omc_coordinator_read_status']));
    expect(names.every((name) => !['omc_coordinator_start_session', 'omc_coordinator_stop_session', 'omc_coordinator_send_prompt'].includes(name))).toBe(true);
    const refused = await callCoordinatorTool('start_session', { cwd: root, prompt: 'x' }, { mutations: false });
    expect(refused).toMatchObject({ ok: false, error: { code: 'mutations_disabled' } });
  });
});
