import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notesPath, readUtterances } from '../../meetings/transcript.js';
import { buildOptInTools } from '../opt-in-tools.js';

const saved = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = join(mkdtempSync(join(tmpdir(), 'omc-meet-tool-')), 'claude');
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
});

function meetingsTool(env: Record<string, string | undefined>) {
  return buildOptInTools(env).find((tool) => tool.name === 'meetings');
}

describe('meetings tool registration', () => {
  it('is registered only when OMC_MEETINGS=1 and the meetings group is named', () => {
    expect(meetingsTool({})).toBeUndefined();
    expect(meetingsTool({ OMC_ENABLE_TOOLS: 'meetings' })).toBeUndefined();
    expect(meetingsTool({ OMC_MEETINGS: '1' })).toBeUndefined();
    expect(meetingsTool({ OMC_MEETINGS: '0', OMC_ENABLE_TOOLS: 'meetings' })).toBeUndefined();
    expect(meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' })?.category).toBe('meetings');
  });

  it('is removed by OMC_DISABLE_TOOLS=meetings even when enabled', () => {
    expect(meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings', OMC_DISABLE_TOOLS: 'meetings' })).toBeUndefined();
  });
});

describe('meetings tool actions', () => {
  it('adds utterances, reports status, stops, and refuses utterances after stop', async () => {
    const tool = meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' });
    if (!tool) throw new Error('meetings tool not registered');
    const run = async (args: Record<string, unknown>) => tool.handler(args);

    const added = await run({ action: 'add', id: 't1', speaker: 'Ana', text: 'hello' });
    expect(added.isError).toBeFalsy();

    const status = await run({ action: 'status', id: 't1' });
    expect(JSON.parse(status.content[0].text)).toEqual({ utterances: 1, ended: false });

    await run({ action: 'stop', id: 't1' });
    const after = await run({ action: 'status', id: 't1' });
    expect(JSON.parse(after.content[0].text)).toEqual({ utterances: 1, ended: true });

    const refused = await run({ action: 'add', id: 't1', speaker: 'Ana', text: 'late' });
    expect(refused.isError).toBe(true);
  });

  it('says so when a meeting has no notes yet', async () => {
    const tool = meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' });
    if (!tool) throw new Error('meetings tool not registered');
    const result = await tool.handler({ action: 'notes', id: 't2' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/no notes yet/);
  });

  it('returns the notes file framed as untrusted content, so the notes text never reaches the model unframed', async () => {
    const tool = meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' });
    if (!tool) throw new Error('meetings tool not registered');
    mkdirSync(dirname(notesPath('t3')), { recursive: true });
    writeFileSync(notesPath('t3'), '## Decisions\nShip on Friday.\n');
    const result = await tool.handler({ action: 'notes', id: 't3' });
    expect(result.content[0].text).toContain('Ship on Friday.');
    expect(result.content[0].text).toContain('UNTRUSTED');
  });

  it('stores the text of an add, not only the counter', async () => {
    const tool = meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' });
    if (!tool) throw new Error('meetings tool not registered');
    await tool.handler({ action: 'add', id: 't4', speaker: 'Ana', text: 'stored line' });
    expect(readUtterances('t4')).toEqual([expect.objectContaining({ speaker: 'Ana', text: 'stored line' })]);
  });

  it('rejects an unknown action and a bad meeting id', async () => {
    const tool = meetingsTool({ OMC_MEETINGS: '1', OMC_ENABLE_TOOLS: 'meetings' });
    if (!tool) throw new Error('meetings tool not registered');
    expect((await tool.handler({ action: 'join', id: 't1' })).isError).toBe(true);
    expect((await tool.handler({ action: 'status', id: '../x' })).isError).toBe(true);
  });
});
