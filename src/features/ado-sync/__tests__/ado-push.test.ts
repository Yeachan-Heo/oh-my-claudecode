/**
 * `omc tasks ado push` (03.2) and the retry rules of the client. The service is a fake on the loopback interface; each case checks which
 * requests reached it. Nothing reaches a real endpoint.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../../../cli/commands/tasks.js';
import { AdoClient, AdoError } from '../client.js';
import type { AdoFlags } from '../command.js';
import { contentKey } from '../links.js';
import { type FakeAdo, type FakeRequest, type FakeResponse, startFakeAdo } from './fake-ado.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PAT = 'pat-push-test-9876543210';
const PROJECT = 'Alpha';

let TMP: string;
let counter = 0;
let HOME: string;
let CWD: string;
let LOGS: string;
let server: FakeAdo;
let nextId: number;

type Item = { content: string; status: string };
type Override = (request: FakeRequest) => FakeResponse | undefined;

function processEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    OMC_TASK_ADO: '1',
    OMC_TASK_LIST: '1',
    OMC_TASK_LIST_LOG_DIR: LOGS,
    HOME,
    AZURE_DEVOPS_URL: server.url,
    AZURE_DEVOPS_PAT: PAT,
    AZURE_DEVOPS_PROJECT: PROJECT,
    ...extra,
  };
}

const session = () => `push-${process.pid}-${++counter}`;

/** Replaces the main list of the session with these items, as the task list tool does. */
function saveList(sid: string, items: Item[]) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, edited_by: 'user' }, processEnv());
}

function push(sid: string, flags: AdoFlags = {}) {
  return tasksCommand(['ado', 'push'], { session: sid, cwd: CWD, processEnv: processEnv(), ado: flags });
}

