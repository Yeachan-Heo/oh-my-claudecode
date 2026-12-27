import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent } from '../../../scripts/lib/coordinator-events.mjs';
import { readEvents } from '../events.js';
import { callCoordinatorTool } from '../tools.js';
import { coordinatorStateDir } from '../paths.js';
import { deliverWebhookEvents, webhookTargetOf } from '../webhook.js';

// delegate_plan and delegate_execute are start_session with a fixed first prompt; the webhook posts new events to a URL.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(argv) + '\\n');
if (argv.includes('--bg')) process.stdout.write('backgrounded \\u00b7 abc12345\\n');
`;

const CALL = { mutations: true };
let root: string;
let project: string;
let argvLog: string;
const saved: Record<string, string | undefined> = {};

function startRuns(): string[][] {
  if (!existsSync(argvLog)) return [];
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-delegate-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  const config = join(root, 'claude-config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, '.claude.json'), JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }));
  const starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  argvLog = join(root, 'argv.log');
  for (const [key, value] of Object.entries({
    OMC_HOME: join(root, 'omc-home'),
    CLAUDE_CONFIG_DIR: config,
    OMC_JEV_SESSION_STARTER: starter,
    OMC_COORDINATOR_MCP_ROOTS: root,
    ARGV_LOG: argvLog,
  })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('delegate_plan and delegate_execute', () => {
  it('delegate_plan starts a session whose first prompt is the ralplan command for the task', async () => {
    const result = await callCoordinatorTool('delegate_plan', { cwd: project, task: 'add a cache', permission_mode: 'plan' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { id: 'abc12345', after_seq: 0 } });
    const [argv] = startRuns();
    expect(argv.at(-1)).toBe('/oh-my-claudecode:ralplan add a cache');
    expect(argv).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
  });

  it('a repeated idempotency key replays the first start: no second start, replayed true and no turn id', async () => {
    const first = await callCoordinatorTool('delegate_plan', { cwd: project, task: 'add a cache', idempotency_key: 'k-replay' }, CALL);
    const second = await callCoordinatorTool('delegate_plan', { cwd: project, task: 'add a cache', idempotency_key: 'k-replay' }, CALL);
    expect(first).toMatchObject({ ok: true, data: { replayed: false, after_seq: 0 } });
    expect(second).toMatchObject({ ok: true, data: { replayed: true, after_seq: null } });
    expect((second as { data: { id: string } }).data.id).toBe((first as { data: { id: string } }).data.id);
    expect(startRuns()).toHaveLength(1);
  });

  it('delegate_execute starts a session that carries out the plan file it names, as the absolute path', async () => {
    mkdirSync(join(project, '.omc', 'plans'), { recursive: true });
    writeFileSync(join(project, '.omc', 'plans', 'cache.md'), '# cache\n');
    const result = await callCoordinatorTool('delegate_execute', { cwd: project, plan_path: 'plans/cache.md' }, CALL);
    expect(result).toMatchObject({ ok: true });
    expect(startRuns()[0].at(-1)).toContain(join(project, '.omc', 'plans', 'cache.md'));
  });

  it('delegate_execute refuses a plan file that is not there, before any start', async () => {
    expect(await callCoordinatorTool('delegate_execute', { cwd: project, plan_path: 'plans/none.md' }, CALL)).toMatchObject({ error: { code: 'file_not_found' } });
    expect(startRuns()).toHaveLength(0);
  });

  it('delegate_execute refuses a cwd outside the roots as root_not_allowed, before it looks for the plan file', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'coordinator-delegate-outside-'));
    try {
      expect(await callCoordinatorTool('delegate_execute', { cwd: outsideDir, plan_path: 'plans/none.md' }, CALL)).toMatchObject({ error: { code: 'root_not_allowed' } });
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
    expect(startRuns()).toHaveLength(0);
  });

  it('a delegation with no task or plan is refused before any start', async () => {
    expect(await callCoordinatorTool('delegate_plan', { cwd: project, task: '' }, CALL)).toMatchObject({ error: { code: 'task_required' } });
    expect(await callCoordinatorTool('delegate_execute', { cwd: project }, CALL)).toMatchObject({ error: { code: 'plan_path_required' } });
    expect(startRuns()).toHaveLength(0);
  });
});

describe('webhook of new events', () => {
  let server: Server;
  let url: string;
  const received: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        received.push(JSON.parse(body) as Record<string, unknown>);
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/hook`;
  });

  afterAll(() => {
    server.close();
  });

  it('accepts https and loopback http, and refuses any other http address', () => {
    expect(webhookTargetOf({ OMC_COORDINATOR_MCP_WEBHOOK_URL: 'https://example.com/h' })).toBe('https://example.com/h');
    expect(webhookTargetOf({ OMC_COORDINATOR_MCP_WEBHOOK_URL: url })).toBe(url);
    expect(() => webhookTargetOf({ OMC_COORDINATOR_MCP_WEBHOOK_URL: 'http://example.com/h' })).toThrow(/the webhook needs https/);
  });

  it('posts each new event once to the receiver', async () => {
    const key = 'webhook-key';
    appendCoordinatorEvent(key, { type: 'status', session_id: 's1', note: 'one' });
    const delivered = await deliverWebhookEvents(url, [key]);
    expect(delivered).toBe(1);
    await deliverWebhookEvents(url, [key]);
    expect(received.filter((body) => body.type === 'status')).toHaveLength(1);
    expect(readEvents(key, 0, 10)).toHaveLength(1);
  });
});
