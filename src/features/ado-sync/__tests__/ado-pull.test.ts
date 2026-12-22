/**
 * `omc tasks ado pull` (03.3): the work items of the query become tasks of the main list, a linked task follows the service, and a
 * change on both sides is a conflict decided by --prefer-newer (default), --prefer-local or --prefer-ado. The service is a fake on the
 * loopback interface; nothing reaches a real endpoint.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../../../cli/commands/tasks.js';
import { contentKey } from '../links.js';
import type { AdoFlags } from '../command.js';
import { type FakeAdo, type FakeRequest, type FakeResponse, startFakeAdo } from './fake-ado.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PAT = 'pat-pull-test-5566778899';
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
/** The ids the query returns; null returns every work item the service holds. */
let queried: number[] | null;
/** A failure the query answers with instead of its ids; null answers normally. */
let failQuery: FakeResponse | null = null;
/** Runs when a query reaches the service, before it is answered. */
let onQuery: (() => void) | null = null;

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

const session = () => `pull-${process.pid}-${++counter}`;
const linksFile = (sid: string) => join(LOGS, 'ado', sid, 'main.links.json');

function saveList(sid: string, items: Array<{ content: string; status: string }>) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, edited_by: 'user' }, processEnv());
}

function mainList(sid: string) {
  return L.readList(sid, L.MAIN, processEnv())?.items ?? [];
}

function pull(sid: string, flags: AdoFlags = {}) {
  return tasksCommand(['ado', 'pull'], { session: sid, cwd: CWD, processEnv: processEnv(), ado: flags });
}

const workItem = (r: Remote) => ({
  id: r.id,
  rev: r.rev,
  fields: { 'System.Title': r.title, 'System.State': r.state, 'System.ChangedDate': r.changed },
});

