import { existsSync, mkdtempSync, chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runIsolatedClaude } from '../isolated-claude.js';

interface RunRecord {
  cwd: string;
  mode: number;
  argv: string[];
  disableOmc: string | undefined;
}

// Fake `claude`: a node script that records its working directory, mode, arguments and DISABLE_OMC, then answers by
// the text on stdin: "fail" exits 3 with stderr, "hang" never ends, "big" prints past the size cap.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
  cwd: process.cwd(),
  mode: fs.statSync(process.cwd()).mode & 0o777,
  argv: process.argv.slice(2),
  disableOmc: process.env.DISABLE_OMC,
}));
if (input === 'fail') {
  process.stderr.write('boom');
  process.exit(3);
} else if (input === 'hang') {
  setInterval(() => {}, 1000);
} else if (input === 'big') {
  process.stdout.write('x'.repeat(70 * 1024));
} else {
  process.stdout.write('answer');
}
`;

let root: string;
let recordFile: string;
const savedPath = process.env.PATH;
const savedRecord = process.env.FAKE_RECORD;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-isolated-test-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
  recordFile = join(root, 'record.json');
  process.env.PATH = `${bin}:${savedPath ?? ''}`;
  process.env.FAKE_RECORD = recordFile;
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedRecord === undefined) delete process.env.FAKE_RECORD;
  else process.env.FAKE_RECORD = savedRecord;
  rmSync(root, { recursive: true, force: true });
});

const readRecord = (): RunRecord => JSON.parse(readFileSync(recordFile, 'utf8')) as RunRecord;

/** The run directory is removed after the process exits, which can be after the promise has already settled. */
async function waitForRemoval(path: string): Promise<void> {
  for (let i = 0; i < 100 && existsSync(path); i++) await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('runIsolatedClaude', () => {
  it('runs in a new 0700 directory with user settings only, and removes the directory afterwards', async () => {
    const answer = await runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'notes please' });
    expect(answer).toBe('answer');
    const run = readRecord();
    expect(dirname(run.cwd)).toBe(realpathSync(tmpdir()));
    expect(basename(run.cwd)).toMatch(/^omc-isolated-claude-/);
    expect(run.mode).toBe(0o700);
    expect(run.disableOmc).toBe('1');
    expect(run.argv).toEqual(expect.arrayContaining(['-p', '--setting-sources', 'user', '--tools', '', '--strict-mcp-config']));
    expect(existsSync(run.cwd)).toBe(false);
  });

  it('removes the run directory after a non-zero exit and reports stderr', async () => {
    await expect(runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'fail' })).rejects.toThrow(
      'claude exited with code 3: boom',
    );
    expect(existsSync(readRecord().cwd)).toBe(false);
  });

  it('times out, and removes the run directory once the process is gone', async () => {
    await expect(
      runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'hang', timeoutMs: 300 }),
    ).rejects.toThrow('claude run timed out after 300 ms');
    const { cwd } = readRecord();
    await waitForRemoval(cwd);
    expect(existsSync(cwd)).toBe(false);
  });

  it('rejects an answer over the size cap', async () => {
    await expect(runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'big' })).rejects.toThrow(
      'claude output is over the size limit',
    );
  });
});
