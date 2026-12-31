/**
 * A task longer than the 255 characters of a System.Title: the push creates the work item with the title cut to 255 characters and the
 * whole text in System.Description, and the pull that follows finds the linked work item by its id, so it creates no second task and
 * leaves the local text whole. The service is a fake on the loopback interface; nothing reaches a real endpoint.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../../../cli/commands/tasks.js';
import { contentKey } from '../links.js';
import { type FakeAdo, type FakeRequest, type FakeResponse, startFakeAdo } from './fake-ado.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PAT = 'pat-long-title-test-1122334455';
const PROJECT = 'Alpha';
const LONG = 'abcdefghij'.repeat(40);

interface Remote {
  id: number;
  title: string;
  description: string | undefined;
  state: string;
}

let TMP: string;
let counter = 0;
let HOME: string;
let CWD: string;
let LOGS: string;
let server: FakeAdo;
let remote: Map<number, Remote>;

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

const session = () => `long-${process.pid}-${++counter}`;
const linksFile = (sid: string) => join(LOGS, 'ado', sid, 'main.links.json');

function saveList(sid: string, items: Array<{ content: string; status: string }>) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, edited_by: 'user' }, processEnv());
}

function mainList(sid: string) {
  return L.readList(sid, L.MAIN, processEnv())?.items ?? [];
}

const push = (sid: string) => tasksCommand(['ado', 'push'], { session: sid, cwd: CWD, processEnv: processEnv(), ado: {} });
const pull = (sid: string) => tasksCommand(['ado', 'pull'], { session: sid, cwd: CWD, processEnv: processEnv(), ado: {} });

/** The fields of a create request, from its JSON Patch body. */
function createdFields(request: FakeRequest): Record<string, string> {
  const ops = request.body as Array<{ path: string; value: string }>;
  return Object.fromEntries(ops.map((op): [string, string] => [op.path.replace('/fields/', ''), op.value]));
}

/**
 * A service that keeps the work items it creates: a create stores its fields and answers with a new id in state New; a state write moves
 * the stored item; the query answers with every stored id, and the batch read answers with the stored title and state.
 */
function serviceRoute(): (request: FakeRequest) => FakeResponse | undefined {
  return (request) => {
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/workitems/$Task`) {
      const fields = createdFields(request);
      const id = 100 + remote.size;
      remote.set(id, { id, title: fields['System.Title'], description: fields['System.Description'], state: 'New' });
      return { status: 200, json: { id, rev: 1, fields: {} } };
    }
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/wiql`) {
      return { status: 200, json: { workItems: [...remote.keys()].map((id) => ({ id, url: '' })) } };
    }
    if (request.method === 'GET' && request.path === `/${PROJECT}/_apis/wit/workitems`) {
      const ids = (request.query.get('ids') ?? '').split(',').map(Number);
      const value = ids.flatMap((id) => {
        const item = remote.get(id);
        if (item === undefined) return [];
        return [
          {
            id,
            rev: 1,
            fields: {
              'System.Title': item.title,
              'System.Description': item.description,
              'System.State': item.state,
              'System.ChangedDate': '2026-12-31T10:00:00Z',
            },
          },
        ];
      });
      return { status: 200, json: { count: value.length, value } };
    }
    if (request.method === 'PATCH' && request.path.startsWith(`/${PROJECT}/_apis/wit/workitems/`)) {
      const id = Number(request.path.split('/').pop());
      const item = remote.get(id);
      if (item === undefined) return undefined;
      item.state = createdFields(request)['System.State'];
      return { status: 200, json: { id, rev: 2, fields: {} } };
    }
    return undefined;
  };
}

const writes = () => server.requests.filter((request) => request.method !== 'GET' && !request.path.endsWith('/wit/wiql'));

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-ado-long-title-'));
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
  remote = new Map();
  server = await startFakeAdo(serviceRoute());
});

afterEach(async () => {
  await server.close();
});

