/**
 * `omc tasks ado sync` (03.4): pull, then push, with the reconciliation scan every ado.reconcile_interval syncs (10 by default) or when
 * --reconcile is given. A work item the service no longer has drops its link and abandons its task. The service is a fake on the
 * loopback interface; nothing reaches a real endpoint.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../../../cli/commands/tasks.js';
import type { AdoFlags } from '../command.js';
import type { AdoConnection } from '../config.js';
import { reconcileLinks } from '../sync.js';
import { type FakeAdo, type FakeRequest, type FakeResponse, startFakeAdo } from './fake-ado.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PAT = 'pat-sync-test-1122334455';
const PROJECT = 'Alpha';

interface Remote {
  id: number;
  rev: number;
  title: string;
  state: string;
  changed: string;
}

let TMP: string;
let counter = 0;
let HOME: string;
let CWD: string;
let LOGS: string;
let server: FakeAdo;
let remote: Map<number, Remote>;
/** Work items the service refuses to return (403). */
let forbidden: Set<number>;
/** A failure the query answers with instead of its ids; null answers normally. */
let failQuery: FakeResponse | null = null;
/** The token cannot list the projects (403): a 404 of a work item is then not a confirmed deletion. */
let projectsDenied = false;
/** The projects the service lists, when the token can list them. */
let projectNames: string[] = [PROJECT];

function processEnv(): NodeJS.ProcessEnv {
  return {
    OMC_TASK_ADO: '1',
    OMC_TASK_LIST: '1',
    OMC_TASK_LIST_LOG_DIR: LOGS,
    HOME,
    AZURE_DEVOPS_URL: server.url,
    AZURE_DEVOPS_PAT: PAT,
    AZURE_DEVOPS_PROJECT: PROJECT,
  };
}

const session = () => `sync-${process.pid}-${++counter}`;

function saveList(sid: string, items: Array<{ content: string; status: string }>) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, edited_by: 'user' }, processEnv());
}

function mainList(sid: string) {
  return L.readList(sid, L.MAIN, processEnv())?.items ?? [];
}

function sync(sid: string, flags: AdoFlags = {}) {
  return tasksCommand(['ado', 'sync'], { session: sid, cwd: CWD, processEnv: processEnv(), ado: flags });
}

const workItem = (r: Remote) => ({
  id: r.id,
  rev: r.rev,
  fields: { 'System.Title': r.title, 'System.State': r.state, 'System.ChangedDate': r.changed },
});

const ONE_ITEM = /^\/Alpha\/_apis\/wit\/workitems\/(\d+)$/;

function serviceRoute(): (request: FakeRequest) => FakeResponse | undefined {
  return (request) => {
    if (request.method === 'GET' && request.path === '/_apis/projects') {
      return projectsDenied
        ? { status: 403, json: { message: 'no access' } }
        : { status: 200, json: { count: projectNames.length, value: projectNames.map((name) => ({ name })) } };
    }
    if (failQuery && request.method === 'POST' && request.path.endsWith('/wit/wiql')) return failQuery;
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/wiql`) {
      return { status: 200, json: { workItems: [...remote.keys()].map((id) => ({ id, url: '' })) } };
    }
    if (request.method === 'GET' && request.path === `/${PROJECT}/_apis/wit/workitems`) {
      const ids = (request.query.get('ids') ?? '').split(',').filter((id) => id !== '').map(Number);
      const value = ids.flatMap((id) => (remote.has(id) ? [workItem(remote.get(id) as Remote)] : []));
      return { status: 200, json: { count: value.length, value } };
    }
    const single = ONE_ITEM.exec(request.path);
    if (request.method === 'GET' && single) {
      const id = Number(single[1]);
      if (forbidden.has(id)) return { status: 403, json: { message: 'no access' } };
      const found = remote.get(id);
      return found ? { status: 200, json: workItem(found) } : { status: 404, json: { message: 'gone' } };
    }
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/workitems/$Task`) {
      return { status: 200, json: { id: 500, rev: 1, fields: {} } };
    }
    if (request.method === 'PATCH') return { status: 200, json: { id: 1, rev: 9, fields: {} } };
    return undefined;
  };
}

