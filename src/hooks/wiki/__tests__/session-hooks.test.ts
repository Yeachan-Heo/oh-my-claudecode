/**
 * Tests for Wiki Session Hooks
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import * as fsSync from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { ensureWikiDir, updateIndexUnsafe, withWikiLock } from '../storage.js';
import { onSessionEnd, onSessionStart } from '../session-hooks.js';
import { getWikiDir, readPage } from '../storage.js';

vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(),
}));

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
    vi.restoreAllMocks();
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
    const omcRoot = path.dirname(getWikiDir(tempDir));
    fs.writeFileSync(path.join(omcRoot, 'project-memory.json'), JSON.stringify(memory));
  }

  it.each(['index', 'environment'])('bounds a contended %s lock by the advisory deadline', (target) => {
    const wiki = ensureWikiDir(tempDir);
    if (target === 'index') {
      fs.writeFileSync(path.join(wiki, 'example.md'), '# Example');
    } else {
      writeProjectMemory({ lastScanned: new Date().toISOString(), techStack: { languages: ['Go'] } });
    }
    const lock = path.join(wiki, '.wiki-lock.lock');
    fs.writeFileSync(lock, String(process.pid));
    const start = Date.now();
    onSessionStart({ cwd: tempDir }, start + 100);
    expect(Date.now() - start).toBeLessThan(1500);
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.existsSync(path.join(wiki, `${target}.md`))).toBe(false);
  });

  it.each(['first', 'last'])('abandons index rebuild when the deadline expires reading the %s page under lock', (position) => {
    const wiki = ensureWikiDir(tempDir);
    for (const filename of ['a.md', 'b.md']) {
      fs.writeFileSync(path.join(wiki, filename), `---\ntitle: ${filename}\ncategory: reference\n---\nPage content\n`);
    }
    writeProjectMemory({ lastScanned: '2030-01-01T00:00:00.000Z', techStack: { languages: ['Go'] } });
    const deadline = Date.now() + 1000;
    let now = deadline - 1;
    const reads: string[] = [];
    const originalRead = fs.readFileSync;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(fsSync, 'readFileSync').mockImplementation((...args) => {
      const result = originalRead(...args);
      const filename = String(args[0]);
      if ([path.join(wiki, 'a.md'), path.join(wiki, 'b.md')].includes(filename)) {
        expect(fs.existsSync(path.join(wiki, '.wiki-lock.lock'))).toBe(true);
        reads.push(path.basename(filename));
        if (filename === path.join(wiki, position === 'first' ? 'a.md' : 'b.md')) now = deadline + 1;
      }
      return result;
    });

    expect(onSessionStart({ cwd: tempDir }, deadline)).toEqual({});
    expect(reads).toEqual(position === 'first' ? ['a.md'] : ['a.md', 'b.md']);
    expect(fs.existsSync(path.join(wiki, 'index.md'))).toBe(false);
    expect(fs.existsSync(path.join(wiki, 'environment.md'))).toBe(false);
    expect(fs.existsSync(path.join(wiki, '.wiki-lock.lock'))).toBe(false);
  });

  it('preserves an existing index when the deadline expires before publication', () => {
    const wiki = ensureWikiDir(tempDir);
    const indexPath = path.join(wiki, 'index.md');
    fs.writeFileSync(indexPath, 'Existing complete index');
    const deadline = Date.now() + 1000;
    let now = deadline;
    const originalRead = fs.readFileSync;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    withWikiLock(tempDir, () => {
      // ensureWikiDir reads .gitignore immediately before index publication.
      vi.spyOn(fsSync, 'readFileSync').mockImplementation((...args) => {
        const result = originalRead(...args);
        if (String(args[0]) === path.join(path.dirname(wiki), '.gitignore')) now = deadline + 1;
        return result;
      });
      updateIndexUnsafe(tempDir, deadline);
    }, { deadlineAt: deadline });

    expect(now).toBeGreaterThan(deadline);
    expect(fs.readFileSync(indexPath, 'utf-8')).toBe('Existing complete index');
    expect(fs.existsSync(path.join(wiki, '.wiki-lock.lock'))).toBe(false);
  });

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
