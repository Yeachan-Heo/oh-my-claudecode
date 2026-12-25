import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureObservation, eventFromPayload } from '../../scripts/lib/observation-capture.mjs';
import { closeEvents, eventsDbPath, openEvents, pendingEvents } from '../../scripts/lib/observation-store.mjs';
import { secretsDir, setSecret } from '../../scripts/lib/secret-store.mjs';

const ON = { OMC_OBSERVATIONS: '1' };
const notOff = async () => false;

describe('observation capture (PostToolUse, no model call)', () => {
  let root: string;
  let directory: string;
  let omcRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-obs-capture-'));
    directory = join(root, 'project');
    omcRoot = join(root, 'project', '.omc');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('builds a compact event with private text removed and secrets masked', () => {
    const event = eventFromPayload({
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { stdout: 'ok <private>tajne</private> key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA', stderr: '', interrupted: false, isImage: false },
    }, 1000);

    expect(event).toMatchObject({ session: 's1', ts: 1000, tool: 'Bash', command: 'npm test', exit_code: null });
    expect(event!.result_tail).toContain('ok');
    expect(event!.result_tail).not.toContain('tajne');
    expect(event!.result_tail).not.toContain('AAAAAAAAAAAAAAAAAAAA');
  });

  it('takes the result tail from the stdout and stderr text, not from the JSON of the response', () => {
    const event = eventFromPayload({
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'make' },
      tool_response: { stdout: `${'x'.repeat(1000)}\nFAILED at step 4`, stderr: 'boom', interrupted: false, isImage: false },
    }, 1);

    expect(event!.result_tail.endsWith('FAILED at step 4\nboom')).toBe(true);
    expect(event!.result_tail).not.toContain('isImage');
  });

  it('reads the result of a text-block response from its text blocks', () => {
    const event = eventFromPayload({
      session_id: 's1',
      tool_name: 'mcp__notes__read',
      tool_input: {},
      tool_response: { content: [{ type: 'text', text: 'first' }, { type: 'image', data: 'AAAA' }, { type: 'text', text: 'last line' }] },
    }, 1);

    expect(event!.result_tail).toBe('first\nlast line');
  });

  it('keeps the command at 300 characters and the result tail at 300 characters', () => {
    const event = eventFromPayload({
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'echo '.repeat(200) },
      tool_response: { stdout: 'out '.repeat(200) },
    }, 1);

    expect(event!.command).toHaveLength(300);
    expect(event!.result_tail).toHaveLength(300);
  });

  it('returns no event for a payload without a tool name', () => {
    expect(eventFromPayload({ session_id: 's1', tool_input: {} }, 1)).toBeNull();
    expect(eventFromPayload(null, 1)).toBeNull();
  });

  it('stores nothing and creates no store without the switch', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: {} },
      { env: {}, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(false);
    expect(existsSync(eventsDbPath(omcRoot))).toBe(false);
  });

  it('stores one event with the switch on', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'boom', stderr: '', interrupted: false, isImage: false } },
      { env: ON, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const rows = pendingEvents(db!, 's1', 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tool: 'Bash', command: 'npm test', exit_code: null, result_tail: 'boom' });
    } finally {
      closeEvents(db);
    }
  });

  it('stores nothing for an off-record session', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: {} },
      { env: ON, directory, omcRoot, isOff: async () => true },
    );

    expect(stored).toBe(false);
    expect(existsSync(eventsDbPath(omcRoot))).toBe(false);
  });

  it('resolves to false, and does not throw, when the state directory cannot be created', async () => {
    writeFileSync(join(root, 'not-a-dir'), 'x');
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: {} },
      { env: ON, directory, omcRoot: join(root, 'not-a-dir'), isOff: notOff },
    );

    expect(stored).toBe(false);
  });

  it('removes a private block longer than the read window before the window is cut', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'cat notes.txt' }, tool_response: { stdout: `<private>${'A'.repeat(5000)}B-secret-end</private> tail-ok`, stderr: '', interrupted: false, isImage: false } },
      { env: ON, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const [row] = pendingEvents(db!, 's1', 10);
      expect(row.result_tail).toBe(' tail-ok');
    } finally {
      closeEvents(db);
    }
  });

  it('masks a credential in the text of a Read response, where JSON escapes would hide it', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/p/cfg.json' }, tool_response: { type: 'text', file: { filePath: '/p/cfg.json', content: '{"access_token": "ya29.shortvalue"}', numLines: 1, startLine: 1, totalLines: 1 } } },
      { env: ON, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const [row] = pendingEvents(db!, 's1', 10);
      expect(row.result_tail).toBe('{"access_token": "[REDACTED]"}');
    } finally {
      closeEvents(db);
    }
  });

  it('masks an AWS key at the start of a line in the text of a Grep response', async () => {
    const stored = await captureObservation(
      { session_id: 's1', tool_name: 'Grep', tool_input: { pattern: 'AKIA' }, tool_response: { mode: 'content', numFiles: 1, content: 'first line\nAKIAIOSFODNN7EXAMPLE', numLines: 2 } },
      { env: ON, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const [row] = pendingEvents(db!, 's1', 10);
      expect(row.result_tail).toBe('first line\nAKIA[REDACTED]');
    } finally {
      closeEvents(db);
    }
  });
});

