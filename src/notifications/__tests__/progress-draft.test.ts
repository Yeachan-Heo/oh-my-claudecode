import { describe, expect, it } from 'vitest';
import { formatProgressDraft, progressLines } from '../progress-draft.js';

const toolRow = (n: number, arg: string) => ({ kind: 'tool', tool: 'Bash', arg: `${arg}-${n}` });

describe('progress draft text', () => {
  it('shows the last eight tool lines when a turn has twenty', () => {
    const rows = Array.from({ length: 20 }, (_, i) => toolRow(i + 1, 'npm test'));
    const lines = formatProgressDraft(rows).split('\n');
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('Bash npm test-13');
    expect(lines[7]).toBe('Bash npm test-20');
  });

  it('cuts a 300-character line to 120 characters and keeps the end of the path', () => {
    const path = `${'deep/'.repeat(57)}final/file.ts`;
    expect(`Read ${path}`.length).toBeGreaterThanOrEqual(300);
    const [line] = formatProgressDraft([{ kind: 'tool', tool: 'Read', arg: path }]).split('\n');
    expect(line).toHaveLength(120);
    expect(line.endsWith('final/file.ts')).toBe(true);
    expect(line).toContain('…');
  });

  it('leaves a short line as it is', () => {
    expect(formatProgressDraft([{ kind: 'tool', tool: 'Edit', arg: 'src/a.ts' }])).toBe('Edit src/a.ts');
  });

  it('draws only tool rows; start, end and error rows add no line', () => {
    const rows = [
      { kind: 'start' },
      toolRow(1, 'ls'),
      { kind: 'end', text: 'done' },
      { kind: 'error', error: 'rate_limit' },
    ];
    expect(progressLines(rows)).toEqual(['Bash ls-1']);
  });

  it('returns an empty draft for a turn with no tool rows', () => {
    expect(formatProgressDraft([{ kind: 'start' }])).toBe('');
  });
});
