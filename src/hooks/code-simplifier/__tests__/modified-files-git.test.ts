import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getModifiedFiles } from '../index.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

// A repository with a modified non-ASCII file and a deleted file.
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-code-simplifier-'));
  tempDirs.push(dir);
  git(dir, ['init', '-q']);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'café.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src', 'gone.ts'), 'export const b = 2;\n');
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);

  writeFileSync(join(dir, 'src', 'café.ts'), 'export const a = 3;\n');
  git(dir, ['rm', '-q', 'src/gone.ts']);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('getModifiedFiles on real git output', () => {
  it('lists a modified non-ASCII file unquoted and leaves out a deleted file', () => {
    const dir = makeRepo();
    expect(getModifiedFiles(dir)).toEqual(['src/café.ts']);
  });
});

// The standalone template imports ./lib/ at load time; the installer provides that
// directory from scripts/lib, so the fixture mirrors the installed layout.
const STANDALONE_FIXTURE = mkdtempSync(join(tmpdir(), 'omc-code-simplifier-standalone-'));
copyHookLibDir(join(STANDALONE_FIXTURE, 'lib'));
copyFileSync(join(process.cwd(), 'templates', 'hooks', 'code-simplifier.mjs'), join(STANDALONE_FIXTURE, 'code-simplifier.mjs'));
afterAll(() => rmSync(STANDALONE_FIXTURE, { recursive: true, force: true }));

const SCRIPTS = [
  ['plugin hook', join(process.cwd(), 'scripts', 'code-simplifier.mjs')],
  ['standalone template', join(STANDALONE_FIXTURE, 'code-simplifier.mjs')],
] as const;

function runStop(script: string, repoDir: string, omcHome: string, homeDir: string): Record<string, unknown> {
  const baseEnv = { ...process.env };
  for (const key of ['OMC_HOME', 'OMC_STATE_DIR', 'XDG_CONFIG_HOME', 'CLAUDE_PLUGIN_ROOT', 'OMC_JEV', 'OMC_JEV_PROFILE', 'GIT_DIR', 'GIT_WORK_TREE']) {
    delete baseEnv[key];
  }
  const stdout = execFileSync(process.execPath, [script], {
    input: JSON.stringify({ session_id: 'modified-files-test', cwd: repoDir, hook_event_name: 'Stop' }),
    encoding: 'utf-8',
    timeout: 10000,
    env: { ...baseEnv, HOME: homeDir, USERPROFILE: homeDir, NODE_ENV: 'test', OMC_HOME: omcHome },
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe.each(SCRIPTS)('code-simplifier %s modified files', (_label, script) => {
  it('reports the same unquoted non-ASCII file list and leaves out deleted files', () => {
    const repoDir = makeRepo();
    const runRoot = mkdtempSync(join(tmpdir(), 'omc-code-simplifier-run-'));
    tempDirs.push(runRoot);
    const homeDir = join(runRoot, 'home');
    const omcHome = join(runRoot, 'omc-home');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }), 'utf-8');

    const out = runStop(script, repoDir, omcHome, homeDir);
    expect(out.decision).toBe('block');
    const reason = String(out.reason);
    expect(reason).toContain('  - src/café.ts');
    expect(reason).not.toContain('gone.ts');
  });
});