const writes = () => server.requests.filter((request) => request.method !== 'GET' && !request.path.endsWith('/wit/wiql'));
const singleReads = () => server.requests.filter((request) => request.method === 'GET' && ONE_ITEM.test(request.path));
const linkFile = (sid: string) => JSON.parse(readFileSync(join(LOGS, 'ado', sid, 'main.links.json'), 'utf8'));
/** Sets the syncs-since-scan counter of the link file, as a run of that many syncs would leave it. */
const setCounter = (sid: string, syncs: number) => writeFileSync(join(LOGS, 'ado', sid, 'main.links.json'), JSON.stringify({ ...linkFile(sid), syncs_since_reconcile: syncs }));
const ONE_SIDED: AdoFlags[] = [{ pullOnly: true }, { pushOnly: true }];

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-ado-sync-'));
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
  remote = new Map([[1, { id: 1, rev: 3, title: 'Alpha', state: 'Active', changed: '2026-12-01T10:00:00Z' }]]);
  forbidden = new Set();
  failQuery = null;
  projectsDenied = false;
  projectNames = [PROJECT];
  server = await startFakeAdo(serviceRoute());
});

afterEach(async () => {
  await server.close();
});

describe('omc tasks ado sync', () => {
  it('pulls first and then pushes: the work item lands in the list, the local task is created', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'completed' }]);

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Local', 'completed'],
      ['Alpha', 'in_progress'],
    ]);
    const posts = writes().filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.body)).toEqual([[{ op: 'add', path: '/fields/System.Title', value: 'Local' }]]);
  });

  it('with --pull-only sends nothing', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'pending' }]);

    const result = await sync(sid, { pullOnly: true });

    expect(result.code).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(mainList(sid).map((item) => item.content)).toEqual(['Local', 'Alpha']);
  });

  it('with --push-only reads nothing from the query and sends the local task', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'completed' }]);

    const result = await sync(sid, { pushOnly: true });

    expect(result.code).toBe(0);
    expect(server.requests.some((request) => request.path.endsWith('/wit/wiql'))).toBe(false);
    expect(writes().filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(mainList(sid).map((item) => item.content)).toEqual(['Local']);
  });

  it('with --dry-run changes neither the list nor the service', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'pending' }]);

    const result = await sync(sid, { dryRun: true });

    expect(result.code).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(mainList(sid).map((item) => item.content)).toEqual(['Local']);
  });

  it('runs the reconciliation scan on the tenth sync and not before, counting syncs in the link file', async () => {
    const sid = session();
    for (let run = 1; run <= 9; run += 1) await sync(sid);
    expect(singleReads()).toHaveLength(0);

    const tenth = await sync(sid);

    expect(singleReads()).toHaveLength(1);
    expect(tenth.stdout).toContain('Reconciled 1 linked work items');

    await sync(sid);

    expect(singleReads()).toHaveLength(1);
  });

  it('runs the reconciliation scan at once with --reconcile', async () => {
    const sid = session();

    const result = await sync(sid, { reconcile: true });

    expect(singleReads()).toHaveLength(1);
    expect(result.stdout).toContain('Reconciled 1 linked work items');
  });

  it.each(ONE_SIDED)('refuses --reconcile with %o before any request', async (flags) => {
    const result = await sync(session(), { ...flags, reconcile: true });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('--reconcile does not apply with --pull-only or --push-only');
    expect(server.requests).toHaveLength(0);
  });

  it.each(ONE_SIDED)('with %o runs no scan at the threshold, reads no link and counts no sync', async (flags) => {
    const sid = session();
    await sync(sid);
    setCounter(sid, 9);
    const before = writes().length;

    const result = await sync(sid, flags);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('Reconciled');
    expect(singleReads()).toHaveLength(0);
    expect(writes()).toHaveLength(before);
    expect(linkFile(sid).syncs_since_reconcile).toBe(9);

    await sync(sid);

    expect(singleReads()).toHaveLength(1);
  });

  it('reads the link file the previous sync wrote, with its last_sync and its counter', async () => {
    const sid = session();
    expect((await sync(sid)).code).toBe(0);
    const file = linkFile(sid);
    expect(file).toEqual(expect.objectContaining({ last_sync: expect.any(String), syncs_since_reconcile: 1 }));
    expect(Object.values(file.links)).toEqual([{ id: 1, rev: 3, status: 'in_progress', state: 'Active' }]);

    const second = await sync(sid);

    expect(second.code).toBe(0);
    expect(second.stdout).not.toContain('not readable');
  });

  it('stops before any request when the link file is not what the sync writes', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'pending' }]);
    mkdirSync(join(LOGS, 'ado', sid), { recursive: true });
    writeFileSync(join(LOGS, 'ado', sid, 'main.links.json'), JSON.stringify({ syncs_since_reconcile: 0, links: [] }));

    const result = await sync(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('the link file is not readable');
    expect(server.requests).toHaveLength(0);
  });

  it('abandons the task of a work item the service no longer has, drops its link, and sends nothing for it', async () => {
    const sid = session();
    await sync(sid);
    remote.delete(1);
    const before = writes().length;

    const result = await sync(sid, { reconcile: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('deleted #1');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('abandoned');
    expect(readFileSync(join(LOGS, 'ado', sid, 'main.links.json'), 'utf8')).not.toContain('"id": 1');
    expect(writes()).toHaveLength(before);
  });

  it('refuses to drop the link of a deleted work item while the list holds host tasks, and keeps the link', async () => {
    const sid = session();
    await sync(sid);
    L.recordListCall({
      session_id: sid,
      tool_name: 'TaskCreate',
      tool_input: { subject: 'Host task' },
      tool_response: { task: { id: '7' } },
    }, processEnv());
    remote.delete(1);
    const before = writes().length;

    const connection: AdoConnection = {
      baseUrl: server.url,
      pat: PAT,
      stateMap: { pending: 'New', in_progress: 'Active', completed: 'Closed' },
      reconcileInterval: 10,
    };
    const result = await reconcileLinks(connection, PROJECT, sid, processEnv(), { dryRun: false, force: true });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('host tasks');
    expect(writes()).toHaveLength(before);
    expect(mainList(sid).some((item) => item.id !== undefined)).toBe(true);
    expect(readFileSync(join(LOGS, 'ado', sid, 'main.links.json'), 'utf8')).toContain('"id": 1');
  });

  it('sends no state write after a pull that keeps one task in progress of two Active work items', async () => {
    remote.set(2, { id: 2, rev: 3, title: 'Beta', state: 'Active', changed: '2026-12-01T12:00:00Z' });
    const sid = session();

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Alpha', 'in_progress'],
      ['Beta', 'pending'],
    ]);
    expect(writes()).toHaveLength(0);
  });

  it('sends no state write after a pull that keeps one task in progress of two New work items', async () => {
    remote = new Map([
      [1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2026-12-01T10:00:00Z' }],
      [2, { id: 2, rev: 3, title: 'Beta', state: 'New', changed: '2026-12-01T12:00:00Z' }],
    ]);
    const sid = session();

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Alpha', 'in_progress'],
      ['Beta', 'pending'],
    ]);
    expect(writes()).toHaveLength(0);
  });

  it('links a task of the same text to its work item on the first sync, and creates no second work item', async () => {
    remote = new Map([[1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2020-01-01T00:00:00Z' }]]);
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'completed' }]);

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(writes().filter((request) => request.method === 'POST')).toHaveLength(0);
    expect(writes().map((request) => request.body)).toEqual([[{ op: 'add', path: '/fields/System.State', value: 'Closed' }]]);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([['Alpha', 'completed']]);
  });

  it('links a title the list cuts to its work item, so a sync creates no second work item', async () => {
    remote = new Map([[1, { id: 1, rev: 3, title: 'x'.repeat(600), state: 'Active', changed: '2026-12-01T10:00:00Z' }]]);
    const sid = session();

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => item.content)).toEqual([`${'x'.repeat(499)}…`]);
    expect(writes()).toHaveLength(0);
  });

  it('keeps the link of a task the reconciliation save starts in another status, so the push sends nothing for it', async () => {
    remote.set(2, { id: 2, rev: 3, title: 'Beta', state: 'New', changed: '2026-12-01T12:00:00Z' });
    const sid = session();
    await sync(sid);
    remote.delete(1);
    const before = writes().length;

    const result = await sync(sid, { reconcile: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('deleted #1');
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Alpha', 'abandoned'],
      ['Beta', 'in_progress'],
    ]);
    expect(writes()).toHaveLength(before);
  });

  it('keeps the local change of a task the save starts in another status, and sends it', async () => {
    remote.set(2, { id: 2, rev: 3, title: 'Beta', state: 'Closed', changed: '2026-12-01T12:00:00Z' });
    const sid = session();
    await sync(sid);
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'Closed', changed: '2026-12-02T10:00:00Z' });
    const before = writes().length;

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Alpha', 'completed'],
      ['Beta', 'in_progress'],
    ]);
    expect(writes().slice(before).map((request) => request.body)).toEqual([[{ op: 'add', path: '/fields/System.State', value: 'Active' }]]);
  });

  it('sends the completion of the first of two tasks of one text, when the second is saved after it', async () => {
    remote.set(1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2026-12-01T10:00:00Z' });
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    await sync(sid);
    saveList(sid, [{ content: 'Alpha', status: 'completed' }, { content: 'Alpha', status: 'pending' }]);
    const before = writes().length;

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(writes().slice(before).map((request) => request.body)).toEqual([[{ op: 'add', path: '/fields/System.State', value: 'Closed' }]]);
  });

  it('links the second of two tasks of one text when the first is abandoned, so a save that starts it sends nothing for it', async () => {
    remote.set(1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2026-12-01T10:00:00Z' });
    remote.set(2, { id: 2, rev: 3, title: 'Zeta', state: 'Active', changed: '2026-12-01T10:00:00Z' });
    const sid = session();
    saveList(sid, [{ content: 'Zeta', status: 'in_progress' }, { content: 'Alpha', status: 'pending' }]);
    await sync(sid);
    saveList(sid, [{ content: 'Zeta', status: 'in_progress' }, { content: 'Alpha', status: 'abandoned' }, { content: 'Alpha', status: 'pending' }]);
    remote.set(2, { id: 2, rev: 4, title: 'Zeta', state: 'Closed', changed: '2026-12-02T10:00:00Z' });
    const before = writes().length;

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Zeta', 'completed'],
      ['Alpha', 'abandoned'],
      ['Alpha', 'in_progress'],
    ]);
    expect(writes().slice(before)).toEqual([]);
  });

  it('takes a state that differs only in letter case as the same state, so a comment keeps the local change', async () => {
    const sid = session();
    await sync(sid);
    saveList(sid, [{ content: 'Alpha', status: 'completed' }]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'active', changed: '2026-12-02T10:00:00Z' });

    const result = await sync(sid, { prefer: ['ado'] });

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([['Alpha', 'completed']]);
    expect(writes().map((request) => request.body)).toEqual([[{ op: 'add', path: '/fields/System.State', value: 'Closed' }]]);
  });

  it('links a title with a colon to its work item, and sends no write', async () => {
    remote = new Map([[1, { id: 1, rev: 3, title: 'Cache key: include locale', state: 'New', changed: '2026-12-01T10:00:00Z' }]]);
    const sid = session();
    await sync(sid);

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid)).toHaveLength(1);
    expect(writes()).toHaveLength(0);
  });

  it('links a title with a trailing space to its work item, and sends no write', async () => {
    remote = new Map([[1, { id: 1, rev: 3, title: 'Alpha ', state: 'Active', changed: '2026-12-01T10:00:00Z' }]]);
    const sid = session();
    await sync(sid);

    const result = await sync(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => item.content)).toEqual(['Alpha']);
    expect(writes()).toHaveLength(0);
  });

  it('keeps the link and the task when the project list does not name the project of the work item, and warns', async () => {
    const sid = session();
    await sync(sid);
    remote.delete(1);
    projectNames = ['Beta'];

    const result = await sync(sid, { reconcile: true });

    expect(result.stdout).toContain('warning #1');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('in_progress');
    expect(readFileSync(join(LOGS, 'ado', sid, 'main.links.json'), 'utf8')).toContain('"id": 1');
  });

  it('keeps the link and the task of a 404 when the token cannot list the project, and warns', async () => {
    const sid = session();
    await sync(sid);
    remote.delete(1);
    projectsDenied = true;

    const result = await sync(sid, { reconcile: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('warning #1');
    expect(result.stdout).not.toContain('deleted #1');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('in_progress');
    expect(readFileSync(join(LOGS, 'ado', sid, 'main.links.json'), 'utf8')).toContain('"id": 1');
  });

  it('reports a work item the token cannot read, and keeps its link and its task', async () => {
    const sid = session();
    await sync(sid);
    forbidden.add(1);

    const result = await sync(sid, { reconcile: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('unreadable #1');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('in_progress');
  });

  it('stops before the push when the pull is refused', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Local', status: 'pending' }]);
    remote = new Map(Array.from({ length: 51 }, (_, index) => [index + 1, { id: index + 1, rev: 1, title: `Task ${index + 1}`, state: 'New', changed: '2026-12-01T00:00:00Z' }]));

    const result = await sync(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('at most 50');
    expect(writes()).toHaveLength(0);
  });

  it('refuses --pull-only together with --push-only', async () => {
    const result = await sync(session(), { pullOnly: true, pushOnly: true });

    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(0);
  });

  it('reports a refused query as a refusal of the sync, and writes nothing', async () => {
    failQuery = { status: 401, json: { message: 'TF400813: the token is not valid' } };
    const sid = session();

    const result = await sync(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Not synced: /);
    expect(writes()).toHaveLength(0);
  });

  it('retries a query that keeps failing with 503 four times, then reports it as a refusal', async () => {
    failQuery = { status: 503, headers: { 'retry-after': '0' }, json: { message: 'unavailable' } };
    const sid = session();

    const result = await sync(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Not synced: /);
    expect(server.requests.filter((request) => request.path.endsWith('/wit/wiql'))).toHaveLength(4);
  });
});
