/**
 * Tests for Wiki Session Hooks
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { projectMemoryAddNoteTool } from '../../../tools/memory-tools.js';
import { ensureWikiDir, getWikiDir, readIndex } from '../storage.js';
import { commitWikiSessionEndCaptureIntent, onSessionEnd, onSessionStart } from '../session-hooks.js';
import { readPage } from '../storage.js';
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
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_SCHEDULE, workingDirectory: root });
    await new Promise(resolve => setTimeout(resolve, 5));
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_PLAN, workingDirectory: root });
    expect(fs.existsSync(getWikiDir(root))).toBe(false);

    expect(onSessionStart({ cwd: root }).additionalContext).toBe('[Memory: 1 conflict waiting for review]');
  });

  it('reports a conflict between two notes in the repository root when the session starts from a subdirectory', async () => {
    const memoryPath = getWorktreeProjectMemoryPath(root);
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    fs.writeFileSync(memoryPath, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root }));
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_SCHEDULE, workingDirectory: root });
    await new Promise(resolve => setTimeout(resolve, 5));
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_PLAN, workingDirectory: root });
    const sub = path.join(root, 'src');
    fs.mkdirSync(sub);

    expect(onSessionStart({ cwd: sub }).additionalContext).toBe('[Memory: 1 conflict waiting for review]');
  });
});

describe('Wiki Session Hooks', () => {
  let tempDir: string;
  let configDir: string;
  let originalClaudeConfigDir: string | undefined;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-session-hooks-'));
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    configDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-session-config-'));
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

  it('respects autoCapture=false from the active CLAUDE_CONFIG_DIR', () => {
    fs.writeFileSync(
      path.join(configDir, '.omc-config.json'),
      JSON.stringify({ wiki: { autoCapture: false } }),
    );

    const wikiDir = ensureWikiDir(tempDir);

    expect(onSessionEnd({ cwd: tempDir, session_id: 'session-12345678' })).toEqual({ continue: true });

    const wikiEntries = fs.readdirSync(wikiDir);
    expect(wikiEntries.filter(entry => entry.startsWith('session-log-'))).toHaveLength(0);
    expect(fs.existsSync(path.join(wikiDir, 'log.md'))).toBe(false);
  });

  it('appends a second same-day capture to the session log page instead of overwriting it', () => {
    const filename = 'session-log-2026-12-20-00000001.md';
    const intent = { kind: 'wiki-session-end-capture' as const, root: tempDir, sessionId: 'session-12345678', filename };

    expect(commitWikiSessionEndCaptureIntent({ ...intent, capturedAt: '2026-12-20T10:00:00.000Z' })).toBe(true);
    expect(commitWikiSessionEndCaptureIntent({ ...intent, capturedAt: '2026-12-20T12:00:00.000Z' })).toBe(true);

    const page = readPage(tempDir, filename);
    expect(page?.content.match(/omc-wiki-capture:/g)).toHaveLength(2);
    expect(page?.frontmatter.created).toBe('2026-12-20T10:00:00.000Z');
  });

  it('refreshes a stale index.md when a session-end capture adds a page', () => {
    const filename = 'session-log-2026-12-20-00000002.md';
    ensureWikiDir(tempDir);
    fs.writeFileSync(path.join(getWikiDir(tempDir), 'index.md'), '# Wiki Index\n\nstale\n');

    expect(commitWikiSessionEndCaptureIntent({
      kind: 'wiki-session-end-capture',
      root: tempDir,
      sessionId: 'session-87654321',
      filename,
      capturedAt: '2026-12-20T10:00:00.000Z',
    })).toBe(true);

    expect(readIndex(tempDir)).toContain(filename);
  });

  it('refreshes a stale index.md when a replay finds the page written but the log missing', () => {
    const intent = {
      kind: 'wiki-session-end-capture' as const,
      root: tempDir,
      sessionId: 'session-11223344',
      filename: 'session-log-2026-12-20-00000003.md',
      capturedAt: '2026-12-20T10:00:00.000Z',
    };
    expect(commitWikiSessionEndCaptureIntent(intent)).toBe(true);

    // SessionEnd cut short after the page write: the page carries the capture key,
    // index.md is stale and log.md has no entry for this capture yet.
    fs.writeFileSync(path.join(getWikiDir(tempDir), 'index.md'), '# Wiki Index\n\nstale\n');
    fs.rmSync(path.join(getWikiDir(tempDir), 'log.md'));

    expect(commitWikiSessionEndCaptureIntent(intent)).toBe(true);
    expect(readIndex(tempDir)).toContain(intent.filename);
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
