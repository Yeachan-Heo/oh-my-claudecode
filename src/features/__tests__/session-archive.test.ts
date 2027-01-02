import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A hook that runs once after the next staged archive file is written: a session written to meanwhile.
const hooks = vi.hoisted(() => ({ afterStage: null as (() => void) | null }));

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      actual.atomicWriteFileSync(...args);
      const after = hooks.afterStage;
      hooks.afterStage = null;
      after?.();
    },
  };
});
import {
  sessionArchiveCommand,
  sessionArchivedCommand,
  sessionOpenCommand,
  sessionPruneCommand,
  sessionRestoreCommand,
} from '../../cli/commands/session-archive.js';
import { runSessionArchiveHook } from '../session-archive/hook.js';
import { archiveSession, archiveTranscripts, listArchives, listTranscripts, prunePlan } from '../session-archive/store.js';
import { searchSessionHistory } from '../session-history-search/index.js';

const DAY_MS = 86_400_000;
const SESSION = '3f9a0c51-0000-4000-8000-000000000001';
const OTHER = '3f9a0c51-0000-4000-8000-000000000002';
const PROJECT = '-tmp-p';

let root: string;
let claudeDir: string;
let projectDir: string;
let omcHome: string;
let archiveDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-archive-'));
  claudeDir = join(root, 'claude');
  omcHome = join(root, 'omc-home');
  archiveDir = join(omcHome, 'state', 'session-archive');
  projectDir = join(claudeDir, 'projects', PROJECT);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  vi.stubEnv('OMC_HOME', omcHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  // Windows can throw ENOTEMPTY on rmdir while handles linger; retry as the other session suites do.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function transcriptRows(sessionId: string, text: string): Array<Record<string, unknown>> {
  return [
    { type: 'user', sessionId, cwd: '/tmp/p', timestamp: '2026-11-01T10:00:00.000Z', message: { role: 'user', content: `first prompt ${text}` } },
    { type: 'assistant', sessionId, cwd: '/tmp/p', timestamp: '2026-11-01T10:00:01.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: `answer ${text}` }] } },
    { type: 'user', sessionId, cwd: '/tmp/p', timestamp: '2026-11-01T10:00:02.000Z', message: { role: 'user', content: 'thanks' } },
  ];
}

// Writes a three-row transcript whose mtime is `ageDays` days in the past.
function writeTranscript(sessionId: string, ageDays: number, text = 'plain'): string {
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(file, transcriptRows(sessionId, text).map((row) => JSON.stringify(row)).join('\n') + '\n');
  const when = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(file, when, when);
  return file;
}

// Writes a transcript from the given rows as they are, so a test controls every flag of every record.
function writeRawTranscript(sessionId: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function writeSettings(cleanupPeriodDays: number): void {
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ cleanupPeriodDays }));
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function logger() {
  return { log: vi.fn(), error: vi.fn() };
}

