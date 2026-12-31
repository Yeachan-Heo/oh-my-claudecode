import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snapshotTag } from '../../../scripts/lib/edit-apply.mjs';
import { hashlineForRead } from '../../../scripts/lib/hashline-state.mjs';
import { atomicReplaceUserFileSync } from '../../lib/atomic-write.js';
import { getSgModule } from '../ast-tools.js';
import { editTools } from '../edit-tools.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

vi.mock('../ast-tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ast-tools.js')>();
  return { ...actual, getSgModule: vi.fn(actual.getSgModule) };
});

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return { ...actual, atomicReplaceUserFileSync: vi.fn(actual.atomicReplaceUserFileSync) };
});

// A case-only rename is possible only where the file system tells names apart by case.
const CASE_SENSITIVE = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'edit-case-'));
  try {
    writeFileSync(join(dir, 'probe.txt'), '');
    return !existsSync(join(dir, 'PROBE.txt'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

// The real getSgModule, for the tests that run a step between the read and the write (the parse check is the step before the write).
const actualGetSgModule = async () => (await vi.importActual<typeof import('../ast-tools.js')>('../ast-tools.js')).getSgModule;

// The real atomicReplaceUserFileSync, for the test that changes a file while an earlier section is being written.
const actualAtomicReplace = async () =>
  (await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js')).atomicReplaceUserFileSync;

let outside = '';

beforeEach(() => {
  sandbox.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'edit-tools-')));
  outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'edit-outside-')));
});

