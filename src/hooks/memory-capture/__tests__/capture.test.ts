import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { clearWorktreeCache, getOmcRoot } from '../../../lib/worktree-paths.js';
import { captureMemoryCandidates } from '../capture.js';
import { inboxPathOf, readInbox } from '../inbox.js';

function userLine(content: string | Array<{ type: string; text?: string }>, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content }, ...extra })}\n`;
}

function assistantLine(text: string): string {
  return `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`;
}

function writeTranscript(path: string, lines: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join(''));
}

describe('memory capture from user messages (OMC_MEMORY_CAPTURE=1)', () => {
  let tempDir: string;
  let project: string;
  let transcript: string;
  let previousHome: string | undefined;
  let previousEvery: string | undefined;
  let previousCapture: string | undefined;

  beforeEach(() => {
    previousCapture = process.env.OMC_MEMORY_CAPTURE;
    previousEvery = process.env.OMC_MEMORY_CAPTURE_EVERY_N;
    previousHome = process.env.HOME;
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_MEMORY_CAPTURE_EVERY_N;
    process.env.OMC_MEMORY_CAPTURE = '1';
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'memory-capture-')));
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project' }));
    process.env.HOME = join(tempDir, 'home');
    mkdirSync(process.env.HOME, { recursive: true });
    transcript = join(tempDir, 'session.jsonl');
    clearWorktreeCache();
  });

  afterEach(() => {
    if (previousCapture === undefined) delete process.env.OMC_MEMORY_CAPTURE;
    else process.env.OMC_MEMORY_CAPTURE = previousCapture;
    if (previousEvery === undefined) delete process.env.OMC_MEMORY_CAPTURE_EVERY_N;
    else process.env.OMC_MEMORY_CAPTURE_EVERY_N = previousEvery;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const capture = () => captureMemoryCandidates({ cwd: project, sessionId: 'sess-1', transcriptPath: transcript });

  it('keeps only the first candidate of a three-message transcript', async () => {
    writeTranscript(transcript, [
      userLine('Zapamiętaj: deploy tylko w czwartek'),
      assistantLine('zapamiętam to'),
      userLine([{ type: 'text', text: '<system-reminder>\nalways use X\n</system-reminder>' }]),
    ]);

    const result = await capture();

    expect(result.added).toBe(1);
    const rows = readInbox(project);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session: 'sess-1',
      text: 'Zapamiętaj: deploy tylko w czwartek',
      trigger: 'Zapamiętaj',
      status: 'candidate',
    });
    expect(rows[0].id).toMatch(/^cand-[0-9a-f]{12}$/);
    expect(Number.isNaN(Date.parse(rows[0].time))).toBe(false);
  });

  it('gives at most three candidates per turn', async () => {
    writeTranscript(transcript, [
      userLine([
        'zapamiętaj A',
        'zawsze B',
        'nigdy C',
        'od teraz D',
        'preferuję E',
      ].join('\n')),
    ]);

    expect((await capture()).added).toBe(3);
    expect(readInbox(project)).toHaveLength(3);
  });

  it('adds nothing on a second run over the same transcript and only the new message on a third', async () => {
    writeTranscript(transcript, [userLine('Zapamiętaj: deploy tylko w czwartek')]);
    expect((await capture()).added).toBe(1);
    expect((await capture()).added).toBe(0);

    appendFileSync(transcript, userLine('pamiętaj o migracji'));
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual([
      'Zapamiętaj: deploy tylko w czwartek',
      'pamiętaj o migracji',
    ]);
  });

  it('skips pasted text, command metadata and messages that are not the user words', async () => {
    writeTranscript(transcript, [
      userLine('[Pasted text #1 +40 lines] zapamiętaj to'),
      userLine('<command-name>/clear</command-name>\n<command-message>zawsze</command-message>'),
      userLine('zapamiętaj to', { isMeta: true }),
      userLine('Caveat: zapamiętaj to'),
    ]);

    expect((await capture()).added).toBe(0);
    expect(readInbox(project)).toEqual([]);
  });

  it('takes extra triggers from memory.captureTriggers in .omc-config.json', async () => {
    mkdirSync(getOmcRoot(project), { recursive: true });
    writeFileSync(join(getOmcRoot(project), '.omc-config.json'), JSON.stringify({ memory: { captureTriggers: ['ship it'] } }));
    writeTranscript(transcript, [userLine('we will ship it today')]);

    const result = await capture();

    expect(result.added).toBe(1);
    expect(readInbox(project)[0]).toMatchObject({ trigger: 'ship it' });
  });

  it('keeps the inbox of a directory outside git apart from the inbox of another directory', async () => {
    const other = join(tempDir, 'other');
    mkdirSync(other, { recursive: true });
    writeTranscript(transcript, [userLine('zapamiętaj A')]);

    expect((await capture()).added).toBe(1);
    expect(inboxPathOf(other)).not.toBe(inboxPathOf(project));
    expect(readInbox(other)).toEqual([]);
  });

  it('with OMC_MEMORY_CAPTURE_EVERY_N=2 the first turn waits and the second reads both messages', async () => {
    process.env.OMC_MEMORY_CAPTURE_EVERY_N = '2';
    writeTranscript(transcript, [userLine('zapamiętaj A')]);
    expect((await capture()).added).toBe(0);

    appendFileSync(transcript, userLine('zapamiętaj B'));
    expect((await capture()).added).toBe(2);
  });

  it('writes nothing while the switch is off', async () => {
    delete process.env.OMC_MEMORY_CAPTURE;
    writeTranscript(transcript, [userLine('Zapamiętaj: deploy tylko w czwartek')]);

    expect((await capture()).added).toBe(0);
    expect(existsSync(inboxPathOf(project))).toBe(false);
  });

  it('refuses a session id that is not a plain identifier', async () => {
    writeTranscript(transcript, [userLine('zapamiętaj to')]);

    const result = await captureMemoryCandidates({ cwd: project, sessionId: '../escape', transcriptPath: transcript });

    expect(result.added).toBe(0);
    expect(existsSync(inboxPathOf(project))).toBe(false);
  });
});
