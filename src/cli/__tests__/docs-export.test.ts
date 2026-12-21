import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docsExportCommand, type DocsExportOptions } from '../commands/docs-export.js';

// The fake pandoc records its arguments and writes the file named after -o. It uses only shell builtins,
// because PATH holds only the fake tools while a test runs.
const FAKE_PANDOC = [
  '#!/bin/sh',
  'bin=${0%/*}',
  'printf \'%s\\n\' "$@" > "$bin/args.txt"',
  'prev=',
  'for a in "$@"; do',
  '  if [ "$prev" = "-o" ]; then printf \'fake\' > "$a"; fi',
  '  prev="$a"',
  'done',
  'exit 0',
  '',
].join('\n');

const FAKE_TOOL = ['#!/bin/sh', 'exit 0', ''].join('\n');

const realPath = process.env.PATH ?? '';
const hasRealPandoc = spawnSync('pandoc', ['--version']).status === 0;

let work: string;
let bin: string;
let cwd: string;
const originalCwd = process.cwd();

function writeExecutable(dir: string, name: string, content: string): void {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function recordedArgs(): string[] {
  return readFileSync(join(bin, 'args.txt'), 'utf8').split('\n').filter((line) => line !== '');
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-docs-export-'));
  bin = join(work, 'bin');
  cwd = join(work, 'project');
  mkdirSync(bin);
  mkdirSync(cwd);
  writeExecutable(bin, 'pandoc', FAKE_PANDOC);
  writeFileSync(join(cwd, 'a.md'), '# Title\n\nBody.\n');
  process.chdir(cwd);
  process.env.PATH = bin;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.PATH = realPath;
  process.chdir(originalCwd);
  rmSync(work, { recursive: true, force: true });
});

