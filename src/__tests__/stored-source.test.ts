/**
 * The stored source of sandbox_run (OMC_STORED_SOURCE=1): a `source` argument names a saved result (`sha:` in the output index,
 * `doc:<label>` from store_add, `agent:<id>` from agent_result). The program reads it from the file OMC_SOURCE names, which is
 * read-only and gone after the run; only the program's output comes back. Without the switch the field is not advertised.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';

// store_add connects to a URL over node:https at the address its lookup returns (ssrf-guard checks that address first), so the
// reply is served there, not through fetch. The mocks are those of sandbox-tools.test.ts.
const net = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:dns/promises')>()), lookup: net.lookup }));
vi.mock('node:http', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:http')>()), request: net.request }));
vi.mock('node:https', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:https')>()), request: net.request }));

const SWITCHES = [
  'OMC_STATE_DIR',
  'OMC_ENABLE_TOOLS',
  'OMC_DISABLE_TOOLS',
  'OMC_OUTPUT_INDEX',
  'OMC_STORED_SOURCE',
  'OMC_STORED_SOURCE_MAX_BYTES',
  'OMC_AGENT_RESULT',
  'CLAUDE_CODE_SESSION_ID',
] as const;
const SANDBOX_ENV = { OMC_ENABLE_TOOLS: 'sandbox-run', OMC_OUTPUT_INDEX: '1' };
const STORED_ENV = { ...SANDBOX_ENV, OMC_STORED_SOURCE: '1' };
const SHA_IN_TEXT = /sha=([0-9a-f]{12})/;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type Tool = { name: string; handler: (args: unknown) => Promise<Reply> | Reply };

// Names resolve from a table; a name not in the table does not resolve.
const dns = (table: Record<string, Array<{ address: string; family: number }>>) => {
  net.lookup.mockImplementation(async (host: string) => {
    if (!(host in table)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return table[host];
  });
};
// Serves the replies in order, one per connection.
const serve = (...replies: Array<{ status: number; headers: Record<string, string>; body?: string | Buffer }>) => {
  const queue = [...replies];
  net.request.mockImplementation((url: URL, options: { lookup: (host: string, opts: object, cb: (error: null, address: string) => void) => void }, callback: (response: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: () => void };
    request.end = () => {
      const reply = queue.shift();
      if (reply === undefined) throw new Error('store_add test: no reply left');
      options.lookup(url.hostname, {}, () => undefined);
      const response = Readable.from(reply.body === undefined ? [] : [Buffer.from(reply.body)]) as Readable & { statusCode: number; headers: Record<string, string> };
      response.statusCode = reply.status;
      response.headers = reply.headers;
      callback(response);
    };
    return request;
  });
};

let stateDir = '';
let saved: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-stored-source-'));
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

beforeEach(() => {
  dns({ 'example.com': [{ address: '93.184.216.34', family: 4 }] });
});

afterEach(() => {
  net.lookup.mockReset();
  net.request.mockReset();
  for (const name of SWITCHES) if (name !== 'OMC_STATE_DIR') delete process.env[name];
});

// Loads the registry and the stored-source module fresh, with the switches set first: sandbox_run reads OMC_STORED_SOURCE when
// its schema is built, at module load.
async function load(env: Record<string, string>) {
  for (const name of SWITCHES) if (name !== 'OMC_STATE_DIR') delete process.env[name];
  Object.assign(process.env, env);
  vi.resetModules();
  const registry = await import('../mcp/tool-registry.js');
  const stored = await import('../tools/stored-source.js');
  return { ...registry, ...stored };
}

async function toolFrom(env: Record<string, string>, name: string): Promise<Tool> {
  const { buildAllTools } = await load(env);
  const tool = buildAllTools(env).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered`);
  return tool;
}

const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');

// Stores a subagent report the way the SubagentStop hook does: the file agent_result reads, with its byte count and digest.
function saveAgentReport(session: string, agentId: string, text: string, truncated = false): void {
  const dir = join(getOmcRoot(validateWorkingDirectory()), 'state', 'sessions', session, 'agent-results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.json`), JSON.stringify({
    text,
    bytes: bytes(text),
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    agent_type: 'oh-my-claudecode:executor',
    completed_at: '2026-12-18T00:00:00.000Z',
    truncated,
  }));
}

describe('sandbox_run advertises source only with OMC_STORED_SOURCE=1', () => {
  it('leaves the field out of the ListTools schema without the switch', async () => {
    const { buildAllTools, buildListToolsResponse } = await load(SANDBOX_ENV);
    const entry = buildListToolsResponse(undefined, buildAllTools(SANDBOX_ENV)).tools.find((t) => t.name === 'sandbox_run');
    expect(entry).toBeDefined();
    expect(Object.keys(entry?.inputSchema.properties ?? {})).not.toContain('source');
  });

  it('lists the field with the switch', async () => {
    const { buildAllTools, buildListToolsResponse } = await load(STORED_ENV);
    const entry = buildListToolsResponse(undefined, buildAllTools(STORED_ENV)).tools.find((t) => t.name === 'sandbox_run');
    expect(Object.keys(entry?.inputSchema.properties ?? {})).toContain('source');
  });
});

describe('resolveStoredSource: the saved result a source names', () => {
  it('refuses a source kind it does not know', async () => {
    const { resolveStoredSource } = await load(STORED_ENV);
    const result = resolveStoredSource('file:/etc/passwd', validateWorkingDirectory());
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('unknown source kind');
  });

  it('refuses a malformed sha and an unknown sha', async () => {
    const { resolveStoredSource } = await load(STORED_ENV);
    const root = validateWorkingDirectory();
    expect((resolveStoredSource('sha:not-a-sha', root) as { error?: string }).error).toMatch(/sha:/);
    expect((resolveStoredSource('sha:0123456789ab', root) as { error?: string }).error).toMatch(/not found/);
  });

  it('refuses doc:<label> when no document has the label', async () => {
    const { resolveStoredSource } = await load(STORED_ENV);
    expect((resolveStoredSource('doc:nolabel', validateWorkingDirectory()) as { error?: string }).error).toContain('doc:nolabel');
  });

  it('names OMC_AGENT_RESULT when agent: is used without it', async () => {
    const { resolveStoredSource } = await load(STORED_ENV);
    expect((resolveStoredSource('agent:a1', validateWorkingDirectory()) as { error?: string }).error).toContain('OMC_AGENT_RESULT=1');
  });

  it('reads a doc:<label> saved by store_add', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'stored notes for the source test' });
    const added = await storeAdd.handler({ url: 'https://example.com/notes', label: 'srcnotes' });
    expect(replyText(added as Reply)).toContain('doc:srcnotes');

    const { resolveStoredSource } = await load(STORED_ENV);
    const result = resolveStoredSource('doc:srcnotes', validateWorkingDirectory()) as { text: string; label: string };
    expect(result.label).toBe('doc:srcnotes');
    expect(result.text).toBe('stored notes for the source test');
  });

  it('reads the report of an agent with agent: when OMC_AGENT_RESULT=1 and the session holds it', async () => {
    saveAgentReport('sess-source', 'agentsrc1', 'REPORT of the subagent');
    const { resolveStoredSource } = await load({ ...STORED_ENV, OMC_AGENT_RESULT: '1', CLAUDE_CODE_SESSION_ID: 'sess-source' });
    const result = resolveStoredSource('agent:agentsrc1', validateWorkingDirectory()) as { text: string };
    expect(result.text).toBe('REPORT of the subagent');
  });

  it('reads only the newest version of a path after two store_add of it', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    for (const version of ['version one', 'version two']) {
      serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: version });
      await storeAdd.handler({ url: 'https://example.com/versions', label: 'srcver' });
    }

    const { resolveStoredSource } = await load(STORED_ENV);
    expect((resolveStoredSource('doc:srcver', validateWorkingDirectory()) as { text: string }).text).toBe('version two');
  });

  it('reads the documents of one label one after another, each without its [path] line', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    for (const [url, text] of [['https://example.com/first', 'first doc'], ['https://example.com/second', 'second doc']]) {
      serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: text });
      await storeAdd.handler({ url, label: 'srcmany' });
    }

    const { resolveStoredSource } = await load(STORED_ENV);
    expect((resolveStoredSource('doc:srcmany', validateWorkingDirectory()) as { text: string }).text).toBe('first doc\nsecond doc');
  });

  it('counts a document limit in bytes: 1 500 characters of 2 bytes fit 3 000 and not 2 999', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'ż'.repeat(1500) });
    await storeAdd.handler({ url: 'https://example.com/wide', label: 'srcwide' });

    const atLimit = await load({ ...STORED_ENV, OMC_STORED_SOURCE_MAX_BYTES: '3000' });
    const fits = atLimit.resolveStoredSource('doc:srcwide', validateWorkingDirectory()) as { text: string; bytes: number };
    expect(fits.bytes).toBe(3000);
    expect(fits.text).toBe('ż'.repeat(1500));

    const below = await load({ ...STORED_ENV, OMC_STORED_SOURCE_MAX_BYTES: '2999' });
    expect((below.resolveStoredSource('doc:srcwide', validateWorkingDirectory()) as { error?: string }).error).toContain('too large (limit 2999)');
  });

  it('refuses a doc:<label> when the index cannot be read, and does not read it as an empty source', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'stored before the damage' });
    await storeAdd.handler({ url: 'https://example.com/damaged', label: 'srcdamaged' });

    // kindTexts answers null for a damaged index, as the module does when a body page is unreadable.
    vi.doMock('../../scripts/lib/fts-store.mjs', async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      kindTexts: () => null,
    }));
    try {
      const { resolveStoredSource } = await load(STORED_ENV);
      expect((resolveStoredSource('doc:srcdamaged', validateWorkingDirectory()) as { error?: string }).error).toContain('the output index is unavailable');
    } finally {
      vi.doUnmock('../../scripts/lib/fts-store.mjs');
    }
  });

  it('refuses an agent: report over the limit in bytes, where its characters fit', async () => {
    saveAgentReport('sess-wide', 'agentwide1', 'ż'.repeat(1500));
    const { resolveStoredSource } = await load({ ...STORED_ENV, OMC_AGENT_RESULT: '1', CLAUDE_CODE_SESSION_ID: 'sess-wide', OMC_STORED_SOURCE_MAX_BYTES: '2999' });
    expect((resolveStoredSource('agent:agentwide1', validateWorkingDirectory()) as { error?: string }).error).toContain('too large (limit 2999)');
  });

  it('refuses an agent: report that was cut when it was saved', async () => {
    saveAgentReport('sess-cut', 'agentcut1', 'REPORT cut at save', true);
    const { resolveStoredSource } = await load({ ...STORED_ENV, OMC_AGENT_RESULT: '1', CLAUDE_CODE_SESSION_ID: 'sess-cut' });
    expect((resolveStoredSource('agent:agentcut1', validateWorkingDirectory()) as { error?: string }).error).toContain('cut when it was saved');
  });

  it('refuses a source over OMC_STORED_SOURCE_MAX_BYTES, in bytes', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: '0123456789abcdef' });
    await storeAdd.handler({ url: 'https://example.com/big', label: 'srcbig' });

    const { resolveStoredSource } = await load({ ...STORED_ENV, OMC_STORED_SOURCE_MAX_BYTES: '10' });
    const result = resolveStoredSource('doc:srcbig', validateWorkingDirectory()) as { error?: string };
    expect(result.error).toContain('too large (limit 10)');
  });
});

describe('sandbox_run with source: the program reads the file OMC_SOURCE names', () => {
  it.skipIf(process.platform === 'win32')('counts the ERR lines of a saved 100 000-line output, reads the file 0400, and removes it after the run', async () => {
    const sandbox = await toolFrom(STORED_ENV, 'sandbox_run');
    const produced = await sandbox.handler({
      language: 'python',
      code: "for i in range(100000):\n    print('ERR' if i % 3 == 0 else 'OK', i)",
    });
    const sha = SHA_IN_TEXT.exec(replyText(produced as Reply))?.[1];
    expect(sha).toBeDefined();

    const code = [
      'import os',
      "p = os.environ['OMC_SOURCE']",
      "print('%o' % (os.stat(p).st_mode & 0o777))",
      "print(sum(1 for line in open(p) if line.startswith('ERR')))",
      'print(p)',
    ].join('\n');
    const reply = (await sandbox.handler({ language: 'python', code, source: `sha:${sha}` })) as Reply;
    expect(reply.isError).toBeUndefined();
    const [mode, errors, path] = replyText(reply).split('\n');
    expect(mode).toBe('400');
    expect(errors).toBe('33334');
    expect(bytes(replyText(reply))).toBeLessThan(1000);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a sha: source over the limit in bytes, where its characters fit, and runs nothing', async () => {
    // 2 000 characters of 2 bytes: 4 000 bytes, inside the 3 001 characters that fetch returns, over a limit of 3 000 bytes.
    const sandbox = await toolFrom(STORED_ENV, 'sandbox_run');
    const produced = await sandbox.handler({ language: 'bash', code: "printf 'ż%.0s' $(seq 1 2000)" });
    const sha = SHA_IN_TEXT.exec(replyText(produced as Reply))?.[1];
    expect(sha).toBeDefined();

    const limited = await toolFrom({ ...STORED_ENV, OMC_STORED_SOURCE_MAX_BYTES: '3000' }, 'sandbox_run');
    const reply = (await limited.handler({ language: 'bash', code: 'echo ran', source: `sha:${sha}` })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('too large (limit 3000)');
    expect(replyText(reply)).not.toContain('ran');
  });

  it('refuses an agent: report that was cut when it was saved, and runs nothing', async () => {
    saveAgentReport('sess-cut-run', 'agentcut2', 'REPORT cut at save', true);
    const sandbox = await toolFrom({ ...STORED_ENV, OMC_AGENT_RESULT: '1', CLAUDE_CODE_SESSION_ID: 'sess-cut-run' }, 'sandbox_run');
    const reply = (await sandbox.handler({ language: 'bash', code: 'echo ran', source: 'agent:agentcut2' })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('cut when it was saved');
    expect(replyText(reply)).not.toContain('ran');
  });

  it('refuses an unknown source kind and runs nothing', async () => {
    const sandbox = await toolFrom(STORED_ENV, 'sandbox_run');
    const reply = (await sandbox.handler({ language: 'bash', code: 'echo ran', source: 'file:/etc/passwd' })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('unknown source kind');
    expect(replyText(reply)).not.toContain('ran');
  });

  it('names OMC_AGENT_RESULT for agent: when the agent store is off', async () => {
    const sandbox = await toolFrom(STORED_ENV, 'sandbox_run');
    const reply = (await sandbox.handler({ language: 'bash', code: 'echo ran', source: 'agent:a1' })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('OMC_AGENT_RESULT=1');
  });

  it('refuses a source over the limit before the program starts', async () => {
    const storeAdd = await toolFrom(STORED_ENV, 'store_add');
    serve({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(300) });
    await storeAdd.handler({ url: 'https://example.com/limit', label: 'srclimit' });

    const sandbox = await toolFrom({ ...STORED_ENV, OMC_STORED_SOURCE_MAX_BYTES: '100' }, 'sandbox_run');
    const reply = (await sandbox.handler({ language: 'bash', code: 'echo ran', source: 'doc:srclimit' })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('too large (limit 100)');
    expect(replyText(reply)).not.toContain('ran');
  });

  it('refuses the source argument without the switch, and runs nothing', async () => {
    const sandbox = await toolFrom(SANDBOX_ENV, 'sandbox_run');
    const reply = (await sandbox.handler({ language: 'bash', code: 'echo ran', source: 'sha:0123456789ab' })) as Reply;
    expect(reply.isError).toBe(true);
    expect(replyText(reply)).toContain('OMC_STORED_SOURCE=1');
    expect(replyText(reply)).not.toContain('ran');
  });
});
