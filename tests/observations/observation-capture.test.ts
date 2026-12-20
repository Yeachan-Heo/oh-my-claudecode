import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureObservation, eventFromPayload } from '../../scripts/lib/observation-capture.mjs';
import { closeEvents, eventsDbPath, openEvents, pendingEvents } from '../../scripts/lib/observation-store.mjs';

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
      tool_response: { exit_code: 0, stdout: 'ok <private>tajne</private> key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA' },
    }, 1000);

    expect(event).toMatchObject({ session: 's1', ts: 1000, tool: 'Bash', command: 'npm test', exit_code: 0 });
    expect(event!.result_tail).not.toContain('tajne');
    expect(event!.result_tail).not.toContain('AAAAAAAAAAAAAAAAAAAA');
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
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { exit_code: 1 } },
      { env: ON, directory, omcRoot, isOff: notOff },
    );

    expect(stored).toBe(true);
    const db = openEvents(omcRoot, { create: false });
    try {
      const rows = pendingEvents(db!, 's1', 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tool: 'Bash', command: 'npm test', exit_code: 1 });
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
});
