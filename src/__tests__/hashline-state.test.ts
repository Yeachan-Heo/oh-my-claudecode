import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotTag } from '../../scripts/lib/edit-apply.mjs';
import { hashlineForRead, hashlineTagLine } from '../../scripts/lib/hashline-state.mjs';

const INJECTOR = fileURLToPath(new URL('../../scripts/post-tool-rules-injector.mjs', import.meta.url));
const CONTEXT_LIMIT_CHARS = 9000;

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

describe('hashlineForRead', () => {
  it('tags a file with a UTF-8 BOM by the text edit_file checks, which has no BOM', () => {
    writeFileSync(join(root, 'a.txt'), '\uFEFFx\n');
    expect(hashlineForRead({ displayPath: 'a.txt', filePath: join(root, 'a.txt') })).toBe(`[a.txt#${snapshotTag('x\n')}]`);
  });

  it('gives no tag for a file over 4 MB, a directory and a missing file', () => {
    writeFileSync(join(root, 'big.txt'), Buffer.alloc(4 * 1024 * 1024 + 1, 'x'));
    mkdirSync(join(root, 'dir.txt'));
    for (const name of ['big.txt', 'dir.txt', 'missing.txt']) {
      expect(hashlineForRead({ displayPath: name, filePath: join(root, name) }), name).toBe('');
    }
  });
});

describe('post-tool-rules-injector with OMC_HASHLINE', () => {
  const run = (env: Record<string, string | undefined>, tool = 'Read', file = 'a.txt') => {
    if (!existsSync(join(root, 'a.txt'))) writeFileSync(join(root, 'a.txt'), '1\n2\n3\n');
    const input = JSON.stringify({
      tool_name: tool,
      tool_input: { file_path: file, offset: 1, limit: 2 },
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
  const context = (output: ReturnType<typeof run>) => output.hookSpecificOutput?.additionalContext ?? '';

  it('puts the tag line first, and the directory context follows it', () => {
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
    writeFileSync(join(root, 'sub', 'README.md'), 'Directory note for the reader.\n');
    const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt'));
    const tag = `[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`;
    expect(text.startsWith(`${tag}\n\n`), text).toBe(true);
    expect(text.slice(tag.length)).toContain('Directory note for the reader.');
  });

  it('keeps the whole context within the 9000-character limit, whatever the size of the directory note', () => {
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
    // The note sizes sweep the boundary where the note fits the limit alone but not beside the tag line.
    for (let size = 8800; size <= 9000; size += 10) {
      writeFileSync(join(root, 'sub', 'README.md'), `${'n'.repeat(size)}\n`);
      const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt'));
      expect(text.length, `note of ${size} characters`).toBeLessThanOrEqual(CONTEXT_LIMIT_CHARS);
      expect(text.startsWith(`[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`), `note of ${size} characters`).toBe(true);
    }
  });

  it('adds no tag line without the switch, for a Write or an Edit, or for a file that cannot be tagged', () => {
    expect(context(run({ OMC_HASHLINE: undefined }))).not.toContain('#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Write'))).not.toContain('[a.txt#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Edit'))).not.toContain('[a.txt#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'missing.txt'))).not.toContain('#');
    mkdirSync(join(root, 'dir.txt'));
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'dir.txt'))).not.toContain('[dir.txt#');
  });

  it.skipIf(process.platform === 'win32')('gives no tag line for a named pipe', () => {
    spawnSync('mkfifo', [join(root, 'pipe.txt')]);
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'pipe.txt'))).not.toContain('[pipe.txt#');
  });

});
