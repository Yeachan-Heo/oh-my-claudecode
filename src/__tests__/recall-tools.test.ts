/**
 * recall_search: one query over the context stores (notepad, project memory, wiki, shared memory, outputs and session
 * history). Covers the registration behind OMC_RECALL_SEARCH=1 and OMC_DISABLE_TOOLS=recall, the labelled hits of each scope,
 * the relevance threshold, the de-duplication by normalized text, the precedence of project scopes over session history,
 * the partial result when a scope fails or runs past 3 s, the 3 000-byte bound of a reply, and the memory index switch.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { addWorkingMemoryEntry } from '../hooks/notepad/index.js';
import { saveProjectMemory } from '../hooks/project-memory/storage.js';
import { add, closeStore, openStore } from '../../scripts/lib/fts-store.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { OUTPUT_INDEX_NAME } from '../../scripts/lib/tool-output-compress.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { writeEntry } from '../lib/shared-memory.js';
import { encodeProjectPath } from '../features/session-history-search/index.js';
import { sha256Hex } from '../hooks/wiki/history.js';
import { memoryIndexPath } from '../hooks/wiki/memory-index.js';
import { buildAllTools, getEnabledTools } from '../mcp/tool-registry.js';
import { clearWorktreeCache, getOmcRoot } from '../lib/worktree-paths.js';
import { wikiAddTool } from '../tools/wiki-tools.js';

const REPLY_MAX_BYTES = 3000;
const SWITCHES = ['OMC_RECALL_SEARCH', 'OMC_DISABLE_TOOLS', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5', 'OMC_OFF_RECORD', 'OMC_JEV_LOG_DIR', 'CLAUDE_CONFIG_DIR'] as const;
const FAKE_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const ON = { OMC_RECALL_SEARCH: '1' };
const QUERY = 'blue green deploy';

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const replyText = (reply: Reply) => reply.content.map((part) => part.text).join('\n');
const recall = () => import('../tools/recall-tools.js');

let tempRoot = '';
let root = '';
let claudeDir = '';
let originalCwd = '';
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));
  for (const name of SWITCHES) delete process.env[name];
  tempRoot = mkdtempSync(join(homedir(), '.recall-search-'));
  claudeDir = join(tempRoot, 'claude');
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  root = realpathSync(mkdtempSync(join(tempRoot, 'repo-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  originalCwd = process.cwd();
  process.chdir(root);
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function recallHandler(env: Record<string, string> = ON) {
  const tool = buildAllTools(env).find((t) => t.name === 'recall_search');
  if (!tool) throw new Error(`recall_search is not registered with ${JSON.stringify(env)}`);
  return tool.handler;
}

function writeTranscript(filePath: string, entries: unknown[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

function writeSessionLine(text: string): void {
  writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-a.jsonl'), [{
    sessionId: 'session-a',
    cwd: root,
    type: 'assistant',
    timestamp: '2026-12-10T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }]);
}

describe('recall_search: registration', () => {
  it('is not registered without OMC_RECALL_SEARCH=1, or for any other value', () => {
    for (const env of [{}, { OMC_RECALL_SEARCH: 'true' }, { OMC_RECALL_SEARCH: '0' }]) {
      expect(buildAllTools(env).map((tool) => tool.name), JSON.stringify(env)).not.toContain('recall_search');
    }
  });

  it('is registered with OMC_RECALL_SEARCH=1 in the recall category, and only OMC_DISABLE_TOOLS=recall hides it', () => {
    const tools = buildAllTools(ON);
    expect(tools.find((tool) => tool.name === 'recall_search')?.category).toBe('recall');
    expect(getEnabledTools('recall', tools).map((tool) => tool.name)).not.toContain('recall_search');
    expect(getEnabledTools('output', tools).map((tool) => tool.name)).toContain('recall_search');
  });

  it('reaches the in-process server and the public aggregate only with the switch', async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    process.env.OMC_RECALL_SEARCH = '1';
    try {
      const server = await import('../mcp/omc-tools-server.js');
      expect(server.omcToolNames).toContain('mcp__t__recall_search');
      expect(server.getOmcToolNames({ includeRecall: false })).not.toContain('mcp__t__recall_search');
      expect(server.getOmcToolNames()).toContain('mcp__t__recall_search');
      const aggregate = await import('../tools/index.js');
      expect(aggregate.allCustomTools.map((tool) => tool.name)).toContain('recall_search');
    } finally {
      delete process.env.OMC_RECALL_SEARCH;
      vi.resetModules();
    }
    const offServer = await import('../mcp/omc-tools-server.js');
    expect(offServer.omcToolNames).not.toContain('mcp__t__recall_search');
  }, 60_000);
});

describe('recall_search: scopes over the real stores', () => {
  it('answers one query from the notepad, the wiki and the session history, each hit labelled with its scope', async () => {
    addWorkingMemoryEntry(root, 'deploy uses blue/green');
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });
    writeSessionLine('We picked the blue green deploy for the API.');

    const reply = await (await recallHandler())({ query: QUERY, workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    for (const scope of ['notepad', 'wiki', 'sessions']) expect(text, scope).toContain(`scope=${scope} `);
    expect(text).not.toContain('scope_errors');
    expect(bytes(text)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('keeps only the scopes named in scopes', async () => {
    addWorkingMemoryEntry(root, 'deploy uses blue/green');
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['wiki'], workingDirectory: root });

    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.scope === 'wiki')).toBe(true);
    expect(result.scopeErrors).toEqual([]);
  });

  it('answers through the memory index with OMC_MEMORY_INDEX=1 and keeps the wiki label', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(reply.isError).toBeUndefined();
    expect(replyText(reply)).toContain('scope=wiki ');
    // The index file exists only when the memory index was opened for this answer.
    expect(existsSync(memoryIndexPath(root))).toBe(true);
  });

  it('does not open the memory index while OMC_MEMORY_INDEX is off', async () => {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });
});

describe('recall_search: session history', () => {
  function writeSession(sessionId: string, text: string): void {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), `${sessionId}.jsonl`), [{
      sessionId,
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    }]);
  }

  it('leaves out a session that was switched off-record', async () => {
    const jevDir = join(tempRoot, 'jev');
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = jevDir;
    writeSession('session-open', 'We picked the blue green deploy for the API.');
    writeSession('session-off', 'Off-record: the blue green deploy budget is secret.');
    expect(setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir })).toBe(true);

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['sessions'], workingDirectory: root });
    const texts = result.hits.map((hit) => hit.text).join('\n');

    expect(texts).toContain('blue green deploy for the API');
    expect(texts).not.toContain('budget is secret');
  });

  it('masks a credential in a session before it reaches the reply', async () => {
    writeSession('session-token', `The blue green deploy uses the token ${FAKE_TOKEN} for the API.`);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;
    const text = replyText(reply);

    expect(text).toContain('scope=sessions ');
    expect(text).not.toContain(FAKE_TOKEN);
  });
});

describe('recall_search: the words of each store', () => {
  it('finds the words in project memory, in a multi-line shared value and in the output index', async () => {
    await saveProjectMemory(root, {
      version: '1.0.0',
      projectRoot: root,
      lastScanned: '2026-12-10T10:00:00.000Z',
      notes: 'deploy uses blue green rollout',
    } as unknown as Parameters<typeof saveProjectMemory>[1]);
    writeEntry('release', 'steps', 'Steps:\ndeploy blue\ngreen', undefined, root);
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(root), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    try {
      add(store, { sourceKey: 'recall-words', kind: 'tool:Bash', tool: 'Bash', text: 'blue green deploy finished with 0 errors' });
    } finally {
      closeStore(store);
    }

    const reply = await (await recallHandler())({ query: QUERY, workingDirectory: root }) as Reply;
    const text = replyText(reply);

    for (const scope of ['project-memory', 'shared-memory', 'outputs']) expect(text, scope).toContain(`scope=${scope} `);
  });

  it('counts the words of a long wiki page through the memory index with OMC_MEMORY_INDEX=1', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    const filler = 'lorem ipsum dolor sit amet '.repeat(30);
    await wikiAddTool.handler({
      title: 'Release process',
      content: `The database is PostgreSQL 15. ${filler}To undo a schema migration, ${filler}run the rollback script.`,
      workingDirectory: root,
    });

    const reply = await (await recallHandler())({ query: 'database migration rollback', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
  });

  it('counts the words of a long wiki page, not only of the snippet around the first one', async () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(30);
    await wikiAddTool.handler({
      title: 'Release process',
      content: `The database is PostgreSQL 15. ${filler}To undo a schema migration, ${filler}run the rollback script.`,
      workingDirectory: root,
    });

    const reply = await (await recallHandler())({ query: 'database migration rollback', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('scope=wiki ');
  });

  it('keeps an output hit that the index matched by a stem, though its words are not in the text', async () => {
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(root), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    try {
      add(store, { sourceKey: 'recall-stems', kind: 'tool:Bash', tool: 'Bash', text: 'test failed in the nightly run' });
    } finally {
      closeStore(store);
    }

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'failing tests', scopes: ['outputs'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['outputs']);
  });

  it('finds a query word that is a field name of a shared-memory object', async () => {
    writeEntry('release', 'undo', { rollback_command: 'scripts/undo.sh' }, undefined, root);

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'rollback command', scopes: ['shared-memory'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['shared-memory']);
  });

  it('reads the output index of a linked worktree that workingDirectory names', async () => {
    execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const linked = join(realpathSync(tempRoot), 'linked');
    execFileSync('git', ['worktree', 'add', '-q', linked], { cwd: root });
    clearWorktreeCache();
    const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: await resolveOmcStateRoot(linked), retentionDays: 7 });
    if (!store) throw new Error('output index unavailable');
    let sha = '';
    try {
      sha = add(store, { sourceKey: 'recall-linked', kind: 'tool:Grep', tool: 'Grep', text: 'worktree-marker-4417 in src/a.ts' })?.sha ?? '';
    } finally {
      closeStore(store);
    }

    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'worktree-marker-4417', scopes: ['outputs'], workingDirectory: linked });

    expect(result.hits.map((hit) => hit.ref)).toEqual([`output:${sha}`]);
  });

  it('does not answer with the recall_search call that the session history holds', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-b.jsonl'), [{
      sessionId: 'session-b',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__t__recall_search', input: { query: QUERY } }] },
    }]);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });

  it('does not answer with the recall_search reply that the session history holds', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-c.jsonl'), [{
      sessionId: 'session-c',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: `recall_search: 1 hit(s) for "${QUERY}"\n[1] scope=wiki ref=wiki:deploy score=1.00\nDeploy with blue green rollout.` }] },
    }]);

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });

  it('does not answer with a recall_search reply that holds the query word in its middle', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), 'session-d.jsonl'), [{
      sessionId: 'session-d',
      cwd: root,
      type: 'assistant',
      timestamp: '2026-12-10T10:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: `recall_search: 1 hit(s) for "blue green"\n[1] scope=wiki ref=wiki:deploy score=1.00\n${'filler '.repeat(60)}rollbackword step` }] },
    }]);

    const reply = await (await recallHandler())({ query: 'rollbackword', scopes: ['sessions'], workingDirectory: root }) as Reply;

    expect(replyText(reply)).toContain('no hit');
  });
});

describe('recall_search: word filter', () => {
  it('asks each store for more hits than it keeps, so partial matches cannot push out a full one', async () => {
    const { recallSearch } = await recall();
    const pool = [
      ...Array.from({ length: 6 }, (_, i) => ({ scope: 'wiki' as const, ref: `wiki:partial-${i}`, text: `deploy note ${i}` })),
      { scope: 'wiki' as const, ref: 'wiki:full', text: 'blue green deploy runbook' },
    ];
    const result = await recallSearch({ query: QUERY, scopes: ['wiki'], limit: 2, workingDirectory: root }, {
      readers: { wiki: async (ctx) => pool.slice(0, ctx.limit) },
    });

    expect(result.hits.map((hit) => hit.ref)).toEqual(['wiki:full']);
  });

  it('does not count a short query word that is only a part of a longer word of the text', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: 'how to fix a bug', scopes: ['notepad'], workingDirectory: root }, {
      readers: { notepad: async () => [{ scope: 'notepad', ref: 'notepad:line 1', text: 'show store data' }] },
    });

    expect(result.hits).toEqual([]);
  });
});

describe('recall_search: foreign repository workingDirectory', () => {
  let foreign = '';

  beforeEach(async () => {
    foreign = realpathSync(mkdtempSync(join(tempRoot, 'foreign-')));
    execFileSync('git', ['init', '-q'], { cwd: foreign });
    addWorkingMemoryEntry(foreign, 'deploy uses blue green in the other project');
    await saveProjectMemory(foreign, {
      version: '1.0.0',
      projectRoot: foreign,
      lastScanned: '2026-12-10T10:00:00.000Z',
      notes: 'deploy uses blue green in the other project',
    } as unknown as Parameters<typeof saveProjectMemory>[1]);
    mkdirSync(join(foreign, '.omc', 'wiki'), { recursive: true });
    writeFileSync(
      join(foreign, '.omc', 'wiki', 'deploy.md'),
      '---\ntitle: deploy\ncategory: reference\nconfidence: high\ntags: [deploy]\nupdated: 2026-12-10\n---\n\nDeploy with blue green rollout in the other project.\n',
      'utf-8',
    );
  });

  it('refuses the notepad, project memory and wiki of the foreign repository under OMC_MEMORY=1, with the reason and no index', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';
    const { recallSearch } = await recall();
    const scopes = ['notepad', 'project-memory', 'wiki'] as const;

    const result = await recallSearch({ query: QUERY, scopes: [...scopes], workingDirectory: foreign });

    expect(result.hits).toEqual([]);
    expect(result.scopeErrors).toEqual(scopes);
    for (const scope of scopes) expect(result.refusals[scope], scope).toContain('belongs to a different repository');
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('replies with the refusals and no text of the foreign repository under OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';

    const reply = await (await recallHandler())({ query: QUERY, scopes: ['notepad', 'project-memory', 'wiki'], workingDirectory: foreign }) as Reply;
    const text = replyText(reply);

    expect(reply.isError).toBeUndefined();
    expect(text).toContain('Memory location refused for notepad:');
    expect(text).toContain('Memory location refused for project-memory:');
    expect(text).toContain('Memory location refused for wiki:');
    expect(text).not.toContain('other project');
    expect(text).not.toContain('scope=');
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('reads none of the foreign notepad, project memory or wiki without OMC_MEMORY=1', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, scopes: ['notepad', 'project-memory', 'wiki'], workingDirectory: foreign });

    expect(result.hits).toEqual([]);
    expect(result.refusals).toEqual({});
    expect(existsSync(memoryIndexPath(foreign))).toBe(false);
  });

  it('still answers the notepad of the session repository under OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    addWorkingMemoryEntry(root, 'deploy uses blue green here');
    const { recallSearch } = await recall();

    const result = await recallSearch({ query: QUERY, scopes: ['notepad'], workingDirectory: root });

    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
    expect(result.refusals).toEqual({});
  });
});

describe('recall_search: partial results', () => {
  it('returns the other scopes and names the failed one when a reader throws', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        wiki: async () => { throw new Error('wiki index is damaged'); },
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'deploy uses blue green' }],
      },
    });

    expect(result.scopeErrors).toEqual(['wiki']);
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
  });

  it('gives the scope that runs past 3 s up as a scope error, and returns after about 3 s', async () => {
    const { recallSearch } = await recall();
    const started = Date.now();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        sessions: () => new Promise((resolve) => setTimeout(() => resolve([]), 5000)),
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'deploy uses blue green' }],
      },
    });
    const elapsed = Date.now() - started;

    expect(result.scopeErrors).toEqual(['sessions']);
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
  }, 15_000);

  it('reports the failed scope in the reply as scope_errors', async () => {
    const { recallSearchReply } = await recall();
    const reply = await recallSearchReply({ query: QUERY, workingDirectory: root }, {
      readers: { wiki: async () => { throw new Error('boom'); } },
    });
    expect(replyText(reply)).toContain('scope_errors:["wiki"]');
  });
});

describe('recall_search: ranking, threshold and de-duplication', () => {
  it('keeps a hit only when it has at least half of the query words', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        notepad: async () => [
          { scope: 'notepad', ref: 'notepad', text: 'deploy only here' },
          { scope: 'notepad', ref: 'notepad', text: 'blue green rollout' },
        ],
      },
    });
    expect(result.hits.map((hit) => hit.text)).toEqual(['blue green rollout']);
  });

  it('keeps one hit for the same text found in two scopes, the one from the project scope', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        notepad: async () => [{ scope: 'notepad', ref: 'notepad', text: 'Deploy uses blue/green.' }],
        sessions: async () => [{ scope: 'sessions', ref: 'session:a', text: 'deploy   uses BLUE/green.' }],
      },
    });
    expect(result.hits.map((hit) => hit.scope)).toEqual(['notepad']);
  });

  it('lists output hits below half of the query words after session history, and keeps them', async () => {
    const { recallSearch } = await recall();
    const readers = {
      outputs: async () => [{ scope: 'outputs' as const, ref: 'output:a', text: 'the deploy log', storeScore: 0.33 }],
      sessions: async () => [{ scope: 'sessions' as const, ref: 'session:a', text: 'blue green deploy', storeScore: 1 }],
    };

    const one = await recallSearch({ query: QUERY, limit: 1, workingDirectory: root }, { readers });
    const two = await recallSearch({ query: QUERY, limit: 2, workingDirectory: root }, { readers });

    expect(one.hits.map((hit) => hit.scope)).toEqual(['sessions']);
    expect(two.hits.map((hit) => hit.scope)).toEqual(['sessions', 'outputs']);
  });

  it('lists project scopes before session history, whatever the score', async () => {
    const { recallSearch } = await recall();
    const result = await recallSearch({ query: QUERY, workingDirectory: root }, {
      readers: {
        sessions: async () => [{ scope: 'sessions', ref: 'session:a', text: 'blue green deploy blue green deploy' }],
        wiki: async () => [{ scope: 'wiki', ref: 'wiki:deploy', text: 'blue green' }],
      },
    });
    expect(result.hits.map((hit) => hit.scope)).toEqual(['wiki', 'sessions']);
  });
});

describe('recall_search: typos, empty answers and Claude Code notes', () => {
  const NOTE_TEXT = 'Deploy the API with blue green swaps.';
  const CHANGED_TEXT = 'Deploy the API with blue green swaps. Claude changed this line.';
  const DECISION_TEXT = 'Deploy the API with blue green swaps, with no canary.';
  const NOTE_DAY = new Date('2026-12-01T12:00:00Z');
  const OWN_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
  const own: Record<string, string | undefined> = {};

  const noteFile = (body: string) => `---\nname: "Deploy rule"\n---\n\n${body}\n`;

  beforeEach(() => {
    for (const key of OWN_KEYS) own[key] = process.env[key];
    const home = join(tempRoot, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(tempRoot, 'omc-home');
  });

  afterEach(() => {
    for (const key of OWN_KEYS) {
      if (own[key] === undefined) delete process.env[key];
      else process.env[key] = own[key];
    }
  });

  // A Claude Code note in the memory folder of the project, dated in the past so that it is in force on every run.
  function writeNote(text: string): void {
    const dir = nativeMemoryDir(root) as string;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'deploy-rule.md');
    writeFileSync(file, noteFile(text));
    utimesSync(file, NOTE_DAY, NOTE_DAY);
  }

  // The texts of the hits for a query, with the switches of `env` set on top of the cleared ones.
  async function hitTexts(env: Record<string, string>, query: string): Promise<string> {
    for (const [name, value] of Object.entries(env)) process.env[name] = value;
    const { recallSearch } = await recall();
    return (await recallSearch({ query, workingDirectory: root })).hits.map((hit) => hit.text).join('\n');
  }

  it('answers a query with a typo from the memory index, with the page that has the right word', async () => {
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });

    const handler = await recallHandler();
    const reply = await handler({ query: 'deplyo', scopes: ['wiki'], workingDirectory: root }) as Reply;

    expect(reply.isError).not.toBe(true);
    expect(replyText(reply)).toContain('scope=wiki');
    expect(replyText(reply)).toContain('Deploy with blue green rollout.');
  });

  it('answers with no hit, and no page, for a query no store shares a word or a fragment with', async () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_INDEX = '1';
    await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with blue green rollout.', workingDirectory: root });
    writeNote(NOTE_TEXT);

    const handler = await recallHandler();
    const reply = await handler({ query: 'zzqxw', workingDirectory: root }) as Reply;

    expect(reply.isError).not.toBe(true);
    expect(replyText(reply)).toContain('no hit for "zzqxw"');
    expect(replyText(reply)).not.toContain('scope=');
  });

  it.each([
    ['through the memory index', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '1' }],
    ['through keyword search, with no SQLite', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '1', OMC_TEST_SQLITE_NO_FTS5: '1' }],
    ['through keyword search, with the index switched off', { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' }],
  ])('finds a Claude Code note under OMC_MEMORY=1, %s', async (_label, env) => {
    writeNote(NOTE_TEXT);

    expect(await hitTexts(env, 'blue green swaps')).toContain(NOTE_TEXT);
  });

  it.each([
    ['with the memory index', { OMC_MEMORY_INDEX: '1' }],
    ['with no switch set', {}],
  ])('does not find a Claude Code note without OMC_MEMORY=1, %s', async (_label, env) => {
    writeNote(NOTE_TEXT);

    expect(await hitTexts(env, 'blue green swaps')).not.toContain(NOTE_TEXT);
  });

  it('hides a Claude Code note that a saved decision replaced, until the note text changes', async () => {
    process.env.OMC_MEMORY = '1';
    writeNote(NOTE_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).toContain(NOTE_TEXT);

    const { findSimilar } = await import('../features/memory/similar.js');
    const { memorySaveTool } = await import('../tools/memory-save.js');
    const replaced = findSimilar(root, { title: 'Deploy rule', content: NOTE_TEXT }).find((entry) => entry.source === 'native');
    expect(replaced).toBeDefined();
    // Replacing a Claude Code note checks the hash of its body, so the save carries it.
    const expectedSha256 = sha256Hex(NOTE_TEXT);
    expect(replaced?.sha256).toBe(expectedSha256);

    const saved = await memorySaveTool.handler({
      title: 'Deploy rule', content: DECISION_TEXT, decided_at: '2026-12-31', replaces: replaced?.id,
      expected_sha256: expectedSha256, workingDirectory: root,
    });

    expect(JSON.stringify(saved)).toContain('"saved"');
    expect(await hitTexts({}, 'blue green swaps')).toContain(DECISION_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).not.toContain(NOTE_TEXT);

    writeNote(CHANGED_TEXT);
    expect(await hitTexts({}, 'blue green swaps')).toContain(CHANGED_TEXT);
  });
});

describe('recall_search: the reply', () => {
  it('returns the default five hits and at most limit hits, within 3 000 bytes', async () => {
    const { recallSearchReply } = await recall();
    const many = Array.from({ length: 10 }, (_, i) => ({
      scope: 'notepad' as const,
      ref: `notepad:${i}`,
      text: `deploy blue green line ${i} ${'x'.repeat(1400)}`,
    }));
    const readers = { notepad: async () => many };

    const defaults = replyText(await recallSearchReply({ query: QUERY, workingDirectory: root }, { readers }));
    expect(defaults.match(/^\[\d+\] scope=/gm)?.length).toBe(5);
    expect(bytes(defaults)).toBeLessThanOrEqual(REPLY_MAX_BYTES);

    const ten = replyText(await recallSearchReply({ query: QUERY, limit: 10, workingDirectory: root }, { readers }));
    expect(ten.match(/^\[\d+\] scope=/gm)?.length).toBe(10);
    expect(bytes(ten)).toBeLessThanOrEqual(REPLY_MAX_BYTES);
  });

  it('refuses a query with no words in it', async () => {
    const handler = await recallHandler();
    const reply = await handler({ query: '!!!', workingDirectory: root }) as Reply;
    expect(reply.isError).toBe(true);
  });

  it('refuses a limit above 10', async () => {
    const handler = await recallHandler();
    const reply = await handler({ query: QUERY, limit: 11, workingDirectory: root }) as Reply;
    expect(reply.isError).toBe(true);
  });
});
