/**
 * HTTP tool invoke endpoint (src/tools/http-invoke.ts): the invokeTool policy, the local server (token, body limit,
 * Origin and Host checks, failed-token limit) and the idempotency replay. Tests use a temporary working directory and
 * fake tools, so no real state or notepad is read or written.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { TOOL_CATEGORIES } from '../../constants/index.js';
import { buildAllTools, type ToolDef } from '../../mcp/tool-registry.js';
import {
  READ_ONLY_TOOL_NAMES,
  createReplayCache,
  invokeTool,
  parseAllowList,
  policyFromEnv,
  startToolsHttpServer,
  type InvokePolicy,
} from '../http-invoke.js';

const TOKEN = 'token-for-tests-0123456789abcdef';

let dir: string;
let calls: number;
let registry: ToolDef[];

function toolNamed(name: string): ToolDef {
  const tool = registry.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

const fakeTools: ToolDef[] = [
  {
    name: 'fake_crash',
    description: 'throws',
    schema: {},
    annotations: { readOnlyHint: true },
    handler: async () => {
      throw new Error('boom');
    },
  },
  {
    name: 'fake_count',
    description: 'counts calls, idempotent',
    schema: {},
    annotations: { idempotentHint: true },
    handler: async () => {
      calls += 1;
      return { content: [{ type: 'text', text: `call ${calls}` }] };
    },
  },
  {
    name: 'fake_error',
    description: 'answers an error result, idempotent',
    schema: {},
    annotations: { idempotentHint: true },
    handler: async () => {
      calls += 1;
      return { isError: true, content: [{ type: 'text', text: `error ${calls}` }] };
    },
  },
  {
    name: 'fake_plain',
    description: 'counts calls, not idempotent',
    schema: {},
    handler: async () => {
      calls += 1;
      return { content: [{ type: 'text', text: `call ${calls}` }] };
    },
  },
  {
    name: 'fake_ssh_read',
    description: 'read-only tool of an opt-in group',
    schema: {},
    category: TOOL_CATEGORIES.SSH,
    annotations: { readOnlyHint: true },
    handler: async () => ({ content: [{ type: 'text', text: 'ssh read' }] }),
  },
  {
    name: 'fake_desktop_read',
    description: 'read-only tool of the desktop group',
    schema: {},
    category: TOOL_CATEGORIES.DESKTOP,
    annotations: { readOnlyHint: true },
    handler: async () => ({ content: [{ type: 'text', text: 'desktop read' }] }),
  },
  {
    name: 'fake_secret',
    description: 'tool of the secrets group',
    schema: {},
    category: 'secrets' as unknown as ToolDef['category'],
    annotations: { readOnlyHint: true },
    handler: async () => ({ content: [{ type: 'text', text: 'secret' }] }),
  },
];

function policy(overrides: Partial<InvokePolicy> = {}): InvokePolicy {
  return { tools: [...registry, ...fakeTools], allow: new Set(), ...overrides };
}

beforeAll(() => {
  registry = buildAllTools({});
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-http-invoke-'));
  calls = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('invokeTool in an off-record session', () => {
  const SESSION = 'sess-http-invoke-off-record';
  const REFUSED = ['generate_image', 'acp_run', 'effect_commit'];
  // Read-only and allowed, so only the off-record refusal can keep them from running.
  const refusedTools = (): ToolDef[] =>
    REFUSED.map((name) => ({
      name,
      description: 'refused in an off-record session',
      schema: {},
      annotations: { readOnlyHint: true },
      handler: async () => {
        calls += 1;
        return { content: [{ type: 'text', text: 'ran' }] };
      },
    }));
  const offRecordPolicy = () => policy({ tools: [...refusedTools(), ...registry, ...fakeTools], allow: new Set(REFUSED) });

  beforeEach(() => {
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', join(dir, 'jev'));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(REFUSED)('refuses %s with 403 and does not run it while the session is off-record', async (name) => {
    expect(setOffRecord({ sessionId: SESSION, offRecord: true })).toBe(true);
    const outcome = await invokeTool({ tool: name }, offRecordPolicy());
    expect(outcome.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('runs them once the session is on record again', async () => {
    setOffRecord({ sessionId: SESSION, offRecord: false });
    const outcome = await invokeTool({ tool: 'acp_run' }, offRecordPolicy());
    expect(outcome.status).toBe(200);
    expect(calls).toBe(1);
  });
});

describe('invokeTool with OMC_MEMORY=1 in an off-record session', () => {
  const SESSION = 'sess-http-invoke-memory-write';
  // Memory calls that write, with the arguments that make them write.
  const WRITES: Array<[string, Record<string, unknown>]> = [
    ['memory_save', { title: 'Deploy', content: 'Blue green deploys', decided_at: '2026-12-01' }],
    ['memory_entry', { action: 'edit', id: 'wiki:deploy', content: 'Canary first' }],
    ['memory_entry', { action: 'withdraw', id: 'wiki:deploy' }],
    ['memory_entry', { action: 'undo', id: 'wiki:deploy' }],
    ['memory_entry', { action: 'link', id: 'wiki:deploy', relation: 'supports', to: 'release.md', evidence: 'Canary first' }],
    ['memory_entry', { action: 'unlink', id: 'wiki:deploy', relation: 'supports', to: 'release.md' }],
    ['memory_conflicts', { action: 'resolve', id: 'conflict:1', resolution: 'confirm' }],
    ['memory_blacklist', { action: 'add', pattern: 'secret' }],
    ['memory_feedback', { id: 'wiki:deploy', verdict: 'helpful' }],
    ['project_memory_write', { memory: { notes: ['x'] } }],
    ['notepad_write_working', { content: 'Working note' }],
    ['notepad_prune', { daysOld: 7 }],
    ['wiki_add', { title: 'Deploy', content: 'Blue green deploys' }],
    ['wiki_lifecycle', { action: 'withdraw', page: 'deploy' }],
    ['wiki_claim', { action: 'add', subject: 'deploy', text: 'Blue green' }],
    ['wiki_evidence', { action: 'attach', kind: 'url', ref: 'https://example.com/deploy' }],
    ['wiki_evidence', { action: 'reconcile', dryRun: false }],
    ['wiki_evidence', { id: 'evidence:1' }],
    ['wiki_evidence', { action: 'purge', id: 'evidence:1' }],
    ['wiki_graph', { op: 'export' }],
    ['wiki_merge', { op: 'apply', approved: [{ a: 'deploy.md', b: 'release.md' }] }],
    ['wiki_relation_audit', { verdicts: [{ id: 'rel:1', correct: true }] }],
    ['wiki_lint', { writeReports: true }],
    ['shared_memory_write', { key: 'handoff', namespace: 'review', value: 'ready' }],
    ['shared_memory_delete', { key: 'handoff', namespace: 'review' }],
    ['shared_memory_cleanup', {}],
    ['memory_blacklist', { pattern: 'secret' }],
    ['memory_entry', { id: 'wiki:deploy' }],
    ['memory_entry', { action: 'purge', id: 'wiki:deploy' }],
  ];
  // Memory calls that only read, including the preview of memory_save and the read actions of the tools that also write.
  // memory_entry, memory_conflicts, memory_blacklist, wiki_claim and wiki_evidence read only with one of their read actions: a missing or unknown action is a write, as in WRITES.
  const READS: Array<[string, Record<string, unknown>]> = [
    ['memory_save', { title: 'Deploy', content: 'Blue green deploys', preview: true }],
    ['memory_entry', { action: 'show', id: 'wiki:deploy' }],
    ['memory_entry', { action: 'list' }],
    ['memory_entry', { action: 'history', id: 'wiki:deploy' }],
    ['memory_entry', { action: 'neighbors', id: 'wiki:deploy' }],
    ['memory_conflicts', { action: 'list' }],
    ['memory_blacklist', { action: 'list' }],
    ['wiki_claim', { action: 'get', id: 'claim:1' }],
    ['shared_memory_read', { key: 'handoff', namespace: 'review' }],
    ['shared_memory_list', {}],
    ['wiki_evidence', { action: 'reconcile' }],
    ['wiki_graph', { op: 'neighbors', page: 'deploy' }],
    ['wiki_merge', { op: 'propose' }],
    ['wiki_relation_audit', {}],
    ['wiki_lint', {}],
    ['wiki_query', { query: 'deploy' }],
  ];
  const names = [...new Set([...WRITES, ...READS].map(([name]) => name))];
  let home = '';

  function fakeMemoryTool(name: string): ToolDef {
    return {
      name,
      description: 'memory tool in an off-record session',
      schema: {},
      handler: async () => {
        calls += 1;
        return { content: [{ type: 'text', text: 'ran' }] };
      },
    };
  }
  const memoryPolicy = (extra: ToolDef[] = []) =>
    policy({ tools: [...names.map(fakeMemoryTool), ...extra], allow: new Set([...names, ...extra.map((tool) => tool.name)]) });

  beforeEach(() => {
    home = realpathSync.native(dir);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', home);
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', join(home, 'jev'));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
    expect(setOffRecord({ sessionId: SESSION, offRecord: true })).toBe(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(WRITES)('refuses %s %j with 403 and runs nothing', async (name, args) => {
    const outcome = await invokeTool({ tool: name, args }, memoryPolicy());
    expect(outcome.status).toBe(403);
    expect(calls).toBe(0);
  });

  it.each(READS)('runs %s %j because it only reads or previews', async (name, args) => {
    const outcome = await invokeTool({ tool: name, args }, memoryPolicy());
    expect(outcome.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('refuses a memory write when the session marker cannot be read', async () => {
    // A file where the marker directory belongs: the marker cannot be read, and an unreadable marker counts as present.
    const broken = join(home, 'jev-unreadable');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'off-record'), '');
    vi.stubEnv('OMC_JEV_LOG_DIR', broken);
    const outcome = await invokeTool({ tool: 'wiki_add', args: { title: 'Deploy' } }, memoryPolicy());
    expect(outcome.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('lets a memory write run when the session has no marker', async () => {
    vi.stubEnv('OMC_JEV_LOG_DIR', join(home, 'jev-without-markers'));
    const outcome = await invokeTool({ tool: 'wiki_add', args: { title: 'Deploy' } }, memoryPolicy());
    expect(outcome.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('keeps memory writes as they were without OMC_MEMORY, and keeps the egress refusal', async () => {
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_OFF_RECORD', '1');
    const egress = fakeMemoryTool('generate_image');
    const write = await invokeTool({ tool: 'wiki_add', args: { title: 'Deploy' } }, memoryPolicy([egress]));
    expect(write.status).toBe(200);
    const refused = await invokeTool({ tool: 'generate_image' }, memoryPolicy([egress]));
    expect(refused.status).toBe(403);
  });
});

describe('memory read actions match the PreToolUse hook', () => {
  // The hook and this module each keep a copy of the list, so both copies must name the same tools and actions.
  function readActionsIn(source: string): Array<[string, string[]]> {
    const declaration = source.slice(source.indexOf('const MEMORY_READ_ACTIONS'));
    const block = declaration.slice(0, declaration.indexOf(']);'));
    return [...block.matchAll(/\['(\w+)', \[([^\]]*)\]\]/g)].map(([, tool, actions]): [string, string[]] => [
      tool,
      [...actions.matchAll(/'([^']*)'/g)].map(([, action]) => action),
    ]);
  }

  it('names the same tools and actions in both copies, with neighbors as a read action', () => {
    const hook = readFileSync(join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs'), 'utf8');
    const tsSource = readFileSync(join(process.cwd(), 'src', 'tools', 'http-invoke.ts'), 'utf8');
    expect(readActionsIn(tsSource)).toEqual(readActionsIn(hook));
    expect(readActionsIn(tsSource)).toContainEqual(['memory_entry', ['show', 'list', 'history', 'neighbors']]);
  });
});

describe('invokeTool', () => {
  it('runs a read-only tool and returns the handler result unchanged', async () => {
    const outcome = await invokeTool({ tool: 'notepad_read', args: { workingDirectory: dir } }, policy());
    const direct = await toolNamed('notepad_read').handler({ workingDirectory: dir });
    expect(outcome).toEqual({ status: 200, body: { ok: true, result: direct } });
  });

  it('answers 404 for an unknown tool', async () => {
    const outcome = await invokeTool({ tool: 'no_such_tool' }, policy());
    expect(outcome.status).toBe(404);
  });

  it('answers 404 for a tool that is not read-only until it is named in the allow list', async () => {
    const request = { tool: 'state_clear', args: { mode: 'ralph', workingDirectory: dir } };
    expect((await invokeTool(request, policy())).status).toBe(404);
    expect((await invokeTool(request, policy({ allow: new Set(['state_clear']) }))).status).toBe(200);
  });

  it('refuses python_repl with 403 even when the allow list names it', async () => {
    const outcome = await invokeTool({ tool: 'python_repl' }, policy({ allow: new Set(['python_repl']) }));
    expect(outcome.status).toBe(403);
  });

  it('refuses every tool of the secrets group with 403 even when allowed', async () => {
    const outcome = await invokeTool({ tool: 'fake_secret' }, policy({ allow: new Set(['fake_secret']) }));
    expect(outcome.status).toBe(403);
  });

  it('answers 404 for a tool whose group is disabled by OMC_DISABLE_TOOLS', async () => {
    const outcome = await invokeTool({ tool: 'notepad_read' }, policy({ disableEnv: 'notepad' }));
    expect(outcome.status).toBe(404);
  });

  it('keeps tools of an opt-in group out of the default read-only set', async () => {
    expect((await invokeTool({ tool: 'fake_ssh_read' }, policy())).status).toBe(404);
    expect((await invokeTool({ tool: 'fake_ssh_read' }, policy({ allow: new Set(['fake_ssh_read']) }))).status).toBe(200);
  });

  it('keeps desktop tools out of the default read-only set, as it does the opt-in groups', async () => {
    expect((await invokeTool({ tool: 'fake_desktop_read' }, policy())).status).toBe(404);
    expect((await invokeTool({ tool: 'fake_desktop_read' }, policy({ allow: new Set(['fake_desktop_read']) }))).status).toBe(200);
  });

  it('answers 400 for a body that is not a valid request', async () => {
    const bodies: unknown[] = [null, 'text', {}, { tool: '' }, { tool: 'notepad_read', args: [] }, { tool: 'notepad_read', args: 'x' }, { tool: 'notepad_read', sessionId: 5 }];
    for (const body of bodies) {
      expect((await invokeTool(body, policy())).status).toBe(400);
    }
  });

  it('answers 400 for a sessionId, which the endpoint does not take', async () => {
    const outcome = await invokeTool({ tool: 'notepad_read', sessionId: 'abc' }, policy());
    expect(outcome.status).toBe(400);
  });

  it('answers 500 with the message and without a stack when the handler throws', async () => {
    const outcome = await invokeTool({ tool: 'fake_crash' }, policy());
    expect(outcome).toEqual({ status: 500, body: { ok: false, error: 'tool failed: boom' } });
  });

  it('replays the stored result for a repeated idempotency key only on idempotent tools', async () => {
    const replays = createReplayCache(() => 0);
    const request = { tool: 'fake_count', idempotencyKey: 'k1' };
    const first = await invokeTool(request, policy({ allow: new Set(['fake_count']), replays }));
    const second = await invokeTool(request, policy({ allow: new Set(['fake_count']), replays }));
    expect(second).toEqual(first);
    expect(calls).toBe(1);

    const plain = { tool: 'fake_plain', idempotencyKey: 'k1' };
    await invokeTool(plain, policy({ allow: new Set(['fake_plain']), replays }));
    await invokeTool(plain, policy({ allow: new Set(['fake_plain']), replays }));
    expect(calls).toBe(3);
  });

  it('runs the handler again for a repeated key with other arguments', async () => {
    const replays = createReplayCache(() => 0);
    const p = policy({ allow: new Set(['fake_count']), replays });
    await invokeTool({ tool: 'fake_count', args: { workingDirectory: 'a' }, idempotencyKey: 'k3' }, p);
    await invokeTool({ tool: 'fake_count', args: { workingDirectory: 'b' }, idempotencyKey: 'k3' }, p);
    expect(calls).toBe(2);
  });

  it('does not replay an error result', async () => {
    const replays = createReplayCache(() => 0);
    const p = policy({ allow: new Set(['fake_error']), replays });
    await invokeTool({ tool: 'fake_error', idempotencyKey: 'k4' }, p);
    await invokeTool({ tool: 'fake_error', idempotencyKey: 'k4' }, p);
    expect(calls).toBe(2);
  });

  it('keeps at most 256 stored results, so the oldest one is run again', async () => {
    const replays = createReplayCache(() => 0);
    const p = policy({ allow: new Set(['fake_count']), replays });
    for (let i = 0; i <= 256; i += 1) {
      await invokeTool({ tool: 'fake_count', idempotencyKey: `key-${i}` }, p);
    }
    const before = calls;
    await invokeTool({ tool: 'fake_count', idempotencyKey: 'key-0' }, p);
    expect(calls).toBe(before + 1);
  });

  it('runs the handler again once the replayed result is five minutes old', async () => {
    let now = 0;
    const replays = createReplayCache(() => now);
    const request = { tool: 'fake_count', idempotencyKey: 'k2' };
    const p = policy({ allow: new Set(['fake_count']), replays });
    await invokeTool(request, p);
    now = 5 * 60_000 - 1;
    await invokeTool(request, p);
    expect(calls).toBe(1);
    now = 5 * 60_000;
    await invokeTool(request, p);
    expect(calls).toBe(2);
  });
});

describe('policy helpers', () => {
  it('parses the allow list into trimmed names and ignores empty entries', () => {
    expect(parseAllowList(' state_clear, notepad_read ,,')).toEqual(new Set(['state_clear', 'notepad_read']));
    expect(parseAllowList(undefined)).toEqual(new Set());
  });

  it('reads the allow list and the disable list from the environment', () => {
    const built = policyFromEnv({ OMC_TOOLS_HTTP_ALLOW: 'state_clear', OMC_DISABLE_TOOLS: 'lsp' }, registry);
    expect(built.allow).toEqual(new Set(['state_clear']));
    expect(built.disableEnv).toBe('lsp');
  });

  it('registers every fixed read-only name', () => {
    const names = new Set(registry.map((tool) => tool.name));
    for (const name of READ_ONLY_TOOL_NAMES) expect(names.has(name)).toBe(true);
  });
});

describe('startToolsHttpServer', () => {
  let server: Server | undefined;

  async function start(overrides: Partial<InvokePolicy> = {}): Promise<number> {
    server = await startToolsHttpServer({ port: 0, token: TOKEN, policy: policy(overrides) });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server has no TCP address');
    return address.port;
  }

  function stop(): Promise<void> {
    const running = server;
    server = undefined;
    if (!running) return Promise.resolve();
    return new Promise((resolve) => running.close(() => resolve()));
  }

  afterEach(stop);

  async function post(port: number, body: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/tools/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
      body,
    });
  }

  it('answers 200 with the handler result for an authorized read-only call', async () => {
    const port = await start();
    const direct = await toolNamed('notepad_read').handler({ workingDirectory: dir });
    const response = await post(port, JSON.stringify({ tool: 'notepad_read', args: { workingDirectory: dir } }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; result: { content: Array<{ text: string }> } };
    expect(body.ok).toBe(true);
    expect(body.result.content[0].text).toBe(direct.content[0].text);
  });

  it('answers 401 without the header or with a token that differs in its last character', async () => {
    const port = await start();
    const body = JSON.stringify({ tool: 'notepad_read' });
    const noHeader = await fetch(`http://127.0.0.1:${port}/tools/invoke`, { method: 'POST', body });
    expect(noHeader.status).toBe(401);
    await noHeader.text();
    const last = TOKEN.slice(-1) === 'f' ? 'e' : 'f';
    const wrong = await post(port, body, { authorization: `Bearer ${TOKEN.slice(0, -1)}${last}` });
    expect(wrong.status).toBe(401);
    await wrong.text();
  });

  it('answers 429 with Retry-After on the eleventh failed token within a minute', async () => {
    const port = await start();
    const body = JSON.stringify({ tool: 'notepad_read' });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await post(port, body, { authorization: 'Bearer wrong-token-wrong-token-00' });
      expect(response.status).toBe(401);
      await response.text();
    }
    const limited = await post(port, body, { authorization: 'Bearer wrong-token-wrong-token-00' });
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it('answers 403 for python_repl even when the allow list names it', async () => {
    const port = await start({ allow: new Set(['python_repl']) });
    const response = await post(port, JSON.stringify({ tool: 'python_repl' }));
    expect(response.status).toBe(403);
    await response.text();
  });

  it('answers 404 for state_clear by default and 200 once it is allowed', async () => {
    const payload = JSON.stringify({ tool: 'state_clear', args: { mode: 'ralph', workingDirectory: dir } });
    const denied = await post(await start(), payload);
    expect(denied.status).toBe(404);
    await denied.text();
    await stop();
    const allowed = await post(await start({ allow: new Set(['state_clear']) }), payload);
    expect(allowed.status).toBe(200);
    await allowed.text();
  });

  it('answers 404 for notepad_read when its group is disabled', async () => {
    const port = await start({ disableEnv: 'notepad' });
    const response = await post(port, JSON.stringify({ tool: 'notepad_read' }));
    expect(response.status).toBe(404);
    await response.text();
  });

  it('answers 403 when the request carries an Origin header', async () => {
    const port = await start();
    const response = await post(port, JSON.stringify({ tool: 'notepad_read' }), { origin: 'http://evil.example' });
    expect(response.status).toBe(403);
    await response.text();
  });

  it('answers 403 when the Host header is not a loopback name', async () => {
    const port = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/tools/invoke',
          headers: { host: 'evil.example', authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ tool: 'notepad_read' }));
    });
    expect(status).toBe(403);
  });

  it('answers 413 for a body one byte over 1 MiB', async () => {
    const port = await start();
    const response = await post(port, 'x'.repeat(1024 * 1024 + 1));
    expect(response.status).toBe(413);
    await response.text();
  });

  it('answers 400 for a body that is not complete JSON and 405 for GET', async () => {
    const port = await start();
    const broken = await post(port, '{');
    expect(broken.status).toBe(400);
    await broken.text();
    const get = await fetch(`http://127.0.0.1:${port}/tools/invoke`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(405);
    await get.text();
  });

  it('answers 500 without a stack when a handler throws', async () => {
    const port = await start();
    const response = await post(port, JSON.stringify({ tool: 'fake_crash' }));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain('tool failed: boom');
    expect(text).not.toMatch(/\n\s+at /);
  });

  it('refuses to start with a token shorter than 24 characters', async () => {
    await expect(startToolsHttpServer({ port: 0, token: 'x'.repeat(10), policy: policy() })).rejects.toThrow(/24/);
  });
});
