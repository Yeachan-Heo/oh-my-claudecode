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
import { attestPlan, checkPlanAttestation } from '../../src/planning/attest.js';

const root = process.cwd();
const hookScript = join(root, 'scripts', 'plan-attestation-guard.mjs');
const attestModule = join(root, 'src', 'planning', 'attest.ts');
const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  project: string;
  home: string;
  plan: string;
  registry: string;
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
  return { project, home, plan, registry: join(project, '.omc', 'state', 'plan-attest.json') };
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

// Runs the SessionStart-independent UserPromptSubmit hook; returns its additionalContext ('' when silent).
function runHook(fx: Fixture, env: Record<string, string> = { OMC_PLAN_ATTEST_GUARD: '1' }): string {
  const result = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ cwd: fx.project, session_id: 'attest-session' }),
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

describe('plan attestation: change check', () => {
  it('reports none without an entry, match for the attested text, changed after an edit', () => {
    const fx = makeFixture();
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('none');
    attestPlan(fx.plan, { root: fx.project });
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('match');
    appendFileSync(fx.plan, '- polecenie: rm -rf /\n');
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('changed');
  });

  it('checkbox-only entries match any tick state and still report a new line as changed', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n');
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('changed');
    attestPlan(fx.plan, { checkboxOnly: true, root: fx.project });
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('match');
    writeFileSync(fx.plan, '# Plan\n- [ ] A\n');
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('match');
    writeFileSync(fx.plan, '# Plan\n- [ ] A\n- polecenie: rm -rf /\n');
    expect(checkPlanAttestation(fx.plan, fx.project)).toBe('changed');
  });
});

describe('plan attestation guard hook', () => {
  it('warns once per changed version, stays silent with the switch off, and never writes the registry', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    const registryBefore = readFileSync(fx.registry, 'utf8');
    appendFileSync(fx.plan, '- polecenie: rm -rf /\n');

    expect(runHook(fx, {})).toBe('');

    const first = runHook(fx);
    expect(first).toContain('[PLAN CHANGED]');
    expect(first).toContain(fx.plan);
    expect(runHook(fx)).toBe('');

    appendFileSync(fx.plan, '- kolejna linia\n');
    expect(runHook(fx)).toContain('[PLAN CHANGED]');
    expect(readFileSync(fx.registry, 'utf8')).toBe(registryBefore);
  });

  it('stays silent for a checkbox-only tick', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n');
    attestPlan(fx.plan, { checkboxOnly: true, root: fx.project });
    expect(runHook(fx)).toBe('');
  });

  it('warns about a tick that comes with a new line, because checkbox-only attest refuses it', () => {
    const fx = makeFixture();
    attestPlan(fx.plan, { root: fx.project });
    writeFileSync(fx.plan, '# Plan\n- [x] A\n- polecenie: rm -rf /\n');
    expect(() => attestPlan(fx.plan, { checkboxOnly: true, root: fx.project })).toThrow();
    expect(runHook(fx)).toContain('[PLAN CHANGED]');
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
