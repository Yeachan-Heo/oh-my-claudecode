import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotTag } from '../../scripts/lib/edit-apply.mjs';
import { hashlineTagLine, recordHashlineView, unseenLines } from '../../scripts/lib/hashline-state.mjs';

const INJECTOR = fileURLToPath(new URL('../../scripts/post-tool-rules-injector.mjs', import.meta.url));

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hashline-state-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('hashlineTagLine', () => {
  it('is the path and the snapshot tag in the header form', () => {
    expect(hashlineTagLine('src/a.ts', 'x\n')).toBe(`[src/a.ts#${snapshotTag('x\n')}]`);
  });

  it('keeps the tag whole and cuts the path from the left when the line would pass 120 characters', () => {
    const line = hashlineTagLine(`${'d/'.repeat(100)}a.ts`, 'x\n');
    expect(line.length).toBeLessThanOrEqual(120);
    expect(line.endsWith(`#${snapshotTag('x\n')}]`)).toBe(true);
  });
});

describe('unseenLines', () => {
  it('without a view record refuses only anchors on lines longer than 2000 characters', () => {
    const text = `short\n${'x'.repeat(2001)}\n`;
    expect(unseenLines({ cwd: root, sessionId: 's1', filePath: join(root, 'a.txt'), text, lines: [1, 2] })).toEqual([2]);
  });

  it('with a view record refuses the anchors outside the viewed range', () => {
    recordHashlineView({ cwd: root, sessionId: 's1', filePath: join(root, 'a.txt'), offset: 1, limit: 2 });
    const text = '1\n2\n3\n';
    expect(unseenLines({ cwd: root, sessionId: 's1', filePath: join(root, 'a.txt'), text, lines: [2, 3] })).toEqual([3]);
  });

  it('with a view record without a limit sees the whole file from the offset', () => {
    recordHashlineView({ cwd: root, sessionId: 's1', filePath: join(root, 'a.txt'), offset: 2 });
    const text = '1\n2\n3\n';
    expect(unseenLines({ cwd: root, sessionId: 's1', filePath: join(root, 'a.txt'), text, lines: [1, 3] })).toEqual([1]);
  });
});

describe('post-tool-rules-injector with OMC_HASHLINE', () => {
  const run = (env: Record<string, string | undefined>) => {
    writeFileSync(join(root, 'a.txt'), '1\n2\n3\n');
    const input = JSON.stringify({
      tool_name: 'Read',
      tool_input: { file_path: 'a.txt', offset: 1, limit: 2 },
      session_id: 's2',
      cwd: root,
    });
    const result = spawnSync(process.execPath, [INJECTOR], {
      input,
      env: { ...process.env, DISABLE_OMC: '', ...env },
      encoding: 'utf8',
    });
    return JSON.parse(result.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
  };

  it('puts the tag line first and records the viewed range with mode 0600', () => {
    const output = run({ OMC_HASHLINE: '1' });
    expect(output.hookSpecificOutput?.additionalContext?.startsWith(`[a.txt#${snapshotTag('1\n2\n3\n')}]`)).toBe(true);
    const record = join(root, '.omc', 'state', 'hashline', 's2');
    const [recordFile] = readdirSync(record);
    expect(JSON.parse(readFileSync(join(record, recordFile), 'utf8')).ranges).toEqual([[1, 2]]);
    expect(statSync(join(record, recordFile)).mode & 0o777).toBe(0o600);
  });

  it('adds no tag line without the switch', () => {
    const output = run({ OMC_HASHLINE: undefined });
    expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('#');
  });
});