afterEach(() => {
  delete process.env.OMC_SESSION_ID;
  rmSync(sandbox.root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

async function edit(input: string, dry_run?: boolean): Promise<{ text: string; isError: boolean }> {
  const tool = editTools.find((t) => t.name === 'edit_file');
  if (!tool) throw new Error('edit_file is not registered');
  const result = await tool.handler({ input, dry_run });
  return { text: result.content[0].text, isError: result.isError === true };
}

const file = (name: string) => join(sandbox.root, name);

describe('edit_file', () => {
  it('is one tool named edit_file', () => {
    expect(editTools.map((t) => t.name)).toEqual(['edit_file']);
  });

  it('writes a hashline edit and returns the fresh tag', async () => {
    writeFileSync(file('a.txt'), '1\n2\n3\n');
    const tag = snapshotTag('1\n2\n3\n');
    const result = await edit(`[a.txt#${tag}]\nPUT 2.=2:\n+dwa`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('1\ndwa\n3\n');
    expect(result.text).toContain(`[a.txt#${snapshotTag('1\ndwa\n3\n')}]`);
  });

  it('refuses a stale tag and names the current tag, without writing', async () => {
    writeFileSync(file('a.txt'), '1\n2\n3\n');
    const tag = snapshotTag('1\n2\n3\n');
    writeFileSync(file('a.txt'), '1\nchanged\n3\n');
    const result = await edit(`[a.txt#${tag}]\nPUT 2.=2:\n+dwa`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('stale_tag');
    expect(result.text).toContain(snapshotTag('1\nchanged\n3\n'));
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('1\nchanged\n3\n');
  });

  it('writes nothing when a later section fails', async () => {
    writeFileSync(file('a.txt'), 'x\n');
    writeFileSync(file('b.txt'), 'y\n');
    const result = await edit(
      `[a.txt#${snapshotTag('x\n')}]\nPUT 1.=1:\n+changed\n[b.txt#${snapshotTag('y\n')}]\nPUT 9.=9:\n+z`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('out_of_range');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('x\n');
  });

  it('refuses a range past the end of the file before it expands the range', async () => {
    const text = '1\n2\n3\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nCUT 1.=1000000000`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('out_of_range');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe(text);
  });

  it('describes the backslash escape for a source row that starts with [', () => {
    const tool = editTools.find((t) => t.name === 'edit_file');
    expect(tool?.description).toContain('starts with @@: or [ is written with one more leading backslash');
  });

  it('shows the result and writes nothing with dry_run', async () => {
    writeFileSync(file('a.txt'), '1\n2\n');
    const result = await edit(`[a.txt#${snapshotTag('1\n2\n')}]\nPUT 2.=2:\n+dwa`, true);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('1\n2\n');
  });

  it('applies the find format to a file', async () => {
    writeFileSync(file('a.txt'), '1\n2\n3\n');
    const result = await edit('@@:open a.txt\n@@:find\n2\n@@:rep\ndwa');
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('1\ndwa\n3\n');
  });

  it('refuses a file outside the project', async () => {
    const result = await edit('[/etc/hostname#AAAA]\nPUT 1.=1:\n+x');
    expect(result.isError).toBe(true);
  });

  it('refuses a symbolic link that points outside the project', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(join(outside, 'secret.txt'), file('link.txt'));
    const result = await edit(`[link.txt#${snapshotTag('secret\n')}]\nPUT 1.=1:\n+x`);
    expect(result.isError).toBe(true);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret\n');
  });

  it('refuses a named pipe', async () => {
    execFileSync('mkfifo', [file('pipe')]);
    const result = await edit('[pipe#AAAA]\nPUT 1.=1:\n+x');
    expect(result.isError).toBe(true);
  });

  it('refuses a file that is not UTF-8 with invalid_utf8', async () => {
    writeFileSync(file('bin.dat'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    const result = await edit('[bin.dat#AAAA]\nPUT 1.=1:\n+x');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('invalid_utf8');
  });

  it('refuses an edit that makes a TypeScript file unparsable, with BEFORE and AFTER', async () => {
    writeFileSync(file('a.ts'), 'export const a = 1;\n');
    const result = await edit(`[a.ts#${snapshotTag('export const a = 1;\n')}]\nPUT 1.=1:\n+export const a = 1;}`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('parse');
    expect(result.text).toContain('BEFORE');
    expect(result.text).toContain('AFTER');
    expect(readFileSync(file('a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });

  it('skips the parse check with a note when the parser is missing', async () => {
    writeFileSync(file('a.ts'), 'export const a = 1;\n');
    vi.mocked(getSgModule).mockResolvedValueOnce(null);
    const result = await edit(`[a.ts#${snapshotTag('export const a = 1;\n')}]\nPUT 1.=1:\n+export const a = 1;}`);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('parse check skipped');
  });

  it('deletes a markdown block from a heading to the next heading of the same or higher level', async () => {
    const text = '# A\nx\n## B\ny\n# C\n';
    writeFileSync(file('doc.md'), text);
    const result = await edit(`[doc.md#${snapshotTag(text)}]\nCUT 3*`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('doc.md'), 'utf8')).toBe('# A\nx\n# C\n');
  });

  it('replaces a markdown block with a body', async () => {
    const text = '# A\nx\n## B\ny\n# C\n';
    writeFileSync(file('doc.md'), text);
    const result = await edit(`[doc.md#${snapshotTag(text)}]\nPUT 1*:\n+# Z`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('doc.md'), 'utf8')).toBe('# Z\n# C\n');
  });

  it('refuses a block on a line that is not a heading with ambiguous_boundary', async () => {
    const text = '# A\nx\n';
    writeFileSync(file('doc.md'), text);
    const result = await edit(`[doc.md#${snapshotTag(text)}]\nCUT 2*`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('ambiguous_boundary');
  });

  it('deletes a TypeScript block that starts on the line with the opener', async () => {
    const text = 'function f() {\n  return 1;\n}\nconst y = 2;\n';
    writeFileSync(file('a.ts'), text);
    const result = await edit(`[a.ts#${snapshotTag(text)}]\nCUT 1*`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.ts'), 'utf8')).toBe('const y = 2;\n');
  });

  it('refuses a line that has no block to take with ambiguous_boundary', async () => {
    const text = 'const y = 2;\n\n';
    writeFileSync(file('a.ts'), text);
    const result = await edit(`[a.ts#${snapshotTag(text)}]\nCUT 1*`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('ambiguous_boundary');
  });

  it('refuses an anchor on a line longer than 2000 characters with unseen_lines', async () => {
    const text = `short\n${'x'.repeat(2001)}\n`;
    writeFileSync(file('a.txt'), text);
    const refused = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 2.=2:\n+x`);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('unseen_lines');
    const allowed = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 1.=1:\n+x`);
    expect(allowed.isError).toBe(false);
  });

  it('applies an anchor on a short line that no Read showed: the tag is the only hashline check', async () => {
    // A Read records no view of its lines (hashline-state.mjs), so nothing refuses this anchor.
    const text = '1\n2\n3\n';
    writeFileSync(file('a.txt'), text);
    delete process.env.OMC_SESSION_ID;
    const hook = fileURLToPath(new URL('../../../scripts/post-tool-rules-injector.mjs', import.meta.url));
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.txt', offset: 1, limit: 2 }, session_id: 'hook-session', cwd: sandbox.root }),
      env: { ...process.env, DISABLE_OMC: '', OMC_HASHLINE: '1' },
      encoding: 'utf8',
    });
    const applied = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 3.=3:\n+x`);
    expect(applied.isError).toBe(false);
  });

  it('renames a file that a section names with MV alone, and keeps its content', async () => {
    const text = 'kept\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nMV b.txt`);
    expect(result.isError).toBe(false);
    expect(existsSync(file('a.txt'))).toBe(false);
    expect(readFileSync(file('b.txt'), 'utf8')).toBe(text);
    expect(result.text).toContain('moved a.txt to ');
    expect(result.text).toContain('b.txt');
  });

  it('names a moved file by its new project path in the header, and the next edit takes that header', async () => {
    const text = 'kept\n';
    writeFileSync(file('a.txt'), text);
    const moved = await edit(`[a.txt#${snapshotTag(text)}]\nMV b.txt`);
    expect(moved.isError).toBe(false);
    expect(moved.text).toContain(`[b.txt#${snapshotTag(text)}]`);
    const next = await edit(`[b.txt#${snapshotTag(text)}]\nPUT 1.=1:\n+x`);
    expect(next.isError, next.text).toBe(false);
    expect(readFileSync(file('b.txt'), 'utf8')).toBe('x\n');
  });

  it('names a moved file with an edit by its new project path in the header, and the next edit takes that header', async () => {
    const text = '1\n2\n';
    writeFileSync(file('a.txt'), text);
    const moved = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 2.=2:\n+dwa\nMV b.txt`);
    expect(moved.isError).toBe(false);
    expect(moved.text).toContain(`[b.txt#${snapshotTag('1\ndwa\n')}]`);
    const next = await edit(`[b.txt#${snapshotTag('1\ndwa\n')}]\nPUT 1.=1:\n+jeden`);
    expect(next.isError, next.text).toBe(false);
    expect(readFileSync(file('b.txt'), 'utf8')).toBe('jeden\ndwa\n');
  });

  it('keeps the path of the header when no file moves', async () => {
    writeFileSync(file('a.txt'), '1\n');
    const result = await edit(`[a.txt#${snapshotTag('1\n')}]\nPUT 1.=1:\n+x`);
    expect(result.isError).toBe(false);
    expect(result.text).toContain(`[a.txt#${snapshotTag('x\n')}]`);
  });

  it('renames a file after an edit in the same section, and the new file has the edit', async () => {
    const text = '1\n2\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 2.=2:\n+dwa\nMV b.txt`);
    expect(result.isError).toBe(false);
    expect(existsSync(file('a.txt'))).toBe(false);
    expect(readFileSync(file('b.txt'), 'utf8')).toBe('1\ndwa\n');
  });

  it('takes one pair of quotes off a quoted MV destination, so a name with a space is written without them', async () => {
    const text = 'x\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nMV "new name.txt"`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('new name.txt'), 'utf8')).toBe(text);
    expect(existsSync(file('"new name.txt"'))).toBe(false);
  });

  it('refuses a rename onto an existing file and changes neither file', async () => {
    writeFileSync(file('a.txt'), 'a\n');
    writeFileSync(file('b.txt'), 'b\n');
    const result = await edit(`[a.txt#${snapshotTag('a\n')}]\nMV b.txt`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('path: MV target already exists');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(file('b.txt'), 'utf8')).toBe('b\n');
  });

  it('refuses a rename onto a file that another section of the same call edits, and writes neither', async () => {
    writeFileSync(file('a.txt'), 'a\n');
    writeFileSync(file('b.txt'), 'b\n');
    const result = await edit(
      `[a.txt#${snapshotTag('a\n')}]\nMV b.txt\n[b.txt#${snapshotTag('b\n')}]\nPUT 1.=1:\n+changed`,
    );
    expect(result.isError).toBe(true);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(file('b.txt'), 'utf8')).toBe('b\n');
  });

  it('refuses two sections that rename onto the same target', async () => {
    writeFileSync(file('a.txt'), 'a\n');
    writeFileSync(file('b.txt'), 'b\n');
    const result = await edit(`[a.txt#${snapshotTag('a\n')}]\nMV c.txt\n[b.txt#${snapshotTag('b\n')}]\nMV c.txt`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('also named by another section');
    expect(existsSync(file('a.txt'))).toBe(true);
    expect(existsSync(file('c.txt'))).toBe(false);
  });

  it('refuses a rename to a path outside the project root with path, and moves nothing', async () => {
    writeFileSync(file('a.txt'), 'a\n');
    const result = await edit(`[a.txt#${snapshotTag('a\n')}]\nMV ../escaped.txt`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('path: MV target is outside the project root');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('a\n');
  });

  it('deletes the file of a section that is REM alone', async () => {
    const text = 'x\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nREM`);
    expect(result.isError).toBe(false);
    expect(existsSync(file('a.txt'))).toBe(false);
    expect(result.text).toContain('deleted a.txt');
  });

  it('keeps CRLF line endings when it writes a file', async () => {
    const text = '1\r\n2\r\n';
    writeFileSync(file('a.txt'), text);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 2.=2:\n+dwa`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('1\r\ndwa\r\n');
  });

  it('takes the tag the Read hook shows for a file with a UTF-8 BOM, and writes the BOM back', async () => {
    writeFileSync(file('a.txt'), '\uFEFF1\n2\n3\n');
    const shown = hashlineForRead({ displayPath: 'a.txt', filePath: file('a.txt') });
    const tag = shown.slice(shown.indexOf('#') + 1, -1);
    const result = await edit(`[a.txt#${tag}]\nPUT 2.=2:\n+dwa`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('\uFEFF1\ndwa\n3\n');
  });

  it('keeps the UTF-8 BOM of a file through a find edit', async () => {
    writeFileSync(file('a.txt'), '\uFEFF1\n2\n3\n');
    const result = await edit('@@:open a.txt\n@@:find\n2\n@@:rep\ndwa');
    expect(result.isError).toBe(false);
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('\uFEFF1\ndwa\n3\n');
  });

  it.runIf(process.platform !== 'win32')('keeps the mode of an executable file it edits', async () => {
    const text = '#!/bin/sh\necho 1\n';
    writeFileSync(file('run.sh'), text);
    chmodSync(file('run.sh'), 0o755);
    const result = await edit(`[run.sh#${snapshotTag(text)}]\nPUT 2.=2:\n+echo 2`);
    expect(result.isError).toBe(false);
    expect(readFileSync(file('run.sh'), 'utf8')).toBe('#!/bin/sh\necho 2\n');
    expect(statSync(file('run.sh')).mode & 0o777).toBe(0o755);
  });

  it.runIf(process.platform !== 'win32')('keeps the mode of an ordinary file it edits', async () => {
    const text = 'a\nb\n';
    writeFileSync(file('a.txt'), text);
    chmodSync(file('a.txt'), 0o644);
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 1.=1:\n+c`);
    expect(result.isError).toBe(false);
    expect(statSync(file('a.txt')).mode & 0o777).toBe(0o644);
  });

  it.runIf(process.platform !== 'win32')('refuses a file with another hard link, and writes nothing so the link is not split', async () => {
    const text = 'a\n';
    writeFileSync(file('a.txt'), text);
    linkSync(file('a.txt'), file('alias.txt'));
    const result = await edit(`[a.txt#${snapshotTag(text)}]\nPUT 1.=1:\n+b`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('hard links');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe(text);
    expect(readFileSync(file('alias.txt'), 'utf8')).toBe(text);
  });
});

describe('edit_file reply and write guards', () => {
  it('ends a markdown heading block only at a heading outside a code fence', async () => {
    const text = '# Title\n## Install\n```bash\n# install deps\nnpm i\n```\n## Next\nbody\n';
    writeFileSync(file('README.md'), text);
    const cut = await edit(`[README.md#${snapshotTag(text)}]\nCUT 2*`);
    expect(cut.isError, cut.text).toBe(false);
    expect(readFileSync(file('README.md'), 'utf8')).toBe('# Title\n## Next\nbody\n');
    writeFileSync(file('README.md'), text);
    const put = await edit(`[README.md#${snapshotTag(text)}]\nPUT 2*:\n+## New`);
    expect(put.isError, put.text).toBe(false);
    expect(readFileSync(file('README.md'), 'utf8')).toBe('# Title\n## New\n## Next\nbody\n');
  });

  it('bounds the stale_tag reply for a long range and a minified line', async () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `row ${i + 1}`);
    lines[5] = 'x'.repeat(1_000_000);
    writeFileSync(file('big.txt'), `${lines.join('\n')}\n`);
    const stale = await edit('[big.txt#0000]\nCUT 1.=4000');
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain('stale_tag');
    expect(stale.text.length).toBeLessThan(10_000);
  });

  it('refuses a file with mixed line endings, and writes a CRLF file back with CRLF', async () => {
    writeFileSync(file('mixed.txt'), '1\r\n2\n3\r\n');
    const mixed = await edit(`[mixed.txt#${snapshotTag('1\n2\n3\n')}]\nPUT 1.=1:\n+x`);
    expect(mixed.isError).toBe(true);
    expect(mixed.text).toContain('mixed line endings');
    writeFileSync(file('crlf.txt'), '1\r\n2\r\n3\r\n');
    const ok = await edit(`[crlf.txt#${snapshotTag('1\n2\n3\n')}]\nPUT 2.=2:\n+dwa`);
    expect(ok.isError, ok.text).toBe(false);
    expect(readFileSync(file('crlf.txt'), 'utf8')).toBe('1\r\ndwa\r\n3\r\n');
  });

  it('names the files already written when a later write fails', async () => {
    writeFileSync(file('a.ts'), 'export const a = 1;\n');
    writeFileSync(file('b.txt'), '1\n2\n');
    // b.txt changes after the read and before the write, so its snapshot refuses the write. The change is made by the parse
    // check, which runs between the read and the write and is the first call to getSgModule.
    const realGetSgModule = await actualGetSgModule();
    vi.mocked(getSgModule).mockImplementationOnce(async () => {
      writeFileSync(file('b.txt'), '1\n2\n3\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(file('b.txt'), later, later);
      return realGetSgModule();
    });
    const result = await edit(
      `[a.ts#${snapshotTag('export const a = 1;\n')}]\nPUT 1.=1:\n+export const a = 2;\n[b.txt#${snapshotTag('1\n2\n')}]\nPUT 1.=1:\n+y`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('written before the failure: a.ts');
    expect(readFileSync(file('a.ts'), 'utf8')).toBe('export const a = 2;\n');
  });

  it('names a removed file, and keeps an MV target that appears after the check', async () => {
    writeFileSync(file('old.txt'), '1\n');
    writeFileSync(file('c.ts'), 'export const c = 1;\n');
    writeFileSync(file('b.txt'), '2\n');
    // z.txt appears during the parse check, after the MV target was checked and before the rename.
    const realGetSgModule = await actualGetSgModule();
    vi.mocked(getSgModule).mockImplementationOnce(async () => {
      writeFileSync(file('z.txt'), 'appeared\n');
      return realGetSgModule();
    });
    const result = await edit(
      `[old.txt#${snapshotTag('1\n')}]\nREM\n[c.ts#${snapshotTag('export const c = 1;\n')}]\nPUT 1.=1:\n+export const c = 2;\n[b.txt#${snapshotTag('2\n')}]\nMV z.txt`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('MV target appeared after the check');
    expect(result.text).toContain('written before the failure: c.ts, deleted old.txt');
    expect(existsSync(file('old.txt'))).toBe(false);
    expect(existsSync(file('b.txt'))).toBe(true);
    expect(readFileSync(file('z.txt'), 'utf8')).toBe('appeared\n');
  });

  it('refuses to delete a file that changed after it was read', async () => {
    writeFileSync(file('old.txt'), '1\n');
    writeFileSync(file('c.ts'), 'export const c = 1;\n');
    // old.txt changes during the parse check, after its snapshot was taken and before the deletion.
    const realGetSgModule = await actualGetSgModule();
    vi.mocked(getSgModule).mockImplementationOnce(async () => {
      writeFileSync(file('old.txt'), '1\nchanged\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(file('old.txt'), later, later);
      return realGetSgModule();
    });
    const result = await edit(
      `[c.ts#${snapshotTag('export const c = 1;\n')}]\nPUT 1.=1:\n+export const c = 2;\n[old.txt#${snapshotTag('1\n')}]\nREM`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('target was modified after it was read');
    expect(readFileSync(file('c.ts'), 'utf8')).toBe('export const c = 1;\n');
    expect(readFileSync(file('old.txt'), 'utf8')).toBe('1\nchanged\n');
  });

  it('refuses to rename a file that changed after it was read', async () => {
    writeFileSync(file('old.txt'), '1\n');
    writeFileSync(file('c.ts'), 'export const c = 1;\n');
    // old.txt changes during the parse check, after its snapshot was taken and before the rename.
    const realGetSgModule = await actualGetSgModule();
    vi.mocked(getSgModule).mockImplementationOnce(async () => {
      writeFileSync(file('old.txt'), '1\nchanged\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(file('old.txt'), later, later);
      return realGetSgModule();
    });
    const result = await edit(
      `[c.ts#${snapshotTag('export const c = 1;\n')}]\nPUT 1.=1:\n+export const c = 2;\n[old.txt#${snapshotTag('1\n')}]\nMV moved.txt`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('target was modified after it was read');
    expect(readFileSync(file('c.ts'), 'utf8')).toBe('export const c = 1;\n');
    expect(existsSync(file('moved.txt'))).toBe(false);
    expect(readFileSync(file('old.txt'), 'utf8')).toBe('1\nchanged\n');
  });

  it('refuses to delete a file that changed while an earlier section was written', async () => {
    writeFileSync(file('old.txt'), '1\n');
    writeFileSync(file('c.ts'), 'export const c = 1;\n');
    // old.txt changes during the write of c.ts: after the check before the first write, and before the deletion.
    const realReplace = await actualAtomicReplace();
    vi.mocked(atomicReplaceUserFileSync).mockImplementationOnce((path, content, snapshot) => {
      const result = realReplace(path, content, snapshot);
      writeFileSync(file('old.txt'), '1\nchanged\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(file('old.txt'), later, later);
      return result;
    });
    const result = await edit(
      `[c.ts#${snapshotTag('export const c = 1;\n')}]\nPUT 1.=1:\n+export const c = 2;\n[old.txt#${snapshotTag('1\n')}]\nREM`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('target was modified after it was read');
    expect(result.text).toContain('written before the failure: c.ts');
    expect(readFileSync(file('c.ts'), 'utf8')).toContain('export const c = 2;');
    expect(readFileSync(file('old.txt'), 'utf8')).toBe('1\nchanged\n');
  });

  it('refuses to rename a file that changed while an earlier section was written', async () => {
    writeFileSync(file('old.txt'), '1\n');
    writeFileSync(file('c.ts'), 'export const c = 1;\n');
    // old.txt changes during the write of c.ts: after the check before the first write, and before the rename.
    const realReplace = await actualAtomicReplace();
    vi.mocked(atomicReplaceUserFileSync).mockImplementationOnce((path, content, snapshot) => {
      const result = realReplace(path, content, snapshot);
      writeFileSync(file('old.txt'), '1\nchanged\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(file('old.txt'), later, later);
      return result;
    });
    const result = await edit(
      `[c.ts#${snapshotTag('export const c = 1;\n')}]\nPUT 1.=1:\n+export const c = 2;\n[old.txt#${snapshotTag('1\n')}]\nMV moved.txt`,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('target was modified after it was read');
    expect(existsSync(file('moved.txt'))).toBe(false);
    expect(readFileSync(file('old.txt'), 'utf8')).toBe('1\nchanged\n');
  });

  it.skipIf(!CASE_SENSITIVE)('renames a file to a name that differs only in case when no other entry has that name', async () => {
    writeFileSync(file('Readme.md'), '1\n');
    const result = await edit(`[Readme.md#${snapshotTag('1\n')}]\nMV README.md`);
    expect(result.isError, result.text).toBe(false);
    expect(readFileSync(file('README.md'), 'utf8')).toBe('1\n');
    expect(existsSync(file('Readme.md'))).toBe(false);
  });

  it('refuses two MV targets that differ only in case', async () => {
    writeFileSync(file('a.txt'), '1\n');
    writeFileSync(file('b.txt'), '2\n');
    const result = await edit(`[a.txt#${snapshotTag('1\n')}]\nMV C.txt\n[b.txt#${snapshotTag('2\n')}]\nMV c.txt`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('path: MV target');
    expect(existsSync(file('a.txt'))).toBe(true);
  });
});
