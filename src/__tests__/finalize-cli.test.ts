import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeCheck, finalizeInit, finalizeRequire, finalizeRun } from '../cli/commands/finalize.js';
import { loadConfig } from '../config/loader.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { isReceiptValid, readReceipt, repoState } from '../../scripts/lib/finalize-receipts.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateEndGates, requireFinalize } from '../../scripts/lib/end-gates.mjs';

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

// The finalize section is committed so that the working tree is clean for the run.
function writeProjectFinalize(dir: string, commands: Array<{ name: string; run: string; lane?: string }>): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands } }));
  execFileSync('git', ['add', '.claude/omc.jsonc'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'finalize section'], { cwd: dir, env: { ...process.env, ...GIT_ENV } });
}

describe('one reader of the finalize section', () => {
  it('the CLI and the Stop hook both read the project config only, so a user-level section is not configured', () => {
    const dir = makeProject('one-reader', {});
    const xdg = join(TMP, 'xdg-one-reader');
    mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
    writeFileSync(join(xdg, 'claude-omc', 'config.jsonc'), JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'true', lane: 'unit' }] } }));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedFinalize = process.env.OMC_FINALIZE;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.OMC_FINALIZE = '1';
    try {
      // The premise: the loader reads the user-level section, so the CLI and the hook can disagree.
      const merged = loadConfig(dir) as unknown as { finalize?: { commands?: unknown[] } };
      expect(merged.finalize?.commands).toHaveLength(1);
      const lines: string[] = [];
      expect(finalizeCheck({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
      expect(lines[0]).toBe('verdict: NOT_CONFIGURED');
      const omcRoot = join(dir, '.omc');
      requireFinalize(omcRoot, 'one-reader');
      const out = evaluateEndGates({ directory: dir, omcRoot, sessionId: 'one-reader', data: { last_assistant_message: 'all done' }, reentry: false });
      expect(out.systemMessage).toContain('no finalize commands are configured');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedFinalize === undefined) delete process.env.OMC_FINALIZE;
      else process.env.OMC_FINALIZE = savedFinalize;
    }
  });
});

