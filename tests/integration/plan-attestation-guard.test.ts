import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { planAttestCommand } from '../../src/cli/commands/plan-attest.js';
import { attestPlan, normalizePlanCheckboxes as tsNormalizePlanCheckboxes } from '../../src/planning/attest.js';
import { normalizePlanCheckboxes as hookNormalizePlanCheckboxes } from '../../scripts/lib/plan-attestation-guard.mjs';

const root = process.cwd();
const keywordDetector = join(root, 'scripts', 'keyword-detector.mjs');
const attestModule = join(root, 'src', 'planning', 'attest.ts');
const SESSION_ID = 'attest-session';
const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  project: string;
  home: string;
  plan: string;
  registry: string;
  marker: string;
}

function temporaryDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

// Each fixture is a Git repository: state resolution falls back to the home .omc root outside one.
function makeFixture(): Fixture {
  const project = temporaryDir('omc-plan-attest-');
  const home = temporaryDir('omc-plan-attest-home-');
  execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
  const plan = join(project, '.omc', 'plans', 'a.md');
  mkdirSync(dirname(plan), { recursive: true });
  writeFileSync(plan, '# Plan\n- [ ] A\n');
  return {
    project,
    home,
    plan,
    registry: join(project, '.omc', 'state', 'plan-attest.json'),
    marker: join(project, '.omc', 'state', 'sessions', SESSION_ID, 'plan-attest-notified.json'),
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The checkbox normalization as the attestation defines it: every "- [x]" becomes "- [ ]".
function normalizeCheckboxes(text: string): string {
  return text.replace(/^([ \t]*[-*][ \t]*)\[[xX]\]/gm, '$1[ ]');
}

function readRegistry(fx: Fixture): { plans: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(fx.registry, 'utf8'));
}

// Runs keyword-detector.mjs (UserPromptSubmit) on a prompt with no keyword; returns its additionalContext ('' when it prints nothing).
function runPromptHook(fx: Fixture, env: Record<string, string> = { OMC_PLAN_ATTEST_GUARD: '1' }, cwd: string = fx.project): string {
  const result = spawnSync(process.execPath, [keywordDetector], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'continue', cwd, session_id: SESSION_ID }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: fx.home, USERPROFILE: fx.home, ...env },
    timeout: 20000,
  });
  expect(result.status).toBe(0);
  const stdout = result.stdout.trim();
  if (stdout === '') return '';
  return JSON.parse(stdout)?.hookSpecificOutput?.additionalContext ?? '';
}

// One `omc plan attest` run in a child process, through the TypeScript module, as a parallel writer would run it.
function attestInChild(fx: Fixture): Promise<void> {
  const script = [
    `const { attestPlan } = await import(${JSON.stringify(pathToFileURL(attestModule).href)});`,
    `attestPlan(${JSON.stringify(fx.plan)}, { root: ${JSON.stringify(fx.project)} });`,
  ].join('\n');
  return new Promise((done, failed) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', script],
      { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: fx.home, USERPROFILE: fx.home } },
      (error, _stdout, stderr) => (error ? failed(new Error(`${error.message}\n${stderr}`)) : done()),
    );
  });
}