describe('omc docs export', () => {
  it('passes the input, -o and the output path to pandoc and exits 0', async () => {
    const code = await docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(0);
    const args = recordedArgs();
    expect(args).toContain('a.md');
    expect(args).toContain('-o');
    expect(args).toContain('a.pptx');
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(true);
  });

  it('writes beside the input with a generated filename when --out is omitted', async () => {
    const sourceDir = join(work, 'source');
    mkdirSync(sourceDir);
    const input = join(sourceDir, 'guide.md');
    writeFileSync(input, '# Guide\n\nBody.\n');

    const code = await docsExportCommand(input, { to: 'pptx' });

    expect(code).toBe(0);
    const output = join(sourceDir, 'guide.pptx');
    expect(recordedArgs()).toEqual([input, '-o', output]);
    expect(existsSync(output)).toBe(true);
    expect(existsSync(join(cwd, 'guide.pptx'))).toBe(false);
    expect(readFileSync(input, 'utf8')).toBe('# Guide\n\nBody.\n');
  });

  it('refuses and then replaces an existing default output only with --force', async () => {
    const sourceDir = join(work, 'source');
    mkdirSync(sourceDir);
    const input = join(sourceDir, 'guide.md');
    const output = join(sourceDir, 'guide.pptx');
    writeFileSync(input, '# Guide\n');
    writeFileSync(output, 'existing output');

    expect(await docsExportCommand(input, { to: 'pptx' })).toBe(1);
    expect(readFileSync(output, 'utf8')).toBe('existing output');

    expect(await docsExportCommand(input, { to: 'pptx', force: true })).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe('fake');
    expect(recordedArgs()).toEqual([input, '-o', output]);
  });

  it('exits 2 and names typst and xelatex for pdf when neither engine is on PATH', async () => {
    const code = await docsExportCommand('a.md', { to: 'pdf', out: 'a.pdf' });

    expect(code).toBe(2);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('typst');
    expect(message).toContain('xelatex');
    expect(existsSync(join(cwd, 'a.pdf'))).toBe(false);
  });

  it('uses typst as the pdf engine when it is on PATH', async () => {
    writeExecutable(bin, 'typst', FAKE_TOOL);

    const code = await docsExportCommand('a.md', { to: 'pdf', out: 'a.pdf' });

    expect(code).toBe(0);
    const args = recordedArgs();
    expect(args[args.indexOf('--pdf-engine') + 1]).toBe('typst');
  });

  it('uses xelatex as the pdf engine when only xelatex is on PATH', async () => {
    writeExecutable(bin, 'xelatex', FAKE_TOOL);

    const code = await docsExportCommand('a.md', { to: 'pdf', out: 'a.pdf' });

    expect(code).toBe(0);
    const args = recordedArgs();
    expect(args[args.indexOf('--pdf-engine') + 1]).toBe('xelatex');
  });

  it('passes --reference-doc to pandoc for docx, and refuses it for pdf and md without calling pandoc', async () => {
    writeFileSync(join(cwd, 'brand.docx'), 'style');
    expect(await docsExportCommand('a.md', { to: 'docx', out: 'a.docx', referenceDoc: 'brand.docx' })).toBe(0);
    const args = recordedArgs();
    expect(args[args.indexOf('--reference-doc') + 1]).toBe('brand.docx');

    rmSync(join(bin, 'args.txt'));
    expect(await docsExportCommand('a.md', { to: 'pdf', out: 'a.pdf', referenceDoc: 'brand.docx' })).toBe(1);
    expect(await docsExportCommand('a.md', { to: 'md', out: 'b.md', referenceDoc: 'brand.docx' })).toBe(1);
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it('exits 1 when the reference document does not exist, without calling pandoc', async () => {
    const code = await docsExportCommand('a.md', { to: 'docx', out: 'a.docx', referenceDoc: 'missing.docx' });

    expect(code).toBe(1);
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it('exits 2 with install instructions when pandoc is missing', async () => {
    process.env.PATH = join(work, 'empty');
    mkdirSync(join(work, 'empty'));

    const code = await docsExportCommand('a.md', { to: 'docx', out: 'a.docx' });

    expect(code).toBe(2);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('pandoc');
    expect(message).toContain('install');
  });

  it('leaves an existing output file untouched without --force and exits 1', async () => {
    writeFileSync(join(cwd, 'a.pptx'), 'original bytes');

    const code = await docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    expect(readFileSync(join(cwd, 'a.pptx'), 'utf8')).toBe('original bytes');
  });

  it('replaces an existing output file with --force', async () => {
    writeFileSync(join(cwd, 'a.pptx'), 'original bytes');

    const code = await docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx', force: true });

    expect(code).toBe(0);
    expect(readFileSync(join(cwd, 'a.pptx'), 'utf8')).toBe('fake');
  });

  it('refuses an output path that is the input file', async () => {
    const code = await docsExportCommand('a.md', { to: 'md', out: 'a.md', force: true });

    expect(code).toBe(1);
    expect(readFileSync(join(cwd, 'a.md'), 'utf8')).toBe('# Title\n\nBody.\n');
  });

  it('refuses an output path that is a hard link to the input file', async () => {
    linkSync(join(cwd, 'a.md'), join(cwd, 'alias.md'));

    const code = await docsExportCommand('a.md', { to: 'md', out: 'alias.md', force: true });

    expect(code).toBe(1);
    expect(readFileSync(join(cwd, 'a.md'), 'utf8')).toBe('# Title\n\nBody.\n');
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it.skipIf(!hasRealPandoc)('writes a real DOCX that starts with the zip signature', async () => {
    process.env.PATH = realPath;

    const code = await docsExportCommand('a.md', { to: 'docx', out: 'a.docx' });

    expect(code).toBe(0);
    expect(readFileSync(join(cwd, 'a.docx')).subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('refuses a symbolic link to a file outside the allowed directories, and leaves that file unchanged with --force', () => {
    const outside = join(work, 'outside.pptx');
    writeFileSync(outside, 'original bytes');
    symlinkSync(outside, join(cwd, 'link.pptx'));

    const code = docsExportCommand('a.md', { to: 'pptx', out: 'link.pptx', force: true });

    expect(code).toBe(1);
    expect(readFileSync(outside, 'utf8')).toBe('original bytes');
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it('refuses a dangling symbolic link and does not call pandoc', () => {
    symlinkSync(join(work, 'missing.pptx'), join(cwd, 'dangling.pptx'));

    const code = docsExportCommand('a.md', { to: 'pptx', out: 'dangling.pptx', force: true });

    expect(code).toBe(1);
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it('follows a symbolic link to a file inside the allowed directories and replaces that file with --force', () => {
    writeFileSync(join(cwd, 'real.pptx'), 'original bytes');
    symlinkSync('real.pptx', join(cwd, 'link.pptx'));

    const code = docsExportCommand('a.md', { to: 'pptx', out: 'link.pptx', force: true });

    expect(code).toBe(0);
    expect(readFileSync(join(cwd, 'real.pptx'), 'utf8')).toBe('fake');
    expect(lstatSync(join(cwd, 'link.pptx')).isSymbolicLink()).toBe(true);
  });

  it.each<[string, string, DocsExportOptions]>([
    ['an unknown --to', 'a.md', { to: 'html' }],
    ['an output path with the wrong extension', 'a.md', { to: 'pptx', out: 'a.docx' }],
    ['a missing input file', 'missing.md', { to: 'pptx' }],
    ['a missing output directory', 'a.md', { to: 'pptx', out: 'nope/a.pptx' }],
  ])('exits 1 without calling pandoc for %s', (_case, input, options) => {
    const code = docsExportCommand(input, options);

    expect(code).toBe(1);
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });

  it('exits 1 and reports a renderer that exits zero without writing the output', async () => {
    writeExecutable(bin, 'pandoc', ['#!/bin/sh', '[ "$1" = "--version" ] && exit 0', 'exit 0', ''].join('\n'));

    const code = await docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('pandoc finished without writing');
    expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(false);
  });

  it('rejects an existing directory input without calling the renderer', async () => {
    const directoryInput = join(cwd, 'folder');
    mkdirSync(directoryInput);

    const code = await docsExportCommand(directoryInput, { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('input file not found');
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
    expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(false);
  });

  it('rejects a FIFO input without blocking or calling the renderer', async () => {
    const fifoInput = join(cwd, 'input.fifo');
    if (spawnSync('mkfifo', [fifoInput]).status !== 0) return;

    const code = await docsExportCommand(fifoInput, { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('input file not found');
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
    expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(false);
  });

  it('reports a renderer spawn error after the availability probe and exits 1', async () => {
    writeExecutable(
      bin,
      'pandoc',
      ['#!/bin/sh', 'if [ "$1" = "--version" ]; then /bin/rm -- "$0"; exit 0; fi', 'exit 0', ''].join('\n'),
    );

    const code = await docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('pandoc failed:');
    expect(message).toContain('ENOENT');
    expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(false);
  });

  it('reports the pandoc error and exits 1 when pandoc exits non-zero', () => {
    writeExecutable(bin, 'pandoc', ['#!/bin/sh', '[ "$1" = --version ] && exit 0', 'echo "bad input" >&2', 'exit 3', ''].join('\n'));

    const code = docsExportCommand('a.md', { to: 'pptx', out: 'a.pptx' });

    expect(code).toBe(1);
    const message = vi.mocked(console.error).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(message).toContain('pandoc failed: bad input');
    expect(existsSync(join(cwd, 'a.pptx'))).toBe(false);
  });
});

describe('omc docs export through the root program', () => {
  it('passes --to, --out, --reference-doc and --force from the command line to the export', async () => {
    const previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      // The program is imported with the real PATH; the fake pandoc is put on PATH only for the export.
      process.env.PATH = realPath;
      vi.resetModules();
      const { buildProgram } = await import('../index.js');
      writeFileSync(join(cwd, 'brand.docx'), 'style');
      writeFileSync(join(cwd, 'a.docx'), 'original bytes');
      process.env.PATH = bin;

      await buildProgram().parseAsync(
        ['node', 'omc', 'docs', 'export', 'a.md', '--to', 'docx', '--out', 'a.docx', '--reference-doc', 'brand.docx', '--force'],
        { from: 'node' },
      );

      expect(exit).toHaveBeenCalledWith(0);
      const args = recordedArgs();
      expect(args[args.indexOf('--reference-doc') + 1]).toBe('brand.docx');
      expect(readFileSync(join(cwd, 'a.docx'), 'utf8')).toBe('fake');
    } finally {
      if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
    }
  });
});
