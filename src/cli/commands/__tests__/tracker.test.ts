import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { defaultGhRunner, type GhRunner } from '../../../lib/tracker/gh.js';
import { runDupcheckCommand } from '../tracker.js';

describe('omc tracker dupcheck command', () => {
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

  it('refuses to run without OMC_TRACKER=1 and makes no gh call', async () => {
    const forbidden: GhRunner = async () => {
      throw new Error('gh must not be called while the switch is off');
    };

    const result = await runDupcheckCommand(
      { title: 'Upload fails', bodyFile: 'body.md' },
      { cwd: dir, env: {}, run: forbidden },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('OMC_TRACKER=1');
    expect(result.stdout).toBe('');
  });

  it('exits 3 with the install hint when gh is not on PATH', async () => {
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

  it('prints the verdict, the epistemic state and the items as text', async () => {
    const run: GhRunner = async (args) => {
      if (args[0] === 'repo') return 'o/r\n';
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
});
