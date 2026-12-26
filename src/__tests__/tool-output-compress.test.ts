/**
 * Core of the tool-result compression (scripts/lib/tool-output-compress.mjs): log, search and diff results are cut to
 * the lines that matter, a Read result is never cut, a result that saves too little is left alone, and the original is
 * stored as it was given.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compressedMarker, isCompressedOutput } from '../../scripts/lib/tool-output-cut.mjs';
import { compressToolOutput, storeOriginal } from '../../scripts/lib/tool-output-compress.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/tool-output/', import.meta.url));
const ESC = String.fromCharCode(27);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const readFixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const OMISSION = /^\[\.\.\. \d+ lines omitted\]$/;

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'omc-compress-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Lines of exactly `width` bytes, no trailing newline: 65 lines of 65 B make 4 289 B, above the 4 096 B floor.
const fixedLines = (count: number, width = 65) =>
  Array.from({ length: count }, (_, i) => `line ${String(i).padStart(3, '0')} ${'.'.repeat(width - 9)}`).join('\n');

describe('compressToolOutput: log results', () => {
  it('keeps the 3 FAILED lines and the summary line, and shrinks to at most 15% of the input', () => {
    const text = readFixture('pytest-log.txt');
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('log');
    expect(result!.text.split('\n').filter((line) => line.startsWith('FAILED tests/')).length).toBe(3);
    expect(result!.text).toContain('3 failed, 997 passed in 41.2s');
    expect(bytes(result!.text)).toBeLessThanOrEqual(bytes(text) * 0.15);
    expect(result!.savedBytes).toBe(bytes(text) - bytes(result!.text));
    expect(result!.sha).toBe(sha256(text));
  });

  it('keeps every line as it is in the input, apart from the omission markers', () => {
    const text = readFixture('pytest-log.txt');
    const inputLines = new Set(text.split('\n'));
    const result = compressToolOutput({ toolName: 'Bash', text });

    for (const line of result!.text.split('\n')) {
      if (OMISSION.test(line)) continue;
      expect(inputLines.has(line), `not an input line: ${line}`).toBe(true);
    }
  });

  it('returns null below 4 KiB, although the saving would be over 1 KiB and 20%', () => {
    // 150 lines of 20 B (3 149 B): 100 would be omitted, about 2 KB, so only the 4 KiB floor refuses the text.
    const text = fixedLines(150, 20);

    expect(bytes(text)).toBeLessThan(4096);
    expect(compressToolOutput({ toolName: 'Bash', text })).toBeNull();
  });

  it('returns null when the saving is under 1 KiB, at about 22% of the input', () => {
    // 65 lines: 20 first and 30 last are kept, 15 are omitted (about 970 B saved).
    expect(compressToolOutput({ toolName: 'Bash', text: fixedLines(65) })).toBeNull();
  });

  it('compresses when the saving is at least 1 KiB and 20%', () => {
    // 80 lines: 30 are omitted (about 2 KB saved).
    const result = compressToolOutput({ toolName: 'Bash', text: fixedLines(80) });

    expect(result).not.toBeNull();
    expect(result!.text).toContain('[... 30 lines omitted]');
  });

  it('returns null when the saving is under 20%, with the 1 KiB floor switched off', () => {
    // 60 lines of 70 bytes (4 259 B): 10 lines are omitted, about 15% of the input.
    const text = fixedLines(60, 70);

    expect(compressToolOutput({ toolName: 'Bash', text, limits: { minSavedBytes: 0 } })).toBeNull();
  });

  it('keeps every error line of the input', () => {
    const errors = Array.from({ length: 12 }, (_, i) => `Traceback case ${i} failed with error code ${i}`);
    const filler = Array.from({ length: 200 }, (_, i) => `ok line ${String(i).padStart(3, '0')} ${'.'.repeat(40)}`);
    const text = [...filler.slice(0, 60), ...errors.map((line, i) => `${filler[70 + i * 8]}\n${line}`), ...filler.slice(120)].join('\n') + '\n';
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    for (const line of errors) expect(result!.text).toContain(line);
  });

  it('collapses repeated lines to one line with a count', () => {
    const text = 'retrying connection\n'.repeat(300) + 'done\n';
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.text).toBe('retrying connection [×300]\ndone\n');
  });

  it('removes ANSI sequences, progress rewrites and spinner-only lines', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `\x1b[32mline ${String(i).padStart(3, '0')} ok\x1b[0m ${'.'.repeat(20)}`);
    lines[4] = 'download 10%\rdownload 55%\rdownload 100%';
    lines[6] = '⠋';
    const result = compressToolOutput({ toolName: 'Bash', text: lines.join('\n') + '\n' });

    expect(result).not.toBeNull();
    expect(result!.text).not.toContain(ESC);
    expect(result!.text).toContain('download 100%');
    expect(result!.text).not.toContain('download 55%');
    expect(result!.text).not.toContain('⠋');
    expect(result!.text).not.toContain('\r');
  });
});

describe('compressToolOutput: time stamps are not search hits', () => {
  const pad = '.'.repeat(50);
  const formats: Array<[string, (i: number) => string]> = [
    ['ISO 8601', (i) => `2026-12-22T10:23:45Z step ${i} ${pad}`],
    ['ISO with milliseconds', (i) => `2026-12-22 10:23:45,123 step ${i} ${pad}`],
    ['syslog or journalctl', (i) => `Dec 22 10:23:45 host app[${i}]: step ${i} ${pad}`],
    ['bracketed clock', (i) => `[10:23:45] step ${i} ${pad}`],
    ['bare clock', (i) => `12:34:56 step ${i} ${pad}`],
    ['CherryPy bracketed date', (i) => `[22/Dec/2026:10:23:45] ENGINE step ${i} ${pad}`],
    ['slash date and time', (i) => `2026/12/22 10:23:45 step ${i} ${pad}`],
  ];

  it.each(formats)('keeps the error and summary lines of a log with %s time stamps', (_name, line) => {
    const lines = Array.from({ length: 200 }, (_, i) => line(i));
    lines[100] = lines[100].replace('step 100', 'ERROR connection refused on port 5432');
    lines.push('Tests: 1 failed, 199 passed');
    const result = compressToolOutput({ toolName: 'Bash', text: lines.join('\n') + '\n' });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('log');
    expect(result!.text).toContain('ERROR connection refused on port 5432');
    expect(result!.text).toContain('Tests: 1 failed, 199 passed');
  });

  it('keeps a path that starts with digits as a search hit', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `2026/raport-${i}.md:${i}: a match ${pad}`);
    const result = compressToolOutput({ toolName: 'Bash', text: lines.join('\n') + '\n' });

    expect(result!.kind).toBe('search');
  });
});

describe('compressToolOutput: search results', () => {
  it('keeps at most 15 files and 5 hits per file, adds the count of the rest', () => {
    const text = readFixture('grep-300.txt');
    const inputLines = new Set(text.split('\n'));
    const result = compressToolOutput({ toolName: 'Grep', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('search');
    const hits = result!.text.split('\n').filter((line) => /^(.+?):(\d+):/.test(line));
    const perFile = new Map<string, number>();
    for (const line of hits) {
      const file = line.split(':')[0];
      perFile.set(file, (perFile.get(file) ?? 0) + 1);
    }
    expect(perFile.size).toBe(15);
    for (const count of perFile.values()) expect(count).toBeLessThanOrEqual(5);
    for (const line of hits) expect(inputLines.has(line), `not an input line: ${line}`).toBe(true);
    // 300 hits, 75 kept: 225 omitted, and every one of the 40 files has omitted hits.
    expect(result!.text.split('\n')).toContain('[+225 more matches in 40 files]');
  });

  it('keeps the error and summary lines that are not hits, and counts the other lines left out', () => {
    const hits = Array.from({ length: 100 }, (_, i) => `src/file${i % 10}.ts:${i}:match ${'.'.repeat(60)}`);
    const lines = [...hits.slice(0, 50), 'ERROR: 2 problems in lint', 'grep: dist: Permission denied', ...hits.slice(50), 'Found 12 errors in 3 files'];
    const result = compressToolOutput({ toolName: 'Grep', text: lines.join('\n') + '\n' });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('search');
    expect(result!.text).toContain('ERROR: 2 problems in lint');
    expect(result!.text).toContain('Found 12 errors in 3 files');
    expect(result!.text).toContain('[... 1 lines omitted]');
  });

  it('returns null for a Read result, whatever its text', () => {
    const text = readFixture('grep-300.txt');

    expect(compressToolOutput({ toolName: 'Read', text })).toBeNull();
  });
});

describe('compressToolOutput: diff results', () => {
  it('keeps the headers and the changed lines with one line of context', () => {
    const context = (i: number) => ` context line ${String(i).padStart(2, '0')} ${'.'.repeat(60)}`;
    const text = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,80 +1,80 @@',
      ...Array.from({ length: 40 }, (_, i) => context(i)),
      '-old value',
      '+new value',
      ...Array.from({ length: 39 }, (_, i) => context(i + 40)),
      '',
    ].join('\n');
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('diff');
    expect(result!.text).toContain('diff --git a/src/app.ts b/src/app.ts');
    expect(result!.text).toContain('@@ -1,80 +1,80 @@');
    expect(result!.text).toContain('-old value');
    expect(result!.text).toContain('+new value');
    expect(result!.text).toContain(context(39));
    expect(result!.text).not.toContain(context(10));
  });

  it('keeps the error and summary lines of a result that starts with a diff', () => {
    const filler = (i: number) => `progress ${String(i).padStart(3, '0')} ${'.'.repeat(60)}`;
    const text = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-old value',
      '+new value',
      ...Array.from({ length: 60 }, (_, i) => filler(i)),
      'FAIL tests/app.test.ts > parses the header',
      ...Array.from({ length: 60 }, (_, i) => filler(i + 60)),
      'Tests: 3 failed, 997 passed',
      '',
    ].join('\n');
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('diff');
    expect(result!.text).toContain('FAIL tests/app.test.ts > parses the header');
    expect(result!.text).toContain('Tests: 3 failed, 997 passed');
  });

  it('keeps the commit header block of a git show result', () => {
    const body = (i: number) => `context ${String(i).padStart(3, '0')} ${'.'.repeat(60)}`;
    const text = [
      'commit 0123456789abcdef0123456789abcdef01234567',
      'Author: Test Author <test@example.com>',
      'Date:   Sun Dec 20 10:00:00 2026 +0100',
      '',
      '    Fix the cut of diffs',
      '',
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,80 +1,80 @@',
      ...Array.from({ length: 80 }, (_, i) => body(i)),
      '-old value',
      '+new value',
      '',
    ].join('\n');
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('diff');
    expect(result!.text).toContain('commit 0123456789abcdef0123456789abcdef01234567');
    expect(result!.text).toContain('Author: Test Author <test@example.com>');
    expect(result!.text).toContain('Date:   Sun Dec 20 10:00:00 2026 +0100');
    expect(result!.text).toContain('    Fix the cut of diffs');
  });
});

describe('compressToolOutput: a banner line is not a diff', () => {
  it('cuts a log that follows a --- banner as a log, with its head and tail', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `step ${String(i).padStart(3, '0')} ${'.'.repeat(60)}`);
    const result = compressToolOutput({ toolName: 'Bash', text: ['--- build log ---', ...lines].join('\n') + '\n' });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('log');
    expect(result!.text.startsWith(`--- build log ---\n${lines[0]}\n`)).toBe(true);
    expect(result!.text).toContain(lines[199]);
  });

  it('keeps a change in the middle of the context of a diff that follows a banner', () => {
    const context = (i: number) => ` context line ${String(i).padStart(3, '0')} ${'.'.repeat(60)}`;
    const text = [
      '--- diff ---',
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,200 +1,201 @@',
      ...Array.from({ length: 100 }, (_, i) => context(i)),
      '+added middle line',
      ...Array.from({ length: 100 }, (_, i) => context(100 + i)),
    ].join('\n') + '\n';
    const result = compressToolOutput({ toolName: 'Bash', text });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('diff');
    expect(result!.text).toContain('+added middle line');
  });
});

describe('compressToolOutput: refusals', () => {
  it.each(['Read', 'Edit', 'Write', 'NotebookEdit'])('never compresses a %s result', (toolName) => {
    expect(compressToolOutput({ toolName, text: readFixture('pytest-log.txt') })).toBeNull();
  });

  it('does not compress its own output again', () => {
    // 200 lines of 65 B: over 4 KiB and far above the 20% floor, so only the marker can refuse the text.
    const plain = fixedLines(200);
    const marked = plain + '\n' + compressedMarker({ originalBytes: bytes(plain), compressedBytes: 1000, kind: 'log', path: '/state/x/y.txt' });

    expect(compressToolOutput({ toolName: 'Bash', text: plain })).not.toBeNull();
    expect(isCompressedOutput(marked)).toBe(true);
    expect(isCompressedOutput(plain)).toBe(false);
    expect(compressToolOutput({ toolName: 'Bash', text: marked })).toBeNull();
  });

  it('returns null when the time budget is already spent', () => {
    expect(compressToolOutput({ toolName: 'Bash', text: readFixture('pytest-log.txt'), limits: { budgetMs: 0 } })).toBeNull();
  });

  it('returns null when the compressor runs past its 2 s budget', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValueOnce(1_000).mockReturnValue(3_500);
      expect(compressToolOutput({ toolName: 'Bash', text: readFixture('pytest-log.txt') })).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('returns null above 2 MiB, before any work', () => {
    const root = makeTempDir();
    const text = 'error line\n'.repeat(Math.ceil((2 * 1024 * 1024 + 1) / 11));

    expect(compressToolOutput({ toolName: 'Bash', text, store: { stateRoot: root, session: 's' } })).toBeNull();
    expect(readdirSync(root)).toEqual([]);
  });

  it('writes no original for a JSON cut that runs past its budget', () => {
    const root = makeTempDir();
    const text = JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ id: i, note: 'x'.repeat(20) })));
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValueOnce(1_000).mockReturnValue(3_500);
      expect(compressToolOutput({ toolName: 'Bash', text, store: { stateRoot: root, session: 's' } })).toBeNull();
    } finally {
      now.mockRestore();
    }
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('compressedMarker', () => {
  it('writes the size change, the kind and the path of the original', () => {
    expect(compressedMarker({ originalBytes: 61440, compressedBytes: 7210, kind: 'log', path: '/state/compress/s/abc.txt' })).toBe(
      '[omc-compressed: 61440→7210 B, kind=log, original: /state/compress/s/abc.txt]',
    );
  });
});

describe('storeOriginal', () => {
  it('writes the text as given to <state>/state/compress/<session>/<sha12>.txt and returns the path', () => {
    const root = makeTempDir();
    const text = readFixture('pytest-log.txt');
    const { path, sha12 } = storeOriginal(root, 'session-1', text);

    expect(sha12).toBe(sha256(text).slice(0, 12));
    expect(path).toBe(join(root, 'state', 'compress', 'session-1', `${sha12}.txt`));
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('leaves no temporary file next to the stored original', () => {
    const root = makeTempDir();
    const { path } = storeOriginal(root, 'session-1', 'original text\n');

    expect(readdirSync(join(root, 'state', 'compress', 'session-1'))).toEqual([basename(path)]);
  });

  it('keeps a session name with path separators inside the compress directory', () => {
    const root = makeTempDir();
    const { path } = storeOriginal(root, '../../escape', 'text\n');

    expect(path.startsWith(join(root, 'state', 'compress') + '/')).toBe(true);
    expect(path).not.toContain('..');
  });
});
