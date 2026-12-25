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
    // The state root and the hook switches of the developer's shell must not move the state the assertions read.
    OMC_STATE_DIR: '',
    OMC_HOME: join(root, 'omc-home'),
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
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

// A Write call that created the file, reported the way the host reports a new file (response type create).
function created(session: string, path: string, extra: Record<string, unknown> = {}): void {
  postTool(session, { tool_name: 'Write', tool_input: { file_path: path }, tool_response: { type: 'create', filePath: path }, ...extra }, 'track');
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

  it('ignores a test file outside the temp dir, a test file in a project tree, a notes file, a symlink, a file under the scratchpad and a file under a claude-* tree', () => {
    // Each rejected case is a created file that only its own rule refuses. The control at the end has the same payload and is tracked.
    const repo = join(work, 'app');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const inRepo = file(join(repo, 'src'), 'test_b.py');
    const notes = file(work, 'notes.md');
    const linkTarget = file(work, 'test_target.py');
    const link = join(work, 'test_link.py');
    symlinkSync(linkTarget, link);
    const scratch = join(work, 'scratch-dir');
    const inScratch = file(scratch, 'test_s.py');
    // The session scratchpad is a claude-* tree under the temp dir.
    const inScratchpad = file(join(work, 'claude-1000', 'session', 'scratchpad'), 'test_s.py');
    // Outside the hook's TMPDIR, in a directory that is not a project: only the temp root rule refuses it.
    const outside = file(join(root, 'outside'), 'test_out.py');

    created('hook-in-repo', inRepo, { cwd: repo }); // git tree and project directory rules
    created('hook-notes', notes); // name rule
    created('hook-link', link); // not a regular file
    created('hook-scratch', inScratch, { scratchpad_dir: scratch }); // scratchpad rule
    created('hook-scratchpad', inScratchpad); // claude-* segment rule
    created('hook-outside', outside, { cwd: project }); // temp root rule

    expect(entriesIn(repo, 'hook-in-repo')).toEqual([]);
    expect(trackedEntries('hook-notes')).toEqual([]);
    expect(trackedEntries('hook-link')).toEqual([]);
    expect(trackedEntries('hook-scratch')).toEqual([]);
    expect(trackedEntries('hook-scratchpad')).toEqual([]);
    expect(trackedEntries('hook-outside')).toEqual([]);

    // A test file outside the temp root (not under TMPDIR, not in the project): only the temp-root rule refuses it.
    const outsideRoot = file(join(root, 'elsewhere'), 'test_outside.py');
    created('hook-outside-root', outsideRoot);
    expect(trackedEntries('hook-outside-root')).toEqual([]);

    const control = file(work, 'test_control.py');
    created('hook-control', control);
    expect(trackedEntries('hook-control').map((entry) => entry.path)).toEqual([realpathSync(control)]);
  });

  it('does not track a test file that a Write call created outside the temp dir, with no git tree around it', () => {
    // root/outside is outside the hook's TMPDIR and has no .git above it: only the containment rule refuses it.
    const outside = file(join(root, 'outside'), 'test_o.py');
    created('hook-outside', outside);
    expect(trackedEntries('hook-outside')).toEqual([]);

    const control = file(work, 'test_outside_control.py');
    created('hook-outside', control);
    expect(trackedEntries('hook-outside').map((entry) => entry.path)).toEqual([realpathSync(control)]);
  });

  it('does not track a test file in a project without git under the temp dir', () => {
    // A project without .git keeps its state under HOME (no project .omc). The tracked control shows where that state is.
    const plain = join(work, 'plain-app');
    const inPlain = file(join(plain, 'src'), 'foo.test.ts');
    created('hook-plain', inPlain, { cwd: plain });
    const control = file(work, 'test_plain_control.py');
    created('hook-plain', control, { cwd: plain });

    expect(entriesIn(home, 'hook-plain').map((entry) => entry.path)).toEqual([realpathSync(control)]);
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

  it('tracks a mktemp template name and not the default mktemp name', () => {
    // A default mktemp prints tmp.XXXXXXXXXX, which the name rules do not match. A template with a tmp_ name does match.
    const defaultName = file(work, 'tmp.AbC123xyz0');
    const template = file(work, 'tmp_k2.txt');

    postTool('hook-mktemp-default', { tool_name: 'Bash', tool_input: { command: 'mktemp' }, tool_response: { stdout: `${defaultName}\n`, stderr: '' } }, 'track');
    postTool('hook-mktemp-default', { tool_name: 'Bash', tool_input: { command: 'mktemp /tmp/tmp_k2.XXXX' }, tool_response: { stdout: `${template}\n`, stderr: '' } }, 'track');

    expect(trackedEntries('hook-mktemp-default').map((entry) => entry.path)).toEqual([realpathSync(template)]);
  });

  it('writes no state with the switch unset or set to off', () => {
    const target = file(join(work, 'omc-off'), 'test_off.py');
    const payload = { tool_name: 'Write', tool_input: { file_path: target }, tool_response: { type: 'create', filePath: target } };

    // Unset, and set to a value the module reads as off: the hook loads the module only when the switch is set, so the second call
    // reaches the mode check inside the hook.
    postTool('hook-off', payload);
    postTool('hook-off-value', payload, 'off');
    expect(existsSync(join(project, '.omc', 'state', 'sessions', 'hook-off', 'temp-tracked.json'))).toBe(false);
    expect(existsSync(join(project, '.omc', 'state', 'sessions', 'hook-off-value', 'temp-tracked.json'))).toBe(false);

    // The same call with the switch on tracks the file, so the missing state above is the switch's doing.
    postTool('hook-off-control', payload, 'track');
    expect(trackedEntries('hook-off-control')).toHaveLength(1);
  });
});
