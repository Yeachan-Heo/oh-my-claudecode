import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scanRecoverableSessions } from '../scan.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-scan-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  writeFileSync(
    join(globalRoot, 'recover', 'projects.jsonl'),
    `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`,
  );
  return { globalRoot, project, omcRoot };
}

function writeLedger(f: Fixture, rows: Record<string, unknown>[]): void {
  writeFileSync(join(f.omcRoot, 'state', 'runs', 'ledger.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

function writeRecord(f: Fixture, sid: string, record: Record<string, unknown>): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({ cwd: f.project, bootTime: 1000, permission_mode: 'default', pluginRoot: null, ...record }));
}

function writeTranscript(f: Fixture, name: string, rows: unknown[], mtimeMs?: number): string {
  const path = join(f.project, name);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  if (mtimeMs !== undefined) utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

const START = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: 'abc', event: 'start', bootTime: 1000 };
const END = { ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: 'abc', event: 'end', outcome: 'completed' };
const ASSISTANT = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } };
const USER = { type: 'user', message: { role: 'user', content: 'fix it' } };
const NOW = Date.parse('2026-12-16T10:00:00Z');
const FRESH = NOW - 60_000;
const IDLE = NOW - 11 * 60_000;

describe('scanRecoverableSessions (E11-02b)', () => {
  it('a boot change with no end edge is interrupted_turn with reason boot-changed', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT], FRESH) });
    const found = scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 5000, nowMs: NOW, claudeProcessArgs: () => [] });
    expect(found).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_turn', reason: 'boot-changed', cwd: f.project }]);
    expect(found).toHaveLength(1);
  });

  it('an end edge after the start clears the session', () => {
    const f = fixture();
    writeLedger(f, [START, END]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT], FRESH) });
    expect(scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 5000, nowMs: NOW, claudeProcessArgs: () => [] })).toEqual([]);
  });

  it('the same boot with a fresh transcript is still running', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT], FRESH) });
    expect(scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 1000, nowMs: NOW, claudeProcessArgs: () => [] })).toEqual([]);
  });

  it('a transcript idle for ten minutes with no resumed claude process is interrupted_turn with reason transcript-idle', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT], IDLE) });
    const found = scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 1000, nowMs: NOW, claudeProcessArgs: () => [] });
    expect(found).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_turn', reason: 'transcript-idle' }]);
  });

  it('an idle transcript with a live claude --resume process is still running', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT], IDLE) });
    expect(scanRecoverableSessions({
      globalRoot: f.globalRoot,
      bootTime: 1000,
      nowMs: NOW,
      claudeProcessArgs: () => ['claude --resume abc'],
    })).toEqual([]);
  });

  it('a user prompt without an answer as the last row is interrupted_prompt', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', [ASSISTANT, USER], FRESH) });
    expect(scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 5000, nowMs: NOW, claudeProcessArgs: () => [] }))
      .toMatchObject([{ sessionId: 'abc', kind: 'interrupted_prompt' }]);
  });

  it('a missing transcript is degraded_history', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeRecord(f, 'abc', { transcript_path: join(f.project, 'gone.jsonl') });
    expect(scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 5000, nowMs: NOW, claudeProcessArgs: () => [] }))
      .toMatchObject([{ sessionId: 'abc', kind: 'degraded_history', reason: 'boot-changed' }]);
  });

  it('a session without a recover record is degraded_history', () => {
    const f = fixture();
    writeLedger(f, [START]);
    expect(scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime: 5000, nowMs: NOW, claudeProcessArgs: () => [] }))
      .toMatchObject([{ sessionId: 'abc', kind: 'degraded_history' }]);
  });
});
