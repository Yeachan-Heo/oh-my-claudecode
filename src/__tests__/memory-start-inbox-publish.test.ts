/**
 * The session start budget for an external memory answer (session-start.mjs), the publish of a note accepted from the
 * memory inbox, and the one publish drain per project. Every test runs in its own temporary directories and HOME.
 */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearWorktreeCache } from '../lib/worktree-paths.js';
import { inboxPathOf, type InboxRow } from '../hooks/memory-capture/inbox.js';
import { memoryInboxAcceptCommand } from '../cli/commands/memory-inbox.js';
import { saveProjectMemory } from '../hooks/project-memory/storage.js';
import { SCHEMA_VERSION } from '../hooks/project-memory/constants.js';
import type { ProjectMemory } from '../hooks/project-memory/types.js';
import { drainPidFile, startPublishDrain } from '../features/memory-publish/drainer.js';
import { enqueuePublish, listPublishQueue, publishQueueDir, readPublishEntry, type PublishEntry } from '../features/memory-publish/queue.js';

// The spawned drain processes are replaced by fakes: a test must never start a real drain or reach a publish sink.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

const SESSION_START = join(process.cwd(), 'scripts', 'session-start.mjs');
const BUILD_BRIDGE = join(process.cwd(), 'scripts', 'build-memory-recall-bridge.mjs');
// The session start hook runs with an inner budget of 4 500 ms on POSIX. The external answer comes this many ms after its request.
const LATE_ANSWER_MS = 2400;
// The hook reads its stdin after this delay, so the external request starts when the budget left is below the 3 s cap.
const STDIN_DELAY_MS = 1600;
const CANDIDATE: InboxRow = {
  id: 'cand-0123456789ab',
  time: '2026-12-18T10:00:00.000Z',
  session: 'sess-1',
  text: 'Zapamiętaj: deploy tylko w czwartek',
  trigger: 'Zapamiętaj',
  status: 'candidate',
};

let root: string;
let project: string;
let home: string;
const children: EventEmitter[] = [];

function createMemory(projectRoot: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  };
}

function wikiEntry(key: string): Omit<PublishEntry, 'sinks'> {
  return {
    project,
    key,
    kind: 'wiki',
    title: key,
    body: `Body of ${key}`,
    tags: [],
    sources: ['session-1'],
    created: '2026-12-31T00:00:00.000Z',
  };
}

// A session start run as a child process. The input arrives after STDIN_DELAY_MS, as a host that writes late does.
async function runSessionStart(cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<{ status: number | null; stdout: string }> {
  // The real spawn: the fake one above only replaces the publish drains.
  const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SESSION_START], { cwd, env });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const feed = setTimeout(() => child.stdin.end(input), STDIN_DELAY_MS);
    child.on('error', error => {
      clearTimeout(timer);
      clearTimeout(feed);
      reject(error);
    });
    child.on('close', status => {
      clearTimeout(timer);
      clearTimeout(feed);
      resolve({ status, stdout });
    });
  });
}

beforeAll(() => {
  // The hook loads dist/hooks/memory-recall-bridge.cjs, which the repository does not contain and the CI build does not produce: build it from the current source.
  execFileSync(process.execPath, [BUILD_BRIDGE], { cwd: process.cwd(), stdio: 'ignore', timeout: 120_000 });
}, 120_000);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'start-inbox-publish-')));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  // A git repository gives the project its own state root.
  execFileSync('git', ['init', '-q', project]);
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('HOME', home);
  clearWorktreeCache();
  spawnMock.mockImplementation(() => {
    // The fake drain has the pid of this test process, which is alive while the test runs: the role the starter writes for it is held.
    const child = Object.assign(new EventEmitter(), { pid: process.pid, unref: () => {} });
    children.push(child);
    return child;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  spawnMock.mockReset();
  children.length = 0;
  clearWorktreeCache();
  rmSync(root, { recursive: true, force: true });
});

describe('memory start, inbox and publish drain', () => {
  it.skipIf(process.platform === 'win32')('does not start an external memory answer that arrives after the output reserve', async () => {
    let memoryRequests = 0;
    const server = createServer((req, res) => {
      memoryRequests += 1;
      req.resume();
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ context: 'LATE-CONTEXT', count: 1 }));
        }, LATE_ANSWER_MS);
      });
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
    try {
      const { port } = server.address() as AddressInfo;
      // The configuration lies outside the project: a file inside it is refused.
      const configFile = join(root, 'external-memory.json');
      writeFileSync(configFile, JSON.stringify({
        provider: { type: 'claude-mem', baseUrl: `http://127.0.0.1:${port}`, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
        scope: { userId: 'test-user' },
        autoRecall: { repositoryRoot: project, timeoutMs: 5000 },
      }));
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        NODE_ENV: 'test',
        OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
        OMC_MEMORY_EXTERNAL_CONFIG: configFile,
        OMC_TEST_CMEM_TOKEN: 'cmem-token',
        // A closed port: the update check of the session start is refused at once and never reaches the npm registry.
        OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      };
      const result = await runSessionStart(
        project,
        env,
        JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'start-late-answer', cwd: project, source: 'startup' }),
      );
      expect(result.status).toBe(0);
      // The external request reached the server, so the test does not pass by the hook never asking.
      expect(memoryRequests).toBeGreaterThan(0);
      // The answer comes after the budget left once the reserve for the output is kept: it must not reach the start context.
      expect(result.stdout).not.toContain('LATE-CONTEXT');
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  }, 30_000);

  it('queues a note accepted from the inbox for publishing, as a note saved by any other path', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '/unused/vault');
    await saveProjectMemory(project, createMemory(project));
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), `${JSON.stringify(CANDIDATE)}\n`);

    const logger = { log: () => {}, error: () => {} };
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(0);

    const names = listPublishQueue(project);
    expect(names).toHaveLength(1);
    const entry = readPublishEntry(publishQueueDir(project), names[0]);
    expect(entry).toMatchObject({ kind: 'note', sinks: ['obsidian'] });
    expect(entry?.body).toContain('deploy tylko w czwartek');
  });

  it('starts one publish drain for a project while it runs, however many entries are queued', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '/unused/vault');
    for (let index = 0; index < 3; index++) enqueuePublish(project, [wikiEntry(`page-${index}.md`)]);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // The drain releases the role once its queue is empty, before its exit event arrives: the next write starts a new drain at once.
    rmSync(drainPidFile(project), { force: true });
    startPublishDrain(project);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