describe('omc session archive, archived, restore', () => {
  it('titles an archive with the first prompt the user typed, not a host entry', () => {
    writeRawTranscript(SESSION, [
      { type: 'user', isMeta: true, sessionId: SESSION, message: { role: 'user', content: 'Caveat: the messages below were written by the user' } },
      { type: 'user', sessionId: SESSION, message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } },
      { type: 'user', sessionId: SESSION, message: { role: 'user', content: '<local-command-stdout></local-command-stdout>' } },
      { type: 'user', isCompactSummary: true, sessionId: SESSION, message: { role: 'user', content: 'summary of the earlier conversation' } },
      { type: 'user', isSidechain: true, sessionId: SESSION, message: { role: 'user', content: 'prompt of a subagent' } },
      { type: 'user', sessionId: SESSION, message: { role: 'user', content: 'real  prompt\nover two lines' } },
    ]);
    expect(archiveSession(SESSION).title).toBe('real prompt over two lines');
  });

  it('leaves the title empty when the transcript holds only host entries', () => {
    writeRawTranscript(SESSION, [
      { type: 'user', isMeta: true, sessionId: SESSION, message: { role: 'user', content: 'Caveat: the messages below were written by the user' } },
      { type: 'user', sessionId: SESSION, message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    ]);
    expect(archiveSession(SESSION).title).toBeNull();
  });

  it('copies an old transcript to a gzip archive with metadata and keeps the original', () => {
    const original = writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);

    const meta = JSON.parse(readFileSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`), 'utf-8')) as Record<string, unknown>;
    expect(meta).toMatchObject({
      sessionId: SESSION,
      project: PROJECT,
      title: 'first prompt plain',
      bytes: statSync(original).size,
      sha256: sha256(readFileSync(original)),
    });
    expect(Number.isNaN(Date.parse(String(meta.archivedAt)))).toBe(false);
    const archived = gunzipSync(readFileSync(join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`)));
    expect(archived.equals(readFileSync(original))).toBe(true);
    expect(existsSync(original)).toBe(true);
    expect(readFileSync(join(archiveDir, 'archive-meta.jsonl'), 'utf-8')).toContain(SESSION);
  });

  it('leaves a young transcript alone with --older-than and archives only the closed ones with --all-closed', () => {
    writeTranscript(SESSION, 25);
    writeTranscript(OTHER, 3);
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);
    expect(existsSync(join(archiveDir, PROJECT, `${OTHER}.meta.json`))).toBe(false);

    const idle = writeTranscript(OTHER, 0);
    expect(existsSync(idle)).toBe(true);
    // A closed transcript that was never archived: --all-closed must archive it, and must not archive the idle one.
    writeTranscript('closed-session', 30);
    expect(sessionArchiveCommand([], { allClosed: true }, logger())).toBe(0);
    expect(existsSync(join(archiveDir, PROJECT, 'closed-session.meta.json'))).toBe(true);
    expect(existsSync(join(archiveDir, PROJECT, `${OTHER}.meta.json`))).toBe(false);
  });

  it('moves the original away with --move', () => {
    const original = writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    expect(existsSync(original)).toBe(false);
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`))).toBe(true);
  });

  it('removes with --move only the files that were archived and keeps the rest of the session directory', () => {
    const original = writeTranscript(SESSION, 25);
    const toolResult = join(projectDir, SESSION, 'tool-results', 'out.txt');
    mkdirSync(join(projectDir, SESSION, 'tool-results'), { recursive: true });
    writeFileSync(toolResult, 'not an archived file');
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    expect(existsSync(original)).toBe(false);
    expect(readFileSync(toolResult, 'utf-8')).toBe('not an archived file');
  });

  it('refuses --move for a transcript changed within the last 10 minutes and keeps it', () => {
    const original = writeTranscript(SESSION, 0);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(2);
    expect(existsSync(original)).toBe(true);
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`))).toBe(false);
  });

  it('brings subagent transcripts back with restore after --move', () => {
    writeTranscript(SESSION, 25);
    const subDir = join(projectDir, SESSION, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = join(subDir, 'agent-a1.jsonl');
    writeFileSync(sub, 'sub\n');
    const old = new Date(Date.now() - 25 * DAY_MS);
    utimesSync(sub, old, old);
    const subBefore = readFileSync(sub);

    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    expect(existsSync(sub)).toBe(false);

    expect(sessionRestoreCommand(SESSION, {}, logger())).toBe(0);
    expect(readFileSync(sub).equals(subBefore)).toBe(true);
  });

  it('refuses --move when an archived subagent transcript was shortened, and keeps the longer archive and the file', () => {
    writeTranscript(SESSION, 25);
    const subDir = join(projectDir, SESSION, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = join(subDir, 'agent-a1.jsonl');
    const old = new Date(Date.now() - 25 * DAY_MS);
    writeFileSync(sub, 'sub line one\nsub line two\n');
    utimesSync(sub, old, old);
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);

    writeFileSync(sub, 'sub line one\n');
    utimesSync(sub, old, old);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).not.toBe(0);

    expect(readFileSync(sub, 'utf-8')).toBe('sub line one\n');
    const archived = readdirSync(join(archiveDir, PROJECT, SESSION, 'subagents'));
    expect(archived).toHaveLength(1);
    const [archivedName = ''] = archived;
    expect(gunzipSync(readFileSync(join(archiveDir, PROJECT, SESSION, 'subagents', archivedName))).toString('utf-8')).toBe('sub line one\nsub line two\n');
  });

  it('refuses --move while a subagent transcript changed within the last 10 minutes', () => {
    const original = writeTranscript(SESSION, 25);
    mkdirSync(join(projectDir, SESSION, 'subagents'), { recursive: true });
    const sub = join(projectDir, SESSION, 'subagents', 'agent-a1.jsonl');
    writeFileSync(sub, 'sub\n');

    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(2);
    expect(existsSync(original)).toBe(true);
    expect(existsSync(sub)).toBe(true);
  });

  it('keeps the longer archive when the same session comes back shorter, and archives a longer copy that extends it', () => {
    const original = writeTranscript(SESSION, 25, 'first');
    const first = readFileSync(original);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);

    // The session was written again under the same id, shorter than the archived one.
    writeFileSync(original, 'short\n');
    expect(sessionArchiveCommand([SESSION], {}, logger())).not.toBe(0);
    const gz = join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`);
    expect(gunzipSync(readFileSync(gz)).equals(first)).toBe(true);
    const meta = JSON.parse(readFileSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`), 'utf-8')) as { sha256: string };
    expect(meta.sha256).toBe(sha256(first));

    // A transcript that starts with the archived bytes is archived again.
    const longer = Buffer.concat([first, Buffer.from('more\n')]);
    writeFileSync(original, longer);
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);
    expect(gunzipSync(readFileSync(gz)).equals(longer)).toBe(true);
  });

  it('keeps the subagent entries of an earlier archive when their files have gone', () => {
    writeTranscript(SESSION, 25);
    mkdirSync(join(projectDir, SESSION, 'subagents'), { recursive: true });
    const sub = join(projectDir, SESSION, 'subagents', 'agent-a1.jsonl');
    writeFileSync(sub, 'sub\n');
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);

    // The subagent transcript was moved away by the host; the archive of the main transcript is written again.
    rmSync(sub);
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);
    expect(listArchives()[0].subagents.map((item) => item.name)).toEqual(['agent-a1.jsonl']);
    expect(existsSync(join(archiveDir, PROJECT, SESSION, 'subagents', 'agent-a1.jsonl.gz'))).toBe(true);
  });

  it('archives subagent transcripts next to the session', () => {
    writeTranscript(SESSION, 25);
    mkdirSync(join(projectDir, SESSION, 'subagents'), { recursive: true });
    writeFileSync(join(projectDir, SESSION, 'subagents', 'agent-a1.jsonl'), 'sub\n');

    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);
    const sub = readFileSync(join(archiveDir, PROJECT, SESSION, 'subagents', 'agent-a1.jsonl.gz'));
    expect(gunzipSync(sub).toString('utf-8')).toBe('sub\n');
  });

  it('exits 1 for an unknown id and 2 for a missing or malformed selection', () => {
    const errors = logger();
    expect(sessionArchiveCommand(['missing-id'], {}, errors)).toBe(1);
    expect(errors.error).toHaveBeenCalledWith('session not found: missing-id');
    expect(sessionArchiveCommand([], {}, logger())).toBe(2);
    expect(sessionArchiveCommand([], { olderThan: 'soon' }, logger())).toBe(2);
  });

  it('lists archived sessions with archivedAt as JSON and filters them by query', () => {
    writeTranscript(SESSION, 25, 'plain');
    writeTranscript(OTHER, 25, 'other');
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);

    const all = logger();
    expect(sessionArchivedCommand({ json: true }, all)).toBe(0);
    const rows = JSON.parse(String(all.log.mock.calls[0][0])) as Array<{ sessionId: string; archivedAt: string }>;
    expect(rows.map((row) => row.sessionId).sort()).toEqual([OTHER, SESSION].sort());
    expect(rows.every((row) => !Number.isNaN(Date.parse(row.archivedAt)))).toBe(true);

    const filtered = logger();
    expect(sessionArchivedCommand({ json: true, query: 'other' }, filtered)).toBe(0);
    const matched = JSON.parse(String(filtered.log.mock.calls[0][0])) as Array<{ sessionId: string }>;
    expect(matched.map((row) => row.sessionId)).toEqual([OTHER]);
  });

  it('restores the original bytes with a fresh mtime and refuses to overwrite without --force', () => {
    const original = writeTranscript(SESSION, 25);
    const before = readFileSync(original);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    expect(existsSync(original)).toBe(false);

    expect(sessionRestoreCommand(SESSION, {}, logger())).toBe(0);
    expect(sha256(readFileSync(original))).toBe(sha256(before));
    expect(Math.abs(statSync(original).mtimeMs - Date.now())).toBeLessThan(5000);

    const again = logger();
    expect(sessionRestoreCommand(SESSION, {}, again)).toBe(1);
    expect(String(again.error.mock.calls[0][0])).toContain('exists');
    expect(sessionRestoreCommand(SESSION, { force: true }, logger())).toBe(0);
  });

  it('exits 2 with sha256 mismatch on a changed archive byte and writes nothing', () => {
    writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    const gz = join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`);
    const bytes = readFileSync(gz);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(gz, bytes);

    const errors = logger();
    expect(sessionRestoreCommand(SESSION, {}, errors)).toBe(2);
    expect(String(errors.error.mock.calls[0][0])).toContain('sha256 mismatch');
    expect(existsSync(join(projectDir, `${SESSION}.jsonl`))).toBe(false);
  });

  it('refuses to archive a session changed while it is archived, and keeps the old archive as it was', () => {
    writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);
    const original = writeTranscript(SESSION, 25);
    // The session grew after it was archived: the new bytes extend the archived ones, so only the write check can refuse them.
    writeFileSync(original, `${readFileSync(original, 'utf-8')}${JSON.stringify(transcriptRows(SESSION, 'plain')[0])}\n`);
    const old = (Date.now() - 2 * DAY_MS) / 1000;
    utimesSync(original, old, old);
    const gz = join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`);
    const before = readFileSync(gz);
    hooks.afterStage = () => writeFileSync(original, `${readFileSync(original, 'utf-8')}\n`);

    expect(() => archiveTranscripts(listTranscripts(), { move: true })).toThrow(/changed while archiving/);
    expect(readFileSync(gz).equals(before)).toBe(true);
    expect(readdirSync(join(archiveDir, PROJECT)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(original)).toBe(true);
  });

  it('prints a resume command for an unpacked copy that holds the archived bytes', () => {
    const original = writeTranscript(SESSION, 25);
    const before = readFileSync(original);
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);

    const out = logger();
    expect(sessionOpenCommand(SESSION, out)).toBe(0);
    const printed = String(out.log.mock.calls[0][0]);
    expect(printed).toMatch(/^claude --resume /);
    const unpacked = printed.slice('claude --resume '.length).replace(/^"(.*)"$/, '$1');
    expect(sha256(readFileSync(unpacked))).toBe(sha256(before));
    expect(unpacked.startsWith(archiveDir)).toBe(true);
    expect(existsSync(original)).toBe(false);
  });

  it('quotes the resume path with double quotes on Windows', () => {
    const home = join(root, 'omc home');
    vi.stubEnv('OMC_HOME', home);
    writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);

    const out = logger();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(sessionOpenCommand(SESSION, out)).toBe(0);
    } finally {
      Object.defineProperty(process, 'platform', platform!);
    }
    expect(out.log).toHaveBeenCalledWith(`claude --resume "${join(home, 'state', 'session-archive', 'open', `${SESSION}.jsonl`)}"`);
  });

  it('takes the session id from the archive file name, not from the meta content', () => {
    writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);
    // The meta file now sits under another session's name but still names SESSION.
    renameSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`), join(archiveDir, PROJECT, `${OTHER}.meta.json`));

    const out = logger();
    expect(sessionArchivedCommand({}, out)).toBe(0);
    expect(out.log).toHaveBeenCalledWith('No archived sessions.');
    expect(sessionOpenCommand(SESSION, logger())).toBe(1);
  });
});

describe('session archive move window and archive meta log', () => {
  it('refuses --move of a session written to after it was listed', () => {
    const file = writeTranscript(SESSION, 0);
    // The listing saw the session two days ago; it was written to just now.
    const listed = { sessionId: SESSION, project: PROJECT, filePath: file, mtimeMs: Date.now() - 2 * DAY_MS, size: 1 };

    expect(() => archiveTranscripts([listed], { move: true })).toThrow(/changed within the last 10 minutes/);
    expect(existsSync(file)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('writes the archive meta log for its owner only', () => {
    writeTranscript(SESSION, 25);
    archiveTranscripts(listTranscripts());

    expect(statSync(join(archiveDir, 'archive-meta.jsonl')).mode & 0o777).toBe(0o600);
  });
});

describe('omc session search --include-archived', () => {
  it('finds a needle only inside the archive when the flag is given', async () => {
    writeTranscript(SESSION, 25, 'needle');
    expect(sessionArchiveCommand([SESSION], { move: true }, logger())).toBe(0);

    const plain = await searchSessionHistory({ query: 'needle', project: 'all', workingDirectory: process.cwd() });
    expect(plain.totalMatches).toBe(0);

    const withArchive = await searchSessionHistory({ query: 'needle', project: 'all', workingDirectory: process.cwd(), includeArchived: true });
    expect(withArchive.totalMatches).toBeGreaterThan(0);
    expect(withArchive.results[0]).toMatchObject({ sessionId: SESSION, sourceType: 'session-archive' });
  });
});

describe('omc session prune removes every copy of a session', () => {
  it('deletes the archive files and the unpacked copy made by open', () => {
    writeTranscript(SESSION, 25);
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);
    expect(sessionOpenCommand(SESSION, logger())).toBe(0);
    const opened = join(archiveDir, 'open', `${SESSION}.jsonl`);
    expect(existsSync(opened)).toBe(true);

    // Staged files of archives killed before their rename, and of a staging write killed mid-write: the session's own goes with it, another session's stays.
    const staged = join(archiveDir, PROJECT, `${SESSION}.jsonl.gz.4242.1700000000000.tmp`);
    const interrupted = join(archiveDir, PROJECT, `.${SESSION}.jsonl.gz.4242.1700000000000.tmp.tmp.6f1c2d3e`);
    const otherStaged = join(archiveDir, PROJECT, `${OTHER}.jsonl.gz.4242.1700000000000.tmp`);
    const otherInterrupted = join(archiveDir, PROJECT, `.${OTHER}.jsonl.gz.4242.1700000000000.tmp.tmp.6f1c2d3e`);
    writeFileSync(staged, 'partial');
    writeFileSync(interrupted, 'partial');
    writeFileSync(otherStaged, 'partial');
    writeFileSync(otherInterrupted, 'partial');

    expect(sessionPruneCommand({ keepDays: 0, maxEntries: 0, yes: true }, logger())).toBe(0);
    expect(existsSync(opened)).toBe(false);
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`))).toBe(false);
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(interrupted)).toBe(false);
    expect(existsSync(otherStaged)).toBe(true);
    expect(existsSync(otherInterrupted)).toBe(true);
    expect(listArchives()).toHaveLength(0);
  });
});

