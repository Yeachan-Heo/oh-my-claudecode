/**
 * The conflict hint of the Read hook (post-tool-rules-injector.mjs, OMC_CONFLICT_HINT=1): a file with git conflict markers
 * gets one line with its block count and line ranges, placed before the rules and the directory context, and naming the
 * conflict tools when the conflict group is enabled or the fix-merge-conflicts skill when it is not.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const RUN_CJS = join(REPO_ROOT, 'scripts', 'run.cjs');
const CONFLICT_FILE = 'x\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\ny\n';
const SWITCH_ON = { OMC_CONFLICT_HINT: '1' };
const GROUP_ON = { OMC_ENABLE_TOOLS: 'conflict' };

function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => (
      typeof entry[1] === 'string' && !/^(OMC_|EVAL_OMC_|DISABLE_OMC|CLAUDE_CONFIG_DIR)/.test(entry[0])
    )),
  );
}

function runRead(input: Record<string, unknown>, home: string, env: Record<string, string>): string {
  const result = spawnSync(process.execPath, [RUN_CJS, join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs')], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...cleanEnv(), HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...env },
    timeout: 60000,
  });
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop() ?? '{}');
  return String(output.hookSpecificOutput?.additionalContext ?? '');
}

/** A project with a file at `name`, and the Read input that names it. */
function project(prefix: string, name: string, text: string | Buffer): { root: string; home: string; input: (offset?: number) => Record<string, unknown> } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, name), text);
  return {
    root,
    home,
    input: (offset) => ({
      cwd: root,
      session_id: `${prefix}${offset ?? ''}`,
      tool_name: 'Read',
      tool_input: { file_path: join(root, name), ...(offset === undefined ? {} : { offset }) },
    }),
  };
}

