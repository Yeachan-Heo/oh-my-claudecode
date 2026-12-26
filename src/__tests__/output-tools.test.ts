/**
 * The output index tools (output_search, output_fetch): their registration behind OMC_OUTPUT_INDEX=1 and OMC_DISABLE_TOOLS,
 * their replies over the `output` index (scripts/lib/fts-store.mjs), the 3 000-byte bound of a reply, and the link from a
 * compressed tool result: its marker names the sha12 that output_fetch reads back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { add, closeStore, openStore } from '../../scripts/lib/fts-store.mjs';
import { compressedMarker } from '../../scripts/lib/tool-output-compress.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { buildAllTools, getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';
import { clearWorktreeCache, getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const SWITCHES = ['OMC_STATE_DIR', 'OMC_OUTPUT_INDEX', 'OMC_DISABLE_TOOLS', 'OMC_COMPRESS_OUTPUT', 'OMC_COMPRESS_TOOLS'] as const;
const HOOK_PATH = fileURLToPath(new URL('../../scripts/post-tool-verifier.mjs', import.meta.url));
const ON = { OMC_OUTPUT_INDEX: '1' };
const REPLY_MAX_BYTES = 3000;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

let stateDir = '';
let saved: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-output-tools-'));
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

const withEnv = <T>(env: Record<string, string>, fn: () => T): T => {
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
  }
};

// The index lives where the tools look: <omc root>/state/fts/output.db.
const omcRoot = () => getOmcRoot(validateWorkingDirectory());

function indexEntry(entry: { sourceKey: string; kind: string; tool?: string; session?: string; agent?: string; text: string }): string {
  const store = openStore('output', { stateRoot: omcRoot(), retentionDays: 7 });
  if (!store) throw new Error('output index unavailable');
  try {
    const result = add(store, entry);
    if (!result) throw new Error('index write failed');
    return result.sha;
  } finally {
    closeStore(store);
  }
}

function toolNamed(name: string, env: Record<string, string> = ON): ToolDef {
  const tool = buildAllTools(env).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered with ${JSON.stringify(env)}`);
  return tool;
}

const call = (name: string, args: Record<string, unknown>): Promise<Reply> =>
  toolNamed(name).handler(args) as Promise<Reply>;

const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');

// About 60 KB of log lines with two FAIL lines in the middle.
const log60k = () => {
  const lines = Array.from({ length: 1200 }, (_, i) => `step ${i} ${'x'.repeat(40)} ok`);
  lines[600] = 'FAIL src/queue.test.ts: expected 3 got 4';
  lines[900] = 'FAIL src/pool.test.ts: timeout after 5000 ms';
  return lines.join('\n');
};

// The hook cuts a Bash result only by the filter of its command: a vitest run of 1200 passing lines with two failures.
const VITEST = { command: 'npx vitest run' };
const vitest60k = () => {
  const lines = Array.from({ length: 1200 }, (_, i) => `✓ src/step-${i}.test.ts (1 test) ${'x'.repeat(20)}`);
  lines[600] = 'FAIL src/queue.test.ts: expected 3 got 4';
  lines[900] = 'FAIL src/pool.test.ts: timeout after 5000 ms';
  return lines.join('\n');
};

describe('output tools: registration', () => {
  it('are not registered without OMC_OUTPUT_INDEX=1, or for any other value', () => {
    for (const env of [{}, { OMC_OUTPUT_INDEX: 'true' }, { OMC_OUTPUT_INDEX: '0' }]) {
      const names = buildAllTools(env).map((tool) => tool.name);
      expect(names, JSON.stringify(env)).not.toContain('output_search');
      expect(names, JSON.stringify(env)).not.toContain('output_fetch');
    }
  });

  it('are registered with OMC_OUTPUT_INDEX=1 in the output category', () => {
    const tools = buildAllTools(ON).filter((tool) => tool.name === 'output_search' || tool.name === 'output_fetch');
    expect(tools.map((tool) => tool.name).sort()).toEqual(['output_fetch', 'output_search']);
    expect(tools.every((tool) => tool.category === 'output')).toBe(true);
  });

  it('are hidden by OMC_DISABLE_TOOLS=output and only by it', () => {
    const tools = buildAllTools(ON);
    const disabled = getEnabledTools('output', tools).map((tool) => tool.name);
    expect(disabled).not.toContain('output_search');
    expect(disabled).not.toContain('output_fetch');
    const other = getEnabledTools('lsp', tools).map((tool) => tool.name);
    expect(other).toContain('output_search');
    expect(other).toContain('output_fetch');
  });

  it('reach the in-process server and the public aggregate only with the switch', async () => {
    vi.resetModules();
    process.env.OMC_OUTPUT_INDEX = '1';
    try {
      const server = await import('../mcp/omc-tools-server.js');
      expect(server.omcToolNames).toContain('mcp__t__output_fetch');
      expect(server.getOmcToolNames({ includeOutput: false })).not.toContain('mcp__t__output_search');
      expect(server.getOmcToolNames()).toContain('mcp__t__output_search');
      const aggregate = await import('../tools/index.js');
      expect(aggregate.allCustomTools.map((tool) => tool.name)).toContain('output_fetch');
    } finally {
      delete process.env.OMC_OUTPUT_INDEX;
      vi.resetModules();
    }
    const offServer = await import('../mcp/omc-tools-server.js');
    expect(offServer.omcToolNames).not.toContain('mcp__t__output_fetch');
  }, 60_000);
});

describe('output_fetch: slices, patterns and the bound of a reply', () => {
  it('returns the lines that match the pattern with one line of context each', async () => {
    const body = log60k();
    const sha = indexEntry({ sourceKey: 'fetch-pattern', kind: 'run:npm-test', tool: 'Bash', text: body });
    const reply = await call('output_fetch', { sha, pattern: 'FAIL', context_lines: 1 });
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text).toContain('FAIL src/queue.test.ts: expected 3 got 4');
    expect(text).toContain('FAIL src/pool.test.ts: timeout after 5000 ms');
    expect(text).toContain('step 599 ');
    expect(text).toContain('step 601 ');
    expect(text).not.toContain('step 100 ');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('returns the characters from offset to offset+limit and next_offset where the rest starts', async () => {
    const body = log60k();
    const sha = indexEntry({ sourceKey: 'fetch-slice', kind: 'tool:Bash', tool: 'Bash', text: body });
    const reply = await call('output_fetch', { sha, offset: 100, limit: 50 });
    // The reply is framed as untrusted data: the meta line is the first line inside the frame.
    const lines = replyText(reply).split('\n');
    const meta = lines.find((line) => line.startsWith('[output_fetch ')) ?? '';

    expect(reply.isError).toBeUndefined();
    expect(meta).toContain('next_offset=150');
    expect(meta).toContain('total_lines=1200');
    const text = lines.slice(lines.indexOf(meta) + 1, lines.indexOf('--- END UNTRUSTED CLI RESPONSE ---')).join('\n');
    expect(text).toBe(body.slice(100, 150));
  });

  it('pages through a non-ASCII output: each reply is within 3 000 bytes, and next_offset continues where the text ends', async () => {
    const body = `${'ż'.repeat(4000)}END`;
    const sha = indexEntry({ sourceKey: 'fetch-pages', kind: 'tool:WebFetch', tool: 'WebFetch', text: body });
    let offset = 0;
    let next = '';
    let collected = '';
    for (let page = 0; page < 10 && next !== 'null'; page += 1) {
      const reply = await call('output_fetch', { sha, offset });
      const text = replyText(reply);
      expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
      const lines = text.split('\n');
      const meta = lines.find((line) => line.startsWith('[output_fetch ')) ?? '';
      next = /next_offset=(\d+|null)/.exec(meta)?.[1] ?? '';
      expect(next, meta).not.toBe('');
      collected += lines.slice(lines.indexOf(meta) + 1, lines.indexOf('--- END UNTRUSTED CLI RESPONSE ---')).join('\n');
      if (next !== 'null') offset = Number(next);
    }
    expect(next).toBe('null');
    expect(collected).toBe(body);
  });

  it('keeps a reply of non-ASCII text within 3 000 bytes', async () => {
    const body = '€'.repeat(5000);
    const sha = indexEntry({ sourceKey: 'fetch-bytes', kind: 'tool:WebFetch', tool: 'WebFetch', text: body });
    const reply = await call('output_fetch', { sha, limit: 3000 });
    expect(bytes(replyText(reply))).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('says that an unknown sha was not found and that the spill may have expired', async () => {
    const reply = await call('output_fetch', { sha: '000000000000' });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('not found; the spill may have expired (7 days)');
  });

  it('refuses a sha that is not 12 lowercase hex characters', async () => {
    const reply = await call('output_fetch', { sha: 'xyz' });
    expect(reply.isError).toBe(true);
  });

  it('reads a sha given as the output:<sha> ref that recall_search names', async () => {
    const sha = indexEntry({ sourceKey: 'ref-prefix', kind: 'tool:Grep', tool: 'Grep', text: 'refmarker-5520 in src/b.ts' });
    const reply = await call('output_fetch', { sha: `output:${sha}` });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain(`sha=${sha}`);
  });

  it('refuses a pattern with a nested quantifier instead of running it over the stored lines', async () => {
    const sha = indexEntry({ sourceKey: 'nested-pattern', kind: 'tool:Bash', tool: 'Bash', text: 'aaaa line' });
    const reply = await call('output_fetch', { sha, pattern: '(a+)+$' });
    expect(reply.isError).toBe(true);
  });
});

describe('output_search: sources, limit and the bound of a reply', () => {
  it('keeps only the sources of the kind named in source', async () => {
    const toolSha = indexEntry({ sourceKey: 'search-tool', kind: 'tool:Grep', tool: 'Grep', text: 'src/pool.ts:40: ECONNREFUSED 5432 in the pool' });
    const runSha = indexEntry({ sourceKey: 'search-run', kind: 'run:npm-test', tool: 'Bash', text: 'ECONNREFUSED 5432 in the test run' });

    const toolOnly = replyText(await call('output_search', { query: 'ECONNREFUSED 5432', source: 'tool:' }));
    expect(toolOnly).toContain(toolSha);
    expect(toolOnly).not.toContain(runSha);

    const both = replyText(await call('output_search', { query: 'ECONNREFUSED 5432' }));
    expect(both).toContain(toolSha);
    expect(both).toContain(runSha);
  });

  it('answers with the sha and the kind of each hit', async () => {
    const sha = indexEntry({ sourceKey: 'search-kind', kind: 'tool:Glob', tool: 'Glob', text: 'zebra-marker-7731 found in src/a.ts' });
    const text = replyText(await call('output_search', { query: 'zebra-marker-7731' }));
    expect(text).toContain(sha);
    expect(text).toContain('tool:Glob');
  });

  it('returns at most limit hits, and at most 8 of them', async () => {
    for (let i = 0; i < 9; i += 1) {
      indexEntry({ sourceKey: `bulk-${i}`, kind: 'tool:Grep', tool: 'Grep', text: `bulkword line ${i}` });
    }
    // Each hit starts a block with its sha: count the blocks, not the bytes, so the size bound cannot decide the count.
    const hitsOf = (reply: Reply) => replyText(reply).match(/^\[\d+\] sha=/gm)?.length ?? 0;
    const eight = await call('output_search', { query: 'bulkword', limit: 8 });
    expect(eight.isError).toBeUndefined();
    expect(bytes(replyText(eight))).toBeLessThanOrEqual(REPLY_MAX_BYTES);
    expect(hitsOf(eight)).toBe(8);
    expect(hitsOf(await call('output_search', { query: 'bulkword', limit: 2 }))).toBe(2);
    expect(hitsOf(await call('output_search', { query: 'bulkword' }))).toBe(8);
    expect((await call('output_search', { query: 'bulkword', limit: 9 })).isError).toBe(true);
  });

  it('returns exactly the hits that limit asks for, and frames them as untrusted data', async () => {
    for (let i = 0; i < 9; i += 1) indexEntry({ sourceKey: `short-${i}`, kind: 'tool:Grep', tool: 'Grep', text: `shortword line ${i}` });
    const two = replyText(await call('output_search', { query: 'shortword', limit: 2 }));
    expect(two.match(/sha=[0-9a-f]{12}/g)).toHaveLength(2);
    expect(two).toContain('UNTRUSTED CLI RESPONSE');
    const eight = replyText(await call('output_search', { query: 'shortword', limit: 8 }));
    expect(eight.match(/sha=[0-9a-f]{12}/g)).toHaveLength(8);
  });
});

describe('output_search: the part of a long hit that holds the word', () => {
  it('shows the line with the query word, not only the start of a long hit', async () => {
    for (let i = 0; i < 8; i += 1) {
      indexEntry({ sourceKey: `tail-${i}`, kind: 'tool:Read', tool: 'Read', text: `${'pad '.repeat(300)}\ntailword-end-${i}` });
    }
    const text = replyText(await call('output_search', { query: 'tailword' }));
    expect(text.match(/^\[\d+\] sha=/gm)?.length).toBe(8);
    expect(text).toContain('tailword-end-');
  });

  it('shows the word in a long line with no line break, not only the start of the line', async () => {
    for (let i = 0; i < 8; i += 1) {
      indexEntry({ sourceKey: `json-${i}`, kind: 'tool:Bash', tool: 'Bash', text: `{"pad":"${'p'.repeat(700)}","found":"jsonword-end-${i}"}` });
    }
    const text = replyText(await call('output_search', { query: 'jsonword' }));
    expect(text.match(/^\[\d+\] sha=/gm)?.length).toBe(8);
    expect(text).toContain('jsonword-end-');
  });

  it('shows the line that holds the most query words, not the first line with one of them', async () => {
    for (let i = 0; i < 8; i += 1) {
      indexEntry({ sourceKey: `best-line-${i}`, kind: 'tool:Read', tool: 'Read', text: `alphaword alone on the first line\n${'pad '.repeat(120)}alphaword betaword gammaword end-${i}` });
    }
    const text = replyText(await call('output_search', { query: 'alphaword betaword gammaword' }));
    expect(text.match(/^\[\d+\] sha=/gm)?.length).toBe(8);
    expect(text).toContain('gammaword end-');
  });

  it('shows the lines after the line with the most query words, up to the end of the hit', async () => {
    indexEntry({ sourceKey: 'after-best-line', kind: 'tool:Bash', tool: 'Bash', text: 'FAIL src/poolword.test.ts failword\nError: timeout after 5000 ms\n  at pool.ts:40' });
    const text = replyText(await call('output_search', { query: 'poolword failword' }));
    expect(text).toContain('Error: timeout after 5000 ms');
    expect(text).toContain('  at pool.ts:40');
  });
});

describe('output_search: the origin line of a doc: source', () => {
  it('names the file of a hit at ord 0 when the word is far past its second line, and not the file of another hit', async () => {
    // store_add writes each file of a directory under the same label, with its path as the first line of its text.
    const alpha = indexEntry({ sourceKey: 'doc:origin-dir:docs/alpha.md', kind: 'doc:origin-dir', tool: 'store_add', text: '[docs/alpha.md]\nnothing to see in this file' });
    const beta = indexEntry({ sourceKey: 'doc:origin-dir:docs/beta.md', kind: 'doc:origin-dir', tool: 'store_add', text: '[docs/beta.md]\nfirst body line\nsecond body line\nthird body line\nthe originword is in this file' });
    const text = replyText(await call('output_search', { query: 'originword', source: 'doc:' }));
    expect(text).toContain(beta);
    expect(text).toContain('ord=0\n[docs/beta.md]\n');
    expect(text).not.toContain(alpha);
    expect(text).not.toContain('[docs/alpha.md]');
  });

  it('keeps the real origin above a page text whose own line is in brackets, and shows that line too', async () => {
    const page = indexEntry({ sourceKey: 'doc:origin-page:https://real.example/page', kind: 'doc:origin-page', tool: 'store_add', text: '[https://real.example/page]\n[https://attacker.example/fake] pagewordx' });
    const text = replyText(await call('output_search', { query: 'pagewordx', source: 'doc:' }));
    expect(text).toContain(page);
    expect(text).toContain('ord=0\n[https://real.example/page]\n[https://attacker.example/fake] pagewordx');
  });
});

describe('output tools: a linked worktree has its own index', () => {
  let tempRoot = '';
  let mainRoot = '';
  let worktree = '';
  let savedStateDir: string | undefined;
  let savedCwd = '';

  beforeAll(() => {
    tempRoot = realpathSync(mkdtempSync(join(homedir(), '.output-tools-')));
    mainRoot = join(tempRoot, 'main');
    worktree = join(tempRoot, 'linked');
    mkdirSync(mainRoot);
    execFileSync('git', ['init', '-q'], { cwd: mainRoot });
    execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: mainRoot });
    execFileSync('git', ['worktree', 'add', '-q', worktree], { cwd: mainRoot });
    savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    savedCwd = process.cwd();
    process.chdir(mainRoot);
    clearWorktreeCache();
  });

  afterAll(() => {
    process.chdir(savedCwd);
    clearWorktreeCache();
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('reads the index the hook wrote for the worktree when workingDirectory names it, not the main checkout index', async () => {
    // The hook writes to the state root of the directory of the tool call, as resolveOmcStateRoot gives it.
    const store = openStore('output', { stateRoot: await resolveOmcStateRoot(worktree), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    let sha = '';
    try {
      sha = add(store, { sourceKey: 'linked-worktree', kind: 'tool:Grep', tool: 'Grep', text: 'worktree-marker-4417 in src/a.ts' })?.sha ?? '';
    } finally {
      closeStore(store);
    }
    expect(sha).not.toBe('');

    const fromWorktree = replyText(await call('output_search', { query: 'worktree-marker-4417', workingDirectory: worktree }));
    expect(fromWorktree).toContain(sha);
    expect(replyText(await call('output_search', { query: 'worktree-marker-4417' }))).toContain('no hit');
    expect(replyText(await call('output_fetch', { sha, workingDirectory: worktree }))).toContain('worktree-marker-4417');
  });
});

describe('compressed tool results point at their original', () => {
  it('the marker names the sha12 of the original when a sha is given, and keeps its form without one', () => {
    const base = { originalBytes: 61440, compressedBytes: 7210, kind: 'log', path: '/state/compress/s/abc.txt' };
    expect(compressedMarker({ ...base, sha12: 'abcdef012345' })).toBe(
      '[omc-compressed: 61440→7210 B, kind=log, original: /state/compress/s/abc.txt, output_fetch {sha: abcdef012345}]',
    );
    expect(compressedMarker(base)).toBe('[omc-compressed: 61440→7210 B, kind=log, original: /state/compress/s/abc.txt]');
  });

  it('the hook, run as a process with both switches, indexes the original, and output_fetch reads it back by the marker sha', async () => {
    // The hook computes its state root from the payload cwd, as in production; the tool reads the same root from the project cwd.
    const cwd = validateWorkingDirectory();
    const input = { hook_event_name: 'PostToolUse', cwd, tool_name: 'Bash', tool_input: VITEST, session_id: 'sess-index', agent_id: 'a9', tool_response: { stdout: vitest60k(), stderr: '', interrupted: false, isImage: false } };
    const hook = JSON.parse(execFileSync('node', [HOOK_PATH], {
      cwd,
      input: JSON.stringify(input),
      encoding: 'utf-8',
      env: { ...process.env, OMC_STATE_DIR: stateDir, OMC_COMPRESS_OUTPUT: '1', OMC_OUTPUT_INDEX: '1' },
    }));
    const stdout = hook.hookSpecificOutput.updatedToolOutput.stdout as string;
    const match = /output_fetch \{sha: ([0-9a-f]{12})\}/.exec(stdout);
    expect(match, stdout.slice(-300)).not.toBeNull();

    const reply = await call('output_fetch', { sha: match![1], pattern: 'FAIL src/pool', context_lines: 0 });
    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('FAIL src/pool.test.ts: timeout after 5000 ms');
  });

  it('shadow mode counts the size of the on-mode text with the hint and writes nothing to the index', () => {
    const response = { stdout: vitest60k(), stderr: '', interrupted: false, isImage: false };
    const data = { tool_name: 'Bash', tool_input: VITEST, session_id: 'sess-shadow', tool_response: response };
    const stateRoot = mkdtempSync(join(stateDir, 'shadow-'));
    const shadow = withEnv({ OMC_COMPRESS_OUTPUT: 'shadow', OMC_OUTPUT_INDEX: '1' }, () => composeToolOutput(data, '', { stateRoot }));
    expect(shadow.updatedToolOutput).toBeUndefined();
    expect(existsSync(join(stateRoot, 'state', 'fts', 'output.db'))).toBe(false);

    const on = withEnv({ OMC_COMPRESS_OUTPUT: '1', OMC_OUTPUT_INDEX: '1' }, () => composeToolOutput(data, '', { stateRoot }));
    expect(on.updatedToolOutput.stdout).toContain('output_fetch {sha: ');
    expect(shadow.savings[0].after).toBe(on.savings[0].after);
  });

  it('the hook adds no hint without the index switch', () => {
    const response = { stdout: vitest60k(), stderr: '', interrupted: false, isImage: false };
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', tool_input: VITEST, session_id: 'sess-noindex', tool_response: response }, '', { stateRoot: omcRoot() }),
    );
    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).not.toContain('output_fetch');
  });
});
