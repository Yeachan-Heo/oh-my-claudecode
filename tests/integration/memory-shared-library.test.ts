/**
 * The shared library across two projects, in process: a decision saved from project A into the global library is read from
 * project B once this computer approves it. A changed entry waits for consent again, and a withdrawn approval removes it from
 * the automatic hints of both projects. The save and the search are the tools the server registers, and the hints are the
 * candidates the recall hook builds. No model and no network.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { approveGlobalEntry, revokeGlobalApproval } from '../../src/features/memory/approvals.js';
import { readEntry } from '../../src/features/memory/entries.js';
import { globalWikiOf } from '../../src/features/memory/global.js';
import { memoryStatus } from '../../src/features/memory/status.js';
import { loadApprovedCandidates } from '../../src/hooks/memory-recall/candidates.js';
import { getWikiDir } from '../../src/hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../src/lib/worktree-paths.js';
import { memorySaveTool } from '../../src/tools/memory-save.js';
import { recallTools } from '../../src/tools/recall-tools.js';

const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_STATE_DIR', 'OMC_ONLY_TOOLS', 'CLAUDE_CODE_SESSION_ID',
] as const;
const TITLE = 'Orders cache lifetime';
const DECISION = 'Orders cache lifetime is 300 seconds.';
const QUERY = 'orders cache lifetime';

interface SaveBody {
  status: string;
  id: string;
  approved: boolean;
  scope?: string;
}

let base = '';
let alfa = '';
let beta = '';
let originalCwd = '';
const savedEnv = new Map<string, string | undefined>();

function projectDir(name: string): string {
  const dir = join(base, 'projects', name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return realpathSync.native(dir);
}

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-shared-library-')));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.OMC_MEMORY = '1';
  process.env.OMC_MEMORY_INDEX = '0';
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_ONLY_TOOLS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  alfa = projectDir('alfa');
  beta = projectDir('beta');
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** Saves the decision into the global library from a session in the project at `dir`. */
async function saveFrom(dir: string): Promise<SaveBody> {
  process.chdir(dir);
  clearWorktreeCache();
  const reply = await memorySaveTool.handler({
    title: TITLE,
    content: DECISION,
    decided_at: '2026-03-01',
    scope: 'global',
    workingDirectory: dir,
  });
  const text = reply.content.map((part) => part.text).join('\n');
  if (reply.isError === true) throw new Error(text);
  return JSON.parse(text) as SaveBody;
}

/** Approves the library entry the way `omc memory approve <id> --global` does: with the sha256 of its current file. */
function approveLibraryEntry(id: string): void {
  const entry = readEntry(globalWikiOf(alfa), id);
  if (entry === null) throw new Error(`no library entry ${id}`);
  approveGlobalEntry(id, entry.sha256);
}

/** The search of a session in the project at `dir`. */
async function searchFrom(dir: string): Promise<string> {
  process.chdir(dir);
  clearWorktreeCache();
  const search = recallTools.find((tool) => tool.name === 'recall_search');
  if (search === undefined) throw new Error('recall_search is not registered');
  const reply = await search.handler({ query: QUERY, workingDirectory: dir });
  return reply.content.map((part) => part.text).join('\n');
}

/** The texts of the approved hints the recall hook offers in the project at `dir`. */
async function hintsIn(dir: string): Promise<string[]> {
  return (await loadApprovedCandidates(dir, Date.now())).map((candidate) => candidate.text);
}

describe('the shared library across two projects', () => {
  it('saves a decision in project A, waits for consent, and is read from project B once it is approved', async () => {
    const saved = await saveFrom(alfa);
    expect(saved.status).toBe('saved');
    expect(saved.scope).toBe('global');
    expect(saved.approved).toBe(false);

    expect((await memoryStatus(alfa, process.env)).counts.waitingForConsentGlobal).toEqual([saved.id]);
    expect((await memoryStatus(beta, process.env)).counts.waitingForConsentGlobal).toEqual([saved.id]);
    expect((await hintsIn(beta)).some((text) => text.includes(DECISION))).toBe(false);

    approveLibraryEntry(saved.id);

    expect((await memoryStatus(beta, process.env)).counts.waitingForConsentGlobal).toEqual([]);
    expect((await hintsIn(beta)).some((text) => text.includes(DECISION))).toBe(true);
    expect(await searchFrom(beta)).toContain('300 seconds');
  });

  it('waits for consent again once the entry changes, and a withdrawn approval removes the hint from both projects', async () => {
    const saved = await saveFrom(alfa);
    approveLibraryEntry(saved.id);
    expect((await hintsIn(beta)).some((text) => text.includes(DECISION))).toBe(true);

    appendFileSync(join(getWikiDir(globalWikiOf(alfa)), saved.id), '\nAdded after the approval.\n');
    expect((await memoryStatus(beta, process.env)).counts.waitingForConsentGlobal).toEqual([saved.id]);
    expect((await hintsIn(beta)).some((text) => text.includes(DECISION))).toBe(false);

    approveLibraryEntry(saved.id);
    expect((await memoryStatus(beta, process.env)).counts.waitingForConsentGlobal).toEqual([]);

    expect(revokeGlobalApproval(saved.id)).toBe(true);
    expect((await memoryStatus(alfa, process.env)).counts.waitingForConsentGlobal).toEqual([saved.id]);
    expect((await hintsIn(alfa)).some((text) => text.includes(DECISION))).toBe(false);
    expect((await hintsIn(beta)).some((text) => text.includes(DECISION))).toBe(false);
  });
});
