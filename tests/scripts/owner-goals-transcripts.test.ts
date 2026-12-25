import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
  input: Record<string, unknown> | null;
  inputJson: string | null;
}

interface TranscriptReader {
  readTranscript(
    file: string,
    options?: { agent?: string | null; dedupeUserPrompts?: boolean; withInput?: boolean },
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

    const { entries, skipped } = await reader.readTranscript(file, { withInput: true });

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
    expect(call?.inputJson).toBe('{"command":"git status"}');
  });

  it('leaves the serialized input of a tool call out unless the read asks for it', async () => {
    const reader = await loadReader();
    const file = writeJsonl(join(root, 'tools.jsonl'), [
      {
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'git status' } }] },
      },
    ]);

    const plain = await reader.readTranscript(file);
    expect(plain.entries.find((entry) => entry.kind === 'tool_use')).toMatchObject({ input: { command: 'git status' }, inputJson: null, target: 'git status' });
    const withInput = await reader.readTranscript(file, { withInput: true });
    expect(withInput.entries.find((entry) => entry.kind === 'tool_use')?.inputJson).toBe('{"command":"git status"}');
  });

  it('skips a corrupt line without throwing and keeps the other records', async () => {
    const reader = await loadReader();
    const file = writeJsonl(join(root, 'broken.jsonl'), [userRecord('first'), '{not json', userRecord('second')]);

    const { entries, skipped } = await reader.readTranscript(file);

    expect(skipped).toBe(1);
    expect(entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text)).toEqual(['first', 'second']);
  });

  it('drops only a user prompt repeated with the same timestamp and text, and keeps a repeat with another timestamp or text', async () => {
    const reader = await loadReader();
    const stamp = '2026-12-10T08:00:00.000Z';
    const file = writeJsonl(join(root, 'compacted.jsonl'), [
      userRecord('Same prompt', { timestamp: stamp }),
      userRecord('Same prompt', { timestamp: stamp }),
      userRecord('Same prompt', { timestamp: '2026-12-10T09:00:00.000Z' }),
      userRecord('Other prompt', { timestamp: stamp }),
    ]);

    const plain = await reader.readTranscript(file);
    expect(plain.entries.filter((entry) => entry.kind === 'user')).toHaveLength(4);

    const deduped = await reader.readTranscript(file, { dedupeUserPrompts: true });
    expect(deduped.entries.filter((entry) => entry.kind === 'user')).toHaveLength(3);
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
      userRecord('subagent prompt', { isSidechain: true }),
    ]);

    const stdout = execFileSync(process.execPath, [READER, '--owner-stats', file], { encoding: 'utf-8' });
    const stats = JSON.parse(stdout) as Record<string, unknown>;

    expect(stats).toMatchObject({
      users: 4,
      origin: { human: 3, absent: 1 },
      entrypoints: { cli: 2, 'sdk-cli': 1, 'claude-desktop': 1 },
      isMeta: 1,
      isSidechain: 1,
      skipped: 0,
    });
  });
});

describe('transcript reader: command line', () => {
  it('prints the counts of a transcript with --stats', () => {
    const file = writeJsonl(join(root, 'stats.jsonl'), [userRecord('typed by hand')]);

    const stdout = execFileSync(process.execPath, [READER, '--stats', file], { encoding: 'utf-8' });

    expect(JSON.parse(stdout)).toMatchObject({ lines: 1, skipped: 0 });
  });

  it('exits 1 with the error on stderr when the transcript for --owner-stats is missing', () => {
    const result = spawnSync(process.execPath, [READER, '--owner-stats', join(root, 'missing.jsonl')], { encoding: 'utf-8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ENOENT');
    expect(result.stdout).toBe('');
  });

  it('exits 2 with the usage line when no file is given', () => {
    const result = spawnSync(process.execPath, [READER], { encoding: 'utf-8' });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: transcript-reader.mjs');
  });
});

describe('transcript reader: listing windows and unreadable folders', () => {
  const DAY = 86_400_000;

  it('applies since, until and now, and lists the files oldest first', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'claude');
    const now = Date.now();
    const ago = (days: number): Date => new Date(now - days * DAY);
    const five = writeJsonl(join(claudeDir, 'projects', 'app', 'five.jsonl'), [userRecord('five')]);
    const three = writeJsonl(join(claudeDir, 'projects', 'app', 'three.jsonl'), [userRecord('three')]);
    const one = writeJsonl(join(claudeDir, 'projects', 'app', 'one.jsonl'), [userRecord('one')]);
    utimesSync(five, ago(5), ago(5));
    utimesSync(three, ago(3), ago(3));
    utimesSync(one, ago(1), ago(1));
    const files = async (options: Parameters<TranscriptReader['listTranscripts']>[0]): Promise<string[]> =>
      (await reader.listTranscripts({ claudeDir, codexDir: null, now, ...options })).map((item) => item.file);

    expect(await files({ days: 31 })).toEqual([five, three, one]);
    expect(await files({ since: now - 4 * DAY })).toEqual([three, one]);
    expect(await files({ since: ago(4).toISOString() })).toEqual([three, one]);
    expect(await files({ until: ago(2) })).toEqual([five, three]);
    expect(await files({ since: ago(4), until: ago(2) })).toEqual([three]);
    expect(await files({ days: 2 })).toEqual([one]);
  });

  it('skips a project folder it cannot read instead of failing the whole listing', async () => {
    const reader = await loadReader();
    const claudeDir = join(root, 'claude');
    const readable = writeJsonl(join(claudeDir, 'projects', 'app', 'main.jsonl'), [userRecord('main')]);
    const locked = join(claudeDir, 'projects', 'locked');
    writeJsonl(join(locked, 'hidden.jsonl'), [userRecord('hidden')]);
    chmodSync(locked, 0o000);
    try {
      const listed = await reader.listTranscripts({ days: 31, claudeDir, codexDir: null });

      expect(listed.map((item) => item.file)).toEqual([readable]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

describe('transcript reader: CommonJS bundle', () => {
  it('bundles as CommonJS, because the CLI bundle imports this reader and esbuild refuses top-level await in that format', async () => {
    const result = await build({ entryPoints: [READER], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });

    expect(result.outputFiles).toHaveLength(1);
  });
});
