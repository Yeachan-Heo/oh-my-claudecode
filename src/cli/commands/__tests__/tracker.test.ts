import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { BISECT_LABEL } from '../../../lib/tracker/bisect.js';
import { defaultGhRunner, type GhRunner } from '../../../lib/tracker/gh.js';
import { runBisectCommand, runCalibrateCommand, runDupcheckCommand } from '../tracker.js';

const forbidden: GhRunner = async () => {
  throw new Error('gh must not be called while the switch is off');
};

describe('omc tracker commands', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-tracker-cli-'));
    writeFileSync(join(dir, 'body.md'), 'Crash in src/upload/client.py:10 on big files.\n');
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('dupcheck refuses to run without OMC_TRACKER=1 and makes no gh call', async () => {
    const result = await runDupcheckCommand({ title: 'Upload fails', bodyFile: 'body.md' }, { cwd: dir, env: {}, run: forbidden });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('OMC_TRACKER=1');
    expect(result.stdout).toBe('');
  });

  it('calibrate refuses to run without OMC_TRACKER=1 and makes no gh call', async () => {
    const result = await runCalibrateCommand({ cwd: dir, env: {}, run: forbidden });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('OMC_TRACKER=1');
  });

  it('bisect refuses to run without OMC_TRACKER=1', async () => {
    const result = await runBisectCommand({ good: 'v1', bad: 'HEAD' }, { cwd: dir, env: {} });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('OMC_TRACKER=1');
    expect(result.stdout).toBe('');
  });

  it('bisect with the switch on rejects a ref that git would read as an option', async () => {
    const result = await runBisectCommand({ good: '--output=/tmp/x', bad: 'HEAD' }, { cwd: dir, env: { OMC_TRACKER: '1' } });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not a git ref');
  });

  it('dupcheck exits 3 with the install hint when gh is not on PATH', async () => {
    // An empty PATH directory: gh cannot be found.
    const empty = join(dir, 'empty-bin');
    mkdirSync(empty);
    process.env.PATH = empty;

    const result = await runDupcheckCommand(
      { title: 'Upload fails', bodyFile: 'body.md', json: true },
      { cwd: dir, env: { OMC_TRACKER: '1' }, run: defaultGhRunner },
    );

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('https://cli.github.com');
    expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'unknown', epistemic: 'unavailable', items: [] });
  });

  it('calibrate exits 3 with the install hint when gh is not on PATH', async () => {
    const empty = join(dir, 'empty-bin');
    mkdirSync(empty);
    process.env.PATH = empty;

    const result = await runCalibrateCommand({ cwd: dir, env: { OMC_TRACKER: '1' }, run: defaultGhRunner });

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('https://cli.github.com');
  });

  it('prints the verdict, the epistemic state and the items as text', async () => {
    const run: GhRunner = async (args) => {
      if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' });
      if (args[0] === 'issue' && args[1] === 'list') {
        return JSON.stringify([
          {
            number: 2,
            title: 'Upload fails with ECONNRESET on large files',
            body: 'Crash in src/upload/client.py:10 on big files.',
            state: 'OPEN',
            labels: [],
            url: 'https://github.com/o/r/issues/2',
          },
        ]);
      }
      if (args[0] === 'pr') return '[]';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const result = await runDupcheckCommand(
      { title: 'Upload fails with ECONNRESET on large files', bodyFile: 'body.md' },
      { cwd: dir, env: { OMC_TRACKER: '1' }, run },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('verdict: duplicate_of');
    expect(result.stdout).toContain('epistemic: uncalibrated');
    expect(result.stdout).toContain('#2 ');
  });

  it('searches the repository named by --repo and never asks for the one in the working directory', async () => {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'repo') throw new Error('the working directory must not be asked for its repository');
      if (args[0] === 'issue' && args[1] === 'list') return '[]';
      if (args[0] === 'pr') return '[]';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const result = await runDupcheckCommand(
      { title: 'Upload fails', bodyFile: 'body.md', repo: 'acme/tool', json: true },
      { cwd: dir, env: { OMC_TRACKER: '1' }, run },
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ verdict: 'none' });
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args[args.indexOf('--repo') + 1]).toBe('acme/tool');
  });

  it('refuses a --repo that is not a repository, before any gh call', async () => {
    const result = await runDupcheckCommand(
      { title: 'Upload fails', bodyFile: 'body.md', repo: 'acme tool' },
      { cwd: dir, env: { OMC_TRACKER: '1' }, run: forbidden },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('not a repository: acme tool');
  });

  it('bisect prints the ranking as JSON with its label, and a frame warning on stderr', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'omc-tracker-bisect-'));
    try {
      const git = (args: string[]): string =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
          cwd: repoDir,
          encoding: 'utf8',
        });
      git(['init', '-q']);
      mkdirSync(join(repoDir, 'src'));
      writeFileSync(join(repoDir, 'src', 'a.py'), 'x = 1\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'first']);
      const good = git(['rev-parse', 'HEAD']).trim();
      writeFileSync(join(repoDir, 'src', 'a.py'), 'x = 2\n');
      git(['commit', '-q', '-am', 'change a']);
      writeFileSync(join(repoDir, 'frames.txt'), 'src/missing.py:3\n');

      const result = await runBisectCommand(
        { good, bad: 'HEAD', frames: 'frames.txt', json: true },
        { cwd: repoDir, env: { OMC_TRACKER: '1' } },
      );

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.label).toBe(BISECT_LABEL);
      expect(parsed.candidates).toHaveLength(1);
      expect(parsed.candidates[0].subject).toBe('change a');
      expect(result.stderr).toContain('no frame names a file changed');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('parses --repo in the real program and passes it to every gh call', async () => {
    // A gh stub first on PATH: it logs each call and answers empty lists.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'gh-calls.log');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n  "issue list"|"pr list") echo '[]' ;;\n  *) echo "unexpected gh call: $*" >&2; exit 1 ;;\nesac\n`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
    vi.stubEnv('OMC_TRACKER', '1');
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../../index.js');
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await buildProgram().parseAsync(
        ['tracker', 'dupcheck', '--title', 'Upload fails', '--body-file', join(dir, 'body.md'), '--repo', 'acme/tool', '--json'],
        { from: 'user' },
      );
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }

    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((call) => call.startsWith('issue list'))).toBe(true);
    for (const call of calls) expect(call).toContain('--repo acme/tool');
    expect(JSON.parse(writes.join(''))).toMatchObject({ verdict: 'none' });
    expect(process.exitCode).toBe(0);
    process.exitCode = undefined;
  });
});
