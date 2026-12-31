import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveTranscripts, listTranscripts } from '../../session-archive/store.js';
import { searchSessionHistory } from '../index.js';

const DAY_MS = 86_400_000;
const SESSION = '3f9a0c51-0000-4000-8000-000000000011';
const PROJECT = '-tmp-subagent-project';
const SUBAGENT = 'agent-0a1b2c3d.jsonl';
const NEEDLE = 'subagent-needle';

let root: string;
let projectDir: string;
let subagentFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-archived-subagents-'));
  projectDir = join(root, 'claude', 'projects', PROJECT);
  subagentFile = join(projectDir, SESSION, 'subagents', SUBAGENT);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  vi.stubEnv('OMC_HOME', join(root, 'omc-home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function rows(text: string): Array<Record<string, unknown>> {
  return [
    { type: 'user', sessionId: SESSION, cwd: '/tmp/p', timestamp: '2026-11-01T10:00:00.000Z', message: { role: 'user', content: `first prompt ${text}` } },
    { type: 'assistant', sessionId: SESSION, cwd: '/tmp/p', timestamp: '2026-11-01T10:00:01.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: `answer ${text}` }] } },
  ];
}

function writeLines(file: string, entries: Array<Record<string, unknown>>, ageDays: number): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const when = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(file, when, when);
}

/** A session whose only needle is in its subagent transcript, both written 25 days ago so that --move accepts them. */
function writeSessionWithSubagent(): void {
  writeLines(join(projectDir, `${SESSION}.jsonl`), rows('parent plain'), 25);
  writeLines(subagentFile, rows(NEEDLE), 25);
}

describe('omc session search --include-archived reaches subagent transcripts', () => {
  it('finds a word that only a subagent of an archived session wrote', async () => {
    writeSessionWithSubagent();
    archiveTranscripts(listTranscripts(), { move: true });
    expect(existsSync(subagentFile)).toBe(false);

    const plain = await searchSessionHistory({ query: NEEDLE, project: 'all', workingDirectory: process.cwd() });
    expect(plain.totalMatches).toBe(0);

    const withArchive = await searchSessionHistory({ query: NEEDLE, project: 'all', workingDirectory: process.cwd(), includeArchived: true });
    expect(withArchive.totalMatches).toBeGreaterThan(0);
    expect(withArchive.results[0]).toMatchObject({ sessionId: SESSION, sourceType: 'session-archive' });
    expect(withArchive.results[0].sourcePath).toContain('subagents');
  });

  it('counts a subagent that is both on disk and in the archive once', async () => {
    writeSessionWithSubagent();
    archiveTranscripts(listTranscripts());
    expect(existsSync(subagentFile)).toBe(true);

    const live = await searchSessionHistory({ query: NEEDLE, project: 'all', workingDirectory: process.cwd() });
    const both = await searchSessionHistory({ query: NEEDLE, project: 'all', workingDirectory: process.cwd(), includeArchived: true });
    expect(live.totalMatches).toBeGreaterThan(0);
    expect(both.totalMatches).toBe(live.totalMatches);
  });
});
