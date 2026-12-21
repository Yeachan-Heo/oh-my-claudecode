import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docsExportCommand } from '../commands/docs-export.js';

type FakeStats = {
  numeric: { dev: number; ino: number; isFile: () => boolean };
  bigint: { dev: bigint; ino: bigint; isFile: () => boolean };
};

const identityOverrides = vi.hoisted(() => new Map<string, FakeStats>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    statSync: ((path: Parameters<typeof actual.statSync>[0], options?: Parameters<typeof actual.statSync>[1]) => {
      const override = identityOverrides.get(String(path));
      if (override) {
        const wantsBigint = typeof options === 'object'
          && options !== null
          && 'bigint' in options
          && Boolean((options as { bigint?: boolean }).bigint);
        return wantsBigint ? override.bigint : override.numeric;
      }
      return actual.statSync(path, options as never);
    }) as typeof actual.statSync,
  };
});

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

const realPath = process.env.PATH ?? '';
const originalCwd = process.cwd();

let work: string;
let bin: string;
let cwd: string;

function fakeStats(dev: bigint, ino: bigint): FakeStats {
  return {
    numeric: { dev: Number(dev), ino: Number(ino), isFile: () => true },
    bigint: { dev, ino, isFile: () => true },
  };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-docs-export-identity-'));
  bin = join(work, 'bin');
  mkdirSync(bin);
  mkdirSync(join(work, 'project'));
  cwd = realpathSync(join(work, 'project'));
  writeFileSync(join(cwd, 'a.md'), '# Title\n\nBody.\n');
  writeFileSync(join(cwd, 'a.pptx'), 'original bytes');
  const pandoc = join(bin, 'pandoc');
  writeFileSync(pandoc, FAKE_PANDOC);
  chmodSync(pandoc, 0o755);
  process.chdir(cwd);
  process.env.PATH = bin;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  identityOverrides.clear();
  vi.restoreAllMocks();
  process.env.PATH = realPath;
  process.chdir(originalCwd);
  rmSync(work, { recursive: true, force: true });
});

describe('omc docs export file identity', () => {
  // Real NTFS file ids observed on one volume: both round to the same Number, so a Number comparison merges them.
  const dev = 312828405n;
  const low = 21110623256064774n;
  const high = 21110623256064776n;

  it('keeps distinct bigint ids beyond 2^53 distinct for input and output', async () => {
    expect(Number(low)).toBe(Number(high));
    const input = join(cwd, 'a.md');
    const output = join(cwd, 'a.pptx');
    identityOverrides.set(input, fakeStats(dev, low));
    identityOverrides.set(output, fakeStats(dev, high));

    const code = await docsExportCommand(input, { to: 'pptx', out: output, force: true });

    expect(code).toBe(0);
    expect(existsSync(join(bin, 'args.txt'))).toBe(true);
  });

  it('still refuses an output with the same bigint identity', async () => {
    const input = join(cwd, 'a.md');
    const output = join(cwd, 'a.pptx');
    identityOverrides.set(input, fakeStats(dev, high));
    identityOverrides.set(output, fakeStats(dev, high));

    const code = await docsExportCommand(input, { to: 'pptx', out: output, force: true });

    expect(code).toBe(1);
    expect(existsSync(join(bin, 'args.txt'))).toBe(false);
  });
});
