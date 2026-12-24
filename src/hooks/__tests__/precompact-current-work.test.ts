// The PreCompact current_work block, written only with OMC_JEV_CHECKPOINT=active. Any other value leaves the checkpoint as it was.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectCurrentWork, createCompactCheckpoint, processPreCompact, type PreCompactInput } from '../pre-compact/index.js';
import { findLatestCheckpointForRestore } from '../pre-compact/restore.js';

const GHP = 'ghp_' + 'A'.repeat(36);

function row(entry: unknown): string {
  return JSON.stringify(entry);
}

function userText(text: string) {
  return { message: { role: 'user', content: [{ type: 'text', text }] } };
}

function toolUse(name: string, input: Record<string, unknown>) {
  return { message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } };
}

function writeTranscript(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map(row).join('\n') + '\n', 'utf-8');
}

describe('collectCurrentWork', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(homedir(), 'precompact-current-work-'));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true, maxRetries: 5 });
  });

  it('reads the last user request, the last tool call and recent file paths from the transcript tail', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeTranscript(transcript, [
      userText('first request'),
      toolUse('Read', { file_path: '/work/a.ts' }),
      userText('fix the parser'),
      toolUse('Edit', { file_path: '/work/b.ts' }),
      toolUse('Bash', { command: 'npm test' }),
    ]);

    expect(collectCurrentWork(transcript)).toEqual({
      last_user_message: 'fix the parser',
      last_tool_call: { tool: 'Bash', where: 'npm test' },
      recent_files: ['/work/b.ts', '/work/a.ts'],
    });
  });

  it('takes the last tool call and the newest files from one assistant row with several tool calls', () => {
    const transcript = join(project, 'transcript.jsonl');
    const edits = Array.from({ length: 6 }, (_, i) => ({
      type: 'tool_use',
      name: 'Edit',
      input: { file_path: `/work/f${i + 1}.ts` },
    }));
    writeTranscript(transcript, [
      userText('check the build'),
      { message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'Read', input: { file_path: '/work/first.ts' } },
        { type: 'tool_use', name: 'Edit', input: { file_path: '/work/second.ts' } },
        { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
      ] } },
    ]);

    expect(collectCurrentWork(transcript)).toEqual({
      last_user_message: 'check the build',
      last_tool_call: { tool: 'Bash', where: 'npm test' },
      recent_files: ['/work/second.ts', '/work/first.ts'],
    });

    writeTranscript(transcript, [{ message: { role: 'assistant', content: edits } }]);
    expect(collectCurrentWork(transcript)?.recent_files).toEqual([
      '/work/f6.ts',
      '/work/f5.ts',
      '/work/f4.ts',
      '/work/f3.ts',
      '/work/f2.ts',
    ]);
  });

  it('skips meta rows and system reminders when looking for the last user request', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeTranscript(transcript, [
      userText('the real request'),
      { isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'meta text' }] } },
      userText('<system-reminder>noise</system-reminder>'),
    ]);

    expect(collectCurrentWork(transcript)?.last_user_message).toBe('the real request');
  });

  it('masks secrets in the request and in the command, and clips the request to 200 characters', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeTranscript(transcript, [
      userText(`deploy with ${GHP} now ${'x'.repeat(300)}`),
      toolUse('Bash', { command: `curl -H ${GHP}` }),
    ]);

    const work = collectCurrentWork(transcript);
    expect(JSON.stringify(work)).not.toContain(GHP);
    expect(work?.last_user_message).toHaveLength(200);
    expect(work?.last_user_message?.endsWith('…')).toBe(true);
  });

  it('masks file paths with the same mask as the request: a token in a path and a secret path leave no secret', () => {
    const transcript = join(project, 'transcript.jsonl');
    writeTranscript(transcript, [
      toolUse('Read', { file_path: '/home/u/.ssh/id_rsa' }),
      toolUse('Read', { file_path: `/work/key-${GHP}.ts` }),
    ]);

    const work = collectCurrentWork(transcript);
    const text = JSON.stringify(work);
    expect(text).not.toContain('A'.repeat(36));
    expect(text).not.toContain('id_rsa');
    expect(work?.last_tool_call?.where).toMatch(/^\/work\/key-/);
    expect(work?.recent_files?.[0]).toMatch(/^\/work\/key-/);
  });

  it('returns undefined for a missing transcript or one with nothing to read', () => {
    expect(collectCurrentWork(join(project, 'missing.jsonl'))).toBeUndefined();
    expect(collectCurrentWork(undefined)).toBeUndefined();
    const empty = join(project, 'empty.jsonl');
    writeTranscript(empty, [{ message: { role: 'user', content: [] } }]);
    expect(collectCurrentWork(empty)).toBeUndefined();
  });
});

describe('PreCompact current_work switch (OMC_JEV_CHECKPOINT)', () => {
  let project: string;
  let transcript: string;

  beforeEach(() => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    project = mkdtempSync(join(homedir(), 'precompact-current-work-switch-'));
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
    transcript = join(project, 'transcript.jsonl');
    writeTranscript(transcript, [userText('switch request'), toolUse('Write', { file_path: '/work/c.ts' })]);
  });

  afterEach(() => {
    try {
      rmSync(project, { recursive: true, force: true, maxRetries: 5 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const input = (sessionId: string): PreCompactInput => ({
    session_id: sessionId,
    transcript_path: transcript,
    cwd: project,
    permission_mode: 'default',
    hook_event_name: 'PreCompact',
    trigger: 'auto',
  });

  it('adds nothing when the switch is unset', async () => {
    vi.stubEnv('OMC_JEV_CHECKPOINT', undefined);
    await processPreCompact(input('unset-session'));
    const restored = findLatestCheckpointForRestore(project, 'unset-session');
    expect(restored).toMatchObject({ ok: true });
    if (!restored.ok) return;
    expect(restored.checkpoint).not.toHaveProperty('current_work');
  });

  it('leaves createCompactCheckpoint without current_work when extra.currentWorkActive is false', async () => {
    const checkpoint = await createCompactCheckpoint(project, 'auto', 'off-session', {
      transcriptPath: transcript,
      currentWorkActive: false,
    });
    expect(checkpoint).not.toHaveProperty('current_work');
  });

  it('adds nothing when the switch is set to a value other than active', async () => {
    vi.stubEnv('OMC_JEV_CHECKPOINT', '1');
    await processPreCompact(input('other-value-session'));
    const restored = findLatestCheckpointForRestore(project, 'other-value-session');
    expect(restored).toMatchObject({ ok: true });
    if (!restored.ok) return;
    expect(restored.checkpoint).not.toHaveProperty('current_work');
  });

  it('writes current_work with the fields the restore reader reads when the switch is active', async () => {
    vi.stubEnv('OMC_JEV_CHECKPOINT', 'active');
    await processPreCompact(input('active-session'));
    const restored = findLatestCheckpointForRestore(project, 'active-session');
    expect(restored).toMatchObject({ ok: true });
    if (!restored.ok) return;
    expect(restored.checkpoint.current_work).toEqual({
      last_user_message: 'switch request',
      last_tool_call: { tool: 'Write', where: '/work/c.ts' },
      recent_files: ['/work/c.ts'],
    });
  });
});
