import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { generateSessionFrictionReport } from '../features/session-friction-report/index.js';
import { encodeProjectPath, searchSessionHistory } from '../features/session-history-search/index.js';
import { getOmcRoot } from '../lib/worktree-paths.js';

vi.mock('../utils/encode-project-path.js', { spy: true });

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs')>();
  return {
    ...fs,
    createReadStream: vi.fn(fs.createReadStream),
    existsSync: vi.fn(fs.existsSync),
    readdirSync: vi.fn(fs.readdirSync),
    statSync: vi.fn(fs.statSync),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const cwd = process.cwd();
const query = 'needle';
const since = '2026-03-01T00:00:00Z';
const older = '2026-02-28T00:00:00Z';
const readers = [
  { name: 'search', run: () => searchSessionHistory({ query, project: cwd, since }) },
  { name: 'report', run: () => generateSessionFrictionReport({ project: cwd, since }) },
];

function writeSession(path: string, sessionId: string, mtime = since, timestamp?: string): string {
  mkdirSync(dirname(path), { recursive: true });
  const line = JSON.stringify({ sessionId, cwd, timestamp, message: { role: 'user', content: query } }) + '\n';
  writeFileSync(path, line);
  const modified = new Date(mtime);
  utimesSync(path, modified, modified);
  return line;
}

async function removeAfterDiscovery(path: string): Promise<void> {
  const fs = await vi.importActual<typeof import('fs')>('fs');
  vi.mocked(readdirSync).mockImplementation((...args) => {
    const entries = fs.readdirSync(...args);
    if (args[0] === dirname(path)) rmSync(path, { force: true });
    return entries;
  });
}

describe('session targets', () => {
  let root: string;
  let config: string;
  let projectDir: string;
  let summary: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-targets-'));
    config = join(root, 'claude');
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    vi.stubEnv('OMC_STATE_DIR', join(root, 'artifacts'));
    projectDir = join(config, 'projects', encodeProjectPath(cwd));
    summary = join(getOmcRoot(cwd), 'sessions', 'summary.json');
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(readers)('$name reads metadata once per target for a named project', async ({ run }) => {
    const first = join(projectDir, 'first.jsonl');
    const second = join(projectDir, 'second.jsonl');
    writeSession(first, 'first');
    writeSession(second, 'second', older);
    const json = writeSession(summary, 'summary');

    const report = await run();
    if ('results' in report) {
      expect(report.searchedFiles).toBe(3);
      expect(report.totalMatches).toBe(2);
    } else {
      expect(report.sessions).toHaveLength(2);
      expect(report.sessions.find((s) => s.sessionId === 'summary')?.transcriptBytes).toBe(Buffer.byteLength(json));
    }
    for (const file of [first, second, summary]) {
      expect(vi.mocked(statSync).mock.calls.filter(([path]) => path === file)).toHaveLength(1);
      const maxChecks = file === summary && 'sessions' in report ? 2 : 1;
      expect(vi.mocked(existsSync).mock.calls.filter(([path]) => path === file).length).toBeLessThanOrEqual(maxChecks);
    }
    expect(vi.mocked(createReadStream).mock.calls.map(([path]) => path)).toEqual([first, second]);
  });

  it('keeps distinct source types when the same path is discovered multiple times', async () => {
    vi.stubEnv('OMC_STATE_DIR', projectDir);
    const path = join(getOmcRoot(cwd), 'sessions', 'shared.jsonl');
    writeSession(path, 'shared');

    const search = await searchSessionHistory({ query, project: cwd });
    expect(search.results.map((result) => result.sourceType)).toEqual(['project-transcript', 'omc-session-summary']);
    const report = await generateSessionFrictionReport({ project: cwd });
    expect(report.sessions).toMatchObject([{
      sessionId: 'shared', sources: ['omc-session-summary', 'project-transcript'], transcriptLines: 2,
    }]);
  });

  it.each(readers)('$name scans newest first and keeps discovery order for equal mtimes', async ({ run }) => {
    const current = join(projectDir, 'current.jsonl');
    const legacy = join(config, 'transcripts', 'legacy.jsonl');
    const replay = join(getOmcRoot(cwd), 'state', 'agent-replay-test.jsonl');
    writeSession(current, 'current');
    writeSession(legacy, 'legacy', '2026-03-02T00:00:00Z');
    writeSession(replay, 'replay');

    const report = await run();
    expect(vi.mocked(createReadStream).mock.calls.map(([path]) => path)).toEqual([legacy, current, replay]);
    if ('sessions' in report) {
      expect(report.sessions.map((s) => s.sessionId)).toEqual(['legacy', 'current', 'replay']);
    }
  });

  it.each(readers)('$name uses mtime for missing timestamps only and includes the since boundary', async ({ run }) => {
    writeSession(join(projectDir, 'bad.jsonl'), 'bad', older, 'invalid');
    writeSession(join(projectDir, 'old.jsonl'), 'old', older);
    writeSession(join(projectDir, 'boundary.jsonl'), 'boundary');
    writeSession(join(projectDir, 'recent.jsonl'), 'recent', older, since);
    writeSession(join(projectDir, 'stale.jsonl'), 'stale', since, older);
    writeSession(summary, 'summary', older);
    writeSession(join(dirname(summary), 'recent.json'), 'recent-json', older, since);
    writeSession(join(dirname(summary), 'stale.json'), 'stale-json', since, older);

    const report = await run();
    const rows = 'results' in report ? report.results : report.sessions;
    expect(rows.map((s) => s.sessionId).sort()).toEqual(['bad', 'boundary', 'recent', 'recent-json']);
  });

  it.each(readers)('$name propagates a vanished transcript stream error', async ({ run }) => {
    const path = join(projectDir, 'gone.jsonl');
    writeSession(path, 'gone');
    await removeAfterDiscovery(path);
    await expect(run()).rejects.toMatchObject({ code: 'ENOENT', syscall: 'open', path });
  });

  it.each(['current', 'all', 'Other.Project'])('report propagates vanished matching transcripts for %s', async (project) => {
    const dir = project === 'Other.Project'
      ? join(config, 'projects', encodeProjectPath(join(root, 'other.project')))
      : projectDir;
    const path = join(dir, 'gone.jsonl');
    writeSession(path, 'gone');
    await removeAfterDiscovery(path);
    await expect(generateSessionFrictionReport({ project })).rejects.toMatchObject({ code: 'ENOENT', syscall: 'open', path });
  });

  it('skips an invalid lone JSON file without stat even when project roots share an encoded directory', async () => {
    vi.mocked(encodeProjectPath).mockReturnValue(encodeProjectPath(cwd));
    mkdirSync(projectDir, { recursive: true });
    const file = join(projectDir, 'invalid.json');
    writeFileSync(file, '{');

    const report = await generateSessionFrictionReport({ workingDirectory: join(cwd, 'src') });
    expect(report.sessions).toEqual([]);
    expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).toContain(file);
    expect(vi.mocked(statSync).mock.calls.map(([path]) => path)).not.toContain(file);
    expect(vi.mocked(readdirSync).mock.calls.filter(([path]) => path === projectDir)).toHaveLength(1);
  });

  it('uses zero mtime and bytes in reports when a summary disappears after reading', async () => {
    const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    vi.mocked(readFile).mockImplementation(async (...args) => {
      const data = await fs.readFile(...args);
      if (args[0] === summary) rmSync(summary);
      return data;
    });

    writeSession(join(projectDir, 'other.jsonl'), 'other');
    const sessionId = 'gone';
    writeSession(summary, sessionId);
    expect((await generateSessionFrictionReport({ sessionId })).totals).toMatchObject({ sessions: 1, transcriptBytes: 0 });
    writeSession(summary, sessionId);
    expect((await generateSessionFrictionReport({ sessionId, since })).sessions).toEqual([]);
    writeSession(summary, sessionId);
    expect((await searchSessionHistory({ query, sessionId, since })).totalMatches).toBe(1);
  });

  it.each(readers)('$name skips a vanished JSON summary', async ({ run }) => {
    writeSession(summary, 'gone');
    await removeAfterDiscovery(summary);
    const report = await run();
    expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).toContain(summary);
    expect('results' in report ? report.results : report.sessions).toEqual([]);
  });
});
