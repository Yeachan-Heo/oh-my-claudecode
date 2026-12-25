import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMem, indexMemSources, openMemStore, searchMem } from '../../src/features/mem-search/index.js';
import { createMemTools } from '../../src/tools/mem-tools.js';
import { memoryExportCommand, memoryImportCommand } from '../../src/cli/commands/memory-bundle.js';
import { encodeProjectPath } from '../../src/utils/encode-project-path.js';
import { getOmcRoot } from '../../src/lib/worktree-paths.js';
import { observationIndexLines } from '../../scripts/lib/observation-index.mjs';
import {
  closeEvents,
  eventsDbPath,
  insertObservation,
  insertSummary,
  memRowId,
  observationRows,
  openEvents,
} from '../../scripts/lib/observation-store.mjs';

describe('observation source of the mem index', () => {
  let root: string;
  let omcRoot: string;
  const saved = process.env.OMC_OBSERVATIONS;
  const savedStateDir = process.env.OMC_STATE_DIR;
  const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-obs-source-'));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    process.env.OMC_STATE_DIR = join(root, 'state');
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    // The transcript of session s1 of root, for the tests that search the transcripts.
    const projects = join(root, 'claude', 'projects', encodeProjectPath(root));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, 's1.jsonl'), `${JSON.stringify({ type: 'user', sessionId: 's1', timestamp: '2026-12-01T10:00:00.000Z', cwd: root, message: { role: 'user', content: 'start' } })}\n`);
    omcRoot = getOmcRoot(root);
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth uses jwt', narrative: 'tokens', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', 2000, { type: 'bugfix', title: 'auth crash fixed', narrative: 'null user', files: 'src/auth.ts', concepts: 'auth' });
    } finally {
      closeEvents(db);
    }
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OMC_OBSERVATIONS;
    else process.env.OMC_OBSERVATIONS = saved;
    if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes the observations of events.db and searches them with kind observation only', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);

    expect(indexMemSources(store, root)).toBeGreaterThan(0);
    const hits = searchMem(store, root, { query: 'auth', kind: 'observation' });

    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.kind === 'observation')).toBe(true);
  });

  it('indexes no observation without the switch, though the transcript is indexed', () => {
    delete process.env.OMC_OBSERVATIONS;
    const store = openMemStore(root);

    indexMemSources(store, root);

    expect(searchMem(store, root, { query: 'start' })).toHaveLength(1);
    expect(searchMem(store, root, { query: 'auth', kind: 'observation' })).toEqual([]);
  });

  it('leaves observations out of a default search, and finds summaries with kind summary', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const db = openEvents(omcRoot)!;
    try {
      insertSummary(db, 's1', 3000, { investigated: '', learned: 'auth tokens are cached', completed: '', notes: '' });
    } finally {
      closeEvents(db);
    }
    const store = openMemStore(root);
    indexMemSources(store, root);

    expect(searchMem(store, root, { query: 'auth' })).toEqual([]);
    expect(searchMem(store, root, { query: 'tokens', kind: 'summary' })).toHaveLength(1);
  });

  it('masks a password that the store kept when it indexes an observation and a summary', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's1', 3000, { type: 'change', title: 'ledger login', narrative: 'PGPASSWORD=hunter2hunter2 psql', files: '', concepts: '' });
      insertSummary(db, 's1', 4000, { investigated: '', learned: 'ledger uses PGPASSWORD=hunter2hunter2', completed: '', notes: '' });
    } finally {
      closeEvents(db);
    }
    const store = openMemStore(root);
    indexMemSources(store, root);

    for (const kind of ['observation', 'summary'] as const) {
      const hits = searchMem(store, root, { query: 'ledger', kind });
      expect(hits).toHaveLength(1);
      expect(getMem(store, root, hits[0].id)!.text).not.toContain('hunter2');
    }
  });

  it('indexes an observation inserted after the first pass while the events database is open', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    expect(indexMemSources(store, root)).toBeGreaterThan(0);

    const db = openEvents(omcRoot, { create: false })!;
    try {
      insertObservation(db, 's1', 3000, { type: 'bugfix', title: 'token refresh fixed', narrative: '', files: '', concepts: '' });
      expect(indexMemSources(store, root)).toBeGreaterThan(0);
      expect(searchMem(store, root, { query: 'refresh', kind: 'observation' })).toHaveLength(1);
    } finally {
      closeEvents(db);
    }
  });

  it('indexes every observation, not only the newest 1000', () => {
    const db = openEvents(omcRoot)!;
    try {
      for (let i = 0; i < 1005; i += 1) {
        insertObservation(db, 's1', 10_000 + i, { type: 'note', title: `bulk ${i}`, narrative: '', files: '', concepts: '' });
      }
    } finally {
      closeEvents(db);
    }
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    indexMemSources(store, root);

    expect(getMem(store, root, memRowId('observation', eventsDbPath(omcRoot), 1))).not.toBeNull();
  });

  it('gives mem_get the ids that the observation index shows', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    indexMemSources(store, root);
    const db = openEvents(omcRoot, { create: false })!;
    let rows: ReturnType<typeof observationRows>;
    try {
      rows = observationRows(db, 50);
    } finally {
      closeEvents(db);
    }

    const index = observationIndexLines(rows, { maxBytes: 9000, reference: eventsDbPath(omcRoot) });
    const line = index.split('\n').find((text) => /^[0-9a-f]{10} \| /.test(text))!;
    const entry = getMem(store, root, line.split(' | ')[0]);

    expect(entry?.kind).toBe('observation');
    expect(entry?.text).toContain(rows[0].title);
  });

  it('reads an imported observation, of a session without a transcript here, through the mem tools', async () => {
    const projects = ['src', 'dest'].map((name) => join(root, name));
    for (const project of projects) {
      mkdirSync(project);
      execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    }
    const [src, dest] = projects;
    const db = openEvents(getOmcRoot(src))!;
    try {
      insertObservation(db, 'other-machine', 5000, { type: 'discovery', title: 'imported quasar', narrative: 'warmed elsewhere', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }
    const bundle = join(root, 'bundle');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    process.env.OMC_OBSERVATIONS = '1';
    const tools = createMemTools(dest);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await tools.find((tool) => tool.name === name)!.handler(args as never)).content[0].text;

    const found = await call('mem_search', { query: 'quasar', layer: 'observation' });
    const id = /^([0-9a-f]{10}) /m.exec(found)![1];

    expect(await call('mem_get', { ids: [id] })).toContain('warmed elsewhere');
    expect(await call('mem_timeline', { id, before: 1, after: 1 })).toContain('imported quasar');
  });

  it('reads every observation of a workspace under the temp directory that OMC_STATE_DIR gives its own state directory', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const workspace = join(root, '..', `${basename(root)}-workspace`);
    mkdirSync(workspace);
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      const db = openEvents(getOmcRoot(workspace))!;
      try {
        insertObservation(db, 'no-transcript', 6000, { type: 'note', title: 'workspace pulsar', narrative: '', files: '', concepts: '' });
      } finally {
        closeEvents(db);
      }
      const store = openMemStore(workspace);
      indexMemSources(store, workspace);

      expect(searchMem(store, workspace, { query: 'pulsar', kind: 'observation' })).toHaveLength(1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
