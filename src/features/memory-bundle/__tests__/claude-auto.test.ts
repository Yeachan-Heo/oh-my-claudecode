/**
 * Sub-step c: import of the host auto memory, the watch roots, and the session-start launch of the watch import.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { readAllPages, withWikiLock, writePageUnsafe } from '../../../hooks/wiki/storage.js';
import { startWatchRootsInBackground } from '../../../../scripts/lib/memory-session-launch.mjs';
import { sessionStartLaunchArgs } from './session-start-launch.js';
import { importClaudeAutoMemory, watchRootsFromEnv } from '../claude-auto.js';
import { storeImported } from '../imported.js';
import { tempDir, writeText } from './test-helpers.js';

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('omc memory import --from claude-auto and watch roots', () => {
  let claudeDir: string;
  let project: string;
  let memoryDir: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    claudeDir = realpathSync.native(tempDir('omc-claude-config-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    // Claude Code names a project by its real working directory: a temporary directory is spelled by its real path, which
    // differs from the given one where macOS links /var to /private/var or Windows spells it with an 8.3 short name.
    project = realpathSync.native(tempDir('omc-auto-project-'));
    memoryDir = join(claudeDir, 'projects', encodeProjectPath(project), 'memory');
    writeText(join(memoryDir, 'MEMORY.md'), '- [role](user_role.md)\n');
    writeText(join(memoryDir, 'user_role.md'), '---\nname: user role\n---\nThe user writes Polish and reads English.\n');
    writeText(join(memoryDir, 'empty.md'), '---\nname: empty\n---\n');
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps the lifecycle state of a page when a new version of its source is stored', () => {
    const item = { key: 'v1', title: 'deploy rule', tags: ['imported'], content: 'Deploy on Fridays', source: 'import:other:deploy' };
    storeImported(project, 'other', [item]);
    const [page] = readAllPages(project);
    const state = { lifecycle: 'withdrawn' as const, lifecycle_at: '2026-12-24T00:00:00.000Z', lifecycle_reason: 'wrong' };
    withWikiLock(project, () => writePageUnsafe(project, { ...page, frontmatter: { ...page.frontmatter, ...state } }));

    expect(storeImported(project, 'other', [{ ...item, key: 'v2', content: 'Deploy on Mondays' }]).written).toBe(1);

    const [after] = readAllPages(project);
    expect(after.content).toContain('Deploy on Mondays');
    expect(after.frontmatter).toMatchObject(state);
  });

  it('dry-run reports the files it would store and the ones it skips, and ignores MEMORY.md', async () => {
    expect(await memoryImportFromCommand('claude-auto', { project, dryRun: true })).toBe(0);
    expect(logged.join('\n')).toContain('2 files seen, 1 would be stored, 1 skipped (empty), MEMORY.md ignored');
    expect((await readAllPages(project))).toHaveLength(0);
  });

  it('stores one reference page tagged imported and claude-auto, and stores nothing on a second run', async () => {
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    const pages = (await readAllPages(project)).filter((page) => page.frontmatter.tags.includes('claude-auto'));
    expect(pages).toHaveLength(1);
    expect(pages[0].frontmatter.tags).toEqual(expect.arrayContaining(['imported', 'claude-auto']));
    expect(pages[0].frontmatter.category).toBe('reference');
    expect(pages[0].content).toContain('The user writes Polish');

    logged.length = 0;
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    expect(logged.join('\n')).toContain('0 new');
    expect((await readAllPages(project)).length).toBe(1);
  });

  it('refuses a --source that is a symbolic link leading out of the projects directory', async () => {
    const outside = tempDir('omc-claude-outside-');
    writeText(join(outside, 'secret.md'), '---\nname: x\n---\nbody\n');
    const link = join(claudeDir, 'projects', 'linked');
    mkdirSync(join(claudeDir, 'projects'), { recursive: true });
    symlinkSync(outside, link);
    expect(await memoryImportFromCommand('claude-auto', { project, source: link })).toBe(1);
    expect(errored.join('\n')).toContain('outside');
    expect((await readAllPages(project))).toHaveLength(0);
  });

  it.each(['--source', '--all'])('refuses a link into the current directory with %s when autoMemoryDirectory is unset', async (mode) => {
    const link = join(claudeDir, 'projects', 'launched', 'memory');
    mkdirSync(join(claudeDir, 'projects', 'launched'), { recursive: true });
    symlinkSync(join(process.cwd(), 'src'), link);
    const options = mode === '--all' ? { project, all: true } : { project, source: link };
    expect(await memoryImportFromCommand('claude-auto', options)).toBe(mode === '--all' ? 0 : 1);
    expect(errored.join('\n')).toContain('outside');
  });

  it('imports the Markdown files of the watch roots without changing them, skipping hidden, linked and oversized files', async () => {
    const root = tempDir('omc-watch-root-');
    writeText(join(root, 'a.md'), '---\nname: a\n---\nAlpha from the watched folder.\n');
    writeText(join(root, 'b.md'), 'Beta, no frontmatter.\n');
    writeText(join(root, '.ukryty.md'), 'hidden\n');
    writeText(join(root, 'big.md'), 'x'.repeat(70 * 1024));
    symlinkSync(join(root, 'a.md'), join(root, 'link.md'));
    const before = new Map(['a.md', 'b.md', '.ukryty.md'].map((name) => [name, { hash: sha(join(root, name)), mtime: statSync(join(root, name)).mtimeMs }]));

    vi.stubEnv('OMC_MEMORY_WATCH_ROOTS', root);
    expect(await memoryImportFromCommand('watch', { project, env: process.env })).toBe(0);
    const watched = (await readAllPages(project)).filter((page) => page.frontmatter.tags.includes('watch'));
    expect(watched).toHaveLength(2);

    for (const [name, state] of before) {
      expect(sha(join(root, name))).toBe(state.hash);
      expect(statSync(join(root, name)).mtimeMs).toBe(state.mtime);
    }
    expect(await memoryImportFromCommand('watch', { project, env: process.env })).toBe(0);
    expect((await readAllPages(project)).filter((page) => page.frontmatter.tags.includes('watch'))).toHaveLength(2);
  });

  it('starts the watch import at session start only with OMC_MEMORY_WATCH_IMPORT=1 and OMC_MEMORY_WATCH_ROOTS set', () => {
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    expect(startWatchRootsInBackground({ directory: project, env: { OMC_MEMORY_WATCH_ROOTS: '/x' }, spawn })).toBe(false);
    expect(startWatchRootsInBackground({ directory: project, env: { OMC_MEMORY_WATCH_IMPORT: '1' }, spawn })).toBe(false);
    expect(startWatchRootsInBackground({ directory: project, env: { OMC_MEMORY_WATCH_IMPORT: '1', OMC_MEMORY_WATCH_ROOTS: '/x' }, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
    const [, argv, options] = spawned[0] as [string, string[], { env: Record<string, string> }];
    expect(argv.slice(1)).toEqual(['memory', 'import', '--from', 'watch', '--project', project]);
    expect(options.env.OMC_HOOK_BACKGROUND_CHILD).toBe('1');
  });

  it('starts the watch import from session start with OMC_MEMORY_WATCH_IMPORT=1 and the roots set', async () => {
    const argv = await sessionStartLaunchArgs(
      { cwd: project, session_id: 'watch-hook' },
      { OMC_MEMORY_WATCH_IMPORT: '1', OMC_MEMORY_WATCH_ROOTS: tempDir('omc-watch-session-') },
    );
    expect(argv).toEqual(['memory', 'import', '--from', 'watch', '--project', project]);
  });

  it('reads two watch roots separated by a comma', async () => {
    const first = tempDir('omc-watch-first-');
    const second = tempDir('omc-watch-second-');
    writeText(join(first, 'one.md'), 'First folder note.\n');
    writeText(join(second, 'two.md'), 'Second folder note.\n');
    const roots = `${first},${second}`;
    expect(watchRootsFromEnv({ OMC_MEMORY_WATCH_ROOTS: roots })).toEqual([first, second]);
    vi.stubEnv('OMC_MEMORY_WATCH_ROOTS', roots);
    expect(await memoryImportFromCommand('watch', { project, env: process.env })).toBe(0);
    expect(logged.join('\n')).toContain('2 files seen, 2 new');
  });

  it('removes private blocks from an import when OMC_PRIVATE_TAGS=1', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    writeText(join(memoryDir, 'secret.md'), '---\nname: secret note\n---\nVisible text <private>token-xyz</private> end.\n');
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    const page = (await readAllPages(project)).find((candidate) => candidate.frontmatter.title === 'secret note');
    expect(page?.content).toContain('Visible text');
    expect(page?.content).not.toContain('token-xyz');
  });

  it('keeps a page of another source with the same title and stores the import under a number', async () => {
    storeImported(project, 'other', [{ key: 'other-1', title: 'user role', tags: ['imported'], content: 'Kept page text', source: 'import:other:1' }]);
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    const pages = await readAllPages(project);
    expect(pages.find((page) => page.frontmatter.title === 'user role')?.content).toContain('Kept page text');
    expect(pages.find((page) => page.frontmatter.title === 'user role (2)')?.content).toContain('The user writes Polish');
  });

  it('stores a file again when it goes back to an earlier version', async () => {
    const file = join(memoryDir, 'user_role.md');
    writeText(file, '---\nname: user role\n---\nversion A\n');
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    writeText(file, '---\nname: user role\n---\nversion B\n');
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    writeText(file, '---\nname: user role\n---\nversion A\n');
    expect(await memoryImportFromCommand('claude-auto', { project })).toBe(0);
    const page = (await readAllPages(project)).find((candidate) => candidate.frontmatter.title === 'user role');
    expect(page?.content).toContain('version A');
  });

  it('reads the auto memory of the main checkout when the project is a git worktree', () => {
    const main = realpathSync.native(tempDir('omc-claude-main-'));
    const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd, stdio: 'ignore', windowsHide: true });
    git(main, ['commit', '--quiet', '--allow-empty', '-m', 'init']);
    const worktree = join(realpathSync.native(tempDir('omc-claude-worktrees-')), 'feature');
    git(main, ['worktree', 'add', '--quiet', '-b', 'feature', worktree]);
    writeText(join(claudeDir, 'projects', encodeProjectPath(main), 'memory', 'deploy.md'), '---\nname: deploy\n---\nDeploy on Fridays.\n');
    expect(importClaudeAutoMemory({ projectRoot: worktree, dryRun: true })).toMatchObject({ seen: 1, wouldWrite: 1 });
  });

  it('refuses a linked source under --all and still imports the other projects', async () => {
    const outside = tempDir('omc-claude-outside-all-');
    writeText(join(outside, 'x.md'), '---\nname: outside\n---\noutside body\n');
    mkdirSync(join(claudeDir, 'projects', 'evil'), { recursive: true });
    symlinkSync(outside, join(claudeDir, 'projects', 'evil', 'memory'));
    expect(await memoryImportFromCommand('claude-auto', { project, all: true })).toBe(0);
    expect(errored.join('\n')).toContain('refused (outside the projects directory)');
    const contents = (await readAllPages(project)).map((page) => page.content).join('\n');
    expect(contents).toContain('The user writes Polish');
    expect(contents).not.toContain('outside body');
  });
});