/** A service that creates work items with ids from 100 and accepts every update; the overrides answer first when they return something. */
function serviceRoute(overrides: { post?: Override; patch?: Override } = {}): (request: FakeRequest) => FakeResponse | undefined {
  return (request) => {
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/workitems/$Task`) {
      const override = overrides.post?.(request);
      if (override) return override;
      const id = nextId;
      nextId += 1;
      return { status: 200, json: { id, rev: 1, fields: {} } };
    }
    if (request.method === 'PATCH' && request.path.startsWith(`/${PROJECT}/_apis/wit/workitems/`)) {
      const override = overrides.patch?.(request);
      if (override) return override;
      return { status: 200, json: { id: Number(request.path.split('/').pop()), rev: 2, fields: {} } };
    }
    return undefined;
  };
}

const writes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET');
const linksFile = (sid: string) => join(LOGS, 'ado', sid, 'main.links.json');

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-ado-push-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(async () => {
  const dir = join(TMP, `case-${++counter}`);
  HOME = join(dir, 'home');
  CWD = join(dir, 'project');
  LOGS = join(dir, 'logs');
  mkdirSync(HOME, { recursive: true });
  mkdirSync(CWD, { recursive: true });
  nextId = 100;
  server = await startFakeAdo(serviceRoute());
});

afterEach(async () => {
  await server.close();
});

describe('omc tasks ado push', () => {
  it('creates a Task per item and moves the items that are not new to their state', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'pending' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'completed' },
    ]);

    const result = await push(sid);

    expect(result.code).toBe(0);
    const sent = writes(server.requests);
    expect(sent.filter((request) => request.method === 'POST')).toHaveLength(3);
    expect(sent.filter((request) => request.method === 'PATCH').map((request) => request.body)).toEqual([
      [{ op: 'add', path: '/fields/System.State', value: 'Active' }],
      [{ op: 'add', path: '/fields/System.State', value: 'Closed' }],
    ]);
    expect(sent[0].body).toEqual([{ op: 'add', path: '/fields/System.Title', value: 'Alpha' }]);
    expect(sent[0].headers['content-type']).toBe('application/json-patch+json');
    expect(sent[0].path).toBe(`/${PROJECT}/_apis/wit/workitems/$Task`);
  });

  it('sends nothing on a second run when nothing changed', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }, { content: 'Beta', status: 'in_progress' }]);
    await push(sid);
    const before = server.requests.length;

    const result = await push(sid);

    expect(result.code).toBe(0);
    expect(writes(server.requests.slice(before))).toHaveLength(0);
  });

  it('sends one update when one item becomes completed', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }]);
    await push(sid);
    const before = server.requests.length;
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'completed' }]);

    await push(sid);

    const sent = writes(server.requests.slice(before));
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('PATCH');
    expect(sent[0].body).toEqual([{ op: 'add', path: '/fields/System.State', value: 'Closed' }]);
  });

  it('sends no write with --dry-run and says what it would do', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }]);

    const result = await push(sid, { dryRun: true });

    expect(result.code).toBe(0);
    expect(writes(server.requests)).toHaveLength(0);
    expect(result.stdout).toContain('Alpha');
    expect(result.stdout).toContain('Active');
  });

  it('makes one attempt at a create that the service answers with 503, and reports it', async () => {
    await server.close();
    server = await startFakeAdo(serviceRoute({ post: () => ({ status: 503, json: { message: 'busy' } }) }));
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);

    const result = await push(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('503');
    expect(result.stdout).toContain('Alpha');
    expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('does not create a work item twice when the link is saved and the state write after it fails', async () => {
    await server.close();
    let patchFails = true;
    server = await startFakeAdo(serviceRoute({ patch: () => (patchFails ? { status: 500, json: { message: 'boom' } } : undefined) }));
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }]);

    const first = await push(sid);
    patchFails = false;
    const second = await push(sid);

    expect(first.code).toBe(1);
    expect(second.code).toBe(0);
    expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(server.requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
  });

  it('makes one attempt at a state write that the service answers with 503', async () => {
    await server.close();
    server = await startFakeAdo(serviceRoute({ patch: () => ({ status: 503, json: { message: 'busy' } }) }));
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }]);

    const result = await push(sid);

    expect(result.code).toBe(1);
    expect(server.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('stops with a refusal, and sends nothing, when the link file cannot be read', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    mkdirSync(join(LOGS, 'ado', sid), { recursive: true });
    writeFileSync(linksFile(sid), '{ not json');

    const result = await push(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('the link file is not readable');
    expect(writes(server.requests)).toHaveLength(0);
    expect(readFileSync(linksFile(sid), 'utf8')).toBe('{ not json');
  });

  const KEY = contentKey('Alpha');
  const GOOD_LINK = { id: 1, rev: 2, status: 'pending', state: 'New' };
  const withLink = (link: unknown) => ({ syncs_since_reconcile: 0, links: { [KEY]: link } });
  const BROKEN_LINK_FILES: Array<[string, unknown]> = [
    ['an array', []],
    ['links that are an array', { syncs_since_reconcile: 0, links: [] }],
    ['a null link', withLink(null)],
    ['a link that is an array', withLink([])],
    ['an id of zero', withLink({ ...GOOD_LINK, id: 0 })],
    ['a negative id', withLink({ ...GOOD_LINK, id: -1 })],
    ['a fractional id', withLink({ ...GOOD_LINK, id: 1.5 })],
    ['an id that is text', withLink({ ...GOOD_LINK, id: '1' })],
    ['a rev of zero', withLink({ ...GOOD_LINK, rev: 0 })],
    ['no rev', withLink({ id: 1, status: 'pending', state: 'New' })],
    ['an unknown status', withLink({ ...GOOD_LINK, status: 'done' })],
    ['a state that is not text', withLink({ ...GOOD_LINK, state: 3 })],
    ['a key that is not a content key', { syncs_since_reconcile: 0, links: { Alpha: GOOD_LINK } }],
    ['no syncs counter', { links: { [KEY]: GOOD_LINK } }],
    ['a negative syncs counter', { syncs_since_reconcile: -1, links: { [KEY]: GOOD_LINK } }],
    ['a fractional syncs counter', { syncs_since_reconcile: 0.5, links: { [KEY]: GOOD_LINK } }],
    ['a last_sync that is not text', { syncs_since_reconcile: 0, last_sync: 5, links: { [KEY]: GOOD_LINK } }],
  ];

  it.each(BROKEN_LINK_FILES)('refuses a link file with %s, and sends nothing', async (_label, body) => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    mkdirSync(join(LOGS, 'ado', sid), { recursive: true });
    writeFileSync(linksFile(sid), JSON.stringify(body));

    const result = await push(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('the link file is not readable');
    expect(server.requests).toHaveLength(0);
    expect(readFileSync(linksFile(sid), 'utf8')).toBe(JSON.stringify(body));
  });

  it('does not send abandoned tasks, nor host tasks, and never writes the token into the list or the link file', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Dropped', status: 'abandoned' }, { content: 'Alpha', status: 'in_progress' }]);
    L.recordListCall({
      session_id: sid,
      tool_name: 'TaskCreate',
      tool_input: { subject: 'Host task' },
      tool_response: { task: { id: '7' } },
    }, processEnv());

    const result = await push(sid);

    expect(result.code).toBe(0);
    expect(writes(server.requests).filter((request) => request.method === 'POST').map((request) => request.body)).toEqual([
      [{ op: 'add', path: '/fields/System.Title', value: 'Alpha' }],
    ]);
    expect(readFileSync(join(LOGS, 'lists', sid, 'main.json'), 'utf8')).not.toContain(PAT);
    expect(readFileSync(linksFile(sid), 'utf8')).not.toContain(PAT);
  });

  it('uses the state names of ado.state_map from the token file', async () => {
    const dir = join(HOME, '.omc');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'ado.json');
    writeFileSync(file, JSON.stringify({ pat: PAT, state_map: { in_progress: 'Committed' } }));
    chmodSync(file, 0o600);
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }]);

    const result = await tasksCommand(['ado', 'push'], {
      session: sid,
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_PAT: '' }),
    });

    expect(result.code).toBe(0);
    expect(writes(server.requests).at(-1)?.body).toEqual([{ op: 'add', path: '/fields/System.State', value: 'Committed' }]);
  });

  it('needs a session', async () => {
    const result = await tasksCommand(['ado', 'push'], { cwd: CWD, processEnv: processEnv() });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('--session');
  });
});

describe('Azure DevOps client retries', () => {
  const connection = () => ({
    baseUrl: server.url,
    pat: PAT,
    stateMap: { pending: 'New', in_progress: 'Active', completed: 'Closed' },
    reconcileInterval: 10,
  });

  it('retries a GET that the service answers with 429, after the Retry-After it names', async () => {
    await server.close();
    let calls = 0;
    server = await startFakeAdo(() => {
      calls += 1;
      return calls === 1
        ? { status: 429, json: { message: 'slow down' }, headers: { 'retry-after': '2' } }
        : { status: 200, json: { count: 1, value: [{ name: 'Alpha' }] } };
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');

    try {
      const names = await new AdoClient(connection()).projects();

      expect(names).toEqual(['Alpha']);
      expect(server.requests).toHaveLength(2);
      expect(timers.mock.calls.some(([, ms]) => ms === 2000)).toBe(true);
    } finally {
      timers.mockRestore();
    }
  }, 15_000);

  it('backs off 1 s, then 2 s, between the attempts of a GET that sends no Retry-After', async () => {
    await server.close();
    let calls = 0;
    server = await startFakeAdo(() => {
      calls += 1;
      return calls <= 2
        ? { status: 503, json: { message: 'busy' } }
        : { status: 200, json: { count: 1, value: [{ name: 'Alpha' }] } };
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');

    try {
      await new AdoClient(connection()).projects();

      // The two retries wait within [1000, 1500) and [2000, 3000); a timer outside that range is not the client's backoff.
      const waits = timers.mock.calls.map(([, ms]) => ms as number).filter((ms) => ms >= 1000 && ms < 3000);
      expect(waits).toHaveLength(2);
      expect(waits[0]).toBeGreaterThanOrEqual(1000);
      expect(waits[0]).toBeLessThan(1500);
      expect(waits[1]).toBeGreaterThanOrEqual(2000);
      expect(waits[1]).toBeLessThan(3000);
    } finally {
      timers.mockRestore();
    }
  }, 15_000);

  it('does not wait for a Retry-After longer than 60 s, and names it in the refusal', async () => {
    await server.close();
    server = await startFakeAdo(() => ({ status: 429, json: { message: 'slow down' }, headers: { 'retry-after': '3600' } }));

    await expect(new AdoClient(connection()).projects()).rejects.toThrow('Retry-After 3600 s');
    expect(server.requests).toHaveLength(1);
  }, 15_000);

  it('retries a GET at most three times and then fails with the status', async () => {
    await server.close();
    server = await startFakeAdo(() => ({ status: 500, json: {}, headers: { 'retry-after': '0' } }));

    const attempt = new AdoClient(connection()).projects();

    await expect(attempt).rejects.toBeInstanceOf(AdoError);
    await expect(attempt).rejects.toThrow('500');
    expect(server.requests).toHaveLength(4);
  });

  it('never retries a 404', async () => {
    await server.close();
    server = await startFakeAdo(() => ({ status: 404, json: {} }));

    await expect(new AdoClient(connection()).projects()).rejects.toThrow('404');
    expect(server.requests).toHaveLength(1);
  });
});