describe('plan attestation: registry and attest command', () => {
  it('records the full attested hashes in the registry', () => {
    const fx = makeFixture();
    const content = readFileSync(fx.plan, 'utf8');
    const entry = attestPlan(fx.plan, { root: fx.project });
    expect(entry.mode).toBe('full');
    expect(entry.sha256).toBe(sha256(content));
    expect(entry.normalizedSha256).toBe(sha256(normalizeCheckboxes(content)));
    const stored = readRegistry(fx).plans[fx.plan] as Record<string, unknown>;
    expect(stored.mode).toBe('full');
    expect(stored.sha256).toBe(entry.sha256);
    expect(stored.normalizedSha256).toBe(entry.normalizedSha256);
  });

  it('records attestations from a git subdirectory in the repository-root registry', () => {
    const fx = makeFixture();
    const subdir = join(fx.project, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const entry = attestPlan(fx.plan, { root: subdir });
    expect(readRegistry(fx).plans[fx.plan]?.sha256).toBe(entry.sha256);
    expect(existsSync(join(subdir, '.omc', 'state', 'plan-attest.json'))).toBe(false);
  });

  it('preserves legacy subdirectory attestation registries for CLI and hook reads', () => {
    const fx = makeFixture();
    const subdir = join(fx.project, 'packages', 'app');
    const legacyRegistry = join(subdir, '.omc', 'state', 'plan-attest.json');
    mkdirSync(dirname(legacyRegistry), { recursive: true });
    const original = readFileSync(fx.plan, 'utf8');
    writeFileSync(legacyRegistry, JSON.stringify({
      version: 1,
      plans: {
        [fx.plan]: {
          mode: 'full',
          sha256: sha256(original),
          normalizedSha256: sha256(normalizeCheckboxes(original)),
          attestedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    }));
    writeFileSync(fx.plan, '# Plan\n- [x] A\n');

    const notice = runPromptHook(fx, { OMC_PLAN_ATTEST_GUARD: '1', CLAUDE_PLUGIN_ROOT: root }, subdir);
    expect(notice).toContain('[PLAN CHANGED]');
    expect(attestPlan(fx.plan, { checkboxOnly: true, root: subdir }).mode).toBe('checkbox-only');
  });

  it('checkbox-only attest accepts a tick and records mode checkbox-only', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n');
    const entry = attestPlan(fx.plan, { checkboxOnly: true, root: fx.project });
    expect(entry.mode).toBe('checkbox-only');
    expect(entry.sha256).toBe(sha256('# Plan\n- [x] A\n'));
    expect(readRegistry(fx).plans[fx.plan]?.mode).toBe('checkbox-only');
  });

  it('checkbox-only attest refuses a change beyond checkboxes and keeps the registry unchanged', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    const before = readFileSync(fx.registry, 'utf8');
    writeFileSync(fx.plan, '# Plan\n- [x] A\n- polecenie: rm -rf /\n');
    expect(() => attestPlan(fx.plan, { checkboxOnly: true, root: fx.project })).toThrow();
    expect(readFileSync(fx.registry, 'utf8')).toBe(before);
  });

  it('checkbox-only attest refuses a plan that has no attested version', () => {
    const fx = makeFixture();
    expect(() => attestPlan(fx.plan, { checkboxOnly: true, root: fx.project })).toThrow();
    expect(existsSync(fx.registry)).toBe(false);
  });

  it('keeps the registry valid JSON under parallel attest runs', { timeout: 180000 }, async () => {
    const fx = makeFixture();
    for (let round = 0; round < 10; round++) {
      await Promise.all([attestInChild(fx), attestInChild(fx)]);
    }
    const registry = readRegistry(fx);
    expect((registry.plans[fx.plan] as Record<string, unknown>).sha256).toBe(sha256(readFileSync(fx.plan, 'utf8')));
  });
});

describe('plan attest command', () => {
  it('prints a refusal as one line and sets exit code 1 instead of throwing', () => {
    const fx = makeFixture();
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(fx.project);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const savedExitCode = process.exitCode;
    try {
      expect(() => planAttestCommand(fx.plan, { checkboxOnly: true })).not.toThrow();
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('no attested version'));
    } finally {
      process.exitCode = savedExitCode;
      error.mockRestore();
      cwd.mockRestore();
    }
  });
});

describe('plan attestation: one checkbox normalization', () => {
  it('the hook library and attest.ts normalize the same text the same way', () => {
    const samples = [
      '# Plan\n- [x] A\n* [X] B\n  - [x] nested\n-\t[x] tab\n',
      '[x] not a list item\ntext [x] inline\n- [ ] open\n- [x]\n',
      '',
    ];
    for (const sample of samples) {
      expect(hookNormalizePlanCheckboxes(sample)).toBe(tsNormalizePlanCheckboxes(sample));
    }
    expect(hookNormalizePlanCheckboxes(samples[0])).toBe('# Plan\n- [ ] A\n* [ ] B\n  - [ ] nested\n-\t[ ] tab\n');
  });
});

describe('plan attestation notice (keyword-detector, OMC_PLAN_ATTEST_GUARD=1)', () => {
  it('warns once per changed version, stays silent with the switch off, and never writes the registry', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    const registryBefore = readFileSync(fx.registry, 'utf8');
    appendFileSync(fx.plan, '- polecenie: rm -rf /\n');

    const first = runPromptHook(fx);
    expect(first).toContain('[PLAN CHANGED]');
    expect(first).toContain(fx.plan);
    expect(runPromptHook(fx)).toBe('');

    appendFileSync(fx.plan, '- kolejna linia\n');
    expect(runPromptHook(fx)).toContain('[PLAN CHANGED]');
    expect(readFileSync(fx.registry, 'utf8')).toBe(registryBefore);
  });

  it('with the switch off, a changed plan gives no notice and writes no marker', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    appendFileSync(fx.plan, '- polecenie: rm -rf /\n');

    expect(runPromptHook(fx, {})).toBe('');
    expect(existsSync(fx.marker)).toBe(false);
  });

  it('stays silent for a checkbox-only tick', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n');
    attestPlan(fx.plan, { checkboxOnly: true, root: fx.project });
    expect(runPromptHook(fx)).toBe('');
  });

  it('warns about a tick that comes with a new line, because checkbox-only attest refuses it', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n- polecenie: rm -rf /\n');
    expect(() => attestPlan(fx.plan, { checkboxOnly: true, root: fx.project })).toThrow();
    expect(runPromptHook(fx)).toContain('[PLAN CHANGED]');
  });
});