describe('conflict hint of the Read hook', () => {
  it('names the block count and line range, and the conflict tools when the group is enabled', () => {
    const p = project('conflict-hint-on-', 'a.txt', CONFLICT_FILE);
    try {
      const text = runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(text).toContain('L2-6');
      expect(text).toContain('conflict_list');
      expect(text).toContain('conflict_resolve');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('gives the hint for a file whose markers have no label', () => {
    const p = project('conflict-hint-bare-', 'a.txt', 'x\n<<<<<<<\nours\n=======\ntheirs\n>>>>>>>\ny\n');
    try {
      const text = runRead(p.input(), p.home, SWITCH_ON);
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(text).toContain('L2-6');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('writes a removed character in the file name escaped, not as the character', () => {
    const p = project('conflict-hint-escape-', 'a\u200b.txt', CONFLICT_FILE);
    try {
      const text = runRead(p.input(), p.home, SWITCH_ON);
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(text).not.toContain('\u200b');
      expect(text).toMatch(/\\u200b\.txt"/i);
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('points at the fix-merge-conflicts skill and not at conflict_resolve when the group is off', () => {
    const p = project('conflict-hint-off-', 'a.txt', CONFLICT_FILE);
    try {
      const text = runRead(p.input(), p.home, SWITCH_ON);
      expect(text).toContain('fix-merge-conflicts');
      expect(text).not.toContain('conflict_resolve');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('adds nothing without OMC_CONFLICT_HINT=1', () => {
    const p = project('conflict-hint-switch-', 'a.txt', CONFLICT_FILE);
    try {
      expect(runRead(p.input(), p.home, GROUP_ON)).not.toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('gives no hint for a Write of the file', () => {
    const p = project('conflict-hint-write-', 'a.txt', CONFLICT_FILE);
    try {
      const input = { ...p.input(), tool_name: 'Write' };
      expect(runRead(input, p.home, { ...SWITCH_ON, ...GROUP_ON })).not.toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('gives no hint for a read that starts past line 1, and gives it for offset 1', () => {
    const p = project('conflict-hint-offset-', 'a.txt', CONFLICT_FILE);
    try {
      expect(runRead(p.input(200), p.home, { ...SWITCH_ON, ...GROUP_ON })).not.toContain('Merge conflict markers');
      expect(runRead(p.input(1), p.home, { ...SWITCH_ON, ...GROUP_ON })).toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('does not scan a file of 3 MB', () => {
    const big = Buffer.concat([Buffer.from(CONFLICT_FILE), Buffer.alloc(3 * 1024 * 1024, 'z')]);
    const p = project('conflict-hint-big-', 'big.txt', big);
    try {
      expect(runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON })).not.toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('keeps the hint first and the whole output within 9000 characters when the rules are 9000 characters long', () => {
    const p = project('conflict-hint-budget-', 'a.txt', CONFLICT_FILE);
    try {
      mkdirSync(join(p.root, '.claude', 'rules'), { recursive: true });
      writeFileSync(join(p.root, '.claude', 'rules', 'style.md'), `---\nalwaysApply: true\n---\n${'rule text '.repeat(1000)}`);
      const text = runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      // A rule of this length does not fit the budget, so the hook names its file instead of injecting it.
      expect(text).toContain('style.md');
      expect(text.length).toBeLessThanOrEqual(9000);
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('injects a rule that fits after the hint, and puts the hint before it', () => {
    const p = project('conflict-hint-fit-', 'a.txt', CONFLICT_FILE);
    try {
      mkdirSync(join(p.root, '.claude', 'rules'), { recursive: true });
      writeFileSync(join(p.root, '.claude', 'rules', 'style.md'), `---\nalwaysApply: true\n---\n${'rule text '.repeat(400)}`);
      const text = runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(text.indexOf('rule text')).toBeGreaterThan(text.indexOf('Merge conflict markers'));
      expect(text.length).toBeLessThanOrEqual(9000);
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('takes the hint out of the rules budget: a rule that fits alone is not kept whole next to the hint', () => {
    const p = project('conflict-hint-exact-', 'a.txt', CONFLICT_FILE);
    try {
      mkdirSync(join(p.root, '.claude', 'rules'), { recursive: true });
      const ruleFile = join(p.root, '.claude', 'rules', 'style.md');
      const writeRule = (size: number): void => writeFileSync(ruleFile, `---\nalwaysApply: true\n---\n${'b'.repeat(size)}`);
      const input = (session: string): Record<string, unknown> => ({ ...p.input(), session_id: session });
      // The framing the hook adds around the rule body, measured with a short rule and no hint.
      writeRule(1000);
      const frame = runRead(input('exact-probe'), p.home, {}).length - 1000;
      // The longest body that fits 9000 characters alone, so the hint is the only thing that can push it out.
      const size = 9000 - frame - 5;
      writeRule(size);
      expect(runRead(input('exact-alone'), p.home, {})).toContain('b'.repeat(size));
      const withHint = runRead(input('exact-hint'), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(withHint.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(withHint).not.toContain('b'.repeat(size));
      expect(withHint.length).toBeLessThanOrEqual(9000);
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  }, 120000);

  it('does not read a named pipe, which has size 0 and would block the read', () => {
    if (process.platform === 'win32') return;
    const p = project('conflict-hint-fifo-', 'pipe.txt', '');
    try {
      rmSync(join(p.root, 'pipe.txt'));
      execFileSync('mkfifo', [join(p.root, 'pipe.txt')]);
      expect(runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON })).not.toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  }, 120000);

  it('names the block count when the file has CRLF line ends', () => {
    const p = project('conflict-hint-crlf-', 'a.txt', CONFLICT_FILE.replace(/\n/g, '\r\n'));
    try {
      const text = runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(text.startsWith('Merge conflict markers: 1 conflict')).toBe(true);
      expect(text).toContain('L2-6');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('lists ten ranges and says how many more there are past ten', () => {
    const block = 'context\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n';
    const p = project('conflict-hint-many-', 'a.txt', block.repeat(12));
    try {
      const text = runRead(p.input(), p.home, { ...SWITCH_ON, ...GROUP_ON });
      expect(text).toContain('Merge conflict markers: 12 conflicts');
      expect(text).toContain('and 2 more');
      expect(text.match(/L\d+-\d+/g)).toHaveLength(10);
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('gives no hint for an Edit, a missing file, or when the conflict group is disabled', () => {
    const p = project('conflict-hint-misc-', 'a.txt', CONFLICT_FILE);
    try {
      expect(runRead({ ...p.input(), tool_name: 'Edit' }, p.home, SWITCH_ON)).not.toContain('Merge conflict markers');
      const missing = { cwd: p.root, session_id: 'conflict-hint-missing', tool_name: 'Read', tool_input: { file_path: join(p.root, 'missing.txt') } };
      expect(runRead(missing, p.home, { ...SWITCH_ON, ...GROUP_ON })).not.toContain('Merge conflict markers');
      // The group is enabled and then disabled by OMC_DISABLE_TOOLS: the hint must not name its tools.
      const disabled = runRead({ ...p.input(), session_id: 'conflict-hint-disabled' }, p.home, { ...SWITCH_ON, ...GROUP_ON, OMC_DISABLE_TOOLS: 'conflict' });
      expect(disabled).toContain('fix-merge-conflicts');
      expect(disabled).not.toContain('conflict_resolve');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });

  it('accepts offset 1 sent as a string', () => {
    const p = project('conflict-hint-string-offset-', 'a.txt', CONFLICT_FILE);
    try {
      const input = { ...p.input(), session_id: 'conflict-hint-string', tool_input: { file_path: join(p.root, 'a.txt'), offset: '1' } };
      expect(runRead(input, p.home, { ...SWITCH_ON, ...GROUP_ON })).toContain('Merge conflict markers');
    } finally {
      rmSync(p.root, { recursive: true, force: true });
    }
  });
});
