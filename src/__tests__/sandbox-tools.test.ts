/**
 * The sandbox tools (sandbox_run, sandbox_batch, store_add): their registration behind OMC_ENABLE_TOOLS=sandbox-run and
 * OMC_DISABLE_TOOLS, the run of python, node and bash in a child process with a 30 s limit, and the reply of a large
 * output: its best chunks for `intent` and its sha, which output_fetch reads back from the output index.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';

import { buildAllTools, getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';
import { add, closeStore, openStore, search } from '../../scripts/lib/fts-store.mjs';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { secretsDir, setSecret } from '../../scripts/lib/secret-store.mjs';
import { UNMASKABLE_REFUSAL } from '../tools/output-tools.js';

// store_add's network: names resolve through `lookup`, and each connection goes through `request`, which takes the address the
// connection is made to from the lookup hook of its options.
const net = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:dns/promises')>()), lookup: net.lookup }));
vi.mock('node:http', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:http')>()), request: net.request }));
vi.mock('node:https', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:https')>()), request: net.request }));

const SWITCHES = ['OMC_STATE_DIR', 'OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS', 'OMC_OUTPUT_INDEX'] as const;
// The sandbox-run group alone: its replies name output_fetch and output_search, which it registers without OMC_OUTPUT_INDEX.
const SANDBOX = { OMC_ENABLE_TOOLS: 'sandbox-run' };
const REPLY_MAX_BYTES = 3000;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

let stateDir = '';
let saved: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-sandbox-tools-'));
  saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));
  for (const name of SWITCHES) delete process.env[name];
  process.env.OMC_STATE_DIR = stateDir;
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
});

function toolNamed(name: string, env: Record<string, string> = SANDBOX): ToolDef {
  const tool = buildAllTools(env).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered with ${JSON.stringify(env)}`);
  return tool;
}

const call = (name: string, args: Record<string, unknown>): Promise<Reply> =>
  toolNamed(name).handler(args) as Promise<Reply>;

const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');

const SHA_IN_TEXT = /sha=([0-9a-f]{12})/;

const VALUE = 'sk-live-pipe-7f3a9c21';

// The secrets group on, with VALUE stored in a temporary OMC_HOME, for the calls of one test. `off` turns the group off again.
function secretsOn(): { home: string; off: () => void } {
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
  const home = mkdtempSync(join(tmpdir(), 'omc-sandbox-secrets-'));
  process.env.OMC_HOME = home;
  process.env.OMC_ENABLE_TOOLS = 'sandbox-run,secrets';
  setSecret(join(home, 'secrets'), { name: 'PIPE_TOKEN', kind: 'env', value: VALUE });
  const off = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  };
  return { home, off };
}

// Every file under `dir`, at any depth.
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]));
}

// Whether a file of the state directory holds `text` in its bytes: the index file and its journal, whatever was written.
const stateHolds = (text: string) => filesUnder(stateDir).some((file) => readFileSync(file).includes(text));

// The replies of output_fetch that read one output from its start to its end, `limit` characters at a time.
async function fetchSlices(sha: string, limit: number): Promise<string[]> {
  const slices: string[] = [];
  let offset = 0;
  for (;;) {
    const text = replyText(await call('output_fetch', { sha, offset, limit }));
    slices.push(text);
    if (slices.length > 1000) throw new Error('output_fetch did not reach the end of the output');
    const next = /next_offset=(\d+|null)/.exec(text)?.[1];
    if (next === undefined) throw new Error(`output_fetch names no next_offset: ${text}`);
    if (next === 'null') return slices;
    offset = Number(next);
  }
}

// The time (ms) of the newest run output that holds `word`, read from the output index.
const runCreated = (word: string): number | undefined => {
  const store = openStore('output', { stateRoot: getOmcRoot(validateWorkingDirectory()), retentionDays: 7 });
  try {
    return search(store, word, { source: 'run:', limit: 1 })[0]?.created;
  } finally {
    closeStore(store);
  }
};

describe('sandbox tools: registration', () => {
  it('are not registered without OMC_ENABLE_TOOLS=sandbox-run', () => {
    for (const env of [{}, { OMC_ENABLE_TOOLS: 'sqlite' }]) {
      const names = buildAllTools(env).map((tool) => tool.name);
      expect(names, JSON.stringify(env)).not.toContain('sandbox_run');
    }
  });

  it('are registered with OMC_ENABLE_TOOLS=sandbox-run in the sandbox-run category, with destructiveHint', () => {
    const tool = toolNamed('sandbox_run');
    expect(tool.category).toBe('sandbox-run');
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('register the output tools once with the sandbox-run group alone, and OMC_DISABLE_TOOLS=output hides them', () => {
    const names = buildAllTools(SANDBOX).map((tool) => tool.name);
    expect(names.filter((name) => name === 'output_search')).toHaveLength(1);
    expect(names.filter((name) => name === 'output_fetch')).toHaveLength(1);
    const both = buildAllTools({ ...SANDBOX, OMC_OUTPUT_INDEX: '1' }).map((tool) => tool.name);
    expect(both.filter((name) => name === 'output_search')).toHaveLength(1);
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'sqlite' }).map((tool) => tool.name)).not.toContain('output_search');
    const enabled = getEnabledTools('output', buildAllTools(SANDBOX)).map((tool) => tool.name);
    expect(enabled).not.toContain('output_search');
    expect(enabled).not.toContain('output_fetch');
    expect(enabled).toContain('sandbox_run');
  });

  it('are hidden by OMC_DISABLE_TOOLS=sandbox-run and only by it', () => {
    const tools = buildAllTools(SANDBOX);
    const disabled = getEnabledTools('sandbox-run', tools).map((tool) => tool.name);
    expect(disabled).not.toContain('sandbox_run');
    const other = getEnabledTools('lsp', tools).map((tool) => tool.name);
    expect(other).toContain('sandbox_run');
  });
});

describe('sandbox_run: a child process with a 30 s limit', () => {
  it('returns the stdout of a short python program whole', async () => {
    const reply = await call('sandbox_run', { language: 'python', code: 'print(1)' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toBe('1');
  });

  it('runs node and bash the same way', async () => {
    expect(replyText(await call('sandbox_run', { language: 'node', code: 'console.log(1 + 1)' }))).toBe('2');
    expect(replyText(await call('sandbox_run', { language: 'bash', code: 'echo hi' }))).toBe('hi');
  });

  it('answers the exit code of a failing program and its stderr', async () => {
    const reply = await call('sandbox_run', { language: 'bash', code: 'echo out; echo err >&2; exit 3' });
    expect(replyText(reply)).toContain('out');
    expect(replyText(reply)).toContain('err');
    expect(replyText(reply)).toContain('exit 3');
  });

  it('finds a line in the middle of a large output, beyond its head and tail, with intent, within 3 000 bytes', async () => {
    // About 32 KB of lines: the NEEDLE line is at about 16 KB, far from the 1 200-byte head and tail.
    const code = 'for i in range(400):\n    print("filler", i, "x" * 60)\n    if i == 200:\n        print("NEEDLE in the middle")';
    const reply = await call('sandbox_run', { language: 'python', code, intent: 'NEEDLE' });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('NEEDLE in the middle');
    expect(text).toMatch(SHA_IN_TEXT);
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('centres the excerpt of a hit on the words that bring the most different terms, not on "in" inside "info"', async () => {
    // One line of about 950 bytes, one chunk, longer than the 400-byte excerpt of a hit. "info" holds "in" as a substring at its
    // start, which is not a whole word; "connection error in the pool" holds the query's words at its end.
    const command = "printf 'info %0900d connection error in the pool\\n' 0";
    const reply = await call('sandbox_batch', { commands: [command], queries: ['connection error in pool'] });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('connection error in the pool');
  });

  it('shows the line of a hit when a query word is part of a longer word: "error" in TypeError, "fail" in FAILED', async () => {
    const command = "printf 'pad %0800d\\nTypeError: bad value FAILED\\n' 0";
    const reply = await call('sandbox_batch', { commands: [command], queries: ['error fail'] });
    expect(replyText(reply)).toContain('TypeError: bad value FAILED');
  });

  it('dates a repeated run by its last run, so the index keeps it from that run', async () => {
    const code = "print('redate ' + 'r' * 3500)";
    await call('sandbox_run', { language: 'python', code });
    const first = runCreated('redate');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call('sandbox_run', { language: 'python', code });
    expect(first).toBeDefined();
    expect(runCreated('redate')).toBeGreaterThan(first as number);
  });

  it('keeps one copy of a repeated output: the same sha, and one hit in output_search', async () => {
    const code = "print('dupmark ' + 'q' * 3500)";
    const first = SHA_IN_TEXT.exec(replyText(await call('sandbox_run', { language: 'python', code })))?.[1];
    const second = SHA_IN_TEXT.exec(replyText(await call('sandbox_run', { language: 'python', code })))?.[1];
    expect(first).toBeDefined();
    expect(second).toBe(first);
    const hits = replyText(await call('output_search', { query: 'dupmark', source: 'run:' }));
    expect(hits.match(new RegExp(`sha=${first}`, 'g'))).toHaveLength(1);
  });

  it('finds this run for intent when older runs fill the index with better matches', async () => {
    const store = openStore('output', { stateRoot: getOmcRoot(validateWorkingDirectory()), retentionDays: 7 });
    try {
      // More older runs than the search reads as candidates, each matching `error` far more often than this run does.
      for (let i = 0; i < 60; i += 1) {
        add(store, { sourceKey: `run:older-${i}`, kind: 'run:bash', tool: 'sandbox_batch', text: `older run ${i}\n${'error '.repeat(300)}` });
      }
    } finally {
      closeStore(store);
    }
    const code = 'for i in range(300):\n    print("line", i, "." * 40)\n    if i == 150:\n        print("error: the current run failed at line 150")';
    const reply = await call('sandbox_run', { language: 'python', code, intent: 'error' });
    expect(replyText(reply)).toContain('the current run failed at line 150');
  });

  it('lets the commands after one that reads stdin run in a bash program', async () => {
    const reply = await call('sandbox_run', { language: 'bash', code: 'cat >/dev/null\necho done' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toBe('done');
  });

  it('gives the original of a large output back with output_fetch {sha}', async () => {
    const code = 'for i in range(3000):\n    print("row " + str(i))\nprint("TAILMARK")';
    const reply = await call('sandbox_run', { language: 'python', code });
    const sha = SHA_IN_TEXT.exec(replyText(reply))?.[1];
    expect(sha).toBeDefined();
    const fetched = await call('output_fetch', { sha, pattern: 'TAILMARK' });
    expect(replyText(fetched)).toContain('TAILMARK');
  });

  it('keeps the head and the tail of a large output without intent, with its sha', async () => {
    const reply = await call('sandbox_run', { language: 'python', code: "print('HEADMARK' + 'z'*30000 + 'ENDMARK')" });
    const text = replyText(reply);
    expect(text).toContain('HEADMARK');
    expect(text).toContain('ENDMARK');
    expect(text).toMatch(SHA_IN_TEXT);
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('gives an output of 3 001 to 4 096 bytes no whole reply that is cut, so its end and its sha are kept', async () => {
    const reply = await call('sandbox_run', { language: 'python', code: "print('HEADMARK' + 'z'*3500 + 'ENDMARK')" });
    const text = replyText(reply);
    expect(text).toMatch(SHA_IN_TEXT);
    expect(text).toContain('ENDMARK');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('keeps the status and the sha of a failing program whose output is 2 995 bytes, within 3 000 bytes', async () => {
    const reply = await call('sandbox_run', { language: 'python', code: "import sys\nprint('a' * 2995)\nsys.exit(1)" });
    const text = replyText(reply);
    expect(text).toMatch(SHA_IN_TEXT);
    expect(text).toContain('[exit 1]');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('answers an output of exactly 3 000 bytes whole, and one of 3 001 bytes with its sha', async () => {
    const whole = replyText(await call('sandbox_run', { language: 'python', code: "print('b' * 3000)" }));
    expect(whole).toContain('b'.repeat(3000));
    expect(whole).not.toMatch(SHA_IN_TEXT);
    expect(replyText(await call('sandbox_run', { language: 'python', code: "print('c' * 3001)" }))).toMatch(SHA_IN_TEXT);
  });

  it('stops a program that runs longer than 30 s, below 32 s', async () => {
    const started = Date.now();
    const reply = await call('sandbox_run', { language: 'bash', code: 'sleep 60' });
    const elapsed = Date.now() - started;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('timed out after 30 s');
    expect(elapsed).toBeLessThan(32_000);
  }, 60_000);

  it('refuses a language it does not run', () => {
    const tool = toolNamed('sandbox_run');
    const parsed = (tool.schema as Record<string, { safeParse: (v: unknown) => { success: boolean } }>).language;
    expect(parsed.safeParse('ruby').success).toBe(false);
  });
});

describe('sandbox_batch: commands in order, their outputs in the index, hits for queries', () => {
  it('is registered in the sandbox-run category with destructiveHint', () => {
    const tool = toolNamed('sandbox_batch');
    expect(tool.category).toBe('sandbox-run');
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('answers each command with its exit code and sha, and the hits of a query among the batch outputs', async () => {
    const reply = await call('sandbox_batch', { commands: ['echo alpha', 'echo beta; echo gamma >&2; exit 2'], queries: ['gamma'] });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toMatch(/\[1\] exit 0 sha=[0-9a-f]{12}/);
    expect(text).toMatch(/\[2\] exit 2 sha=[0-9a-f]{12}/);
    expect(text).toMatch(/query "gamma": \d hit\(s\)/);
    expect(text).toMatch(/sha=[0-9a-f]{12} [\s\S]*gamma/);
  });

  it('marks an output cut at 4 MB in its status line', async () => {
    const reply = await call('sandbox_batch', { commands: ['head -c 4500000 /dev/zero | tr "\\0" x'] });
    expect(replyText(reply)).toMatch(/\[1\] exit 0 cut at 4 MB sha=[0-9a-f]{12}/);
  }, 60_000);

  it('says no hit for a query that no output of the batch contains', async () => {
    const reply = await call('sandbox_batch', { commands: ['echo alpha'], queries: ['zzqnomatchword'] });
    expect(replyText(reply)).toContain('query "zzqnomatchword": no hit');
  });

  it('dates a repeated batch output by its last run, so the index keeps it from that run', async () => {
    const commands = ['echo redatebatch'];
    await call('sandbox_batch', { commands });
    const first = runCreated('redatebatch');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call('sandbox_batch', { commands });
    expect(first).toBeDefined();
    expect(runCreated('redatebatch')).toBeGreaterThan(first as number);
  });

  it('refuses more than 10 commands and more than 5 queries', async () => {
    expect((await call('sandbox_batch', { commands: Array.from({ length: 11 }, () => 'echo x') })).isError).toBe(true);
    expect((await call('sandbox_batch', { commands: ['echo x'], queries: ['a', 'b', 'c', 'd', 'e', 'f'] })).isError).toBe(true);
  });
});

describe('store_add: files, directories and URLs as doc: sources', () => {
  // A name and the addresses it resolves to; a name not in the table does not resolve.
  const dns = (table: Record<string, Array<{ address: string; family: number }>>) => {
    net.lookup.mockImplementation(async (host: string) => {
      if (!(host in table)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      return table[host];
    });
  };
  const PUBLIC = { 'docs.example': [{ address: '93.184.216.34', family: 4 }] };
  // Serves the replies in order, one per connection, and returns the addresses the connections were made to.
  const serve = (...replies: Array<{ status: number; headers: Record<string, string>; body?: string | Buffer }>) => {
    const connected: string[] = [];
    const queue = [...replies];
    net.request.mockImplementation((url: URL, options: { lookup: (host: string, opts: object, cb: (error: null, address: string) => void) => void }, callback: (response: unknown) => void) => {
      const request = new EventEmitter() as EventEmitter & { end: () => void };
      request.end = () => {
        const reply = queue.shift();
        if (reply === undefined) throw new Error('store_add test: no reply left');
        options.lookup(url.hostname, {}, (_error, address) => connected.push(address));
        const response = Readable.from(reply.body === undefined ? [] : [Buffer.from(reply.body)]) as Readable & { statusCode: number; headers: Record<string, string> };
        response.statusCode = reply.status;
        response.headers = reply.headers;
        callback(response);
      };
      return request;
    });
    return connected;
  };
  afterEach(() => {
    net.lookup.mockReset();
    net.request.mockReset();
  });

  it('is registered in the sandbox-run category with destructiveHint', () => {
    const tool = toolNamed('store_add');
    expect(tool.category).toBe('sandbox-run');
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('indexes a project file and finds its words with output_search source doc:', async () => {
    const reply = await call('store_add', { path: 'package.json', label: 'pkgjson' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('1 document(s) under doc:pkgjson');
    expect(replyText(reply)).toMatch(/sha=[0-9a-f]{12} package\.json/);
    const hits = replyText(await call('output_search', { query: 'claudecode', source: 'doc:' }));
    expect(hits).toContain('doc:pkgjson');
  });

  it('indexes the text files of a project directory', async () => {
    const reply = await call('store_add', { path: 'src/tools/sandbox', label: 'sandboxsrc' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toMatch(/\d+ document\(s\) under doc:sandboxsrc/);
    expect(replyText(reply)).toContain('store-add.ts');
  });

  it('refuses a URL in the metadata range before it requests it', async () => {
    const reply = await call('store_add', { url: 'http://169.254.169.254/', label: 'meta' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(net.request).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves to an internal address, before any request', async () => {
    dns({
      'loopback.example': [{ address: '127.0.0.1', family: 4 }],
      'localhost.': [{ address: '127.0.0.1', family: 4 }],
      'cgnat.example': [{ address: '100.64.0.1', family: 4 }],
      'mapped.example': [{ address: '::ffff:7f00:1', family: 6 }],
    });
    for (const url of ['http://loopback.example:8080/', 'http://localhost./', 'http://cgnat.example/', 'http://mapped.example/', 'http://100.64.0.1/']) {
      const reply = await call('store_add', { url, label: 'internal' });
      expect(reply.isError).toBe(true);
      expect(replyText(reply)).toContain('blocked');
    }
    expect(net.request).not.toHaveBeenCalled();
  });

  it('indexes a text URL reply from a public name, connecting to the address that was checked', async () => {
    dns(PUBLIC);
    const connected = serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'hello from the stub page' });
    const reply = await call('store_add', { url: 'https://docs.example/page', label: 'web' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('1 document(s) under doc:web');
    expect(connected).toEqual(['93.184.216.34']);
    expect(net.lookup).toHaveBeenCalledTimes(1);
    expect(replyText(await call('output_search', { query: 'stub', source: 'doc:' }))).toContain('doc:web');
  });

  it('refuses a reply that is not text', async () => {
    dns(PUBLIC);
    serve({ status: 200, headers: { 'content-type': 'image/png' }, body: '\x89PNG' });
    const image = await call('store_add', { url: 'https://docs.example/image.png', label: 'web' });
    expect(image.isError).toBe(true);
    expect(replyText(image)).toContain('is not text');
  });

  it('replaces the old version of a document stored again: output_search finds only the new text', async () => {
    dns(PUBLIC);
    serve(
      { status: 200, headers: { 'content-type': 'text/plain' }, body: 'the zebrafish version' },
      { status: 200, headers: { 'content-type': 'text/plain' }, body: 'the axolotl version' },
    );
    expect(replyText(await call('store_add', { url: 'https://docs.example/edit', label: 'edited' }))).toContain('1 document(s) under doc:edited; 0 already indexed');
    expect(replyText(await call('store_add', { url: 'https://docs.example/edit', label: 'edited' }))).toContain('1 document(s) under doc:edited; 0 already indexed');
    expect(replyText(await call('output_search', { query: 'zebrafish', source: 'doc:' }))).not.toContain('doc:edited');
    expect(replyText(await call('output_search', { query: 'axolotl', source: 'doc:' }))).toContain('doc:edited');
  });

  it('keeps an unchanged document once when it is stored again', async () => {
    dns(PUBLIC);
    const page = { status: 200, headers: { 'content-type': 'text/plain' }, body: 'unchanged quokka page' };
    serve(page, page);
    await call('store_add', { url: 'https://docs.example/same', label: 'same' });
    expect(replyText(await call('store_add', { url: 'https://docs.example/same', label: 'same' }))).toContain('1 already indexed');
    expect(replyText(await call('output_search', { query: 'quokka', source: 'doc:' }))).toContain('doc:same');
  });

  it('refuses a redirect to an internal address before a second request', async () => {
    dns({ ...PUBLIC, 'intranet.example': [{ address: '10.0.0.5', family: 4 }] });
    serve({ status: 302, headers: { location: 'https://intranet.example/admin' } });
    const reply = await call('store_add', { url: 'https://docs.example/start', label: 'hop' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(net.request).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to the metadata range before a second request, and a reply over 2 MB without a content-length', async () => {
    dns(PUBLIC);
    serve({ status: 302, headers: { location: 'http://169.254.169.254/' } });
    const reply = await call('store_add', { url: 'https://docs.example/redirect', label: 'hop' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(net.request).toHaveBeenCalledTimes(1);

    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(2 * 1024 * 1024 + 1) });
    const big = await call('store_add', { url: 'https://docs.example/big', label: 'big' });
    expect(big.isError).toBe(true);
    expect(replyText(big)).toContain('over 2097152 bytes');
  });

  it('refuses a name with an internal address among its public ones, before any request', async () => {
    dns({ 'mixed.example': [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] });
    const reply = await call('store_add', { url: 'https://mixed.example/page', label: 'mixed' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(net.request).not.toHaveBeenCalled();
  });

  it('stores a URL reached by redirects under the URL given, so a later store_add replaces the old version', async () => {
    dns({ ...PUBLIC, 'v1.example': [{ address: '93.184.216.35', family: 4 }], 'v2.example': [{ address: '93.184.216.36', family: 4 }] });
    serve(
      { status: 302, headers: { location: 'https://v1.example/current' } },
      { status: 200, headers: { 'content-type': 'text/plain' }, body: 'the marmotfirst version' },
      { status: 302, headers: { location: 'https://v2.example/current' } },
      { status: 200, headers: { 'content-type': 'text/plain' }, body: 'the marmotsecond version' },
    );
    expect(replyText(await call('store_add', { url: 'https://docs.example/latest', label: 'moving' }))).toContain('1 document(s) under doc:moving; 0 already indexed');
    expect(replyText(await call('store_add', { url: 'https://docs.example/latest', label: 'moving' }))).toContain('1 document(s) under doc:moving; 0 already indexed');
    expect(replyText(await call('output_search', { query: 'marmotfirst', source: 'doc:' }))).not.toContain('doc:moving');
    const second = replyText(await call('output_search', { query: 'marmotsecond', source: 'doc:' }));
    expect(second).toContain('doc:moving');
    expect(second).toContain('[https://v2.example/current]');
  });

  it('asks for an identity encoding, and refuses a compressed reply rather than indexing its bytes', async () => {
    dns(PUBLIC);
    const connected = serve({ status: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: gzipSync('<p>compressed page</p>') });
    const reply = await call('store_add', { url: 'https://docs.example/gzip', label: 'gz' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('content-encoding gzip is not supported');
    expect(connected).toHaveLength(1);
    expect(net.request.mock.calls[0][1]).toMatchObject({ headers: { 'accept-encoding': 'identity' } });
  });

  it('refuses both path and url, a label with a space, and a path outside the project', async () => {
    expect((await call('store_add', { path: 'README.md', url: 'https://example.com/', label: 'x' })).isError).toBe(true);
    expect((await call('store_add', { label: 'x' })).isError).toBe(true);
    expect((await call('store_add', { path: 'README.md', label: 'bad label' })).isError).toBe(true);
    expect((await call('store_add', { path: '/etc/hosts', label: 'hosts' })).isError).toBe(true);
  });

  it('keeps a stored secret in the query of a URL out of the reply and the output index', async () => {
    await withStoredSecret(async () => {
      dns(PUBLIC);
      serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: `the page holds ${PLAIN_VALUE} here` });
      const reply = await call('store_add', { url: `https://docs.example/page?token=${PLAIN_VALUE}`, label: 'secret-web' });
      expect(reply.isError).toBeUndefined();
      expect(replyText(reply)).toContain('1 document(s) under doc:secret-web');
      expect(replyText(reply)).toContain('[REDACTED]');
      expect(replyText(reply)).not.toContain(PLAIN_VALUE);
      expectNoStoredValueInIndex();
    });
  });

  it('keeps a document with a stored value masked, and keeps none while the secret store cannot be read', async () => {
    const secrets = secretsOn();
    try {
      dns(PUBLIC);
      serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: `the vault page holds ${VALUE} here` });
      const reply = await call('store_add', { url: 'https://docs.example/vault', label: 'vault' });
      expect(reply.isError).toBeUndefined();
      expect(replyText(reply)).toContain('1 document(s) under doc:vault');
      const hits = replyText(await call('output_search', { query: 'vault page', source: 'doc:' }));
      expect(hits).toContain('the vault page holds [REDACTED] here');
      expect(hits).not.toContain(VALUE);
      expect(stateHolds('the vault page holds [REDACTED] here')).toBe(true);
      expect(stateHolds(VALUE)).toBe(false);

      writeFileSync(join(secrets.home, 'secrets', 'store.json'), 'not json');
      const refused = await call('store_add', { url: 'https://docs.example/other', label: 'other' });
      expect(refused.isError).toBe(true);
      expect(replyText(refused)).toContain('nothing is stored and the content is not shown');
      expect(net.request).toHaveBeenCalledTimes(1);
    } finally {
      secrets.off();
    }
  });
});

// A value outside every secret pattern: only the stored literal masks it.
const PLAIN_VALUE = 'zaq-plain-4411';

// Runs `action` with a secret store that holds PLAIN_VALUE and the secrets group on: the masking reads both.
async function withStoredSecret<T>(action: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'omc-sandbox-secrets-'));
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_ENABLE_TOOLS = 'sandbox-run,secrets';
  try {
    setSecret(secretsDir(), { name: 'PLAIN_TOKEN', kind: 'env', value: PLAIN_VALUE });
    return await action();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

// The output index holds something, and no file of it holds the stored value.
function expectNoStoredValueInIndex(): void {
  const files = filesUnder(getOmcRoot(validateWorkingDirectory()));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(readFileSync(file).includes(PLAIN_VALUE), file).toBe(false);
}

describe('sandbox tools with a stored secret', () => {
  it('keeps the stored value out of a short and a large sandbox_run reply and out of the output index', async () => {
    await withStoredSecret(async () => {
      const short = await call('sandbox_run', { language: 'bash', code: `echo ${PLAIN_VALUE}` });
      expect(replyText(short)).toBe('[REDACTED]');

      const large = await call('sandbox_run', {
        language: 'bash',
        code: `echo ${PLAIN_VALUE}; for i in $(seq 1 300); do echo "line $i padding padding padding padding padding"; done; echo ${PLAIN_VALUE}`,
      });
      expect(replyText(large)).toMatch(/sha=[0-9a-f]{12}/);
      expect(replyText(large)).toContain('[REDACTED]');
      expect(replyText(large)).not.toContain(PLAIN_VALUE);
      expectNoStoredValueInIndex();
    });
  });

  it('keeps the stored value out of a sandbox_batch reply and out of the output index', async () => {
    await withStoredSecret(async () => {
      const reply = await call('sandbox_batch', {
        commands: [`echo ${PLAIN_VALUE}`, `for i in $(seq 1 300); do echo "row $i padding padding padding padding padding"; done; echo ${PLAIN_VALUE}`],
      });
      expect(reply.isError).toBeUndefined();
      expect(replyText(reply)).toContain('[REDACTED]');
      expect(replyText(reply)).not.toContain(PLAIN_VALUE);
      expectNoStoredValueInIndex();
    });
  });

  it('runs no program while the secret store cannot be read, and answers the refusal', async () => {
    await withStoredSecret(async () => {
      writeFileSync(join(secretsDir(), 'store.json'), '{ not json');
      const marker = join(secretsDir(), 'ran');
      const answer = await call('sandbox_run', { language: 'bash', code: `touch "${marker}"` });
      expect(replyText(answer)).toContain(UNMASKABLE_REFUSAL);
      expect(existsSync(marker)).toBe(false);
    });
  });

  it('refuses to run or to store while the secret store cannot be read', async () => {
    await withStoredSecret(async () => {
      writeFileSync(join(secretsDir(), 'store.json'), '{ not json');
      const requests: Array<[string, Record<string, unknown>]> = [
        ['sandbox_run', { language: 'bash', code: 'echo hi' }],
        ['sandbox_batch', { commands: ['echo hi'] }],
        ['store_add', { path: 'package.json', label: 'pkg' }],
      ];
      for (const [name, args] of requests) {
        const reply = await call(name, args);
        expect(reply.isError, name).toBe(true);
        expect(replyText(reply), name).toContain(UNMASKABLE_REFUSAL);
      }
    });
  });
});

describe('the secrets group: a stored value is masked before the output index keeps, hashes or answers an output', () => {
  let secrets: { home: string; off: () => void };
  beforeAll(() => {
    secrets = secretsOn();
  });
  afterAll(() => {
    secrets.off();
  });

  it('keeps no copy of a stored value in a large run: the reply, every output_fetch slice and the index are free of it', async () => {
    const reply = await call('sandbox_run', { language: 'python', code: `print('head line ${VALUE} after')\nprint('x' * 3500)` });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(VALUE);
    const sha = SHA_IN_TEXT.exec(text)?.[1];
    expect(sha).toBeDefined();
    const whole = (await fetchSlices(sha as string, 97)).join('\n');
    expect(whole).toContain('head line [REDACTED] after');
    expect(whole).not.toContain(VALUE);
    expect(stateHolds('head line [REDACTED] after')).toBe(true);
    expect(stateHolds(VALUE)).toBe(false);
  });

  it('gives the best chunks of a large run for intent with the value masked in them', async () => {
    const code = `for i in range(400):\n    print("filler", i, "x" * 60)\n    if i == 200:\n        print("NEEDLE ${VALUE}")`;
    const text = replyText(await call('sandbox_run', { language: 'python', code, intent: 'NEEDLE' }));
    expect(text).toContain('NEEDLE [REDACTED]');
    expect(text).not.toContain(VALUE);
  });

  it('keeps no copy of a stored value in a batch output, in its reply or in the index', async () => {
    const reply = await call('sandbox_batch', { commands: [`echo ${VALUE}; head -c 3000 /dev/zero | tr '\\0' y`] });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(VALUE);
    const sha = SHA_IN_TEXT.exec(text)?.[1];
    expect(sha).toBeDefined();
    const whole = (await fetchSlices(sha as string, 200)).join('\n');
    expect(whole).toContain('[REDACTED]');
    expect(whole).not.toContain(VALUE);
    expect(stateHolds(VALUE)).toBe(false);
  });

  it('masks a stored value in a short run, and refuses a short run while the secret store cannot be read', async () => {
    const short = replyText(await call('sandbox_run', { language: 'bash', code: `echo short ${VALUE}` }));
    expect(short).toContain('short [REDACTED]');
    expect(short).not.toContain(VALUE);

    writeFileSync(join(secrets.home, 'secrets', 'store.json'), 'not json');
    const refused = await call('sandbox_run', { language: 'bash', code: 'echo tiny-output-marker' });
    expect(refused.isError).toBe(true);
    expect(replyText(refused)).toContain('nothing is stored and the content is not shown');
    expect(replyText(refused)).not.toContain('tiny-output-marker');
  });

  it('stores nothing and runs nothing while the secret store cannot be read, and says so', async () => {
    writeFileSync(join(secrets.home, 'secrets', 'store.json'), 'not json');
    const run = await call('sandbox_run', { language: 'python', code: "print('unmaskable ' + 'u' * 3500)" });
    expect(run.isError).toBe(true);
    expect(replyText(run)).toContain('nothing is stored and the content is not shown');
    expect(replyText(run)).toContain('the secret store cannot be read');
    expect(replyText(run)).not.toMatch(SHA_IN_TEXT);
    expect(replyText(await call('output_search', { query: 'unmaskable', source: 'run:' }))).toContain('no hit for');

    const marker = join(secrets.home, 'batch-ran');
    const batch = await call('sandbox_batch', { commands: [`touch ${marker}`] });
    expect(batch.isError).toBe(true);
    expect(replyText(batch)).toContain('nothing is stored and the content is not shown');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs no program while the secret store cannot be read, and says so', async () => {
    writeFileSync(join(secrets.home, 'secrets', 'store.json'), 'not json');
    const marker = join(secrets.home, 'run-ran');
    const run = await call('sandbox_run', { language: 'bash', code: `touch ${marker}` });
    expect(run.isError).toBe(true);
    expect(replyText(run)).toContain('nothing is stored and the content is not shown');
    expect(existsSync(marker)).toBe(false);
  });
});
