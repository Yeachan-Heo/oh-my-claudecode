import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The Stop test run of the auto-check hook (scripts/auto-check.mjs) and its pass for the discipline gate. The commands are `node -e`
// stubs; no real test runner starts.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'auto-check.mjs');

const PASS_TEST = ['node', '-e', 'process.exit(0)'];
// Passes once the repository holds ok.flag, so a test can be repaired between two Stops.
const PASS_WITH_FLAG = ['node', '-e', "process.exit(require('fs').existsSync('ok.flag') ? 0 : 1)"];
const DISCIPLINE_ON = { OMC_DISCIPLINE: '1' };
const stop = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function gitRepo(prefix: string): string {
  const path = tmp(prefix);
  expect(spawnSync('git', ['init', '-q'], { cwd: path }).status).toBe(0);
  return path;
}

interface Fixture {
  home: string;
  proj: string;
  repoA: string;
  repoB: string;
}

// Repository A fails its test until ok.flag exists; repository B always passes. Both have their own entry in the user config.
function fixture(): Fixture {
  const home = tmp('ac-home-');
  const proj = tmp('ac-proj-');
  const repoA = gitRepo('ac-repo-a-');
  const repoB = gitRepo('ac-repo-b-');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const config = { autoCheck: { repos: { [repoA]: { test: PASS_WITH_FLAG }, [repoB]: { test: PASS_TEST } } } };
  writeFileSync(join(home, '.claude', '.omc-config.json'), JSON.stringify(config));
  return { home, proj, repoA, repoB };
}

function runHook(f: Fixture, args: string[], payload: Record<string, unknown>, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: f.proj,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      HOME: f.home,
      LANG: 'C.UTF-8',
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      ...env,
    },
    input: JSON.stringify({ session_id: 'sess-1', cwd: f.proj, ...payload }),
    encoding: 'utf-8',
    timeout: 60_000,
  });
  if (result.status === null) throw new Error(`auto-check did not exit: ${result.error?.message ?? result.signal}`);
  const stdout = result.stdout.trim();
  return { status: result.status, json: stdout ? JSON.parse(stdout) as { decision?: string } : undefined };
}

const edit = (file: string) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
});

/** The discipline state the hooks wrote under the sandbox, or null when none was written. */
function disciplineState(f: Fixture): Record<string, number> | null {
  const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return walk(child);
    return entry.name === 'discipline.json' ? [child] : [];
  });
  const found = [f.home, f.proj, f.repoA, f.repoB].flatMap((root) => walk(root));
  return found.length === 0 ? null : JSON.parse(readFileSync(found[0], 'utf-8')) as Record<string, number>;
}

describe('auto check: a Stop pass after an open test failure', () => {
  it('a Stop whose test passes does not count while an earlier Stop failure of another repository is open', () => {
    const f = fixture();
    const fileA = join(f.repoA, 'a.ts');
    const fileB = join(f.repoB, 'b.ts');
    writeFileSync(fileA, 'export const a = 1;\n');
    writeFileSync(fileB, 'export const b = 1;\n');

    runHook(f, [], edit(fileA), DISCIPLINE_ON);
    expect(runHook(f, ['stop'], stop, DISCIPLINE_ON).json?.decision).toBe('block');

    runHook(f, [], edit(fileB), DISCIPLINE_ON);
    expect(runHook(f, ['stop'], stop, DISCIPLINE_ON).json?.decision).toBeUndefined();
    expect(disciplineState(f)?.lastVerifySeq).toBeUndefined();
  });

  it('a Stop whose test passes counts once the earlier failure is repaired', () => {
    const f = fixture();
    const fileA = join(f.repoA, 'a.ts');
    writeFileSync(fileA, 'export const a = 1;\n');

    runHook(f, [], edit(fileA), DISCIPLINE_ON);
    expect(runHook(f, ['stop'], stop, DISCIPLINE_ON).json?.decision).toBe('block');

    writeFileSync(join(f.repoA, 'ok.flag'), '');
    runHook(f, [], edit(fileA), DISCIPLINE_ON);
    expect(runHook(f, ['stop'], stop, DISCIPLINE_ON).json?.decision).toBeUndefined();
    expect(disciplineState(f)?.lastVerifySeq ?? 0).toBeGreaterThan(0);
  });
});