describe('omc session search with a live and an archived copy', () => {
  it('counts a session that is both on disk and in the archive once', async () => {
    writeTranscript(SESSION, 25, 'needle');
    expect(sessionArchiveCommand([SESSION], {}, logger())).toBe(0);

    const live = await searchSessionHistory({ query: 'needle', project: 'all', workingDirectory: process.cwd() });
    const both = await searchSessionHistory({ query: 'needle', project: 'all', workingDirectory: process.cwd(), includeArchived: true });
    expect(live.totalMatches).toBeGreaterThan(0);
    expect(both.totalMatches).toBe(live.totalMatches);
  });
});

describe('omc session prune', () => {
  it('ends each line of the plan with the project of the archive', () => {
    writeTranscript(SESSION, 25);
    projectDir = join(claudeDir, 'projects', '-tmp-other');
    writeTranscript(OTHER, 25);
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);

    for (const [options, verb] of [[{ dryRun: true }, 'Would delete'], [{ yes: true }, 'Deleting']] as const) {
      const out = logger();
      expect(sessionPruneCommand({ keepDays: 0, maxEntries: 0, ...options }, out)).toBe(0);
      const lines = out.log.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(2);
      expect(lines.find((line) => line.startsWith(`${verb} ${SESSION} (archived `))).toMatch(/ bytes\) {2}project -tmp-p$/);
      expect(lines.find((line) => line.startsWith(`${verb} ${OTHER} (archived `))).toMatch(/ bytes\) {2}project -tmp-other$/);
    }
    expect(listArchives()).toHaveLength(0);
  });

  it('plans deletions by archivedAt and deletes only with --yes', () => {
    writeTranscript(SESSION, 25);
    writeTranscript(OTHER, 25);
    expect(sessionArchiveCommand([], { olderThan: '23d' }, logger())).toBe(0);

    expect(prunePlan({ keepDays: 1, maxEntries: 10, now: Date.now() + 2 * DAY_MS })).toHaveLength(2);
    expect(prunePlan({ keepDays: 1, maxEntries: 1 })).toHaveLength(1);
    expect(prunePlan({ keepDays: 1, maxEntries: 10 })).toHaveLength(0);

    const dry = logger();
    expect(sessionPruneCommand({ keepDays: 1, maxEntries: 1, dryRun: true }, dry)).toBe(0);
    expect(dry.log.mock.calls.map((call) => String(call[0])).join('\n')).toContain('Would delete');
    expect(listArchives()).toHaveLength(2);

    expect(sessionPruneCommand({ keepDays: 1, maxEntries: 1 }, logger())).toBe(2);
    expect(listArchives()).toHaveLength(2);

    expect(sessionPruneCommand({ keepDays: 1, maxEntries: 1, yes: true }, logger())).toBe(0);
    expect(listArchives()).toHaveLength(1);
  });
});

