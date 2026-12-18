/**
 * Sub-step c: import of the host auto memory, the watch roots, and the session-start launch of the watch import.
 */
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { readAllPages } from '../../../hooks/wiki/storage.js';
import { startWatchRootsInBackground } from '../../../../scripts/lib/memory-session-launch.mjs';
import { tempDir, writeText } from './test-helpers.js';

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('omc memory import --from claude-auto and watch roots', () => {
  let claudeDir: string;
  let project: string;
  let memoryDir: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    claudeDir = tempDir('omc-claude-config-');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    project = tempDir('omc-auto-project-');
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

  it('starts the watch import at session start only when OMC_MEMORY_WATCH_ROOTS is set', () => {
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    expect(startWatchRootsInBackground({ directory: project, env: {}, spawn })).toBe(false);
    expect(startWatchRootsInBackground({ directory: project, env: { OMC_MEMORY_WATCH_ROOTS: '/x' }, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);
  });
});