// A value that no credential pattern matches: only the stored secret literal masks it.
const STORED_VALUE = 'kot-zielony-7731-KLUCZ';

describe('observation capture with the secrets group on', () => {
  let root: string;
  let omcRoot: string;
  let saved: Record<'OMC_HOME' | 'OMC_ENABLE_TOOLS', string | undefined>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-obs-secrets-'));
    omcRoot = join(root, 'project', '.omc');
    saved = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
    process.env.OMC_HOME = join(root, 'home');
    process.env.OMC_ENABLE_TOOLS = 'secrets';
  });

  afterEach(() => {
    for (const key of ['OMC_HOME', 'OMC_ENABLE_TOOLS'] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('masks a stored secret in the result, the command and the paths over the whole text, before each cut', async () => {
    setSecret(secretsDir(), { name: 'KOT_TAJNY', value: STORED_VALUE });
    // The value starts at index 60 of the output and the 300-character tail starts at index 55: the value straddles the cut.
    const stdout = `${'.'.repeat(60)}${STORED_VALUE}${'.'.repeat(285)}`;
    const stored = await captureObservation(
      {
        session_id: 's1',
        tool_name: 'Bash',
        tool_input: { command: `${'.'.repeat(290)}${STORED_VALUE}`, file_path: `/p/${STORED_VALUE}.txt` },
        tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
      },
      { env: ON, directory: join(root, 'project'), omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const [row] = pendingEvents(db!, 's1', 10);
      expect(row.result_tail).toBe(`${'.'.repeat(5)}[REDACTED]${'.'.repeat(285)}`);
      expect(row.command).toBe(`${'.'.repeat(290)}[REDACTED]`);
      expect(row.paths).toBe('/p/[REDACTED].txt');
      expect(JSON.stringify(row)).not.toContain('KLUCZ');
    } finally {
      closeEvents(db);
    }
  });

  it('keeps no text of a call while the secret store cannot be read', async () => {
    mkdirSync(secretsDir(), { recursive: true });
    writeFileSync(join(secretsDir(), 'store.json'), '{ "version": 1, "entries": [');
    const stored = await captureObservation(
      {
        session_id: 's1',
        tool_name: 'Bash',
        tool_input: { command: `echo ${STORED_VALUE}`, file_path: '/p/a.txt' },
        tool_response: { stdout: `out ${STORED_VALUE}`, stderr: '', interrupted: false, isImage: false },
      },
      { env: ON, directory: join(root, 'project'), omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const [row] = pendingEvents(db!, 's1', 10);
      expect(row).toMatchObject({ tool: 'Bash', command: null, paths: null, exit_code: null, result_tail: '' });
      expect(JSON.stringify(row)).not.toContain('KLUCZ');
    } finally {
      closeEvents(db);
    }
  });
});
