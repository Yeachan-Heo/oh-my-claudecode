/**
 * The sandbox tools (sandbox_run, sandbox_batch, store_add): their registration behind OMC_ENABLE_TOOLS=sandbox and
 * OMC_DISABLE_TOOLS, the run of python, node and bash in a child process with a 30 s limit, and the reply of a large
 * output: its best chunks for `intent` and its sha, which output_fetch reads back from the output index.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAllTools, getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';
import { add, closeStore, openStore } from '../../scripts/lib/fts-store.mjs';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';

const SWITCHES = ['OMC_STATE_DIR', 'OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS', 'OMC_OUTPUT_INDEX'] as const;
// The sandbox group alone: its replies name output_fetch and output_search, which it registers without OMC_OUTPUT_INDEX.
const SANDBOX = { OMC_ENABLE_TOOLS: 'sandbox' };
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

describe('sandbox tools: registration', () => {
  it('are not registered without OMC_ENABLE_TOOLS=sandbox', () => {
    for (const env of [{}, { OMC_ENABLE_TOOLS: 'sqlite' }]) {
      const names = buildAllTools(env).map((tool) => tool.name);
      expect(names, JSON.stringify(env)).not.toContain('sandbox_run');
    }
  });

  it('are registered with OMC_ENABLE_TOOLS=sandbox in the sandbox category, with destructiveHint', () => {
    const tool = toolNamed('sandbox_run');
    expect(tool.category).toBe('sandbox');
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it('register the output tools once with the sandbox group alone, and OMC_DISABLE_TOOLS=output hides them', () => {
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

  it('are hidden by OMC_DISABLE_TOOLS=sandbox and only by it', () => {
    const tools = buildAllTools(SANDBOX);
    const disabled = getEnabledTools('sandbox', tools).map((tool) => tool.name);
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

  it('centres the excerpt on the words that bring the most different terms, not on "in" inside "info"', async () => {
    // One line of about 4 KB: "in" is a whole word only at the end, "info" holds it as a substring at the start.
    const code = "print('info ' + 'z' * 2000 + ' connection error ' + 'z' * 2000 + ' in the pool')";
    const reply = await call('sandbox_run', { language: 'python', code, intent: 'connection error in pool' });
    const text = replyText(reply);
    expect(text).toMatch(SHA_IN_TEXT);
    expect(text).toContain('connection error');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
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
  it('is registered in the sandbox category with destructiveHint', () => {
    const tool = toolNamed('sandbox_batch');
    expect(tool.category).toBe('sandbox');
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

  it('refuses more than 10 commands and more than 5 queries', async () => {
    expect((await call('sandbox_batch', { commands: Array.from({ length: 11 }, () => 'echo x') })).isError).toBe(true);
    expect((await call('sandbox_batch', { commands: ['echo x'], queries: ['a', 'b', 'c', 'd', 'e', 'f'] })).isError).toBe(true);
  });
});

describe('store_add: files, directories and URLs as doc: sources', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is registered in the sandbox category with destructiveHint', () => {
    const tool = toolNamed('store_add');
    expect(tool.category).toBe('sandbox');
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
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const reply = await call('store_add', { url: 'http://169.254.169.254/', label: 'meta' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('indexes a text URL reply, and refuses a reply that is not text', async () => {
    vi.stubGlobal('fetch', async () => new Response('hello from the stub page', { headers: { 'content-type': 'text/plain' } }));
    const reply = await call('store_add', { url: 'https://example.com/page', label: 'web' });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('1 document(s) under doc:web');
    expect(replyText(await call('output_search', { query: 'stub', source: 'doc:' }))).toContain('doc:web');

    vi.stubGlobal('fetch', async () => new Response('\x89PNG', { headers: { 'content-type': 'image/png' } }));
    const image = await call('store_add', { url: 'https://example.com/image.png', label: 'web' });
    expect(image.isError).toBe(true);
    expect(replyText(image)).toContain('is not text');
  });

  it('refuses a redirect to the metadata range before a second request, and a reply over 2 MB without a content-length', async () => {
    const redirect = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    vi.stubGlobal('fetch', redirect);
    const reply = await call('store_add', { url: 'https://example.com/redirect', label: 'hop' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('blocked');
    expect(redirect).toHaveBeenCalledTimes(1);

    vi.stubGlobal('fetch', async () => new Response('x'.repeat(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'text/plain' } }));
    const big = await call('store_add', { url: 'https://example.com/big', label: 'big' });
    expect(big.isError).toBe(true);
    expect(replyText(big)).toContain('over 2097152 bytes');
  });

  it('refuses both path and url, a label with a space, and a path outside the project', async () => {
    expect((await call('store_add', { path: 'README.md', url: 'https://example.com/', label: 'x' })).isError).toBe(true);
    expect((await call('store_add', { label: 'x' })).isError).toBe(true);
    expect((await call('store_add', { path: 'README.md', label: 'bad label' })).isError).toBe(true);
    expect((await call('store_add', { path: '/etc/hosts', label: 'hosts' })).isError).toBe(true);
  });
});