describe('omc finalize check lanes and init with a package.json that does not parse', () => {
  it('refuses an empty lane list and a lane that is not a validation lane', () => {
    const dir = makeProject('check-lanes', {});
    const lines: string[] = [];
    expect(finalizeCheck({ cwd: dir, lanes: [], out: (line) => lines.push(line) })).toBe(1);
    expect(finalizeCheck({ cwd: dir, lanes: ['units'], out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toEqual([
      'omc finalize check: --lanes needs at least one lane name.',
      'omc finalize check: unknown lane units; use unit, types-lint, qa, code-review, architect-review.',
    ]);
  });

  it('fails init with the file name instead of a stack trace', () => {
    const dir = makeProject('init-bad-package', {});
    writeFileSync(join(dir, 'package.json'), '{ "scripts": ');
    const lines: string[] = [];
    expect(finalizeInit({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines[0]).toContain('package.json cannot be read');
  });
});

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

  it('a command that leaves a file outside the state directory fails the run with its name, and the commands after it do not run', async () => {
    const dir = makeProject('run-tree-changed', {});
    writeProjectFinalize(dir, [
      { name: 'build', run: 'echo output > generated.txt' },
      { name: 'lint', run: 'true' },
    ]);
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('build: failed');
    expect(lines[0]).toContain('working tree');
    const state = repoState(dir, getOmcRoot(dir));
    expect(isReceiptValid(readReceipt(state.dir, 'build'), repoState(dir, getOmcRoot(dir)), { run: 'echo output > generated.txt' })).toBe(false);
    expect(readReceipt(state.dir, 'lint')).toBeNull();
  });

  it('a receipt that cannot be written fails the run with a readable message instead of throwing', async () => {
    const dir = makeProject('run-receipt-blocked', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    const state = repoState(dir, getOmcRoot(dir)).dir;
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'receipts'), 'a file where the receipts directory belongs\n');
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('could not write the receipt of unit');
  });

  it('a command that commits fails the run with its name, and leaves no valid receipt', async () => {
    const dir = makeProject('run-head-moved', {});
    writeProjectFinalize(dir, [{ name: 'commit', run: 'git -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m moved' }]);
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('commit: failed');
    expect(lines[0]).toContain('HEAD');
    const state = repoState(dir, getOmcRoot(dir));
    expect(isReceiptValid(readReceipt(state.dir, 'commit'), repoState(dir, getOmcRoot(dir)), { run: 'git -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m moved' })).toBe(false);
  });

  it('refuses to run on a dirty working tree and writes no receipt', async () => {
    const dir = makeProject('run-dirty', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    writeFileSync(join(dir, 'uncommitted.txt'), 'draft\n');
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('uncommitted');
    expect(existsSync(join(repoState(dir, join(dir, '.omc')).dir, 'receipts', 'unit.json'))).toBe(false);
  });

  it('exits 1 with a hint when no commands are configured', async () => {
    const dir = makeProject('run-none', {});
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('omc finalize init');
  });
});

describe('the finalize section of a repository is read at its top-level', () => {
  it('finalize run runs the configured commands at the repository top-level when started in a subdirectory', async () => {
    const dir = makeProject('run-subdir', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'test -f package.json', lane: 'unit' }]);
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: sub, out: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(['unit: passed']);
  });

  it('finalize check in a subdirectory gives the verdict of the repository, not NOT_CONFIGURED', () => {
    const dir = makeProject('check-subdir', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const lines: string[] = [];
    expect(finalizeCheck({ cwd: sub, out: (line) => lines.push(line) })).toBe(1);
    expect(lines[0]).toBe('verdict: BLOCKED');
  });

  it('finalize init --yes in a subdirectory proposes from the repository package.json and writes its section there', () => {
    const dir = makeProject('init-subdir', { test: 'vitest' });
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    expect(finalizeInit({ cwd: sub, yes: true, out: () => undefined })).toBe(0);
    expect(existsSync(join(dir, '.claude', 'omc.jsonc'))).toBe(true);
    expect(existsSync(join(sub, '.claude'))).toBe(false);
  });
});

describe('a subdirectory of the repository reads and arms the state the Stop hook reads', () => {
  it('finalize run and then finalize check in the subdirectory give COMPLETE', async () => {
    const dir = makeProject('check-after-run-subdir', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    expect(await finalizeRun({ cwd: sub, out: () => undefined })).toBe(0);
    const lines: string[] = [];
    expect(finalizeCheck({ cwd: sub, out: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toBe('verdict: COMPLETE');
  });

  it('finalize require in the subdirectory arms the gate that the Stop hook reads at the repository top-level', () => {
    const dir = makeProject('require-subdir', {});
    writeProjectFinalize(dir, [{ name: 'unit', run: 'true', lane: 'unit' }]);
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const savedFinalize = process.env.OMC_FINALIZE;
    process.env.OMC_FINALIZE = '1';
    try {
      expect(finalizeRequire({ cwd: sub, session: 'require-subdir', out: () => undefined })).toBe(0);
      const out = evaluateEndGates({ directory: dir, omcRoot: join(dir, '.omc'), sessionId: 'require-subdir', data: { last_assistant_message: 'all done' }, reentry: false });
      expect(out?.decision).toBe('block');
    } finally {
      if (savedFinalize === undefined) delete process.env.OMC_FINALIZE;
      else process.env.OMC_FINALIZE = savedFinalize;
    }
  });
});

describe('an unreadable project config is reported, not read as no section', () => {
  it('finalize check and finalize run say that the file cannot be read', async () => {
    const dir = makeProject('config-broken', {});
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'omc.jsonc'), '{ "finalize": ');
    const checkLines: string[] = [];
    expect(finalizeCheck({ cwd: dir, out: (line) => checkLines.push(line) })).toBe(1);
    expect(checkLines.join('\n')).toContain('cannot be read');
    const runLines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => runLines.push(line) })).toBe(1);
    expect(runLines.join('\n')).toContain('cannot be read');
  });
});

describe('finalize run refuses a command entry it cannot run, and runs the command as written', () => {
  it.each([
    ['a name with a slash', { name: 'ci/unit', run: 'true' }, 'plain identifier'],
    ['a name that climbs out of receipts/', { name: '../review', run: 'true' }, 'plain identifier'],
    ['no run', { name: 'unit' }, 'non-empty run'],
    ['a name longer than 64 characters', { name: 'a'.repeat(65), run: 'true' }, 'longer than 64 characters'],
    ['a misspelt key', { name: 'unit', run: 'true', timeoutsec: 30 }, '"timeoutsec"'],
  ])('%s: exit 1 with a message that names the problem', async (label, command, message) => {
    const dir = makeProject(`refuse-${label.replace(/\W+/g, '-')}`, {});
    writeProjectFinalize(dir, [command as { name: string; run: string }]);
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain(message);
  });

  it('a brace quantifier inside a string of the run is kept as written', async () => {
    const dir = makeProject('run-exact', {});
    writeFileSync(join(dir, 'expected.txt'), 'a{1,}\n');
    execFileSync('git', ['add', 'expected.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'expected output'], { cwd: dir, env: { ...process.env, ...GIT_ENV } });
    writeProjectFinalize(dir, [{ name: 'unit', run: "printf 'a{1,}\\n' | cmp -s - expected.txt", lane: 'unit' }]);
    const lines: string[] = [];
    expect(await finalizeRun({ cwd: dir, out: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(['unit: passed']);
  });
});
