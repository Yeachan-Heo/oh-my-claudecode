/**
 * Tests for Wiki Session Hooks
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { addProjectNote } from '../../../tools/__tests__/memory-note-fixture.js';
import { ensureWikiDir, getWikiDir } from '../storage.js';
import { onSessionStart } from '../session-hooks.js';
import { readPage, writePage } from '../storage.js';
import type { WikiPage } from '../types.js';
import { resolveSessionMemoryRoot } from '../../project-memory/root.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../../lib/worktree-paths.js';

describe('Wiki session start notice for note conflicts', () => {
  const DEPLOY_SCHEDULE = 'Deploy runs every week on thursday at noon in production.';
  const DEPLOY_PLAN = 'Deploy runs every week on friday at noon in production.';
  let root: string;
  let originalCwd: string;
  let originalGuard: string | undefined;

  beforeEach(async () => {
    originalCwd = process.cwd();
    originalGuard = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-session-notes-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    if (originalGuard === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = originalGuard;
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('reports a conflict between two notes when the wiki directory does not exist', async () => {
    // The note handler refuses to write without a project memory file, so the test writes one first.
    const memoryPath = getWorktreeProjectMemoryPath(root);
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    fs.writeFileSync(memoryPath, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root }));
    await addProjectNote(root, 'deploy', DEPLOY_SCHEDULE);
    await new Promise(resolve => setTimeout(resolve, 5));
    await addProjectNote(root, 'deploy', DEPLOY_PLAN);
    expect(fs.existsSync(getWikiDir(root))).toBe(false);

    expect(onSessionStart({ cwd: root }).additionalContext).toBe('[Memory: 1 conflict waiting for review]');
  });

  it('reports a conflict between two notes in the repository root when the session starts from a subdirectory', async () => {
    const memoryPath = getWorktreeProjectMemoryPath(root);
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    fs.writeFileSync(memoryPath, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root }));
    await addProjectNote(root, 'deploy', DEPLOY_SCHEDULE);
    await new Promise(resolve => setTimeout(resolve, 5));
    await addProjectNote(root, 'deploy', DEPLOY_PLAN);
    const sub = path.join(root, 'src');
    fs.mkdirSync(sub);

    expect(onSessionStart({ cwd: sub }).additionalContext).toBe('[Memory: 1 conflict waiting for review]');
  });
});

describe('feedProjectMemory (environment.md)', () => {
  let tempDir: string;
  let configDir: string;
  let originalClaudeConfigDir: string | undefined;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-pm-'));
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    configDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-pm-config-'));
    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    if (originalClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    }
    await fsp.rm(tempDir, { recursive: true, force: true });
    await fsp.rm(configDir, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
  });

  function writeProjectMemory(memory: Record<string, unknown>): void {
    const memoryPath = getWorktreeProjectMemoryPath(tempDir);
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    fs.writeFileSync(memoryPath, JSON.stringify(memory));
  }

  it('creates environment.md from project-memory.json on session start', () => {
    ensureWikiDir(tempDir);
    writeProjectMemory({
      lastScanned: '2026-01-01T00:00:00.000Z',
      techStack: {
        languages: [{ name: 'Java' }, { name: 'Kotlin' }],
        frameworks: [{ name: 'Spring' }, { name: 'Quarkus' }],
        packageManager: 'gradle',
      },
    });

    onSessionStart({ cwd: tempDir });

    const env = readPage(tempDir, 'environment.md');
    expect(env).not.toBeNull();
    expect(env!.content).toContain('**Languages:** Java, Kotlin');
    expect(env!.content).toContain('**Frameworks:** Spring, Quarkus');
    expect(env!.content).not.toContain('[object Object]');
  });

  it('renders plain-string languages too', () => {
    ensureWikiDir(tempDir);
    writeProjectMemory({
      lastScanned: '2026-01-01T00:00:00.000Z',
      techStack: { languages: ['TypeScript', 'Go'] },
    });

    onSessionStart({ cwd: tempDir });

    const env = readPage(tempDir, 'environment.md');
    expect(env!.content).toContain('**Languages:** TypeScript, Go');
  });

  it('renders plain-string frameworks too', () => {
    ensureWikiDir(tempDir);
    writeProjectMemory({
      lastScanned: '2026-01-01T00:00:00.000Z',
      techStack: { frameworks: ['React', 'Express'] },
    });

    onSessionStart({ cwd: tempDir });

    const env = readPage(tempDir, 'environment.md');
    expect(env!.content).toContain('**Frameworks:** React, Express');
  });

  it('creates environment.md from the repository root project-memory when the session starts from a subdirectory', () => {
    const root = fs.realpathSync(tempDir);
    execFileSync('git', ['init', '-q'], { cwd: root });
    clearWorktreeCache();
    ensureWikiDir(root);
    writeProjectMemory({
      lastScanned: '2026-01-01T00:00:00.000Z',
      projectRoot: root,
      techStack: { languages: ['TypeScript'] },
    });
    const sub = path.join(root, 'src');
    fs.mkdirSync(sub);

    onSessionStart({ cwd: sub });

    const env = readPage(root, 'environment.md');
    expect(env).not.toBeNull();
    expect(env!.content).toContain('**Languages:** TypeScript');
  });

  it('updates environment.md when project-memory is newer', () => {
    ensureWikiDir(tempDir);
    writeProjectMemory({
      lastScanned: '2026-01-01T00:00:00.000Z',
      techStack: { languages: [{ name: 'Java' }] },
    });
    onSessionStart({ cwd: tempDir });
    const first = readPage(tempDir, 'environment.md');
    expect(first!.content).toContain('Java');

    writeProjectMemory({
      lastScanned: '2030-01-01T00:00:00.000Z',
      techStack: { languages: [{ name: 'Rust' }] },
    });
    onSessionStart({ cwd: tempDir });
    const second = readPage(tempDir, 'environment.md');
    expect(second!.content).toContain('Rust');
    expect(second!.frontmatter.created).toBe(first!.frontmatter.created);
  });
});

describe('Wiki session start notice for pages in the shared home', () => {
  let home: string;
  let project: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalMemory: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalMemory = process.env.OMC_MEMORY;
    home = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-legacy-home-')));
    project = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-legacy-project-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_MEMORY = '1';
    clearWorktreeCache();
    fs.mkdirSync(path.join(home, '.omc', 'wiki'), { recursive: true });
    fs.writeFileSync(path.join(home, '.omc', 'wiki', 'deploy.md'), '---\ntitle: Deploy\n---\n\nDeploy notes.\n');
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = originalMemory;
    clearWorktreeCache();
    await fsp.rm(home, { recursive: true, force: true });
    await fsp.rm(project, { recursive: true, force: true });
  });

  it('shows the pages of the shared home once for a project, and nothing after that', () => {
    const first = onSessionStart({ cwd: project }).additionalContext;
    expect(first).toContain(path.join(home, '.omc', 'wiki'));
    expect(onSessionStart({ cwd: project }).additionalContext).toBeUndefined();
  });
});

describe('Wiki session start index under OMC_MEMORY', () => {
  let base: string;
  let home: string;
  let project: string;
  let savedEnv: Record<string, string | undefined>;

  function wikiPage(filename: string, title: string): WikiPage {
    return {
      filename,
      content: `${title} body.`,
      frontmatter: {
        title,
        tags: [],
        created: '2000-01-01T00:00:00.000Z',
        updated: '2000-01-01T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'decision',
        confidence: 'high',
        schemaVersion: 1,
      },
    };
  }

  beforeEach(async () => {
    savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_MEMORY: process.env.OMC_MEMORY };
    // Memory locations are read under the home directory, so the test home and project sit under the real one.
    base = fs.realpathSync(await fsp.mkdtemp(path.join(os.homedir(), 'wiki-index-memory-')));
    home = path.join(base, 'home');
    project = path.join(base, 'project');
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.OMC_MEMORY;
    clearWorktreeCache();
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    clearWorktreeCache();
    await fsp.rm(base, { recursive: true, force: true });
  });

  it('lists the index titles when the switch is off', () => {
    writePage(project, wikiPage('index-title.md', 'INDEX-TITLE-MARK'));
    expect(onSessionStart({ cwd: project }).additionalContext).toContain('INDEX-TITLE-MARK');
  });

  it('leaves the index titles out, and keeps the page count, when OMC_MEMORY=1', () => {
    process.env.OMC_MEMORY = '1';
    const session = resolveSessionMemoryRoot(project);
    if (!session.ok) throw new Error('no memory root for the project');
    writePage(session.root, wikiPage('index-title.md', 'INDEX-TITLE-MARK'));
    const text = onSessionStart({ cwd: project }).additionalContext ?? '';
    expect(text).toContain('[LLM Wiki: 1 pages');
    expect(text).not.toContain('INDEX-TITLE-MARK');
  });
});
