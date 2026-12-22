import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stdinLines, webchatCommand } from '../commands/webchat.js';

const WEBCHAT_ENV = [
  'OMC_WEBCHAT',
  'OMC_WEBCHAT_MAP_BYTES',
  'OMC_WEBCHAT_COPY_CMD',
  'OMC_WEBCHAT_PASTE_CMD',
] as const;

let tempDir: string;
let originalCwd: string;
let originalExitCode: typeof process.exitCode;
const originalEnv: Record<string, string | undefined> = {};

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: tempDir, stdio: 'ignore' });
}

async function runWebchat(args: string[]): Promise<void> {
  await webchatCommand().parseAsync(['node', 'webchat', ...args]);
}

function outFile(): string {
  return readFileSync(join(tempDir, 'out.txt'), 'utf-8');
}

beforeEach(() => {
  originalCwd = process.cwd();
  originalExitCode = process.exitCode;
  for (const name of WEBCHAT_ENV) originalEnv[name] = process.env[name];
  tempDir = mkdtempSync(join(tmpdir(), 'webchat-copy-'));
  git('init', '-q');
  process.chdir(tempDir);
  process.env.OMC_WEBCHAT = '1';
  process.env.OMC_WEBCHAT_COPY_CMD = 'cat > out.txt';
  delete process.env.OMC_WEBCHAT_MAP_BYTES;
  delete process.env.OMC_WEBCHAT_PASTE_CMD;
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const name of WEBCHAT_ENV) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
  process.exitCode = originalExitCode;
  rmSync(tempDir, { recursive: true, force: true });
});

describe('omc webchat copy', () => {
  it('joins instruction words given without quotes', async () => {
    writeFileSync(join(tempDir, 'a.txt'), 'x\n');

    await runWebchat(['copy', '--add', 'a.txt', 'fix', 'the', 'bug']);

    expect(outFile()).toContain('fix the bug');
  });

  it('is off unless OMC_WEBCHAT=1 and exits with code 1', async () => {
    delete process.env.OMC_WEBCHAT;
    writeFileSync(join(tempDir, 'a.txt'), 'x\n');

    await runWebchat(['copy', '--add', 'a.txt', 'change it']);

    expect(process.exitCode).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('OMC_WEBCHAT=1');
    expect(existsSync(join(tempDir, 'out.txt'))).toBe(false);
  });

  it('packs edit and read files, masks secrets and hands the package to OMC_WEBCHAT_COPY_CMD', async () => {
    writeFileSync(join(tempDir, 'a.txt'), 'key=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA\n');
    writeFileSync(join(tempDir, 'b.txt'), 'read only line\n');

    await runWebchat(['copy', '--add', 'a.txt', '--read', 'b.txt', 'rename the key']);

    const out = outFile();
    expect(out).toContain('a.txt');
    expect(out).toContain('b.txt');
    expect(out).toContain('read only line');
    expect(out).toContain('rename the key');
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('sk-ant-api03');
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses a .env argument with code 1 and writes nothing', async () => {
    writeFileSync(join(tempDir, '.env'), 'TOKEN=value\n');
    writeFileSync(join(tempDir, 'a.txt'), 'x\n');

    await runWebchat(['copy', '--add', 'a.txt', '--read', '.env', 'do it']);

    expect(process.exitCode).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('.env');
    expect(existsSync(join(tempDir, 'out.txt'))).toBe(false);
  });

  it('reads a relative --add path from the directory it runs in, not from the repository root', async () => {
    mkdirSync(join(tempDir, 'sub'));
    writeFileSync(join(tempDir, 'a.txt'), 'root file\n');
    writeFileSync(join(tempDir, 'sub', 'a.txt'), 'sub file\n');
    process.chdir(join(tempDir, 'sub'));

    await runWebchat(['copy', '--add', 'a.txt', 'change it']);

    expect(process.exitCode).toBeUndefined();
    const out = outFile();
    expect(out).toContain('=== file sub/a.txt ===\nsub file');
    expect(out).not.toContain('root file');
  });

  it('adds the tracked file list with --map and cuts it at OMC_WEBCHAT_MAP_BYTES', async () => {
    writeFileSync(join(tempDir, 'a1.txt'), 'x\n');
    writeFileSync(join(tempDir, 'a2.txt'), 'x\n');
    writeFileSync(join(tempDir, 'z9.txt'), 'x\n');
    git('add', 'a1.txt', 'a2.txt', 'z9.txt');
    process.env.OMC_WEBCHAT_MAP_BYTES = '15';

    await runWebchat(['copy', '--map', 'look at the map']);

    const out = outFile();
    expect(out).toContain('a1.txt');
    expect(out).toContain('a2.txt');
    expect(out).not.toContain('z9.txt');
  });
});