/** The service: the query answers with the ids in `queried` (or all of them), the batch read with the work items of the ids asked for. */
function serviceRoute(): (request: FakeRequest) => FakeResponse | undefined {
  return (request) => {
    if (request.method === 'POST' && request.path.endsWith('/wit/wiql')) onQuery?.();
    if (failQuery && request.method === 'POST' && request.path.endsWith('/wit/wiql')) return failQuery;
    if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/wiql`) {
      const ids = queried ?? [...remote.keys()];
      return { status: 200, json: { workItems: ids.map((id) => ({ id, url: '' })) } };
    }
    if (request.method === 'GET' && request.path === `/${PROJECT}/_apis/wit/workitems`) {
      const ids = (request.query.get('ids') ?? '').split(',').filter((id) => id !== '').map(Number);
      const value = ids.flatMap((id) => (remote.has(id) ? [workItem(remote.get(id) as Remote)] : []));
      return { status: 200, json: { count: value.length, value } };
    }
    return undefined;
  };
}

const wiqlQueries = () => server.requests
  .filter((request) => request.method === 'POST' && request.path.endsWith('/wit/wiql'))
  .map((request) => (request.body as { query: string }).query);

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-ado-pull-'));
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
  remote = new Map([
    [1, { id: 1, rev: 3, title: 'Alpha', state: 'Active', changed: '2026-12-01T10:00:00Z' }],
    [2, { id: 2, rev: 2, title: 'Beta', state: 'Closed', changed: '2026-12-01T11:00:00Z' }],
    [3, { id: 3, rev: 1, title: 'Gamma', state: 'Removed', changed: '2026-12-01T12:00:00Z' }],
  ]);
  queried = null;
  failQuery = null;
  onQuery = null;
  server = await startFakeAdo(serviceRoute());
});

afterEach(async () => {
  await server.close();
});

describe('omc tasks ado pull', () => {
  it('adds each work item of the query as a task, in the status its state stands for; an unknown state is pending', async () => {
    const sid = session();

    const result = await pull(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Alpha', 'in_progress'],
      ['Beta', 'completed'],
      ['Gamma', 'pending'],
    ]);
    expect(wiqlQueries()[0]).toContain("[System.TeamProject] = 'Alpha'");
    expect(wiqlQueries()[0]).toContain('[System.IsDeleted] = false');
    expect(wiqlQueries()[0]).not.toContain('[System.ChangedDate] >=');
  });

  it('narrows the query with the filters', async () => {
    const sid = session();

    await pull(sid, { areaPath: 'Alpha\\Team', types: 'Bug,Task', states: 'New,Active' });

    expect(wiqlQueries()[0]).toContain("[System.AreaPath] UNDER 'Alpha\\Team'");
    expect(wiqlQueries()[0]).toContain("[System.WorkItemType] IN ('Bug', 'Task')");
    expect(wiqlQueries()[0]).toContain("[System.State] IN ('New', 'Active')");
  });

  it('reads from the UTC day before the last sync on the next pull with the same filters', async () => {
    const sid = session();
    const filters = { areaPath: 'Alpha\\Team', states: 'New,Active' };
    await pull(sid, filters);

    await pull(sid, filters);

    const lastSync = JSON.parse(readFileSync(linksFile(sid), 'utf8')).last_sync as string;
    expect(lastSync).toBeTypeOf('string');
    const day = new Date(Date.parse(lastSync) - 86_400_000).toISOString().slice(0, 10);
    expect(wiqlQueries()[1]).toContain(`[System.ChangedDate] >= '${day}'`);
  });

  it('reads the whole query, with no ChangedDate, when the filters differ from the last pull', async () => {
    const sid = session();
    await pull(sid, { areaPath: 'Alpha\\Team' });

    await pull(sid, { areaPath: 'Beta\\Team' });
    await pull(sid);

    expect(wiqlQueries()[1]).toContain("[System.AreaPath] UNDER 'Beta\\Team'");
    expect(wiqlQueries()[1]).not.toContain('[System.ChangedDate] >=');
    expect(wiqlQueries()[2]).not.toContain('[System.ChangedDate] >=');
  });

  it('refuses a filter with a quote in it, before any request', async () => {
    const result = await pull(session(), { types: "Bug'; DROP" });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('invalid');
    expect(server.requests).toHaveLength(0);
  });

  it('takes the state of the service for a linked task that changed only there', async () => {
    const sid = session();
    await pull(sid);
    remote.set(1, { ...(remote.get(1) as Remote), rev: 4, state: 'Closed' });

    const result = await pull(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('completed');
  });

  it('keeps a local change that is newer than the service change with --prefer-newer, and says so', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'New', changed: '2020-01-01T00:00:00Z' });

    const result = await pull(sid, { prefer: ['newer'] });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('conflict');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('completed');
  });

  it('takes the service change over a newer local change with --prefer-ado', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'New', changed: '2020-01-01T00:00:00Z' });

    await pull(sid, { prefer: ['ado'] });

    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('pending');
  });

  it('keeps the local change with --prefer-local even when the service change is newer', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'New', changed: '2099-01-01T00:00:00Z' });

    await pull(sid, { prefer: ['local'] });

    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('completed');
  });

  it('takes the service change when it is newer, with no preference flag (the default is newer)', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'New', changed: '2099-01-01T00:00:00Z' });

    const result = await pull(sid, {});

    expect(result.stdout).toContain('took the service state New');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('pending');
  });

  it('keeps a task the agent adds while the pull waits for the service', async () => {
    const sid = session();
    await pull(sid);
    onQuery = () => {
      saveList(sid, [
        { content: 'Alpha', status: 'completed' },
        { content: 'Beta', status: 'completed' },
        { content: 'Gamma', status: 'pending' },
        { content: 'Agent task', status: 'pending' },
      ]);
      // the service changes while the pull waits, so the pull saves the list: the save must keep the agent's task
      remote.set(2, { id: 2, rev: 3, title: 'Beta', state: 'Active', changed: '2026-12-02T00:00:00Z' });
    };

    const result = await pull(sid);
    onQuery = null;

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => item.content)).toContain('Agent task');
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('completed');
    expect(mainList(sid).find((item) => item.content === 'Beta')?.status).toBe('in_progress');
  });

  it('keeps the local change when the service changed only its revision (a comment), not its state', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'Active', changed: '2099-01-01T00:00:00Z' });

    const result = await pull(sid);

    expect(result.code).toBe(0);
    expect(mainList(sid).find((item) => item.content === 'Alpha')?.status).toBe('completed');
  });

  it('keeps the status of the link when a conflict is kept local, so the next push still sends the local status', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'completed' },
      { content: 'Gamma', status: 'pending' },
    ]);
    remote.set(1, { id: 1, rev: 4, title: 'Alpha', state: 'New', changed: '2099-01-01T00:00:00Z' });

    await pull(sid, { prefer: ['local'] });

    const links = JSON.parse(readFileSync(linksFile(sid), 'utf8')).links;
    expect(links[contentKey('Alpha')]).toMatchObject({ status: 'in_progress', state: 'New' });
  });

  it('links a task of the same text on the first pull, and with --prefer-local keeps its local status', async () => {
    const sid = session();
    remote = new Map([[1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2020-01-01T00:00:00Z' }]]);
    saveList(sid, [{ content: 'Alpha', status: 'completed' }]);

    const result = await pull(sid, { prefer: ['local'] });

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([['Alpha', 'completed']]);
    expect(JSON.parse(readFileSync(linksFile(sid), 'utf8')).links[contentKey('Alpha')]).toMatchObject({ id: 1, status: 'pending' });
  });

  it('takes the service status of a task of the same text on the first pull with --prefer-ado', async () => {
    const sid = session();
    remote = new Map([[1, { id: 1, rev: 3, title: 'Alpha', state: 'New', changed: '2099-01-01T00:00:00Z' }]]);
    saveList(sid, [{ content: 'Zeta', status: 'in_progress' }, { content: 'Alpha', status: 'completed' }]);

    const result = await pull(sid, { prefer: ['ado'] });

    expect(result.code).toBe(0);
    expect(mainList(sid).map((item) => [item.content, item.status])).toEqual([
      ['Zeta', 'in_progress'],
      ['Alpha', 'pending'],
    ]);
  });

  it('reads from the UTC day before the stored last sync, not from the clock', async () => {
    const sid = session();
    const filters = { areaPath: 'Alpha\\Team' };
    await pull(sid, filters);
    const file = JSON.parse(readFileSync(linksFile(sid), 'utf8'));
    writeFileSync(linksFile(sid), JSON.stringify({ ...file, last_sync: '2026-03-01T00:30:00.000Z' }));

    await pull(sid, filters);

    expect(wiqlQueries()[1]).toContain("[System.ChangedDate] >= '2026-02-28'");
  });

  it('reads the whole query when the projects differ from the last pull', async () => {
    const sid = session();
    const filters = { areaPath: 'Alpha\\Team' };
    await pull(sid, filters);

    await tasksCommand(['ado', 'pull'], { session: sid, cwd: CWD, processEnv: processEnv({ AZURE_DEVOPS_PROJECTS: 'Alpha,Beta' }), ado: filters });

    expect(wiqlQueries()[1]).toContain("[System.TeamProject] IN ('Alpha', 'Beta')");
    expect(wiqlQueries()[1]).not.toContain('[System.ChangedDate] >=');
  });

  it('does not bring back a task whose text the list no longer has', async () => {
    const sid = session();
    await pull(sid);
    saveList(sid, [{ content: 'Beta', status: 'completed' }]);
    remote.set(1, { ...(remote.get(1) as Remote), rev: 4, state: 'New' });

    await pull(sid);

    expect(mainList(sid).map((item) => item.content)).toEqual(['Beta']);
  });

  it('refuses a pull into a list that holds host tasks, since the list would be replaced', async () => {
    const sid = session();
    L.recordListCall({
      session_id: sid,
      tool_name: 'TaskCreate',
      tool_input: { subject: 'Host task' },
      tool_response: { task: { id: '7' } },
    }, processEnv());

    const result = await pull(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('host');
  });

  it('refuses a pull that would make the list longer than 50 tasks, and changes nothing', async () => {
    const sid = session();
    remote = new Map(Array.from({ length: 51 }, (_, index) => [index + 1, { id: index + 1, rev: 1, title: `Task ${index + 1}`, state: 'New', changed: '2026-12-01T00:00:00Z' }]));

    const result = await pull(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('at most 50');
    expect(result.stdout).toContain('--states');
    expect(mainList(sid)).toEqual([]);
    expect(existsSync(linksFile(sid))).toBe(false);
  });

  it('reads the work items of a query of more than 200 in batches of 200', async () => {
    const sid = session();
    queried = Array.from({ length: 201 }, (_, index) => index + 1);

    await pull(sid);

    const batches = server.requests.filter((request) => request.method === 'GET' && request.path.endsWith('/wit/workitems'));
    expect(batches).toHaveLength(2);
    expect(batches[0].query.get('ids')?.split(',')).toHaveLength(200);
  });

  it('writes nothing with --dry-run', async () => {
    const sid = session();

    const result = await pull(sid, { dryRun: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('would add');
    expect(mainList(sid)).toEqual([]);
    expect(existsSync(linksFile(sid))).toBe(false);
  });

  it('never writes the token into the list or the link file', async () => {
    const sid = session();

    await pull(sid);

    expect(readFileSync(join(LOGS, 'lists', sid, 'main.json'), 'utf8')).not.toContain(PAT);
    expect(readFileSync(linksFile(sid), 'utf8')).not.toContain(PAT);
  });

  it('reports a refused query as a refusal of the command, and writes nothing', async () => {
    failQuery = { status: 401, json: { message: 'TF400813: the token is not valid' } };
    const sid = session();

    const result = await pull(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Not pulled: /);
    expect(mainList(sid)).toEqual([]);
  });

  it('retries a query that keeps failing with 503 four times, then reports it as a refusal', async () => {
    failQuery = { status: 503, headers: { 'retry-after': '0' }, json: { message: 'unavailable' } };
    const sid = session();

    const result = await pull(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Not pulled: /);
    expect(wiqlQueries()).toHaveLength(4);
  });

  it('does not wait for a Retry-After longer than 60 s, and names it in the refusal', async () => {
    failQuery = { status: 503, headers: { 'retry-after': '3600' }, json: { message: 'unavailable' } };
    const sid = session();

    const result = await pull(sid);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Retry-After 3600 s');
    expect(wiqlQueries()).toHaveLength(1);
  }, 15_000);
});
