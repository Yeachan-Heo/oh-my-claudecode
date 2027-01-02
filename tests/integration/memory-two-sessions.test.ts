/**
 * Memory across two sessions and two projects, through the built MCP server, the built CLI and the hook scripts run by
 * scripts/run.cjs. No model and no network: no memory endpoint is configured, except in one test where they point at a
 * loopback port that refuses connections.
 *
 * The test uses only what ci.yml builds before its test step: dist/ (tsc) and bridge/cli.cjs (scripts/build-cli.mjs).
 * bridge/mcp-server.cjs is not used, and neither is dist/hooks/memory-recall-bridge.cjs, which no test step builds. For
 * that reason the hook checks stay on the paths that answer without the bridge: memory off, and an off-record session.
 * The injection of a hint into a prompt is not checked here.
 *
 * Every directory lives under one temporary root, and HOME, USERPROFILE and OMC_HOME point into it. Every spawned MCP
 * server is stopped in afterEach, also when a test fails.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SERVER = join(REPO, 'dist', 'mcp', 'standalone-server.js');
const CLI = join(REPO, 'bridge', 'cli.cjs');
const RUN_CJS = join(REPO, 'scripts', 'run.cjs');

const TEST_TIMEOUT_MS = 240_000;
const REPLY_TIMEOUT_MS = 90_000;
const PROCESS_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 4_000;

interface Sandbox {
  root: string;
  home: string;
  omcHome: string;
  jevLogDir: string;
}

function createSandbox(): Sandbox {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-two-sessions-')));
  const sandbox: Sandbox = {
    root,
    home: join(root, 'home'),
    omcHome: join(root, 'omc-home'),
    jevLogDir: join(root, 'jev'),
  };
  for (const dir of [sandbox.home, sandbox.omcHome, sandbox.jevLogDir]) mkdirSync(dir, { recursive: true });
  return sandbox;
}

const sandbox = createSandbox();

afterAll(() => {
  rmSync(sandbox.root, { recursive: true, force: true });
});

/** A project: a git repository under the sandbox, so its memory is in the repository and not in the folder memory of a directory outside git. */
function projectDir(name: string): string {
  const dir = join(sandbox.root, 'projects', name);
  mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, env: sandboxEnv(), encoding: 'utf8' });
  expect(init.status, init.stderr).toBe(0);
  return realpathSync.native(dir);
}

interface EnvOptions {
  session?: string;
  memory?: boolean;
  extra?: Record<string, string>;
}

/** The environment of one process of the test: nothing from the developer's shell except PATH. */
function sandboxEnv({ session, memory = true, extra = {} }: EnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: sandbox.home,
    USERPROFILE: sandbox.home,
    OMC_HOME: sandbox.omcHome,
    OMC_JEV_LOG_DIR: sandbox.jevLogDir,
    OMC_JEV_QUIET: '1',
    ...extra,
  };
  if (process.platform === 'win32') env.SYSTEMROOT = process.env.SYSTEMROOT ?? '';
  if (memory) env.OMC_MEMORY = '1';
  if (session !== undefined) env.CLAUDE_CODE_SESSION_ID = session;
  return env;
}

function closedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('the probe socket has no port'));
      });
    });
  });
}

interface RpcMessage {
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
}

interface ToolReply {
  isError: boolean;
  text: string;
}

interface SimilarEntry {
  id: string;
  source: string;
  revision: number | null;
  sha256: string;
  title: string;
}

interface Saved {
  status: 'saved';
  id: string;
  approved: boolean;
  replaces: { source: string; id: string } | null;
}

interface NeedsChoice {
  status: 'needs_choice' | 'stale_preview';
  preview: { similar: SimilarEntry[] };
}

type SaveReply = Saved | NeedsChoice;

const sessions = new Set<McpSession>();

