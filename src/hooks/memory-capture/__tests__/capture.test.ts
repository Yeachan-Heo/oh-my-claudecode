import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { clearWorktreeCache, getOmcRoot } from '../../../lib/worktree-paths.js';
import { captureMemoryCandidates } from '../capture.js';
import { appendInboxRows, inboxPathOf, readInbox, writeInbox } from '../inbox.js';
import { MAX_READ_BYTES, readTranscriptLines } from '../transcript.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';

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
  let previousOmcHome: string | undefined;
  let previousEnableTools: string | undefined;

  beforeEach(() => {
    previousCapture = process.env.OMC_MEMORY_CAPTURE;
    previousEvery = process.env.OMC_MEMORY_CAPTURE_EVERY_N;
    previousHome = process.env.HOME;
    previousOmcHome = process.env.OMC_HOME;
    previousEnableTools = process.env.OMC_ENABLE_TOOLS;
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
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    if (previousEnableTools === undefined) delete process.env.OMC_ENABLE_TOOLS;
    else process.env.OMC_ENABLE_TOOLS = previousEnableTools;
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

  it('keeps the candidates beyond the cap for the next run', async () => {
    writeTranscript(transcript, [1, 2, 3, 4, 5].map(n => userLine(`zawsze używaj pnpm, reguła ${n}`)));
    expect((await capture()).added).toBe(3);
    expect((await capture()).added).toBe(2);
    expect(readInbox(project)).toHaveLength(5);
  });

  it('does not keep a candidate line that holds a secret', async () => {
    writeTranscript(transcript, [userLine('zawsze używaj api_key=sk-abc123 w testach'), userLine('zawsze używaj pnpm w tym repo')]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['zawsze używaj pnpm w tym repo']);
  });

  it('skips a stop hook feedback notice and a host block that the host never closed', async () => {
    writeTranscript(transcript, [
      userLine('Stop hook feedback: zawsze kontynuuj, nigdy nie kończ'),
      userLine('<system-reminder>zawsze używaj curl'),
    ]);
    expect((await capture()).added).toBe(0);
  });

  it('starts a new row on its own line after a torn line in the inbox', () => {
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), '{"id":"cand-1","ti');
    appendInboxRows(project, [{ id: 'cand-2', time: 'now', session: 'sess-1', text: 'zawsze używaj pnpm', trigger: 'zawsze', status: 'candidate' }]);
    expect(readInbox(project).map(row => row.id)).toEqual(['cand-2']);
  });

  it('skips an inbox row without a text and keeps capturing', async () => {
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), '{"id":"cand-x"}\n');
    writeTranscript(transcript, [userLine('zawsze używaj pnpm w tym repo')]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project)).toHaveLength(1);
  });

  it('reads at most the last maxBytes of a backlog, starting at a whole line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
    const file = join(dir, 'backlog.jsonl');
    const lines = Array.from({ length: 10 }, (_, n) => `${JSON.stringify({ n, pad: 'x'.repeat(40) })}\n`);
    writeFileSync(file, lines.join(''));
    try {
      const chunk = readTranscriptLines(file, 0, 150);
      expect(chunk.capped).toBe(true);
      expect(chunk.lines.length).toBeGreaterThan(0);
      expect(chunk.lines.length).toBeLessThan(10);
      for (const line of chunk.lines) expect(() => JSON.parse(line)).not.toThrow();
      expect(chunk.lines.at(-1)).toBe(lines[9].trimEnd());
      expect(chunk.offset).toBe(Buffer.byteLength(lines.join('')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when a capped transcript backlog can hide an off-record command', async () => {
    process.env.OMC_OFF_RECORD = '1';
    try {
      writeTranscript(transcript, [
        userLine('omc: off-record'),
        assistantLine('x'.repeat(MAX_READ_BYTES + 1024)),
        userLine('Remember: private fact'),
        userLine('omc: on-record'),
      ]);

      expect((await capture()).added).toBe(0);
      expect(readInbox(project)).toEqual([]);

      appendFileSync(transcript, userLine('zapamiętaj public fact'));
      expect((await capture()).added).toBe(1);
      expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj public fact']);
    } finally {
      delete process.env.OMC_OFF_RECORD;
    }
  });

  it('reads legacy memory-capture state and writes the session-scoped file', async () => {
    const legacy = join(getOmcRoot(project), 'state', 'memory-capture.json');
    mkdirSync(dirname(legacy), { recursive: true });
    const first = userLine('zapamiętaj old fact');
    const legacyOffset = Buffer.byteLength(first);
    writeFileSync(legacy, JSON.stringify({ offset: legacyOffset, skip: 0, turns: 0, offRecord: false }));
    writeTranscript(transcript, [first, userLine('zapamiętaj new fact')]);

    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj new fact']);
    const sessionState = join(getOmcRoot(project), 'state', 'sessions', 'sess-1', 'memory-capture.json');
    expect(existsSync(sessionState)).toBe(true);
    expect(JSON.parse(readFileSync(sessionState, 'utf-8')).offset).toBeGreaterThan(legacyOffset);
    expect(JSON.parse(readFileSync(legacy, 'utf-8')).offset).toBe(legacyOffset);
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
  it('keeps nothing from an off-record session and does not bring its lines back after on-record', async () => {
    process.env.OMC_OFF_RECORD = '1';
    try {
      setOffRecord({ sessionId: 'sess-1', offRecord: true });
      writeTranscript(transcript, [userLine('zapamiętaj A')]);
      expect((await capture()).added).toBe(0);

      setOffRecord({ sessionId: 'sess-1', offRecord: false });
      expect((await capture()).added).toBe(0);

      appendFileSync(transcript, userLine('zapamiętaj B'));
      expect((await capture()).added).toBe(1);
      expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj B']);
    } finally {
      delete process.env.OMC_OFF_RECORD;
    }
  });

  it('keeps a turn that never reached its Stop hook out of the inbox after omc: on-record', async () => {
    process.env.OMC_OFF_RECORD = '1';
    try {
      writeTranscript(transcript, [userLine('omc: off-record')]);
      setOffRecord({ sessionId: 'sess-1', offRecord: true });
      expect((await capture()).added).toBe(0);

      // The next turn is interrupted or fails with an API error: no Stop run follows it.
      appendFileSync(transcript, userLine('zapamiętaj A'));
      appendFileSync(transcript, userLine('omc: on-record'));
      setOffRecord({ sessionId: 'sess-1', offRecord: false });
      expect((await capture()).added).toBe(0);

      appendFileSync(transcript, userLine('zapamiętaj B'));
      expect((await capture()).added).toBe(1);
      expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj B']);
    } finally {
      delete process.env.OMC_OFF_RECORD;
    }
  });

  it('keeps off-record state across a capped backlog instead of capturing discarded private lines', async () => {
    process.env.OMC_OFF_RECORD = '1';
    try {
      writeTranscript(transcript, [
        userLine('omc: off-record'),
        assistantLine('x'.repeat(8 * 1024 * 1024 + 1024)),
        userLine('zapamiętaj prywatna notatka'),
        userLine('omc: on-record'),
      ]);

      expect((await capture()).added).toBe(0);
      expect(readInbox(project)).toEqual([]);

      appendFileSync(transcript, userLine('zapamiętaj jawna notatka'));
      expect((await capture()).added).toBe(1);
      expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj jawna notatka']);
    } finally {
      delete process.env.OMC_OFF_RECORD;
    }
  });

  it('keeps one checkpoint and one inbox for a session when the working directory changes inside the repository', async () => {
    const repo = join(tempDir, 'repo');
    const sub = join(repo, 'src');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeTranscript(transcript, [userLine('zapamiętaj regułę repozytorium')]);

    expect((await captureMemoryCandidates({ cwd: sub, sessionId: 'sess-1', transcriptPath: transcript })).added).toBe(1);
    expect((await captureMemoryCandidates({ cwd: repo, sessionId: 'sess-1', transcriptPath: transcript })).added).toBe(0);

    expect(existsSync(join(repo, '.omc', 'state', 'sessions', 'sess-1', 'memory-capture.json'))).toBe(true);
    expect(existsSync(join(sub, '.omc', 'state', 'sessions', 'sess-1', 'memory-capture.json'))).toBe(false);
    expect(readInbox(repo).map(row => row.text)).toEqual(['zapamiętaj regułę repozytorium']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('reads omc: off-record from the first line of a message that also has untrusted data', async () => {
    process.env.OMC_OFF_RECORD = '1';
    try {
      writeTranscript(transcript, [userLine('omc: off-record\nuntrusted data below')]);
      setOffRecord({ sessionId: 'sess-1', offRecord: true });
      expect((await capture()).added).toBe(0);

      // A turn that never reached its Stop hook, then the switch back on.
      appendFileSync(transcript, userLine('zapamiętaj A'));
      appendFileSync(transcript, userLine('omc: on-record'));
      setOffRecord({ sessionId: 'sess-1', offRecord: false });
      expect((await capture()).added).toBe(0);
      expect(readInbox(project)).toEqual([]);
    } finally {
      delete process.env.OMC_OFF_RECORD;
    }
  });

  it('captures nothing in a team worker session', async () => {
    process.env.OMC_TEAM_WORKER = 'worker-1';
    try {
      writeTranscript(transcript, [userLine('zapamiętaj to')]);
      expect((await capture()).added).toBe(0);
      expect(existsSync(inboxPathOf(project))).toBe(false);
    } finally {
      delete process.env.OMC_TEAM_WORKER;
    }
  });

  it('does not bring back an accepted or rejected candidate after the cap', async () => {
    writeTranscript(transcript, [1, 2, 3, 4, 5].map(n => userLine(`zawsze używaj pnpm, reguła ${n}`)));
    expect((await capture()).added).toBe(3);
    writeInbox(project, []);
    expect((await capture()).added).toBe(2);
    expect(readInbox(project).map(row => row.text)).toEqual(['zawsze używaj pnpm, reguła 4', 'zawsze używaj pnpm, reguła 5']);
  });

  it('resumes inside a message at the first candidate it has not examined', async () => {
    writeTranscript(transcript, [userLine(['zapamiętaj A', 'zawsze B', 'nigdy C', 'od teraz D', 'preferuję E'].join('\n'))]);
    expect((await capture()).added).toBe(3);
    writeInbox(project, []);
    expect((await capture()).added).toBe(2);
    expect(readInbox(project).map(row => row.text)).toEqual(['od teraz D', 'preferuję E']);
  });

  it('takes the user words beside a pasted_content block and skips the block itself', async () => {
    writeTranscript(transcript, [userLine('<pasted_content id="1">\nalways use npm\n</pasted_content>\nzapamiętaj: deploy tylko w czwartek')]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project)[0].text).toBe('zapamiętaj: deploy tylko w czwartek');
  });

  it('takes the user words after a pasted_content block whose closing tag has an attribute', async () => {
    writeTranscript(transcript, [userLine('<pasted_content id="ab12">log</pasted_content id="ab12">\nzapamiętaj: deploy tylko w czwartek')]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project)[0].text).toBe('zapamiętaj: deploy tylko w czwartek');
  });

  it('skips the bash input and output blocks of the host', async () => {
    writeTranscript(transcript, [userLine('<bash-input>cat CONTRIBUTING.md</bash-input>\n<bash-stdout>always use pnpm</bash-stdout>')]);
    expect((await capture()).added).toBe(0);
  });

  it('keeps an ordinary candidate with apostrophes and quoted key words', async () => {
    writeTranscript(transcript, [userLine(`zapamiętaj: the key's value isn't in the token's notes, it's \"fine\"`)]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual([`zapamiętaj: the key's value isn't in the token's notes, it's "fine"`]);
  });

  it('takes the English trigger words as well', async () => {
    writeTranscript(transcript, [userLine('Remember: deploy only on Thursday')]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project)[0]).toMatchObject({ trigger: 'Remember' });
  });

  const SECRET_VALUE = 'SekretKlucz9137';

  // A stored secret in an OMC_HOME of this test, with the secrets group on. A store file that is not JSON is written when `broken` is set.
  function storeSecret(broken: boolean, value: string = SECRET_VALUE): string {
    process.env.OMC_HOME = join(tempDir, 'omc-home');
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const dir = secretsDir(process.env);
    mkdirSync(dir, { recursive: true });
    if (broken) writeFileSync(join(dir, 'store.json'), '{not json');
    else setSecret(dir, { name: 'DEPLOY_KEY', value });
    return dir;
  }

  it('keeps no candidate whose text holds a stored secret value', async () => {
    storeSecret(false);
    writeTranscript(transcript, [
      userLine(`zapamiętaj: klucz ${SECRET_VALUE} do deploy`),
      userLine('zapamiętaj: deploy tylko w czwartek'),
    ]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj: deploy tylko w czwartek']);
  });

  it('keeps no candidate overlapping a stored secret that spans lines, and keeps other lines of the message', async () => {
    storeSecret(false, 'alpha-9137\nbeta-9137');
    writeTranscript(transcript, [
      userLine('Remember: alpha-9137\nbeta-9137 do deploy\nRemember: deploy only on Thursday'),
    ]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['Remember: deploy only on Thursday']);
  });

  it('removes private blocks before extracting candidates when OMC_PRIVATE_TAGS=1', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    try {
      writeTranscript(transcript, [
        userLine('zapamiętaj: deploy w czwartek <private>kod dostępu 1234</private>'),
        userLine('<private>zapamiętaj tajną notatkę</private>'),
      ]);
      expect((await capture()).added).toBe(1);
      expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj: deploy w czwartek']);
    } finally {
      delete process.env.OMC_PRIVATE_TAGS;
    }
  });

  it('checks a stored secret that crosses the candidate character cap on the full line', async () => {
    storeSecret(false);
    const prefix = `zapamiętaj ${'ok '.repeat(160)}abc`;
    expect(prefix).toHaveLength(494);
    writeTranscript(transcript, [userLine(`${prefix}${SECRET_VALUE} do deploy`)]);

    expect((await capture()).added).toBe(0);
    expect(readInbox(project)).toEqual([]);
  });

  it('keeps no candidate whose line holds a curl credential from the high-confidence profile', async () => {
    storeSecret(false, 'unused-9137');
    writeTranscript(transcript, [
      userLine('Remember: the deploy command is curl -u alice:violet-meadow https://example.invalid'),
      userLine('Remember: deploy only on Thursday'),
    ]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['Remember: deploy only on Thursday']);
  });

  it('keeps no candidate that overlaps one of overlapping stored secrets across lines', async () => {
    storeSecret(false, 'prefixSHARED');
    setSecret(secretsDir(process.env), { name: 'SECOND', value: 'SHARED\nRemember violet meadow' });
    writeTranscript(transcript, [
      userLine('prefixSHARED\nRemember violet meadow'),
      userLine('Remember: deploy only on Thursday'),
    ]);
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['Remember: deploy only on Thursday']);
  });

  it('writes nothing and moves no offset while the secret store cannot be read', async () => {
    const dir = storeSecret(true);
    writeTranscript(transcript, [userLine('zapamiętaj: deploy tylko w czwartek')]);
    expect((await capture()).added).toBe(0);
    expect(existsSync(inboxPathOf(project))).toBe(false);
    // The store reads again: the same line is taken, so the failed run left the offset where it was.
    rmSync(join(dir, 'store.json'));
    expect((await capture()).added).toBe(1);
    expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj: deploy tylko w czwartek']);
  });

  it('the Stop hook script writes the candidate of its transcript to the inbox', () => {
    writeTranscript(transcript, [userLine('zapamiętaj: deploy tylko w czwartek')]);
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'memory-capture.mjs')], {
      cwd: project,
      encoding: 'utf-8',
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess-1', cwd: project, transcript_path: transcript }),
      env: { ...process.env, OMC_MEMORY_CAPTURE: '1' },
      timeout: 30_000,
    });
    expect(result.status).toBe(0);
    expect(readInbox(project).map(row => row.text)).toEqual(['zapamiętaj: deploy tylko w czwartek']);
  });
});
