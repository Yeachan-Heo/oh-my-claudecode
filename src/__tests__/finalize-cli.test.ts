import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeInit, finalizeRun } from '../cli/commands/finalize.js';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let TMP = '';

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-finalize-cli-'));
});

afterAll(() => {
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

function makeProject(name: string, scripts: Record<string, string>): string {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, scripts }));
  execFileSync('git', ['add', 'package.json'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  return dir;
}

function writeProjectFinalize(dir: string, commands: Array<{ name: string; run: string; lane?: string }>): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands } }));
}

describe('omc finalize init', () => {
  it('prints the proposal and writes nothing without --yes', () => {
    const dir = makeProject('init-dry', { test: 'vitest', build: 'tsc' });
    const lines: string[] = [];
    expect(finalizeInit({ cwd: dir, out: (line) => lines.push(line) })).toBe(0);
    expect(lines.join('\n')).toContain('unit: npm run test');
    expect(existsSync(join(dir, '.claude', 'omc.jsonc'))).toBe(false);
  });

  it('writes the proposal to the project config with --yes', () => {
    const dir = makeProject('init-yes', { test: 'vitest', build: 'tsc' });
    expect(finalizeInit({ cwd: dir, yes: true, out: () => undefined })).toBe(0);
    const saved = JSON.parse(readFileSync(join(dir, '.claude', 'omc.jsonc'), 'utf8'));
    expect(saved.finalize.commands.map((command: { name: string }) => command.name)).toEqual(['unit', 'build']);
    expect(saved.finalize.requirePr).toBe(false);
    expect(saved.finalize.requireReview).toBe(false);
  });
});

describe('omc finalize run', () => {
  it('exits 0 when every configured command passes', async () => {
    const dir = makeProject('run-pass', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(['unit: passed']);
  });

  it('exits 1 when a command fails', async () => {
    const dir = makeProject('run-fail', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'false' }]);
    expect(await finalizeRun({ cwd: dir, out: () => undefined })).toBe(1);
  });

  it('exits 1 with a hint when no commands are configured', async () => {
    const dir = makeProject('run-none', {});
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('omc finalize init');
  });
});
