import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docsExportCommand } from '../commands/docs-export.js';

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

  it.skipIf(!hasRealPandoc)('writes a real DOCX that starts with the zip signature', async () => {
    process.env.PATH = realPath;

    const code = await docsExportCommand('a.md', { to: 'docx', out: 'a.docx' });

    expect(code).toBe(0);
    expect(readFileSync(join(cwd, 'a.docx')).subarray(0, 2).toString('latin1')).toBe('PK');
  });
});
