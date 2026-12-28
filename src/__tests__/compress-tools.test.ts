/**
 * The compress group (OMC_ENABLE_TOOLS=compress): ctx_compress compresses a project file or a text on request and keeps the
 * masked original in the output index, so output_fetch reads it back by the hash; ctx_stats sums the savings log of
 * ctx_compress for the session (or for all sessions when the session is unknown); OMC_COMPRESS_STATS=off hides ctx_stats.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
import { originalPath } from '../../scripts/lib/tool-output-compress.mjs';
import { secretsDir, setSecret } from '../../scripts/lib/secret-store.mjs';
import { buildAllTools, getEnabledTools, type ToolDef } from '../mcp/tool-registry.js';
import { createCompressTools } from '../tools/compress-tools.js';
import { getOmcRoot } from '../lib/worktree-paths.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/worktree-paths.js')>('../lib/worktree-paths.js');
  const root = vi.fn(() => sandbox.root);
  return { ...actual, validateWorkingDirectory: root, validateWorkingDirectoryOrLinkedWorktree: root };
});

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const SWITCHES = ['OMC_STATE_DIR', 'OMC_SESSION_ID', 'OMC_OUTPUT_INDEX', 'OMC_COMPRESS_STATS', 'OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS'] as const;
const SESSION = 'sess-compress';
let base = '';
let outside = '';
let saved: Record<string, string | undefined> = {};

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(homedir(), '.omc-compress-tools-')));
  sandbox.root = join(base, 'project');
  outside = join(base, 'outside');
  mkdirSync(sandbox.root);
  mkdirSync(outside);
  saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));
  for (const name of SWITCHES) delete process.env[name];
  process.env.OMC_STATE_DIR = join(base, 'state');
  process.env.OMC_SESSION_ID = SESSION;
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');

// 5000 lines: 4997 `GET /health` lines that differ in their timing and 3 ERROR lines.
const logWithErrors = (lines = 5000) => {
  const out = Array.from({ length: lines }, (_, i) => `GET /health 200 ${3 + (i % 7)}ms`);
  out[1000] = 'ERROR db pool exhausted at step 1000';
  out[2500] = 'ERROR upstream timeout at step 2500';
  out[4000] = 'ERROR disk full at step 4000';
  return `${out.join('\n')}\n`;
};

// A project file under the sandbox root, written where the tool reads it.
function writeProjectFile(name: string, text: string): string {
  const file = join(sandbox.root, name);
  mkdirSync(join(sandbox.root, name, '..'), { recursive: true });
  writeFileSync(file, text);
  return name;
}

const withEnv = async <T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const [ctxCompressTool, ctxStatsTool] = createCompressTools();
const compress = (args: Record<string, unknown>): Promise<Reply> => ctxCompressTool.handler(args) as Promise<Reply>;
const stats = (args: Record<string, unknown> = {}): Promise<Reply> => ctxStatsTool.handler(args) as Promise<Reply>;
const fetchOutput = (args: Record<string, unknown>): Promise<Reply> => {
  const tool = buildAllTools({ OMC_OUTPUT_INDEX: '1' }).find((t) => t.name === 'output_fetch');
  if (!tool) throw new Error('output_fetch is not registered with OMC_OUTPUT_INDEX=1');
  return tool.handler(args) as Promise<Reply>;
};

// The text an output_fetch reply returns: the reply is framed as untrusted data, and the meta line is the first line inside the frame.
const fetchedText = (reply: Reply): string => {
  const lines = replyText(reply).split('\n');
  const meta = lines.findIndex((line) => line.startsWith('[output_fetch '));
  return lines.slice(meta + 1, lines.indexOf('--- END UNTRUSTED CLI RESPONSE ---')).join('\n');
};

const hashOf = (text: string): string => {
  const match = /hash=([0-9a-f]+)/.exec(text);
  if (!match) throw new Error(`no hash in: ${text.slice(0, 200)}`);
  return match[1];
};

describe('ctx_compress: a project file', () => {
  it('keeps the 3 ERROR lines and a line with the omitted count, at most 25% of the bytes, and a 12-character hash', async () => {
    const original = logWithErrors();
    const name = writeProjectFile('logs/app.log', original);
    const reply = await compress({ path: name });
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect((text.match(/ERROR/g) ?? []).length).toBe(3);
    expect(text).toMatch(/\[\.\.\. \d+ lines omitted\]/);
    expect(bytes(text)).toBeLessThanOrEqual(bytes(original) * 0.25);
    expect(hashOf(text)).toMatch(/^[0-9a-f]{12}$/);
  });

  it('names output_fetch with the hash in the retrieve line', async () => {
    const name = writeProjectFile('logs/retrieve.log', logWithErrors());
    const text = replyText(await compress({ path: name }));
    expect(text).toContain(`retrieve: output_fetch {sha: ${hashOf(text)}, pattern}`);
  });

  it('names output_fetch in the retrieve line only while the output category is on', async () => {
    const name = writeProjectFile('logs/output-off.log', logWithErrors());
    const off = replyText(await withEnv({ OMC_DISABLE_TOOLS: 'output' }, () => compress({ path: name })));
    expect(hashOf(off)).toMatch(/^[0-9a-f]{12}$/);
    expect(off).not.toContain('output_fetch');

    const on = replyText(await compress({ path: name }));
    expect(on).toContain('retrieve: output_fetch');
  });

  it('gives the same hash for the same text as path or as content', async () => {
    const original = logWithErrors();
    const name = writeProjectFile('logs/same.log', original);
    const byPath = hashOf(replyText(await compress({ path: name })));
    const byContent = hashOf(replyText(await compress({ content: original })));
    expect(byContent).toBe(byPath);
  });

  it('says that a text the core does not compress is not compressed, and returns no content', async () => {
    const reply = await compress({ content: 'a short text' });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('not compressed');
    expect(text).toContain('the time limit ran out, or the original could not be stored');
    expect(text).not.toContain('hash=');
  });

  it('says that a text that already carries the compression marker is a compressed output', async () => {
    const reply = await compress({ content: `${'ERROR one\n'.repeat(1000)}[omc-compressed: 3 of 9 items]` });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('already a compressed output');
    expect(text).not.toContain('hash=');
  });

  it('says that a text over the 2 MiB limit of the core is not compressed for that reason', async () => {
    const reply = await compress({ content: 'ERROR one\n'.repeat(220_000) });
    const text = replyText(reply);
    expect(reply.isError).toBeUndefined();
    expect(text).toContain('larger than 2 MiB');
    expect(text).not.toContain('hash=');
  });

  it('keeps the start and the end of a cut text over 8 KiB, says how many bytes it cut, and counts the bytes it returns', async () => {
    // Every tenth line is an ERROR line (kept with its neighbours), the rest are dropped by the cut; the last line is the summary.
    const lines = Array.from({ length: 600 }, (_, i) =>
      i % 10 === 0 ? `ERROR step ${i}: retry failed for shard ${i} after a timeout` : `GET /health 200 ${3 + (i % 7)}ms ok ${i}`);
    lines.push('Tests: 3 failed');
    const text = replyText(await compress({ content: `${lines.join('\n')}\n` }));

    expect(bytes(text)).toBeLessThanOrEqual(8192);
    expect(text).toMatch(/\[\d+ bytes cut\]/);
    expect(text).toContain('ERROR step 0: retry failed');
    expect(text).toContain('Tests: 3 failed');

    const row = readFileSync(savingsLogPath(getOmcRoot(sandbox.root)), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
    expect(row.tool).toBe('ctx_compress');
    expect(row.after).toBeLessThanOrEqual(8192);
    expect(text).toContain(`compressed_tokens=${Math.ceil(row.after / 4)}`);
  });

  it('refuses a path and a content given together, and a call with neither', async () => {
    const both = await compress({ path: 'logs/app.log', content: 'x' });
    expect(both.isError).toBe(true);
    const neither = await compress({});
    expect(neither.isError).toBe(true);
  });

  it('refuses a path outside the project', async () => {
    const outsideFile = join(outside, 'secret.log');
    writeFileSync(outsideFile, logWithErrors());
    const reply = await compress({ path: outsideFile });
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('outside the project');
  });

  it('refuses a FIFO in the project and does not wait for a writer', async () => {
    if (process.platform === 'win32') return;
    mkdirSync(join(sandbox.root, 'logs'), { recursive: true });
    const pipe = join(sandbox.root, 'logs', 'build.pipe');
    execFileSync('mkfifo', [pipe]);
    // The writer only ends a blocking read; the handler must refuse the FIFO without it.
    const writer = spawn('sh', ['-c', 'printf x > "$1"', 'sh', pipe], { stdio: 'ignore' });
    try {
      const reply = await compress({ path: 'logs/build.pipe' });
      expect(reply.isError).toBe(true);
      expect(replyText(reply)).toContain('not a regular file');
    } finally {
      writer.kill();
    }
  });
});

describe('ctx_compress cuts a JSON document', () => {
  // 4000 records on one line: a minified array, which only a cut of its records can shrink.
  const minifiedRecords = () =>
    JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ id: i, name: `item-${i}`, status: i % 3 === 0 ? 'done' : 'open', amount: i * 7 })));

  it('cuts a minified array, names its original by the hash, and output_fetch reads the original back', async () => {
    const original = minifiedRecords();
    const text = replyText(await compress({ content: original }));

    expect(text).toContain('transforms=json');
    const sizes = /original_tokens=(\d+) compressed_tokens=(\d+)/.exec(text);
    expect(Number(sizes?.[2])).toBeLessThan(Number(sizes?.[1]));
    const hash = hashOf(text);

    expect(readFileSync(originalPath(getOmcRoot(sandbox.root), SESSION, original), 'utf8')).toBe(original);
    const rest = fetchedText(await fetchOutput({ sha: hash }));
    expect(rest.length).toBeGreaterThan(2000);
    expect(original.startsWith(rest)).toBe(true);
  });
});

describe('output_fetch reads the original of ctx_compress back', () => {
  it('returns the start of the original unchanged, and a pattern returns the 3 ERROR lines', async () => {
    const original = logWithErrors();
    const name = writeProjectFile('logs/fetch.log', original);
    const hash = hashOf(replyText(await compress({ path: name })));

    const rest = fetchedText(await fetchOutput({ sha: hash }));
    expect(rest.length).toBeGreaterThan(2000);
    expect(original.startsWith(rest)).toBe(true);

    const errors = replyText(await fetchOutput({ sha: hash, pattern: 'ERROR' }));
    expect(errors.match(/ERROR/g)?.length).toBe(3);
  });

  it('never holds a key of the xai- form, in the reply or in the stored original', async () => {
    const key = `xai-${'A'.repeat(20)}`;
    const lines = logWithErrors(3000).split('\n');
    lines[10] = `request used key ${key} for the batch`;
    const name = writeProjectFile('logs/secret.log', lines.join('\n'));

    const text = replyText(await compress({ path: name }));
    expect(text).not.toContain(key);
    const hash = hashOf(text);

    const fetched = replyText(await fetchOutput({ sha: hash, pattern: 'batch' }));
    expect(fetched).toContain('request used key');
    expect(fetched).not.toContain(key);

    const stored = join(getOmcRoot(sandbox.root), 'state', 'compress', SESSION, `${hash}.txt`);
    expect(existsSync(stored)).toBe(true);
    expect(readFileSync(stored, 'utf8')).not.toContain(key);
  });
});

describe('ctx_compress and the stored secrets', () => {
  it('keeps a stored secret out of the reply and the stored original while the secrets group is on', async () => {
    const secret = 'pa|ss-SECRET-4471';
    await withEnv({ OMC_HOME: join(base, 'omc-home'), OMC_ENABLE_TOOLS: 'compress,secrets' }, async () => {
      setSecret(secretsDir(), { name: 'DEPLOY_KEY', kind: 'env', value: secret });
      const original = logWithErrors().replace('ERROR disk full at step 4000', `ERROR login with ${secret} failed`);
      const text = replyText(await compress({ content: original }));
      expect(text).not.toContain(secret);
      const fetched = fetchedText(await fetchOutput({ sha: hashOf(text), pattern: 'login with' }));
      expect(fetched).toContain('login with');
      expect(fetched).not.toContain(secret);
    });
  });

  it('masks a stored literal inside a credential field name without leaking the value', async () => {
    await withEnv({ OMC_HOME: join(base, 'omc-home'), OMC_ENABLE_TOOLS: 'compress,secrets' }, async () => {
      setSecret(secretsDir(), { name: 'PASS_KEY', kind: 'env', value: 'pass' });
      const original = logWithErrors().replace('ERROR disk full at step 4000', 'ERROR login curl --password=private-alphabetic-value failed');
      const text = replyText(await compress({ content: original }));
      expect(text).not.toContain('private-alphabetic-value');
      const fetched = fetchedText(await fetchOutput({ sha: hashOf(text), pattern: 'login' }));
      expect(fetched).not.toContain('private-alphabetic-value');
    });
  });
});

describe('ctx_compress writes a savings row', () => {
  it('appends one row with tool ctx_compress, the session, no agent and the sizes', async () => {
    const original = logWithErrors();
    const name = writeProjectFile('logs/row.log', original);
    const file = savingsLogPath(getOmcRoot(sandbox.root));
    const before = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;

    await compress({ path: name });

    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const added = rows.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ tool: 'ctx_compress', session: SESSION, agent: null, shadow: false });
    expect(added[0].before).toBe(bytes(original));
    expect(added[0].after).toBeLessThan(added[0].before);
  });
});

describe('ctx_stats: sums of ctx_compress', () => {
  let statsBase = '';
  let savedState: string | undefined;

  beforeAll(() => {
    // A fresh state root, so the rows of the other tests do not count here.
    statsBase = mkdtempSync(join(homedir(), '.omc-compress-stats-'));
    savedState = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = statsBase;
  });

  afterAll(() => {
    if (savedState === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedState;
    rmSync(statsBase, { recursive: true, force: true });
  });

  it('reports zero compressions when nothing was compressed in the session', async () => {
    const text = replyText(await withEnv({ OMC_SESSION_ID: 'sess-empty' }, () => stats({})));
    expect(text).toContain('scope=session: compressions=0');
  });

  it('leaves out rows older than the retention, also when nothing has pruned the log', async () => {
    const file = savingsLogPath(getOmcRoot(sandbox.root));
    const old = { ts: new Date(Date.now() - 31 * 86_400_000).toISOString(), session: 'sess-old', tool: 'ctx_compress', before: 9000, after: 100 };
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(old)}\n`);

    const text = replyText(await withEnv({ OMC_SESSION_ID: 'sess-old' }, () => stats({})));
    expect(text).toContain('scope=session: compressions=0');
  });

  it('sums the rows of the session', async () => {
    await withEnv({ OMC_SESSION_ID: 'sess-sum' }, async () => {
      await compress({ content: logWithErrors(3000) });
      await compress({ content: logWithErrors(3001) });
    });

    const text = replyText(await withEnv({ OMC_SESSION_ID: 'sess-sum' }, () => stats({ scope: 'session' })));
    expect(text).toContain('scope=session: compressions=2');
  });

  it('scope all counts the rows of every session, scope session only its own', async () => {
    await withEnv({ OMC_SESSION_ID: 'sess-other' }, () => compress({ content: logWithErrors(3003) }));

    const all = replyText(await withEnv({ OMC_SESSION_ID: 'sess-sum' }, () => stats({ scope: 'all' })));
    expect(all).toContain('scope=all: compressions=3');

    const own = replyText(await withEnv({ OMC_SESSION_ID: 'sess-sum' }, () => stats({})));
    expect(own).toContain('scope=session: compressions=2');
  });

  it('counts every session, and says so, when OMC_SESSION_ID is not set', async () => {
    const saved = process.env.OMC_SESSION_ID;
    delete process.env.OMC_SESSION_ID;
    try {
      const text = replyText(await stats({ scope: 'session' }));
      expect(text).toContain('session unknown, so all sessions are counted');
      expect(text).toContain('compressions=3');
    } finally {
      if (saved === undefined) delete process.env.OMC_SESSION_ID;
      else process.env.OMC_SESSION_ID = saved;
    }
  });

  it('writes the session unknown without OMC_SESSION_ID, and documents where the session comes from', async () => {
    expect(ctxStatsTool.description).toContain('OMC_SESSION_ID');
    expect(ctxStatsTool.description).toContain('all sessions');

    const name = writeProjectFile('logs/no-session.log', logWithErrors(3005));
    const saved = process.env.OMC_SESSION_ID;
    delete process.env.OMC_SESSION_ID;
    try {
      await compress({ path: name });
    } finally {
      if (saved === undefined) delete process.env.OMC_SESSION_ID;
      else process.env.OMC_SESSION_ID = saved;
    }
    const rows = readFileSync(savingsLogPath(getOmcRoot(sandbox.root)), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1)?.session).toBe('unknown');
  });

  it('is not registered with OMC_COMPRESS_STATS=off', () => {
    const names = buildAllTools({ OMC_ENABLE_TOOLS: 'compress', OMC_COMPRESS_STATS: 'off' }).map((tool) => tool.name);
    expect(names).toContain('ctx_compress');
    expect(names).not.toContain('ctx_stats');
  });
});

describe('the compress group', () => {
  const tools = (env: Record<string, string>): ToolDef[] => buildAllTools(env);

  it('is off by default', () => {
    expect(tools({}).map((tool) => tool.name)).not.toContain('ctx_compress');
  });

  it('registers ctx_compress, ctx_stats and output_fetch without OMC_OUTPUT_INDEX', () => {
    const names = tools({ OMC_ENABLE_TOOLS: 'compress' }).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['ctx_compress', 'ctx_stats', 'output_fetch']));
    expect(names).not.toContain('output_search');
  });

  it('registers output_fetch once when OMC_OUTPUT_INDEX=1 already does', () => {
    const names = tools({ OMC_ENABLE_TOOLS: 'compress', OMC_OUTPUT_INDEX: '1' }).map((tool) => tool.name);
    expect(names.filter((name) => name === 'output_fetch')).toHaveLength(1);
  });

  it('registers output_fetch once when the sandbox-run group already does', () => {
    const names = tools({ OMC_ENABLE_TOOLS: 'compress,sandbox-run' }).map((tool) => tool.name);
    expect(names.filter((name) => name === 'output_fetch')).toHaveLength(1);
  });

  it('keeps output_fetch in the output category, so OMC_DISABLE_TOOLS=output hides it and the rest stays', () => {
    const all = tools({ OMC_ENABLE_TOOLS: 'compress' });
    const enabled = getEnabledTools('output', all).map((tool) => tool.name);
    expect(enabled).not.toContain('output_fetch');
    expect(enabled).toContain('ctx_compress');
    expect(all.find((tool) => tool.name === 'output_fetch')?.category).toBe('output');
  });

  it('is hidden by OMC_DISABLE_TOOLS=compress', () => {
    const enabled = getEnabledTools('compress', tools({ OMC_ENABLE_TOOLS: 'compress' })).map((tool) => tool.name);
    expect(enabled).not.toContain('ctx_compress');
    expect(enabled).not.toContain('ctx_stats');
  });
});
