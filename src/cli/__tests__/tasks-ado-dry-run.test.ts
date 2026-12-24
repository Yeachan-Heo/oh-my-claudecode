/**
 * `omc tasks ado push --dry-run` run as the real CLI (src/cli/index.ts) in a child process. The Azure DevOps service is a fake on the
 * loopback interface in this process, and it counts every write it gets. The dry run must send none; the same command without
 * --dry-run must send the creates, which shows the fake counts writes at all.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { type FakeAdo, type FakeRequest, startFakeAdo } from '../../features/ado-sync/__tests__/fake-ado.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const PAT = 'pat-cli-dry-run-test-1234567890';
const PROJECT = 'Alpha';
const SESSION = 'cli-ado-dry-run';
const CLI_TIMEOUT = 60_000;

let TMP: string;
let HOME: string;
let CWD: string;
let LOGS: string;
let server: FakeAdo;

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The environment of the child: the parent's, without any Azure DevOps or task-list setting, then the test's own. */
function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('AZURE_DEVOPS_') || key.startsWith('OMC_TASK_') || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_SESSION_ID') continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME,
    USERPROFILE: HOME,
    OMC_TASK_ADO: '1',
    OMC_TASK_LIST: '1',
    OMC_TASK_LIST_LOG_DIR: LOGS,
    AZURE_DEVOPS_URL: server.url,
    AZURE_DEVOPS_PAT: PAT,
    AZURE_DEVOPS_PROJECT: PROJECT,
  };
}

/** Runs the CLI asynchronously: the fake service lives in this process and must answer while the child waits for it. */
function runCli(args: string[]): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], { cwd: CWD, env: cliEnv(), encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      // A child that exits non-zero reports its code; a child that could not start reports a string code and is a failure of the test.
      if (typeof error.code !== 'number') return reject(error);
      return resolve({ code: error.code, stdout, stderr });
    });
  });
}

/** The main list of the session: one pending task (a create) and one in progress (a create, then a state write). */
function seedList() {
  const processEnv: NodeJS.ProcessEnv = { HOME, OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS };
  L.recordListCall(
    {
      session_id: SESSION,
      tool_name: LIST_TOOL,
      tool_input: {
        items: [
          { content: 'Alpha', status: 'pending' },
          { content: 'Beta', status: 'in_progress' },
        ],
      },
      edited_by: 'user',
    },
    processEnv,
  );
}

/** A service that creates work items and accepts every update, so a write that reaches it succeeds. */
function serviceRoute(request: FakeRequest) {
  if (request.method === 'POST' && request.path === `/${PROJECT}/_apis/wit/workitems/$Task`) {
    return { status: 200, json: { id: 100, rev: 1, fields: {} } };
  }
  if (request.method === 'PATCH' && request.path.startsWith(`/${PROJECT}/_apis/wit/workitems/`)) {
    return { status: 200, json: { id: 100, rev: 2, fields: {} } };
  }
  return undefined;
}

const writes = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET');

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-cli-ado-dry-run-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(async () => {
  const dir = mkdtempSync(join(TMP, 'case-'));
  HOME = join(dir, 'home');
  CWD = join(dir, 'project');
  LOGS = join(dir, 'logs');
  mkdirSync(HOME, { recursive: true });
  mkdirSync(CWD, { recursive: true });
  mkdirSync(LOGS, { recursive: true });
  seedList();
  server = await startFakeAdo(serviceRoute);
});

afterEach(async () => {
  await server.close();
});

describe('omc tasks ado push through the CLI', () => {
  it('sends no write with --dry-run and prints what it would send', async () => {
    const result = await runCli(['tasks', 'ado', 'push', '--session', SESSION, '--dry-run']);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Alpha');
    expect(writes(server.requests)).toHaveLength(0);
  }, CLI_TIMEOUT);

  it('sends the creates without --dry-run, so the same fake counts the writes', async () => {
    const result = await runCli(['tasks', 'ado', 'push', '--session', SESSION]);

    expect(result.code, result.stderr).toBe(0);
    const sent = writes(server.requests);
    expect(sent.filter((request) => request.method === 'POST')).toHaveLength(2);
    expect(sent.length).toBeGreaterThanOrEqual(1);
  }, CLI_TIMEOUT);
});
