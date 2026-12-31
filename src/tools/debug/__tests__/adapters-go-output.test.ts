/**
 * The Go adapter (dlv) launches its program with outputMode remote, so the program's output arrives as DAP output events
 * that the output action reads. The launch runs against the fake DAP adapter over tcp, as dlv does.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadAdapterConfig } from '../adapters.js';
import { PORT_PLACEHOLDER } from '../dap-client.js';
import { debugTool } from '../tool.js';
import { shutdownDebugSessions } from '../session.js';
import { FAKE_ADAPTER } from './fake-dap-tool-adapter.js';

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const work = mkdtempSync(join(tmpdir(), 'omc-debug-go-output-'));
const fakePath = join(work, 'fake-adapter.mjs');
const requestLog = join(work, 'requests.log');
const project = join(work, 'project');
const omcHome = join(work, 'omc-home');
const emptyHome = join(work, 'home');
const savedEnv: Record<string, string | undefined> = {};
const EXTRA_ENV = ['OMC_HOME', 'HOME', 'XDG_DATA_HOME', 'FAKE_DAP_LOG'];

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function call(args: Record<string, unknown>): Promise<Result> {
  return debugTool.handler(args as Parameters<typeof debugTool.handler>[0]);
}

function sentCommands(command: string): Array<Record<string, unknown> | null> {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { command: string; arguments: Record<string, unknown> | null })
    .filter((entry) => entry.command === command)
    .map((entry) => entry.arguments);
}

beforeAll(() => {
  for (const name of EXTRA_ENV) savedEnv[name] = process.env[name];
  mkdirSync(project, { recursive: true });
  mkdirSync(omcHome, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  writeFileSync(fakePath, FAKE_ADAPTER);
  writeFileSync(join(project, 'prog.go'), 'package main\n');
  // dlv keeps its command, its file types and its launch defaults; only the command and the tcp arguments are replaced
  // with the fake adapter, so the launch request is the one the built-in table builds.
  writeFileSync(
    join(omcHome, 'dap.json'),
    JSON.stringify({
      adapters: {
        dlv: { command: process.execPath, args: [fakePath, '--port', PORT_PLACEHOLDER], connectMode: 'tcp' },
      },
    }),
  );
  setEnv('OMC_HOME', omcHome);
  setEnv('HOME', emptyHome);
  setEnv('XDG_DATA_HOME', join(emptyHome, 'data'));
  setEnv('FAKE_DAP_LOG', requestLog);
});

beforeEach(() => {
  rmSync(requestLog, { force: true });
});

afterEach(async () => {
  await shutdownDebugSessions();
});

afterAll(async () => {
  await shutdownDebugSessions();
  for (const name of EXTRA_ENV) setEnv(name, savedEnv[name]);
  rmSync(work, { recursive: true, force: true });
});

describe('debug tool with the Go adapter', () => {
  it('launches a Go program with dlv in remote output mode, so its output is sent as output events', async () => {
    const launched = await call({ action: 'launch', program: 'prog.go', cwd: project, adapter: 'dlv' });

    expect(launched.isError).toBeFalsy();
    expect(sentCommands('launch').at(-1)).toMatchObject({ mode: 'debug', stopOnEntry: true, outputMode: 'remote' });
    await call({ action: 'terminate' });
  }, 30_000);

  it('gives the built-in dlv adapter remote output mode in its launch defaults', () => {
    const { adapters } = loadAdapterConfig(project, emptyHome);
    expect(adapters.dlv.launchDefaults).toEqual({ mode: 'debug', stopOnEntry: true, outputMode: 'remote' });
  });
});