describe('session archive hook', () => {
  it('reads cleanupPeriodDays from settings.json: a 14 day retention archives a 10 day old transcript', () => {
    writeSettings(14);
    writeTranscript(SESSION, 10);
    vi.stubEnv('OMC_SESSION_ARCHIVE', '1');

    // The cutoff is 14 - 7 = 7 days: the 10 day old transcript is archived; the default of 30 would have skipped it.
    expect(runSessionArchiveHook()).toMatchObject({ enabled: true, archived: 1, errors: [] });
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`))).toBe(true);
  });

  it('archives transcripts older than the retention minus 7 days when the switch is on', () => {
    writeSettings(30);
    writeTranscript(SESSION, 25);
    writeTranscript(OTHER, 3);
    vi.stubEnv('OMC_SESSION_ARCHIVE', '1');

    expect(runSessionArchiveHook()).toMatchObject({ enabled: true, archived: 1, errors: [] });
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.meta.json`))).toBe(true);
    expect(existsSync(join(archiveDir, PROJECT, `${OTHER}.meta.json`))).toBe(false);
    expect(existsSync(join(projectDir, `${SESSION}.jsonl`))).toBe(true);
  });

  it('keeps an unchanged archive on the next run', () => {
    writeSettings(30);
    writeTranscript(SESSION, 25);
    vi.stubEnv('OMC_SESSION_ARCHIVE', '1');

    expect(runSessionArchiveHook()).toMatchObject({ archived: 1 });
    expect(runSessionArchiveHook()).toMatchObject({ enabled: true, archived: 0 });
  });

  it('archives again a transcript that grew since the last run', () => {
    writeSettings(30);
    const file = writeTranscript(SESSION, 25);
    vi.stubEnv('OMC_SESSION_ARCHIVE', '1');
    expect(runSessionArchiveHook()).toMatchObject({ archived: 1 });

    const grown = Buffer.concat([readFileSync(file), Buffer.from('more\n')]);
    writeFileSync(file, grown);
    const old = new Date(Date.now() - 25 * DAY_MS);
    utimesSync(file, old, old);

    expect(runSessionArchiveHook()).toMatchObject({ enabled: true, archived: 1, errors: [] });
    expect(gunzipSync(readFileSync(join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`))).equals(grown)).toBe(true);
  });

  it('does nothing without the switch', () => {
    writeTranscript(SESSION, 25);
    vi.stubEnv('OMC_SESSION_ARCHIVE', '0');

    expect(runSessionArchiveHook()).toMatchObject({ enabled: false, archived: 0 });
    expect(existsSync(archiveDir)).toBe(false);
  });

  it('runs as a SessionStart script through node and exits 0', () => {
    writeSettings(30);
    writeTranscript(SESSION, 25);
    const run = spawnSync(process.execPath, [resolve(process.cwd(), 'scripts', 'session-archive.mjs')], {
      input: '{}',
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: claudeDir, OMC_HOME: omcHome, OMC_SESSION_ARCHIVE: '1' },
      timeout: 30_000,
    });

    expect(run.status).toBe(0);
    expect(existsSync(join(archiveDir, PROJECT, `${SESSION}.jsonl.gz`))).toBe(true);
  });
});
