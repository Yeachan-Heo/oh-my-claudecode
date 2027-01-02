/**
 * The memory flow on each SQLite engine the stores can use: one decision is saved, a changed decision is saved in its
 * place, recall_search finds the change, and `omc memory delete` removes the change for good. The project path has a space
 * and letters outside ASCII. Each case sets HOME, USERPROFILE and OMC_HOME to fresh directories before any state is written,
 * and checks that the engine the stores open is the one the case names. A case whose engine this Node cannot load is
 * skipped, and its name says which engine it is.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadSqliteEngine, type SqliteEngine } from '../../scripts/lib/sqlite-engine.mjs';
import { memoryDeleteCommand } from '../../src/cli/commands/memory-delete.js';
import { readEntry } from '../../src/features/memory/entries.js';
import type { SimilarEntry } from '../../src/features/memory/similar.js';
import { getWikiDir } from '../../src/hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../src/lib/worktree-paths.js';
import { buildAllTools } from '../../src/mcp/tool-registry.js';
import { memorySaveTool } from '../../src/tools/memory-save.js';

const TITLE = 'Harbor berth policy';
const QUERY = 'harbor berths';
const FIRST = 'Harbor berths are reserved for two weeks. Zażółć gęślą jaźń.';
const CHANGED_TITLE = 'Harbor berth policy, four weeks';
const CHANGED = 'Harbor berths are reserved for four weeks, confirmed by the harbor office.';
const FLOW_TIMEOUT = 120_000;

// Switches the flow reads. They are cleared before each case and restored after it.
const SWITCHES = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'CLAUDE_CONFIG_DIR',
  'OMC_MEMORY',
  'OMC_MEMORY_INDEX',
  'OMC_RECALL_SEARCH',
  'OMC_DISABLE_TOOLS',
  'OMC_OFF_RECORD',
  'OMC_EMBED_URL',
  'OMC_WIKI_HISTORY',
  'OMC_MEMORY_SCOPE',
  'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE',
  'OMC_TEST_NODE_SQLITE_LOAD_FAILURE',
] as const;

const NODE_SQLITE_AVAILABLE = (() => {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
})();

type ToolReply = { isError?: boolean; content: Array<{ type: 'text'; text: string }> };

interface SaveOutcome {
  status: 'saved' | 'needs_choice' | 'stale_preview';
  id?: string;
  replaces?: { source: string; id: string } | null;
  preview?: { similar: SimilarEntry[] };
}

interface SaveExtra {
  replaces?: string;
  expected_revision?: number;
  expected_sha256?: string;
}

interface EngineCase {
  label: string;
  env: Record<string, string>;
  /** Why the case cannot run here, or null when it runs. */
  skip: string | null;
  verify: (engine: SqliteEngine) => void;
}

const ENGINE_CASES: EngineCase[] = [
  {
    label: 'better-sqlite3',
    env: {},
    skip: null,
    verify: (engine) => {
      expect(engine.engine, engine.reason ?? '').toBe('better-sqlite3');
    },
  },
  {
    label: 'node:sqlite',
    env: { OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1' },
    skip: NODE_SQLITE_AVAILABLE ? null : `node:sqlite needs Node 22.13 or later; this run is Node ${process.versions.node}`,
    verify: (engine) => {
      expect(engine.engine, engine.reason ?? '').toBe('node:sqlite');
    },
  },
  {
    label: 'no SQLite',
    env: { OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1', OMC_TEST_NODE_SQLITE_LOAD_FAILURE: '1' },
    skip: null,
    verify: (engine) => {
      expect(engine.Database).toBeNull();
      expect(engine.reason).not.toBeNull();
    },
  },
];

let base = '';
let home = '';
let omcHome = '';
let root = '';
let originalCwd = '';
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  originalCwd = process.cwd();
  saved = Object.fromEntries(SWITCHES.map((name) => [name, process.env[name]]));
  for (const name of SWITCHES) delete process.env[name];
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc platform zażółć ')));
  home = join(base, 'dom ąę');
  omcHome = join(base, 'omc home');
  root = join(base, 'projekt zażółć');
  mkdirSync(home);
  mkdirSync(omcHome);
  mkdirSync(root);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = omcHome;
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  execFileSync('git', ['init', '-q'], { cwd: root });
  // The project is the working directory: memory_save trusts the process directory as the repository root.
  process.chdir(root);
  clearWorktreeCache();
});

