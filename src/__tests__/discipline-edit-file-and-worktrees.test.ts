import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { recordDisciplineEvent } from '../../scripts/lib/discipline.mjs';

// The discipline counts for an edit_file call (an MCP name that ends in __edit_file) and for an edit inside a team worker's
// worktree. Each test writes its counts to a temp directory, with HOME pointed at a temp directory too.

const EDIT_FILE = 'mcp__omc__edit_file';
const WORKTREE = '/work/repo/.omc/team/ops/worktrees/worker-1';
const WORKTREE_WIN = 'C:\\work\\repo\\.omc\\team\\ops\\worktrees\\worker-1';

const RUN_CJS = join('scripts', 'run.cjs');
const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const CHILD_TIMEOUT_MS = 30000;

let dir = '';
let ws = '';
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

describe('the post-tool-verifier hook counts edit_file by the files its input names', () => {
  beforeEach(() => {
    ws = join(dir, 'ws');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'docs'), { recursive: true });
    // The workspace marker lets the hook anchor its state under ws/.omc, as the PowerShell tests do.
    writeFileSync(join(ws, '.omc-workspace'), '');
  });

  // One real PostToolUse run of the hook, in the project ws, with the sandbox HOME and discipline mode on.
  const runPostToolHook = (payload: Record<string, unknown>): void => {
    const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', 'post-tool-verifier.mjs')], {
      cwd: REPO,
      encoding: 'utf8',
      input: JSON.stringify({ session_id: 'discipline-edit-file-session', cwd: ws, hook_event_name: 'PostToolUse', ...payload }),
      env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', OMC_DISCIPLINE: '1' },
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(run.error?.message ?? '', 'the hook starts').toBe('');
  };

  // The discipline counts the hook wrote in the sandbox; none when the hook counted nothing and wrote no file.
  const hookCounts = (): Record<string, unknown> => {
    const found: string[] = [];
    const walk = (path: string): void => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.name === 'discipline.json') found.push(child);
      }
    };
    walk(dir);
    return found.length === 0 ? {} : (JSON.parse(readFileSync(found[0], 'utf8')) as Record<string, unknown>);
  };

  const editFile = (input: string): void => runPostToolHook({
    tool_name: EDIT_FILE,
    tool_input: { input },
    tool_response: { success: true },
  });

  it('an edit_file call that names only a Markdown file does not change lastEditSeq', () => {
    editFile('[docs/notes.md#QX]\n+ text\n');
    expect(hookCounts().lastEditSeq).toBeUndefined();
  });

  it('an edit_file call that names a source file changes lastEditSeq', () => {
    editFile('[src/a.ts#QX]\n+ export const b = 2;\n');
    expect(hookCounts().lastEditSeq).toBe(1);
  });

  it('a Markdown edit_file call after a source edit leaves lastEditSeq where the source edit put it', () => {
    editFile('[src/a.ts#QX]\n+ export const b = 2;\n');
    editFile('[docs/notes.md#QX]\n+ text\n');
    expect(hookCounts().lastEditSeq).toBe(1);
  });
});
