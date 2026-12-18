/**
 * `omc tasks ado status|projects` (03.1): the connection to Azure DevOps, the token and the project list. The service is a fake on the
 * loopback interface; nothing reaches a real endpoint.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tasksCommand } from '../../../cli/commands/tasks.js';
import { type FakeAdo, startFakeAdo } from './fake-ado.js';

const PAT = 'pat-under-test-0123456789';
let TMP: string;
let counter = 0;
let HOME: string;
let CWD: string;
let LOGS: string;
let server: FakeAdo;

const basic = (token: string) => `Basic ${Buffer.from(`:${token}`).toString('base64')}`;

/** The process environment of the command: the switches on, the connection to the fake service, a home directory with no token file. */
function processEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    OMC_TASK_ADO: '1',
    OMC_TASK_LIST: '1',
    OMC_TASK_LIST_LOG_DIR: LOGS,
    HOME,
    AZURE_DEVOPS_URL: server.url,
    AZURE_DEVOPS_PAT: PAT,
    AZURE_DEVOPS_PROJECT: 'Alpha',
    ...extra,
  };
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-ado-connection-'));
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
  server = await startFakeAdo((request) => {
    if (request.path === '/_apis/projects') {
      return { status: 200, json: { count: 2, value: [{ name: 'Alpha' }, { name: 'Beta' }] } };
    }
    return undefined;
  });
});

afterEach(async () => {
  await server.close();
});

describe('omc tasks ado projects', () => {
  it('prints the projects of the organization, one name per line, and sends the token only as the basic credential', async () => {
    const result = await tasksCommand(['ado', 'projects'], { cwd: CWD, processEnv: processEnv() });

    expect(result).toEqual({ code: 0, stdout: 'Alpha\nBeta' });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].method).toBe('GET');
    expect(server.requests[0].headers.authorization).toBe(basic(PAT));
    expect(server.requests[0].query.get('api-version')).toBe('7.1');
  });

  it('never prints the token', async () => {
    const result = await tasksCommand(['ado', 'projects'], { cwd: CWD, processEnv: processEnv() });

    expect(result.stdout).not.toContain(PAT);
  });

  it('reports a 401 with its status and does not retry it', async () => {
    await server.close();
    server = await startFakeAdo(() => ({ status: 401, json: { message: 'bad token' } }));

    const result = await tasksCommand(['ado', 'projects'], { cwd: CWD, processEnv: processEnv() });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('401');
    expect(server.requests).toHaveLength(1);
  });

  it('refuses a plain http address that is not on the loopback interface, before any request', async () => {
    const result = await tasksCommand(['ado', 'projects'], {
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_URL: 'http://example.com' }),
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('HTTPS required for ADO connections');
    expect(server.requests).toHaveLength(0);
  });

  it('says that the token is missing, and sends nothing', async () => {
    const result = await tasksCommand(['ado', 'projects'], {
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_PAT: '' }),
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('ado.pat not configured');
    expect(server.requests).toHaveLength(0);
  });

  it('reads the token from the token file of the home directory when the variable is not set', async () => {
    const dir = join(HOME, '.omc');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'ado.json');
    writeFileSync(file, JSON.stringify({ pat: PAT }));
    chmodSync(file, 0o600);

    const result = await tasksCommand(['ado', 'projects'], {
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_PAT: '' }),
    });

    expect(result).toEqual({ code: 0, stdout: 'Alpha\nBeta' });
    expect(server.requests[0].headers.authorization).toBe(basic(PAT));
  });

  it.skipIf(process.platform === 'win32')('refuses a token file that other users can read', async () => {
    const dir = join(HOME, '.omc');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'ado.json');
    writeFileSync(file, JSON.stringify({ pat: PAT }));
    chmodSync(file, 0o644);

    const result = await tasksCommand(['ado', 'projects'], {
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_PAT: '' }),
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('must be mode 0600');
    expect(server.requests).toHaveLength(0);
  });

  it('is off unless OMC_TASK_ADO is 1', async () => {
    const result = await tasksCommand(['ado', 'projects'], {
      cwd: CWD,
      processEnv: processEnv({ OMC_TASK_ADO: '0' }),
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('OMC_TASK_ADO is not 1');
    expect(server.requests).toHaveLength(0);
  });
});

describe('omc tasks ado status', () => {
  it('shows the organization, the projects and whether a token is set, and never the token', async () => {
    const result = await tasksCommand(['ado', 'status'], { cwd: CWD, processEnv: processEnv() });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(server.url);
    expect(result.stdout).toContain('Alpha');
    expect(result.stdout).toContain('PAT: set');
    expect(result.stdout).not.toContain(PAT);
  });

  it('exits 1 with the reason when the project is missing', async () => {
    const result = await tasksCommand(['ado', 'status'], {
      cwd: CWD,
      processEnv: processEnv({ AZURE_DEVOPS_PROJECT: '' }),
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('AZURE_DEVOPS_PROJECT');
    expect(server.requests).toHaveLength(0);
  });

  it('names the subcommands when given none', async () => {
    const result = await tasksCommand(['ado'], { cwd: CWD, processEnv: processEnv() });

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Usage: omc tasks ado /);
  });
});
