import { describe, expect, it } from 'vitest';
import { bridgeContext, isOmcTool } from '../../scripts/lib/memory-bridge.mjs';
import { observationIndexLines } from '../../scripts/lib/observation-index.mjs';
import { memRowId } from '../../scripts/lib/observation-store.mjs';

const HOME = '/home/tester';
const ON = { OMC_OBSERVATIONS: '1' };
const REFERENCE = '/repo/.omc/state/observations/events.db';

function row(id: number, title: string, type = 'decision') {
  return { id, session: 's1', ts: Date.UTC(2026, 11, 18, 10, id % 60), type, title, narrative: 'n', files: 'src/a.ts', concepts: 'auth' };
}

describe('observation index block', () => {
  it('lists the newest rows first and stays within the byte budget', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(100 - i, `Observation title number ${i} with some words to make it longer`));

    const text = observationIndexLines(rows, { maxBytes: 2000, reference: REFERENCE });

    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(2000);
    const newest = memRowId('observation', REFERENCE, 100);
    const older = memRowId('observation', REFERENCE, 99);
    expect(text.indexOf(newest)).toBeGreaterThan(-1);
    expect(text.indexOf(newest)).toBeLessThan(text.indexOf(older));
  });

  it('keeps the header line and omits rows that do not fit', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i + 1, 'x'.repeat(200)));

    const text = observationIndexLines(rows, { maxBytes: 1000, reference: REFERENCE });

    expect(text.split('\n')[0]).toContain('OBSERVATION INDEX');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1000);
  });
});

describe('memory bridge (PreToolUse)', () => {
  const rows = [row(7, 'user role is backend engineer', 'role')];
  const memoryFile = `${HOME}/.claude/projects/-tmp-x/memory/user_role.md`;

  it('adds the index with the evidence frame first when a native memory file is read', () => {
    const context = bridgeContext({ toolName: 'Read', toolInput: { file_path: memoryFile }, env: ON, home: HOME, rows });

    expect(context).not.toBeNull();
    expect(context!.startsWith('<observation-evidence')).toBe(true);
    expect(context!.length).toBeLessThanOrEqual(10000);
    expect(context).toContain('user role is backend engineer');
  });

  it('adds nothing for a read of a project source file', () => {
    expect(bridgeContext({ toolName: 'Read', toolInput: { file_path: '/repo/src/a.ts' }, env: ON, home: HOME, rows })).toBeNull();
  });

  it('adds the index for a Bash command that lists the native memory folder', () => {
    const context = bridgeContext({
      toolName: 'Bash',
      toolInput: { command: `ls ${HOME}/.claude/projects/-tmp-x/memory` },
      env: ON,
      home: HOME,
      rows,
    });

    expect(context).not.toBeNull();
  });

  it('adds the index for a memory tool of another server', () => {
    expect(bridgeContext({ toolName: 'mcp__notes__memory_search', toolInput: {}, env: ON, home: HOME, rows })).not.toBeNull();
  });

  it('adds nothing for an OMC memory tool', () => {
    expect(isOmcTool('mcp__plugin_oh-my-claudecode_t__mem_search')).toBe(true);
    expect(bridgeContext({ toolName: 'mcp__plugin_oh-my-claudecode_t__mem_search', toolInput: {}, env: ON, home: HOME, rows })).toBeNull();
  });

  it('adds nothing without the switch', () => {
    expect(bridgeContext({ toolName: 'Read', toolInput: { file_path: memoryFile }, env: {}, home: HOME, rows })).toBeNull();
  });
});
