/**
 * The mem tool group (OMC_ENABLE_TOOLS=mem): registration behind the switch, the three handlers on a transcript index,
 * their argument checks, and the mem-search skill that tells the model the three-step order.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAllTools, buildListToolsResponse } from '../tool-registry.js';
import { memTools } from '../../tools/mem-tools.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { getOmcRoot, resolveToWorktreeRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { closeEvents, eventsDbPath, memRowId, openEvents } from '../../../scripts/lib/observation-store.mjs';
import { TOOL_CATEGORIES } from '../../constants/index.js';

const MEM_NAMES = ['mem_search', 'mem_timeline', 'mem_get'];
const PROJECT_ROOT = resolveToWorktreeRoot(validateWorkingDirectory());

let tempRoot: string;
let savedClaudeConfigDir: string | undefined;
let savedStateDir: string | undefined;

function line(sessionId: string, timestamp: string, text: string): string {
  return JSON.stringify({ type: 'user', sessionId, timestamp, cwd: PROJECT_ROOT, message: { role: 'user', content: text } });
}

function callTool(name: string, args: Record<string, unknown>) {
  const tool = memTools.find((candidate) => candidate.name === name)!;
  return tool.handler(args as never);
}

function firstId(text: string): string {
  const match = /^([0-9a-f]{10}) /m.exec(text);
  if (!match) throw new Error(`no row id in: ${text}`);
  return match[1];
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-mem-tools-'));
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(tempRoot, 'claude');
  process.env.OMC_STATE_DIR = join(tempRoot, 'omc-state');
  const dir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeProjectPath(PROJECT_ROOT));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a-session.jsonl'), [
    line('sess-a', '2026-12-01T10:00:00.000Z', 'start the local dev server'),
    line('sess-a', '2026-12-01T10:00:01.000Z', 'The server failed: ECONNREFUSED 5432 while opening the pool.'),
    line('sess-a', '2026-12-01T10:00:02.000Z', 'ok, what next'),
  ].join('\n') + '\n');
});

afterAll(() => {
  if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('mem tool group registration', () => {
  it('registers no mem tool while OMC_ENABLE_TOOLS does not name the group', () => {
    const names = buildAllTools({}).map((tool) => tool.name);
    for (const name of MEM_NAMES) expect(names).not.toContain(name);
  });

  it('registers the three tools under the mem category, not read-only (they write the index), when the group is enabled', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'mem' }).filter((tool) => tool.category === TOOL_CATEGORIES.MEM);
    expect(tools.map((tool) => tool.name)).toEqual(MEM_NAMES);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
  });

  it('hides the group when OMC_DISABLE_TOOLS names it too', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'mem' });
    const listed = buildListToolsResponse('mem', tools).tools.map((tool) => tool.name);
    for (const name of MEM_NAMES) expect(listed).not.toContain(name);
    // A positive control: the same listing without the disable list does contain the three tools.
    const enabled = buildListToolsResponse(undefined, tools).tools.map((tool) => tool.name);
    for (const name of MEM_NAMES) expect(enabled).toContain(name);
  });
});

describe('mem tool handlers', () => {
  it('mem_search returns a row id, time, kind and title for a query', async () => {
    const result = await callTool('mem_search', { query: 'ECONNREFUSED' });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(text).toContain('UNTRUSTED CLI RESPONSE');
    expect(text).toContain('The server failed: ECONNREFUSED 5432');
    expect(firstId(text)).toMatch(/^[0-9a-f]{10}$/);
  });

  it('mem_get returns the whole message for an id from mem_search', async () => {
    const search = await callTool('mem_search', { query: 'ECONNREFUSED' });
    const id = firstId(search.content[0].text);
    const result = await callTool('mem_get', { ids: [id] });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('The server failed: ECONNREFUSED 5432 while opening the pool.');
  });

  it('mem_timeline lists the neighbours in time order', async () => {
    const search = await callTool('mem_search', { query: 'ECONNREFUSED' });
    const id = firstId(search.content[0].text);
    const result = await callTool('mem_timeline', { id, before: 1, after: 1 });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    const starts = ['start the local dev server', 'The server failed', 'ok, what next'].map((part) => text.indexOf(part));
    expect(starts.every((index) => index >= 0)).toBe(true);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('mem_timeline reports an unknown id as an error', async () => {
    const result = await callTool('mem_timeline', { id: 'ffffffffff' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
  });

  it('rejects a limit above 20 and more than 10 ids', async () => {
    expect((await callTool('mem_search', { query: 'x', limit: 21 })).isError).toBe(true);
    const ids = Array.from({ length: 11 }, (_, index) => `${index}`.padStart(10, '0'));
    expect((await callTool('mem_get', { ids })).isError).toBe(true);
  });
});

describe('mem_search layer argument', () => {
  let savedObservations: string | undefined;
  let otherId = '';

  beforeAll(() => {
    savedObservations = process.env.OMC_OBSERVATIONS;
    process.env.OMC_OBSERVATIONS = '1';
    // sess-a has transcript rows of this project; sess-other has none, so its observation belongs to another project.
    const db = openEvents(getOmcRoot(PROJECT_ROOT))!;
    try {
      const insertObservation = db.prepare(
        'INSERT INTO observations (session, ts, type, title, narrative, files, concepts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insertObservation.run('sess-a', Date.parse('2026-12-01T10:00:03.000Z'), 'discovery', 'Pool timeout', 'postgres pool timed out', '', '');
      const other = insertObservation.run('sess-other', Date.parse('2026-12-01T10:00:04.000Z'), 'discovery', 'Other project', 'quasar cache warmed', '', '');
      otherId = memRowId('observation', eventsDbPath(getOmcRoot(PROJECT_ROOT)), Number(other.lastInsertRowid));
      db.prepare('INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES (?, ?, ?, ?, ?, ?)')
        .run('sess-a', Date.parse('2026-12-01T10:00:05.000Z'), 'pool limits', 'connections are capped', 'done', '');
    } finally {
      closeEvents(db);
    }
  });

  afterAll(() => {
    if (savedObservations === undefined) delete process.env.OMC_OBSERVATIONS;
    else process.env.OMC_OBSERVATIONS = savedObservations;
  });

  it('finds an observation of this project with layer observation, and mem_get reads it', async () => {
    const search = await callTool('mem_search', { query: 'postgres', layer: 'observation' });
    expect(search.isError).toBeFalsy();
    const id = firstId(search.content[0].text);
    const entry = await callTool('mem_get', { ids: [id] });
    expect(entry.content[0].text).toContain('postgres pool timed out');
  });

  it('finds the summary of this project with layer summary', async () => {
    const search = await callTool('mem_search', { query: 'pool', layer: 'summary' });
    expect(search.isError).toBeFalsy();
    expect(search.content[0].text).toContain('investigated: pool limits');
  });

  it('returns no observation row without layer', async () => {
    const search = await callTool('mem_search', { query: 'postgres' });
    expect(search.content[0].text).not.toContain('postgres pool timed out');
  });

  it('does not return an observation of another project with layer observation', async () => {
    const search = await callTool('mem_search', { query: 'quasar', layer: 'observation' });
    expect(search.content[0].text).toContain('no rows match');
    expect(search.content[0].text).not.toContain('Other project');
  });

  it('mem_get does not return an observation of another project by its id', async () => {
    const entry = await callTool('mem_get', { ids: [otherId] });
    expect(entry.content[0].text).toContain('not found in the current project');
    expect(entry.content[0].text).not.toContain('quasar cache warmed');
  });

  it('mem_timeline does not return an observation of another project by its id', async () => {
    const result = await callTool('mem_timeline', { id: otherId, before: 1, after: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('Other project');
  });

  it('rejects a layer that is neither observation nor summary', async () => {
    const result = await callTool('mem_search', { query: 'postgres', layer: 'transcript-000000000000' });
    expect(result.isError).toBe(true);
  });

  it('finds its own observation behind more than 20 newer rows of other sessions', async () => {
    const db = openEvents(getOmcRoot(PROJECT_ROOT))!;
    try {
      const insertObservation = db.prepare(
        'INSERT INTO observations (session, ts, type, title, narrative, files, concepts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < 25; i += 1) {
        insertObservation.run('sess-other', Date.parse('2026-12-02T10:00:00.000Z') + i * 1000, 'discovery', `Other ${i}`, 'postgres postgres postgres pool timed out', '', '');
      }
    } finally {
      closeEvents(db);
    }
    const search = await callTool('mem_search', { query: 'postgres', layer: 'observation' });
    expect(search.isError).toBeFalsy();
    expect(search.content[0].text).toContain('Pool timeout');
    expect(search.content[0].text).not.toContain('Other ');
    const entry = await callTool('mem_get', { ids: [firstId(search.content[0].text)] });
    expect(entry.content[0].text).toContain('postgres pool timed out');
  });
});

describe('mem-search skill', () => {
  it('answers through session_search, excluding the current session, and never through the mem tools', () => {
    const skill = readFileSync(join(PROJECT_ROOT, 'skills', 'mem-search', 'SKILL.md'), 'utf-8');
    expect(skill).toMatch(/^name: mem-search$/m);
    expect(skill).toMatch(/^context: fork$/m);
    expect(skill).toMatch(/^background: false$/m);
    expect(skill).toContain('`session_search`');
    expect(skill).toContain('${CLAUDE_SESSION_ID}');
    for (const name of MEM_NAMES) expect(skill).not.toContain(`\`${name}\``);
  });
});