/** The standalone MCP server of dist/, with JSON-RPC over its stdio. One instance is one session of the host. */
class McpSession {
  private readonly child: ChildProcess;
  private readonly replies = new Map<number, RpcMessage>();
  private readonly closed: Promise<void>;
  private buffer = '';
  private stderr = '';
  private nextId = 1;
  private exited = false;
  private failure: Error | null = null;

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(process.execPath, [MCP_SERVER], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.closed = new Promise((resolve) => {
      this.child.once('exit', () => {
        this.exited = true;
        resolve();
      });
      this.child.once('error', (error: Error) => {
        this.failure = error;
        this.exited = true;
        resolve();
      });
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (text: string) => this.onStdout(text));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-STDERR_TAIL_CHARS);
    });
    this.child.stdin?.on('error', (error: Error) => {
      this.failure = error;
    });
    sessions.add(this);
  }

  private onStdout(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (line === '') continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue; // Not a protocol line.
      }
      // A request from the server carries a method; only answers to our requests are kept.
      if (typeof message.id === 'number' && message.method === undefined) this.replies.set(message.id, message);
    }
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private async reply(id: number): Promise<RpcMessage> {
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    for (;;) {
      const message = this.replies.get(id);
      if (message !== undefined) return message;
      if (this.failure !== null) throw this.failure;
      if (this.exited) throw new Error(`the MCP server exited before answering ${id}: ${this.stderr}`);
      if (Date.now() > deadline) throw new Error(`no answer ${id} from the MCP server: ${this.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private async request(method: string, params: Record<string, unknown>): Promise<RpcMessage> {
    const id = this.nextId;
    this.nextId += 1;
    this.write({ id, method, params });
    return this.reply(id);
  }

  async start(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memory-two-sessions', version: '1' },
    });
    this.write({ method: 'notifications/initialized' });
  }

  async toolNames(): Promise<string[]> {
    const reply = await this.request('tools/list', {});
    const result = reply.result as { tools?: Array<{ name: string }> } | undefined;
    return (result?.tools ?? []).map((tool) => tool.name);
  }

  async tool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
    const reply = await this.request('tools/call', { name, arguments: args });
    const result = reply.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    if (result === undefined) throw new Error(`${name} got no result: ${JSON.stringify(reply.error ?? null)}`);
    const text = (result.content ?? []).map((part) => part.text ?? '').join('\n');
    return { isError: result.isError === true, text };
  }

  /** Stops the server: SIGTERM, then SIGKILL after a grace period. Returns once the process has closed. */
  async stop(): Promise<void> {
    this.child.kill('SIGTERM');
    const force = setTimeout(() => this.child.kill('SIGKILL'), STOP_GRACE_MS);
    try {
      await this.closed;
    } finally {
      clearTimeout(force);
      sessions.delete(this);
    }
  }
}

afterEach(async () => {
  await Promise.all([...sessions].map((session) => session.stop()));
});

async function openSession(env: NodeJS.ProcessEnv, cwd: string): Promise<McpSession> {
  const session = new McpSession(env, cwd);
  await session.start();
  return session;
}

async function attemptSave(session: McpSession, args: Record<string, unknown>): Promise<SaveReply> {
  const reply = await session.tool('memory_save', args);
  expect(reply.isError, reply.text).toBe(false);
  return JSON.parse(reply.text) as SaveReply;
}

async function save(session: McpSession, args: Record<string, unknown>): Promise<Saved> {
  const reply = await attemptSave(session, args);
  if (reply.status !== 'saved') throw new Error(`expected a saved entry, got ${reply.status}`);
  return reply;
}

/** The hook script run by scripts/run.cjs, with the payload on stdin. Returns what it wrote to stdout. */
function runHook(script: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv): string {
  const run = spawnSync(process.execPath, [RUN_CJS, join(REPO, 'scripts', script)], {
    cwd: sandbox.root,
    encoding: 'utf8',
    env,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', ...payload }),
    timeout: PROCESS_TIMEOUT_MS,
  });
  expect(run.error?.message ?? '', `${script} starts`).toBe('');
  return run.stdout;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): { status: number | null; stderr: string } {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: sandbox.root,
    encoding: 'utf8',
    env,
    timeout: PROCESS_TIMEOUT_MS,
  });
  expect(run.error?.message ?? '', 'the CLI bundle starts').toBe('');
  return { status: run.status, stderr: run.stderr };
}

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** The files under `root` whose bytes contain `text`. */
function filesContaining(root: string, text: string): string[] {
  const needle = Buffer.from(text, 'utf8');
  return filesUnder(root).filter((file) => readFileSync(file).includes(needle));
}

describe('memory across two sessions and two projects', () => {
  it('saves a decision in one session and finds it in another', async () => {
    const alfa = projectDir('writer-reader-alfa');
    const writer = await openSession(sandboxEnv({ session: 'sess-writer' }), alfa);
    const saved = await save(writer, {
      title: 'Orders cache lifetime',
      content: 'Orders cache lifetime is 300 seconds.',
      decided_at: '2026-03-01',
      workingDirectory: alfa,
    });
    // No remember request was sent in this session, so the entry waits for approval.
    expect(saved.approved).toBe(false);
    await writer.stop();

    const reader = await openSession(sandboxEnv({ session: 'sess-reader' }), alfa);
    const found = await reader.tool('recall_search', { query: 'orders cache lifetime', workingDirectory: alfa });
    expect(found.isError, found.text).toBe(false);
    expect(found.text).toContain('Orders cache lifetime is 300 seconds.');
  }, TEST_TIMEOUT_MS);

  it('keeps a second project without consent out of results, and shows the first one once it is allowed', async () => {
    const alfa = projectDir('consent-klient-alfa');
    const beta = projectDir('consent-klient-beta');

    const alfaWriter = await openSession(sandboxEnv({ session: 'sess-consent-alfa' }), alfa);
    await save(alfaWriter, {
      title: 'Ledger invoice retention',
      content: 'Ledger invoices are kept for 7 years.',
      decided_at: '2026-02-10',
      workingDirectory: alfa,
    });
    await alfaWriter.stop();

    const betaWriter = await openSession(sandboxEnv({ session: 'sess-consent-beta' }), beta);
    await save(betaWriter, {
      title: 'Bakery opening hours',
      content: 'The bakery opens at six every morning.',
      decided_at: '2026-02-11',
      workingDirectory: beta,
    });
    await betaWriter.stop();

    const betaBefore = await openSession(sandboxEnv({ session: 'sess-consent-beta-2' }), beta);
    const own = await betaBefore.tool('recall_search', { query: 'bakery opening hours', workingDirectory: beta });
    expect(own.text).toContain('The bakery opens at six every morning.');
    const hidden = await betaBefore.tool('recall_search', { query: 'ledger invoice retention', workingDirectory: beta });
    expect(hidden.isError, hidden.text).toBe(false);
    expect(hidden.text).not.toContain('kept for 7 years');
    expect(hidden.text).not.toContain('Ledger invoice retention');
    expect(hidden.text).not.toContain('consent-klient-alfa');
    expect(hidden.text).not.toContain(alfa);
    await betaBefore.stop();

    const allow = runCli(['memory', 'projects', 'allow', '--project', alfa, '--yes'], sandboxEnv());
    expect(allow.status, allow.stderr).toBe(0);

    const betaAfter = await openSession(sandboxEnv({ session: 'sess-consent-beta-3' }), beta);
    const shown = await betaAfter.tool('recall_search', { query: 'ledger invoice retention', workingDirectory: beta });
    expect(shown.text).toContain('kept for 7 years');
  }, TEST_TIMEOUT_MS);

  it('returns the new decision from a search and keeps the replaced one in its history', async () => {
    const alfa = projectDir('change-decision-alfa');
    const writer = await openSession(sandboxEnv({ session: 'sess-change' }), alfa);
    const first = await save(writer, {
      title: 'Orders cache lifetime',
      content: 'Orders cache lifetime is 300 seconds.',
      decided_at: '2026-03-01',
      workingDirectory: alfa,
    });

    // The replacement needs a title of its own: a page cannot replace the page that has its file name.
    const attempt = await attemptSave(writer, {
      title: 'Orders cache lifetime revised',
      content: 'Orders cache lifetime is 600 seconds.',
      decided_at: '2026-06-01',
      workingDirectory: alfa,
    });
    expect(attempt.status).toBe('needs_choice');
    const similar = (attempt as NeedsChoice).preview.similar;
    const previous = similar.find((entry) => entry.id === first.id);
    expect(previous, 'the replaced entry is still among the similar entries').toBeDefined();
    expect(previous?.source).toBe('wiki');
    const revision = previous?.revision;
    if (revision === null || revision === undefined) throw new Error('the similar entry has no revision');

    const replaced = await save(writer, {
      title: 'Orders cache lifetime revised',
      content: 'Orders cache lifetime is 600 seconds.',
      decided_at: '2026-06-01',
      replaces: first.id,
      expected_revision: revision,
      workingDirectory: alfa,
    });
    expect(replaced.replaces?.id).toBe(first.id);
    await writer.stop();

    const reader = await openSession(sandboxEnv({ session: 'sess-change-reader' }), alfa);
    const found = await reader.tool('recall_search', { query: 'orders cache lifetime', workingDirectory: alfa });
    expect(found.text).toContain('600 seconds');
    expect(found.text).not.toContain('300 seconds');

    const shown = await reader.tool('memory_entry', { action: 'show', id: first.id, workingDirectory: alfa });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain('state: superseded');
    expect(shown.text).toContain(`replaced by: ${replaced.id}`);
    expect(shown.text).toContain('300 seconds');

    const history = await reader.tool('memory_entry', { action: 'history', id: first.id, workingDirectory: alfa });
    expect(history.isError, history.text).toBe(false);
    expect(history.text).toContain('by correct');
  }, TEST_TIMEOUT_MS);

  it('refuses writes in an off-record session and writes again after on-record; reading works throughout', async () => {
    const alfa = projectDir('off-record-site');
    const before = await openSession(sandboxEnv({ session: 'sess-off-before' }), alfa);
    await save(before, {
      title: 'Courier pickup window',
      content: 'Courier pickup is at 14:00 daily.',
      decided_at: '2026-04-01',
      workingDirectory: alfa,
    });
    await before.stop();

    const sid = 'sess-off-record';
    runHook('keyword-detector.mjs', { session_id: sid, cwd: alfa, prompt: 'omc: off-record' }, sandboxEnv());

    const offSession = await openSession(sandboxEnv({ session: sid }), alfa);
    const refused = await offSession.tool('memory_save', {
      title: 'Bread supplier contact',
      content: 'Bread supplier phone is unchanged.',
      decided_at: '2026-04-02',
      workingDirectory: alfa,
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('off-record');
    const read = await offSession.tool('recall_search', { query: 'courier pickup window', workingDirectory: alfa });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain('Courier pickup is at 14:00 daily.');
    await offSession.stop();

    runHook('keyword-detector.mjs', { session_id: sid, cwd: alfa, prompt: 'omc: on-record' }, sandboxEnv());
    const onSession = await openSession(sandboxEnv({ session: sid }), alfa);
    const again = await save(onSession, {
      title: 'Bread supplier contact',
      content: 'Bread supplier phone is unchanged.',
      decided_at: '2026-04-02',
      workingDirectory: alfa,
    });
    expect(again.status).toBe('saved');
  }, TEST_TIMEOUT_MS);

  it('hides the memory tools and the hook while OMC_MEMORY is off, and keeps the replaced decision hidden when it is on again', async () => {
    const alfa = projectDir('switch-site');
    const writer = await openSession(sandboxEnv({ session: 'sess-switch' }), alfa);
    const first = await save(writer, {
      title: 'Kiln firing schedule',
      content: 'Kiln firing schedule is 900 degrees.',
      decided_at: '2026-01-05',
      workingDirectory: alfa,
    });
    const attempt = await attemptSave(writer, {
      title: 'Kiln firing schedule revised',
      content: 'Kiln firing schedule is 1000 degrees.',
      decided_at: '2026-05-05',
      workingDirectory: alfa,
    });
    const previous = (attempt as NeedsChoice).preview.similar.find((entry) => entry.id === first.id);
    expect(previous, 'the replaced entry is still among the similar entries').toBeDefined();
    const revision = previous?.revision;
    if (revision === null || revision === undefined) throw new Error('the similar entry has no revision');
    await save(writer, {
      title: 'Kiln firing schedule revised',
      content: 'Kiln firing schedule is 1000 degrees.',
      decided_at: '2026-05-05',
      replaces: first.id,
      expected_revision: revision,
      workingDirectory: alfa,
    });
    await writer.stop();

    const off = await openSession(sandboxEnv({ session: 'sess-switch', memory: false }), alfa);
    const names = await off.toolNames();
    expect(names).not.toContain('memory_save');
    expect(names).not.toContain('memory_entry');
    expect(names).not.toContain('recall_search');
    await off.stop();

    const hook = runHook(
      'memory-recall.mjs',
      { session_id: 'sess-switch', cwd: alfa, prompt: 'What is the kiln firing schedule?' },
      sandboxEnv({ memory: false }),
    );
    // memory-recall.mjs does not start while its switch is off: run.cjs exits with no output.
    expect(hook).toBe('');

    const on = await openSession(sandboxEnv({ session: 'sess-switch-again' }), alfa);
    const found = await on.tool('recall_search', { query: 'kiln firing schedule', workingDirectory: alfa });
    expect(found.text).toContain('1000 degrees');
    expect(found.text).not.toContain('900 degrees');
  }, TEST_TIMEOUT_MS);

  it('saves and finds a decision while every memory endpoint refuses connections', async () => {
    const endpoint = `http://127.0.0.1:${await closedLoopbackPort()}`;
    const env = sandboxEnv({
      session: 'sess-offline',
      extra: {
        OMC_EMBED_URL: `${endpoint}/v1`,
        OMC_EMBED_MODEL: 'offline-embedding',
        OMC_MEMORY_JUDGE_URL: `${endpoint}/judge`,
        OMC_MEMORY_JUDGE_MODEL: 'offline-judge',
        OMC_MEMORY_RERANK_URL: `${endpoint}/rerank`,
      },
    });
    const alfa = projectDir('offline-site');
    const session = await openSession(env, alfa);
    const saved = await save(session, {
      title: 'Pantry stock count',
      content: 'Pantry stock is counted on Mondays.',
      decided_at: '2026-07-01',
      workingDirectory: alfa,
    });
    expect(saved.status).toBe('saved');
    const found = await session.tool('recall_search', { query: 'pantry stock count', workingDirectory: alfa });
    expect(found.isError, found.text).toBe(false);
    expect(found.text).toContain('Pantry stock is counted on Mondays.');
  }, TEST_TIMEOUT_MS);

  it('deletes an entry for good: the CLI asks first, and afterwards its text is in no file of the sandbox', async () => {
    const alfa = projectDir('purge-site');
    const token = 'Verdigris-Kettle-7731';
    const writer = await openSession(sandboxEnv({ session: 'sess-purge' }), alfa);
    const saved = await save(writer, {
      title: 'Spare key location',
      content: `The spare key is behind the ${token} sign.`,
      decided_at: '2026-08-01',
      workingDirectory: alfa,
    });
    await writer.stop();
    expect(filesContaining(sandbox.root, token).length).toBeGreaterThan(0);

    const unconfirmed = runCli(['memory', 'delete', saved.id, '--project', alfa], sandboxEnv());
    expect(unconfirmed.status).toBe(2);
    expect(filesContaining(sandbox.root, token).length).toBeGreaterThan(0);

    const deleted = runCli(['memory', 'delete', saved.id, '--project', alfa, '--yes'], sandboxEnv());
    expect(deleted.status, deleted.stderr).toBe(0);
    expect(filesContaining(sandbox.root, token)).toEqual([]);

    const reader = await openSession(sandboxEnv({ session: 'sess-purge-reader' }), alfa);
    const found = await reader.tool('recall_search', { query: 'spare key location', workingDirectory: alfa });
    expect(found.text).not.toContain(token);
  }, TEST_TIMEOUT_MS);
});