afterEach(() => {
  // Leave the project directory before it is removed: Windows cannot remove the current directory.
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const name of SWITCHES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function replyText(reply: ToolReply): string {
  return reply.content.map((part) => part.text).join('\n');
}

async function saveDecision(title: string, content: string, extra: SaveExtra = {}): Promise<SaveOutcome> {
  const reply = (await memorySaveTool.handler({ title, content, workingDirectory: root, ...extra })) as ToolReply;
  expect(reply.isError).not.toBe(true);
  return JSON.parse(replyText(reply)) as SaveOutcome;
}

async function recallText(query: string): Promise<string> {
  const tool = buildAllTools({ OMC_RECALL_SEARCH: '1' }).find((candidate) => candidate.name === 'recall_search');
  if (tool === undefined) throw new Error('recall_search is not registered');
  const reply = (await tool.handler({ query, scopes: ['wiki'], workingDirectory: root })) as ToolReply;
  expect(reply.isError).not.toBe(true);
  return replyText(reply);
}

/** The files under the directories whose bytes hold the text, as UTF-8. Every file is read, the index file included. */
function filesHolding(dirs: string[], text: string): string[] {
  const needle = Buffer.from(text, 'utf8');
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path).includes(needle)) found.push(path);
    }
  };
  for (const dir of dirs) walk(dir);
  return found;
}

describe('memory flow in a project path with a space and non-ASCII letters', () => {
  for (const engine of ENGINE_CASES) {
    const name = engine.skip === null ? engine.label : `${engine.label} (skipped: ${engine.skip})`;
    const run = engine.skip === null ? it : it.skip;

    run(`${name}: saves, changes, finds and permanently deletes a decision`, async () => {
      expect(root).toMatch(/ /);
      expect(root).toMatch(/[\u0080-\uffff]/);
      for (const [key, value] of Object.entries(engine.env)) process.env[key] = value;
      process.env.OMC_MEMORY = '1';
      process.env.OMC_RECALL_SEARCH = '1';
      engine.verify(loadSqliteEngine());
      const wikiDir = getWikiDir(root);

      const first = await saveDecision(TITLE, FIRST);
      expect(first.status).toBe('saved');
      const firstId = first.id;
      if (firstId === undefined) throw new Error('the first save returned no id');
      expect(await recallText(QUERY)).toContain(FIRST);

      // A similar decision waits for a named choice; a save never replaces silently.
      const choice = await saveDecision(CHANGED_TITLE, CHANGED);
      expect(choice.status).toBe('needs_choice');
      const similar = choice.preview?.similar.find((entry) => entry.source === 'wiki');
      expect(similar?.id).toBe(firstId);
      if (similar === undefined || similar.revision === null) throw new Error('the preview does not name the wiki page');

      // The replacement needs a title of its own: the wiki refuses a replacement that keeps the title of the page it replaces.
      const changed = await saveDecision(CHANGED_TITLE, CHANGED, {
        replaces: similar.id,
        expected_revision: similar.revision,
        expected_sha256: similar.sha256,
      });
      expect(changed.status).toBe('saved');
      expect(changed.replaces?.id).toBe(firstId);
      const changedId = changed.id;
      if (changedId === undefined) throw new Error('the changed save returned no id');

      const afterChange = await recallText(QUERY);
      expect(afterChange).toContain(CHANGED);
      expect(afterChange).not.toContain(FIRST);

      // Before the delete the scan must see both texts in both page files, or the checks after it prove nothing. Each page file holds
      // its own body, and the change also holds its title.
      expect(filesHolding([root, home, omcHome], CHANGED)).not.toEqual([]);
      expect(filesHolding([root, home, omcHome], CHANGED_TITLE)).not.toEqual([]);
      expect(filesHolding([wikiDir], CHANGED)).toContain(join(wikiDir, changedId));
      expect(filesHolding([wikiDir], FIRST)).toContain(join(wikiDir, firstId));

      expect(await memoryDeleteCommand(changedId, { project: root, yes: true })).toBe(0);
      expect(readEntry(root, changedId)).toBeNull();
      expect(existsSync(join(wikiDir, changedId))).toBe(false);

      const afterDelete = await recallText(QUERY);
      expect(afterDelete).not.toContain(CHANGED);
      expect(afterDelete).not.toContain(FIRST);
      // The scan covers both titles and both page files. The entry the change replaced is not part of the delete: its file stays,
      // superseded, and recall does not serve it (checked above).
      expect(filesHolding([root, home, omcHome], CHANGED)).toEqual([]);
      expect(filesHolding([root, home, omcHome], CHANGED_TITLE)).toEqual([]);
      expect(filesHolding([wikiDir], FIRST)).toContain(join(wikiDir, firstId));
    }, FLOW_TIMEOUT);
  }
});
