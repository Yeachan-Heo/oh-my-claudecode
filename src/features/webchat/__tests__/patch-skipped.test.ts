import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseWebchatAnswer, skippedMessage } from '../patch.js';
import { runWebchatLoop, type WebchatRunIo } from '../run.js';

const VALID = 'src/a.ts\n```ts\nexport const a = 1;\n```\n';

describe('parseWebchatAnswer lists the blocks it skips', () => {
  it.each([
    'File: package.json',
    '**File:** package.json',
    'Update package.json:',
    'package.json - updated',
    'src/a.ts - updated',
    '[package.json](package.json)',
    'package.json.',
  ])('keeps the valid block and lists the block under %j', (above) => {
    const { blocks, skipped } = parseWebchatAnswer(`${VALID}\n${above}\n\`\`\`json\n{}\n\`\`\`\n`);
    expect(blocks.map((block) => block.path)).toEqual(['src/a.ts']);
    expect(skipped).toEqual([{ line: 7, above }]);
  });

  it('lists a block on the first line, with no line above it', () => {
    const { blocks, skipped } = parseWebchatAnswer('```json\n{}\n```\n');
    expect(blocks).toEqual([]);
    expect(skipped).toEqual([{ line: 1, above: null }]);
  });

  it('lists a block under a blank line, with an empty line above it', () => {
    const { skipped } = parseWebchatAnswer('Here it is:\n\n```ts\nx\n```\n');
    expect(skipped).toEqual([{ line: 3, above: '' }]);
  });

  it('cuts the line above to 80 characters', () => {
    const { skipped } = parseWebchatAnswer(`${'a '.repeat(60)}\n\`\`\`\nx\n\`\`\`\n`);
    expect(skipped).toEqual([{ line: 2, above: `${'a '.repeat(40)}...` }]);
  });

  it('replaces control characters in the line above with spaces', () => {
    const { skipped } = parseWebchatAnswer('Note\u001b[31m here\n```\nx\n```\n');
    expect(skipped).toEqual([{ line: 2, above: 'Note [31m here' }]);
  });

  it('masks a secret in the line above', () => {
    const { skipped } = parseWebchatAnswer('api_key: abcdefghijk1.\n```\nx\n```\n');
    expect(skipped[0].above).toContain('[REDACTED]');
    expect(skipped[0].above).not.toContain('abcdefghijk1');
  });

  it('names the line and the line above in the warning', () => {
    expect(skippedMessage({ line: 7, above: 'File: package.json' })).toBe(
      'line 7: block skipped, the line above is not a path: "File: package.json"',
    );
    expect(skippedMessage({ line: 1, above: null })).toBe('line 1: block skipped, there is no line above the fence to name a path');
  });
});

describe('runWebchatLoop warns about skipped blocks', () => {
  it('logs a warning for the skipped block and still offers the valid one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-webchat-skip-'));
    try {
      const answer = `${VALID}File: package.json\n\`\`\`json\n{}\n\`\`\`\n`;
      const logs: string[] = [];
      const io: WebchatRunIo = {
        buildPack: () => 'pack',
        copyClipboard: () => 'clipboard',
        readClipboard: vi.fn().mockReturnValueOnce('').mockReturnValue(answer),
        fileSignature: () => 'files',
        nextLine: async () => 'no',
        log: (line) => logs.push(line),
        sleep: async () => {},
      };
      await runWebchatLoop(root, io, { intervalMs: 0, maxPolls: 2 });
      expect(logs).toContain('Warning: line 6: block skipped, the line above is not a path: "File: package.json"');
      expect(logs).toContain('  create: src/a.ts');
      expect(logs).toContain('Skipped.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
