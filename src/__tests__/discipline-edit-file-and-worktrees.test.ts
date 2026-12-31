import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { recordDisciplineEvent } from '../../scripts/lib/discipline.mjs';

// The discipline counts for an edit_file call (an MCP name that ends in __edit_file) and for an edit inside a team worker's
// worktree. Each test writes its counts to a temp directory, with HOME pointed at a temp directory too.

const EDIT_FILE = 'mcp__omc__edit_file';
const WORKTREE = '/work/repo/.omc/team/ops/worktrees/worker-1';
const WORKTREE_WIN = 'C:\\work\\repo\\.omc\\team\\ops\\worktrees\\worker-1';

let dir = '';
let state = '';
let savedHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'discipline-edit-'));
  state = join(dir, 'discipline.json');
  savedHome = process.env.HOME;
  process.env.HOME = dir;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

function counts(): Record<string, unknown> {
  return existsSync(state) ? (JSON.parse(readFileSync(state, 'utf8')) as Record<string, unknown>) : {};
}

describe('edit_file counts as an edit', () => {
  it('counts an edit_file call whose input names a code file', () => {
    recordDisciplineEvent(state, { toolName: EDIT_FILE, input: '[src/app.ts#QX]\n+ const x = 1;\n' });
    expect(counts().lastEditSeq).toBe(1);
  });

  it('counts an edit_file call whose input names a code file with backslash separators', () => {
    recordDisciplineEvent(state, { toolName: EDIT_FILE, input: '[src\\app.ts#QX]\n+ const x = 1;\n' });
    expect(counts().lastEditSeq).toBe(1);
  });

  it('does not count an edit_file call that names only a Markdown file', () => {
    recordDisciplineEvent(state, { toolName: EDIT_FILE, input: '[docs\\notes.md#QX]\n+ text\n' });
    expect(counts().lastEditSeq).toBeUndefined();
  });

  it('counts an edit_file call whose input text is not known', () => {
    recordDisciplineEvent(state, { toolName: EDIT_FILE });
    expect(counts().lastEditSeq).toBe(1);
  });
});

describe('edits in a team worker worktree count', () => {
  it('counts an Edit of a source file in a team worker worktree', () => {
    recordDisciplineEvent(state, { toolName: 'Edit', filePath: `${WORKTREE}/src/app.ts` });
    expect(counts().lastEditSeq).toBe(1);
  });

  it('counts an Edit of a source file in a team worker worktree with backslash separators', () => {
    recordDisciplineEvent(state, { toolName: 'Edit', filePath: `${WORKTREE_WIN}\\src\\app.ts` });
    expect(counts().lastEditSeq).toBe(1);
  });

  it('still does not count tool state under .omc, inside or outside a worktree', () => {
    recordDisciplineEvent(state, { toolName: 'Edit', filePath: `${WORKTREE}/.omc/state.json` });
    recordDisciplineEvent(state, { toolName: 'Edit', filePath: `${WORKTREE_WIN}\\.omc\\state.json` });
    recordDisciplineEvent(state, { toolName: 'Edit', filePath: '/work/repo/.omc/state.json' });
    expect(counts().lastEditSeq).toBeUndefined();
  });
});
