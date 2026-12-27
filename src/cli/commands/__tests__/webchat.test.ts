import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webchatCommand } from '../webchat.js';

describe('omc webchat paste warns about skipped blocks', () => {
  let root: string;
  let previousCwd: string;
  let previousFlag: string | undefined;
  let errors: string[];

  beforeEach(() => {
    previousCwd = process.cwd();
    previousFlag = process.env.OMC_WEBCHAT;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-webchat-cli-')));
    spawnSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'src'));
    process.chdir(root);
    process.env.OMC_WEBCHAT = '1';
    process.exitCode = undefined;
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(previousCwd);
    if (previousFlag === undefined) delete process.env.OMC_WEBCHAT;
    else process.env.OMC_WEBCHAT = previousFlag;
    process.exitCode = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('prints the skipped block on stderr, applies the valid block and leaves the exit code unchanged', async () => {
    const answer = 'src/a.ts\n```ts\nexport const a = 1;\n```\n\nFile: package.json\n```json\n{}\n```\n';
    const file = join(root, 'answer.txt');
    writeFileSync(file, answer);
    await webchatCommand().parseAsync(['paste', '--from-file', file], { from: 'user' });
    expect(errors).toEqual(['Warning: line 7: block skipped, the line above is not a path: "File: package.json"']);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(root, 'src/a.ts'), 'utf-8')).toBe('export const a = 1;\n');
  });
});
