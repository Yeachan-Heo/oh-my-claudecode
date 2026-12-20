import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const READER = join(REPO, 'scripts', 'lib', 'transcript-reader.mjs');

interface TranscriptEntry {
  kind: string;
  text: string | null;
  ts: string | null;
  origin: { kind?: string } | null;
  entrypoint: string | null;
  isMeta: boolean;
  isSidechain: boolean;
  sessionId: string | null;
  cwd: string | null;
  input: string | null;
}

interface TranscriptReader {
  readTranscript(
    file: string,
    options?: { agent?: string | null; dedupeUserPrompts?: boolean },
  ): Promise<{ entries: TranscriptEntry[]; skipped: number; duplicates: number }>;
  listTranscripts(options: {
    days?: number;
    since?: string | number | Date;
    until?: string | number | Date;
    claudeDir?: string | null;
    codexDir?: string | null;
    includeSubagents?: boolean;
    now?: number;
  }): Promise<Array<{ file: string; source: string; mtimeMs: number }>>;
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-transcripts-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function loadReader(): Promise<TranscriptReader> {
  return (await import(pathToFileURL(READER).href)) as TranscriptReader;
}

function writeJsonl(file: string, records: Array<Record<string, unknown> | string>): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n') + '\n');
  return file;
}

function userRecord(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'user',
    timestamp: new Date().toISOString(),
    sessionId: 'session-1',
    cwd: '/work/app',
    entrypoint: 'cli',
    origin: { kind: 'human' },
    message: { role: 'user', content: text },
    ...extra,
  };
}

describe('transcript reader: user entries and tool inputs', () => {
  it('gives a user entry its text, origin, entrypoint, isMeta and session fields; a tool call keeps its serialized input', async () => {
    const reader = await loadReader();
    const file = writeJsonl(join(root, 'session.jsonl'), [
      userRecord('Fix the parser'),
      {
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          id: 'msg-1',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'git status' } }],
        },
      },
    ]);

    const { entries, skipped } = await reader.readTranscript(file);

    expect(skipped).toBe(0);
    const user = entries.find((entry) => entry.kind === 'user');
    expect(user).toMatchObject({
      text: 'Fix the parser',
      origin: { kind: 'human' },
      entrypoint: 'cli',
      isMeta: false,
      sessionId: 'session-1',
      cwd: '/work/app',
    });
    const call = entries.find((entry) => entry.kind === 'tool_use');
    expect(call?.input).toBe('{"command":"git status"}');
  });

  it('skips a corrupt line without throwing and keeps the other records', async () => {
    const reader = await loadReader();
    const file = writeJsonl(join(root, 'broken.jsonl'), [userRecord('first'), '{not json', userRecord('second')]);

    const { entries, skipped } = await reader.readTranscript(file);

    expect(skipped).toBe(1);
    expect(entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text)).toEqual(['first', 'second']);
  });

  it('keeps one user prompt written twice with the same timestamp and text when deduplicating', async () => {
    const reader = await loadReader();
    const stamp = '2026-12-10T08:00:00.000Z';
    const file = writeJsonl(join(root, 'compacted.jsonl'), [
      userRecord('Same prompt', { timestamp: stamp }),
      userRecord('Same prompt', { timestamp: stamp }),
    ]);

    const plain = await reader.readTranscript(file);
    expect(plain.entries.filter((entry) => entry.kind === 'user')).toHaveLength(2);

    const deduped = await reader.readTranscript(file, { dedupeUserPrompts: true });
    expect(deduped.entries.filter((entry) => entry.kind === 'user')).toHaveLength(1);
    expect(deduped.duplicates).toBe(1);
  });
});

describe('transcript reader: listTranscripts', () => {
  it('lists only the transcripts modified inside the window', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'claude');
    const fresh = writeJsonl(join(claudeDir, 'projects', 'app', 'fresh.jsonl'), [userRecord('new')]);
    const stale = writeJsonl(join(claudeDir, 'projects', 'app', 'stale.jsonl'), [userRecord('old')]);
    const old = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(stale, old, old);

    const listed = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null });

    expect(listed.map((item) => item.file)).toEqual([fresh]);
    expect(listed[0]?.source).toBe('claude');
  });

  it('lists Codex session files from the date folders and subagent files only when asked', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex', 'sessions');
    const session = writeJsonl(join(claudeDir, 'projects', 'app', 'main.jsonl'), [userRecord('main')]);
    const agent = writeJsonl(join(claudeDir, 'projects', 'app', 'main', 'subagents', 'agent-a.jsonl'), [userRecord('sub')]);
    const codex = writeJsonl(join(codexDir, '2026', '12', '10', 'rollout-1.jsonl'), ['{"type":"session_meta"}']);

    const plain = await reader.listTranscripts({ days: 31, claudeDir, codexDir });
    expect(plain.map((item) => item.file).sort()).toEqual([codex, session].sort());
    expect(plain.find((item) => item.file === codex)?.source).toBe('codex');

    const withAgents = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null, includeSubagents: true });
    expect(withAgents.map((item) => item.file).sort()).toEqual([agent, session].sort());
  });
});

describe('transcript reader: owner-stats probe', () => {
  it('prints the origin, entrypoint and meta counts of a transcript as JSON', () => {
    const file = writeJsonl(join(root, 'probe.jsonl'), [
      userRecord('typed by hand'),
      userRecord('launched by an sdk run', { origin: undefined, entrypoint: 'sdk-cli' }),
      userRecord('meta note', { entrypoint: 'claude-desktop', isMeta: true }),
    ]);

    const stdout = execFileSync(process.execPath, [READER, '--owner-stats', file], { encoding: 'utf-8' });
    const stats = JSON.parse(stdout) as Record<string, unknown>;

    expect(stats).toMatchObject({
      users: 3,
      origin: { human: 2, absent: 1 },
      entrypoints: { cli: 1, 'sdk-cli': 1, 'claude-desktop': 1 },
      isMeta: 1,
      isSidechain: 0,
      skipped: 0,
    });
  });
});

describe('transcript reader: CommonJS bundle', () => {
  it('bundles as CommonJS, because the CLI bundle imports this reader and esbuild refuses top-level await in that format', async () => {
    const result = await build({ entryPoints: [READER], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });

    expect(result.outputFiles).toHaveLength(1);
  });
});