describe('a task longer than the title of a work item', () => {
  it('push creates one work item: the title is the first 255 characters, the description the whole text', async () => {
    const sid = session();
    saveList(sid, [{ content: LONG, status: 'pending' }]);

    const result = await push(sid);

    expect(result.code).toBe(0);
    const creates = writes().filter((request) => request.method === 'POST');
    expect(creates).toHaveLength(1);
    const fields = createdFields(creates[0]);
    expect(fields['System.Title']).toBe(LONG.slice(0, 255));
    expect(fields['System.Description']).toBe(LONG);
    expect(remote.size).toBe(1);
    // the list starts the only open task (normalizeInProgress), so the push moves the new work item to Active: a state write on that item only
    const moves = writes().filter((request) => request.method === 'PATCH');
    expect(moves.map((request) => [request.path, request.body])).toEqual([
      [`/${PROJECT}/_apis/wit/workitems/100`, [{ op: 'add', path: '/fields/System.State', value: 'Active' }]],
    ]);
  });

  it('a pull after the push adds no task and leaves the local text whole; a second push sends nothing', async () => {
    const sid = session();
    saveList(sid, [{ content: LONG, status: 'pending' }]);
    await push(sid);
    const creates = writes().length;

    const pulled = await pull(sid);

    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('0 added');
    expect(remote.size).toBe(1);
    expect(mainList(sid)).toEqual([{ content: LONG, status: 'in_progress' }]);
    const links = Object.values(JSON.parse(readFileSync(linksFile(sid), 'utf8')).links) as Array<{ id: number }>;
    expect(links.map((link) => link.id)).toEqual([100]);

    const again = await push(sid);

    expect(again.code).toBe(0);
    expect(writes()).toHaveLength(creates);
  });

  it('a pull of a work item with no saved link links it to the task its title cuts: no second task, the text whole', async () => {
    const sid = session();
    saveList(sid, [{ content: LONG, status: 'pending' }]);
    // the work item is already Active, as the list's in_progress task is: a state that agrees with the list is no conflict
    remote.set(100, { id: 100, title: LONG.slice(0, 255), description: LONG, state: 'Active' });

    const pulled = await pull(sid);

    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('0 added');
    expect(mainList(sid)).toEqual([{ content: LONG, status: 'in_progress' }]);
    const links = Object.values(JSON.parse(readFileSync(linksFile(sid), 'utf8')).links) as Array<{ id: number }>;
    expect(links.map((link) => link.id)).toEqual([100]);

    const pushed = await push(sid);

    expect(pushed.code).toBe(0);
    expect(writes()).toHaveLength(0);
    expect(remote.size).toBe(1);
  });

  it('a pull of a work item whose title cuts two tasks of the list links the one its description is, and no other', async () => {
    const sid = session();
    saveList(sid, [{ content: LONG, status: 'pending' }, { content: `${LONG}x`, status: 'pending' }]);
    remote.set(100, { id: 100, title: LONG.slice(0, 255), description: `${LONG}x`, state: 'New' });

    const pulled = await pull(sid);

    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('0 added');
    expect(pulled.stdout).not.toContain('matches');
    expect(mainList(sid)).toEqual([{ content: LONG, status: 'in_progress' }, { content: `${LONG}x`, status: 'pending' }]);
    const links = JSON.parse(readFileSync(linksFile(sid), 'utf8')).links;
    expect(Object.keys(links)).toEqual([contentKey(`${LONG}x`)]);
    expect(links[contentKey(`${LONG}x`)].id).toBe(100);
  });

  it('a work item with the cut title of a long task and another description takes neither its link nor its status', async () => {
    const sid = session();
    saveList(sid, [{ content: LONG, status: 'pending' }]);
    remote.set(100, { id: 100, title: LONG.slice(0, 255), description: 'another task', state: 'Closed' });

    const pulled = await pull(sid);

    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('1 added');
    expect(mainList(sid)).toEqual([
      { content: LONG, status: 'in_progress' },
      { content: LONG.slice(0, 255), status: 'completed' },
    ]);
    const links = JSON.parse(readFileSync(linksFile(sid), 'utf8')).links;
    expect(Object.keys(links)).toEqual([contentKey(LONG.slice(0, 255))]);
    expect(links[contentKey(LONG.slice(0, 255))].id).toBe(100);
  });

  it('a pull links the task of a long text whose description the service keeps as HTML: markup and entities are read back', async () => {
    const text = `${'a'.repeat(250)} & <b>\n${'c'.repeat(20)}`;
    const first = session();
    saveList(first, [{ content: text, status: 'pending' }]);
    expect((await push(first)).code).toBe(0);
    const second = session();
    saveList(second, [{ content: text, status: 'pending' }]);

    const pulled = await pull(second);

    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('0 added');
    expect(mainList(second)).toEqual([{ content: text, status: 'in_progress' }]);
    const links = JSON.parse(readFileSync(linksFile(second), 'utf8')).links;
    expect(Object.keys(links)).toEqual([contentKey(text)]);
    expect(links[contentKey(text)].id).toBe(100);
  });

  it('cuts the title before a surrogate pair, so no lone half of it is sent', async () => {
    const sid = session();
    const text = `${'a'.repeat(254)}\u{1F600}${'b'.repeat(10)}`;
    saveList(sid, [{ content: text, status: 'pending' }]);

    const result = await push(sid);

    expect(result.code).toBe(0);
    const title = createdFields(writes()[0])['System.Title'];
    expect(title).toBe('a'.repeat(254));
    expect(createdFields(writes()[0])['System.Description']).toBe(text);
  });

  it('a text of exactly 255 characters is the title alone, as before', async () => {
    const sid = session();
    const text = 'c'.repeat(255);
    saveList(sid, [{ content: text, status: 'pending' }]);

    const result = await push(sid);

    expect(result.code).toBe(0);
    expect(writes()[0].body).toEqual([{ op: 'add', path: '/fields/System.Title', value: text }]);
  });
});
