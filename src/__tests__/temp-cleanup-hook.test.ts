import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/post-tool-verifier.mjs', import.meta.url));

let root: string;
let home: string;
let project: string;
// The hook subprocess gets TMPDIR=tmpRoot, so os.tmpdir() is tmpRoot and the project tree lies outside it.
let tmpRoot: string;
let work: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-temp-hook-'));
  home = join(root, 'home');
  project = join(root, 'project');
  tmpRoot = join(root, 'tmp');
  work = join(tmpRoot, 'work');
  for (const dir of [home, tmpRoot, work]) mkdirSync(dir, { recursive: true });
  // A git project: the state root is <project>/.omc, the same as the TypeScript side resolves.
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// Runs the PostToolUse hook as a subprocess, the way the host runs it. The switch is set only when given.
function postTool(session: string, payload: Record<string, unknown>, mode?: string): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmpRoot,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_QUIET: '1',
  };
  delete env.OMC_TEMP_CLEANUP;
  if (mode !== undefined) env.OMC_TEMP_CLEANUP = mode;
  execFileSync(process.execPath, [SCRIPT], {
    input: JSON.stringify({ cwd: project, session_id: session, ...payload }),
    env,
    encoding: 'utf8',
  });
}

function entriesIn(repo: string, session: string): Array<{ path: string; category: string }> {
  const path = join(repo, '.omc', 'state', 'sessions', session, 'temp-tracked.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).entries : [];
}

function trackedEntries(session: string): Array<{ path: string; category: string }> {
  return entriesIn(project, session);
}

function file(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, 'x');
  return path;
}

describe('PostToolUse temp tracking (OMC_TEMP_CLEANUP=track)', () => {
  it('tracks a test file that a Write call created under the system temp dir', () => {
    const target = file(join(work, 'omc-t'), 'test_a.py');

    postTool('hook-write', { tool_name: 'Write', tool_input: { file_path: target }, tool_response: { type: 'create', filePath: target } }, 'track');

    const entries = trackedEntries('hook-write');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: realpathSync(target), category: 'test' });
  });

  it('does not track a test file that a Write call created in a project under the temp dir', () => {
    // The project is a git repository inside the temp dir: its files are project files, not temp files.
    const repo = join(work, 'app');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const target = file(join(repo, 'src'), 'foo.test.ts');

    postTool('hook-in-project', {
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: target },
      tool_response: { type: 'create', filePath: target },
    }, 'track');

    expect(entriesIn(repo, 'hook-in-project')).toEqual([]);
  });

  it('does not track a Write that overwrote an existing test file', () => {
    const target = file(join(work, 'omc-overwrite'), 'test_overwrite.py');

    postTool('hook-overwrite', {
      tool_name: 'Write',
      tool_input: { file_path: target },
      tool_response: { type: 'update', filePath: target },
    }, 'track');

    expect(trackedEntries('hook-overwrite')).toEqual([]);
  });

  it('ignores a test file in a project tree, a notes file, a symlink and a file under the scratchpad', () => {
    const session = 'hook-ignored';
    const inProject = file(project, 'test_b.py');
    const notes = file(work, 'notes.md');
    const linkTarget = file(work, 'test_target.py');
    const link = join(work, 'test_link.py');
    symlinkSync(linkTarget, link);
    const scratch = join(work, 'scratch-dir');
    const inScratch = file(scratch, 'test_s.py');

    for (const path of [inProject, notes, link]) {
      postTool(session, { tool_name: 'Write', tool_input: { file_path: path }, tool_response: { success: true } }, 'track');
    }
    postTool(session, {
      tool_name: 'Write',
      tool_input: { file_path: inScratch },
      tool_response: { success: true },
      scratchpad_dir: scratch,
    }, 'track');

    expect(trackedEntries(session)).toEqual([]);
  });

  it('tracks a temp file whose path a Bash mktemp call printed', () => {
    const made = file(work, 'tmp_k.txt');

    postTool('hook-mktemp', {
      tool_name: 'Bash',
      tool_input: { command: 'mktemp /tmp/tmp_k.XXXX' },
      tool_response: { stdout: `${made}\n`, stderr: '' },
    }, 'track');

    const entries = trackedEntries('hook-mktemp');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: realpathSync(made), category: 'temp' });
  });

  it('writes no state with the switch off', () => {
    const target = file(join(work, 'omc-off'), 'test_off.py');

    postTool('hook-off', { tool_name: 'Write', tool_input: { file_path: target }, tool_response: { success: true } });

    expect(existsSync(join(project, '.omc', 'state', 'sessions', 'hook-off'))).toBe(false);
  });
});