describe('omc webchat paste', () => {
  const FENCE = '```';

  it('creates a file from a full-file block', async () => {
    writeFileSync(join(tempDir, 'reply.md'), `new.txt\n${FENCE}\nhello\n${FENCE}\n`);

    await runWebchat(['paste', '--from-file', 'reply.md']);

    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(tempDir, 'new.txt'), 'utf-8')).toBe('hello\n');
  });

  it('replaces one existing line from a SEARCH/REPLACE block', async () => {
    writeFileSync(join(tempDir, 'a.txt'), 'one\ntwo\nthree\n');
    writeFileSync(
      join(tempDir, 'reply.md'),
      `a.txt\n${FENCE}\n<<<<<<< SEARCH\ntwo\n=======\nTWO\n>>>>>>> REPLACE\n${FENCE}\n`,
    );

    await runWebchat(['paste', '--from-file', 'reply.md']);

    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(tempDir, 'a.txt'), 'utf-8')).toBe('one\nTWO\nthree\n');
  });

  it('changes no file when a second block has a SEARCH that is not in the file', async () => {
    writeFileSync(join(tempDir, 'a.txt'), 'one\n');
    writeFileSync(join(tempDir, 'b.txt'), 'real\n');
    writeFileSync(
      join(tempDir, 'reply.md'),
      'a.txt\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n\nb.txt\n<<<<<<< SEARCH\nmissing\n=======\nx\n>>>>>>> REPLACE\n',
    );

    await runWebchat(['paste', '--from-file', 'reply.md']);

    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(tempDir, 'a.txt'), 'utf-8')).toBe('one\n');
    expect(readFileSync(join(tempDir, 'b.txt'), 'utf-8')).toBe('real\n');
  });

  it('refuses a path that leaves the repository even without OMC_RESTRICT_TOOL_PATHS', async () => {
    const escapeName = `webchat-escape-${process.pid}.txt`;
    writeFileSync(join(tempDir, 'reply.md'), `../${escapeName}\n${FENCE}\nx\n${FENCE}\n`);

    await runWebchat(['paste', '--from-file', 'reply.md']);

    expect(process.exitCode).toBe(1);
    expect(existsSync(join(tempDir, '..', escapeName))).toBe(false);
  });

  it('refuses a path that goes through a symbolic link to a directory outside the repository', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'webchat-outside-'));
    try {
      mkdirSync(join(outside, 'dir'));
      symlinkSync(outside, join(tempDir, 'link'));
      writeFileSync(join(tempDir, 'reply.md'), `link/f.txt\n${FENCE}\nx\n${FENCE}\n`);

      await runWebchat(['paste', '--from-file', 'reply.md']);

      expect(process.exitCode).toBe(1);
      expect(existsSync(join(outside, 'f.txt'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reads the answer from the clipboard through OMC_WEBCHAT_PASTE_CMD and applies it', async () => {
    writeFileSync(join(tempDir, 'a.txt'), 'one\n');
    writeFileSync(join(tempDir, 'reply.md'), `a.txt\n${FENCE}\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n${FENCE}\n`);
    process.env.OMC_WEBCHAT_PASTE_CMD = 'cat reply.md';

    await runWebchat(['paste']);

    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(tempDir, 'a.txt'), 'utf-8')).toBe('ONE\n');
  });

  it('--dry-run checks the blocks and writes nothing', async () => {
    writeFileSync(join(tempDir, 'new.txt'), '');
    writeFileSync(join(tempDir, 'reply.md'), `new.txt\n${FENCE}\nhello\n${FENCE}\n`);

    await runWebchat(['paste', '--dry-run', '--from-file', 'reply.md']);

    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(tempDir, 'new.txt'), 'utf-8')).toBe('');
  });
});

describe('omc webchat run input', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('hands piped lines out in order and then null', async () => {
    const input = new PassThrough();
    const lines = stdinLines(input, false);
    input.end('first\nsecond\n');

    expect(await lines.next()).toBe('first');
    expect(await lines.next()).toBe('second');
    expect(await lines.next()).toBeNull();
    lines.close();
  });

  it('reports the input closed after Ctrl-C on a terminal, so the run can stop', async () => {
    const input = new PassThrough();
    const lines = stdinLines(input, true);
    input.write('\x03');
    await settle();

    expect(lines.closed()).toBe(true);
    expect(await lines.next()).toBeNull();
  });

  it('drops a line typed before the prompt, so a stray Enter does not apply the changes', async () => {
    const input = new PassThrough();
    const lines = stdinLines(input, true);
    input.write('stray\n');
    await settle();

    const answer = lines.next();
    input.write('\n');

    expect(await answer).toBe('');
    lines.close();
  });
});
