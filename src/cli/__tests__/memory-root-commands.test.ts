import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addProjectNote } from '../../tools/__tests__/memory-note-fixture.js';
import { recallSearch } from '../../tools/recall-tools.js';
import { MemoryLocationRefused, resolveWikiRoot } from '../../tools/wiki-root.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

const NOTE = 'Deploy runs every week on friday at noon.';
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'omc',
  GIT_AUTHOR_EMAIL: 'omc@example.invalid',
  GIT_COMMITTER_NAME: 'omc',
  GIT_COMMITTER_EMAIL: 'omc@example.invalid',
};
const ENV_KEYS = ['OMC_MEMORY', 'HOME', 'USERPROFILE'] as const;

/** Thrown in place of process.exit, so the command stops where the real process would exit. */
class ExitCalled extends Error {
  code: number;

  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: 'pipe' });
}

/** Runs one `omc memory` line through the real program and returns its exit code; 0 when the command does not exit. */
async function runMemory(args: string[]): Promise<number> {
  const { buildProgram } = await import('../index.js');
  try {
    await buildProgram().parseAsync(['node', 'omc', 'memory', ...args]);
    return 0;
  } catch (error) {
    if (error instanceof ExitCalled) return error.code;
    throw error;
  }
}

describe('omc memory and recall_search under OMC_MEMORY=1', () => {
  const saved: Record<string, string | undefined> = {};
  let savedSkipParse: string | undefined;
  let originalCwd: string;
  let base: string;
  let primary: string;
  let linked: string;
  let home: string;

  beforeAll(() => {
    savedSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
  });

  afterAll(() => {
    if (savedSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
    else process.env.OMC_CLI_SKIP_PARSE = savedSkipParse;
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.OMC_MEMORY = '1';
    originalCwd = process.cwd();
    base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-memory-root-')));
    primary = join(base, 'repo');
    linked = join(base, 'feature');
    home = join(base, 'home');
    mkdirSync(primary);
    mkdirSync(home);
    git(primary, ['init', '-q']);
    git(primary, ['commit', '--allow-empty', '-q', '-m', 'init']);
    git(primary, ['worktree', 'add', '-q', '-b', 'feature', linked]);
    process.chdir(linked);
    clearWorktreeCache();
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitCalled(typeof code === 'number' ? code : 0);
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(base, { recursive: true, force: true });
  });

  it('finds a note written in a linked worktree through recall_search and memory search', async () => {
    await addProjectNote(linked, 'deploy', NOTE);

    const recalled = await recallSearch({ query: 'deploy friday', scopes: ['project-memory'], workingDirectory: linked });
    expect(recalled.refusals).toEqual({});
    expect(recalled.hits.length).toBeGreaterThan(0);
    expect(recalled.hits.every((hit) => hit.scope === 'project-memory')).toBe(true);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runMemory(['search', 'friday', '--json'])).toBe(0);
    const reply = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { hits: Array<{ kind: string }> };
    expect(reply.hits.map((hit) => hit.kind)).toContain('note');
  }, 20_000);

  it('refuses the memory commands in a home directory with the reason and exit code 1', async () => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.chdir(home);
    clearWorktreeCache();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const commands = [
      ['status'],
      ['index'],
      ['reset'],
      ['search', 'deploy'],
      ['forget', '--session', 'session-1'],
      ['diagnose'],
      ['history', 'deploy'],
      ['recall-log'],
      ['palace'],
      ['consolidate'],
      ['utility'],
      ['report'],
      ['rebuild'],
      ['view'],
      ['clear'],
      ['gaps'],
      ['skills', 'list'],
    ];
    for (const args of commands) {
      error.mockClear();
      log.mockClear();
      expect(await runMemory(args), args.join(' ')).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Memory location refused: /));
      expect(log.mock.calls.flat().join('\n')).not.toContain('No memory matches');
    }

    const refused = await recallSearch({ query: 'deploy', scopes: ['project-memory'], workingDirectory: home });
    expect(refused.refusals['project-memory']).toContain('home directory');
    expect(refused.hits).toEqual([]);
  }, 20_000);

  it('finds a note written in a linked worktree with the default scopes, and refuses no memory scope', async () => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    await addProjectNote(linked, 'deploy', NOTE);

    // Under OMC_MEMORY=1 the wiki scope answers for the note, so it is one hit of the wiki scope: its project-memory copy is left out.
    // Each call reads the memory index for all three memory scopes from the same root, so a second call finds the same single hit.
    for (let call = 0; call < 2; call++) {
      const recalled = await recallSearch({ query: 'deploy friday', workingDirectory: linked });
      expect(recalled.refusals).toEqual({});
      expect(recalled.hits.filter((hit) => hit.text.includes('friday')).map((hit) => hit.scope)).toEqual(['wiki']);
    }
  }, 20_000);

  it('gives the wiki refusal of a home directory its reason', async () => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.chdir(home);
    clearWorktreeCache();

    const resolved = resolveWikiRoot(home);
    if (resolved.ok) throw new Error('expected the home directory to be refused');
    expect(resolved.error).toBeInstanceOf(MemoryLocationRefused);
    expect(resolved.error).toHaveProperty('reason', expect.stringContaining('home directory'));
  });
});
