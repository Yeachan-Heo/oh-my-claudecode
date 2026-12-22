import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runPlanAttest } from '../../src/cli/commands/plan-attest.js';
import { checkPlanAttestation } from '../../src/planning/attest.js';

const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) rmSync(dir, { recursive: true, force: true });
});

// Each project is a Git repository: state resolution falls back to the home .omc root outside one.
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-plan-selectors-'));
  temporaryDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function write(file: string, content: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function registryPlans(project: string): Record<string, unknown> {
  const file = join(project, '.omc', 'state', 'plan-attest.json');
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')).plans;
}

describe('plan attest selectors', () => {
  it('--show prints the attested SHA-256 of the default PRD, equal to sha256sum', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n- [ ] A\n');

    expect(runPlanAttest({}, project).exitCode).toBe(0);
    const shown = runPlanAttest({ show: true }, project);

    expect(shown.exitCode).toBe(0);
    expect(shown.output).toContain(sha256(readFileSync(prd, 'utf8')));
  });

  it('--show on a plan without an attested version reports none and exit 0', () => {
    const project = makeProject();
    write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');

    const shown = runPlanAttest({ show: true }, project);

    expect(shown.exitCode).toBe(0);
    expect(shown.output).toContain('none');
  });

  it('--clear removes the entry and leaves the plan with status none', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n- [ ] A\n');
    runPlanAttest({}, project);

    const cleared = runPlanAttest({ clear: true }, project);

    expect(cleared.exitCode).toBe(0);
    expect(Object.keys(registryPlans(project))).not.toContain(prd);
    expect(checkPlanAttestation(prd, project)).toBe('none');
  });

  it('--target <plan-id> attests only that plan brief; the legacy brief and goals.json stay untouched', () => {
    const project = makeProject();
    const legacyBrief = write(join(project, '.omc', 'ultragoal', 'brief.md'), '# legacy\n');
    const goals = write(join(project, '.omc', 'ultragoal', 'goals.json'), '{"goals":[]}\n');
    const p1Brief = write(join(project, '.omc', 'ultragoal', 'plans', 'p1', 'brief.md'), '# p1\n');

    const run = runPlanAttest({ target: 'p1' }, project);

    expect(run.exitCode).toBe(0);
    expect(checkPlanAttestation(p1Brief, project)).toBe('match');
    expect(checkPlanAttestation(legacyBrief, project)).toBe('none');
    expect(readFileSync(legacyBrief, 'utf8')).toBe('# legacy\n');
    expect(readFileSync(goals, 'utf8')).toBe('{"goals":[]}\n');
  });

  it('--target root attests the legacy single-plan brief', () => {
    const project = makeProject();
    const legacyBrief = write(join(project, '.omc', 'ultragoal', 'brief.md'), '# legacy\n');

    expect(runPlanAttest({ target: 'root' }, project).exitCode).toBe(0);
    expect(checkPlanAttestation(legacyBrief, project)).toBe('match');
  });

  it('an unknown --target fails with code 2 and does not fall back to another plan', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');
    runPlanAttest({}, project);
    const before = JSON.stringify(registryPlans(project));

    const run = runPlanAttest({ target: 'brak' }, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain('selector not found: brak');
    expect(JSON.stringify(registryPlans(project))).toBe(before);
    expect(checkPlanAttestation(prd, project)).toBe('match');
  });

  it('two PRDs without a target fail with code 2, list both paths and change nothing', () => {
    const project = makeProject();
    const a = write(join(project, '.omc', 'plans', 'prd-a.md'), '# A\n');
    const b = write(join(project, '.omc', 'plans', 'prd-b.md'), '# B\n');

    const run = runPlanAttest({}, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain(a);
    expect(run.output).toContain(b);
    expect(registryPlans(project)).toEqual({});
  });

  it('--show with --clear fails with code 2 and choose one operation', () => {
    const project = makeProject();
    write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');

    const run = runPlanAttest({ show: true, clear: true }, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain('choose one operation');
  });

  it('--show and --clear accept --target and act on that plan only', () => {
    const project = makeProject();
    const legacyBrief = write(join(project, '.omc', 'ultragoal', 'brief.md'), '# legacy\n');
    const p1Brief = write(join(project, '.omc', 'ultragoal', 'plans', 'p1', 'brief.md'), '# p1\n');
    runPlanAttest({ target: 'root' }, project);
    runPlanAttest({ target: 'p1' }, project);

    const shown = runPlanAttest({ show: true, target: 'p1' }, project);
    expect(shown.exitCode).toBe(0);
    expect(shown.output).toContain(sha256(readFileSync(p1Brief, 'utf8')));

    expect(runPlanAttest({ clear: true, target: 'p1' }, project).exitCode).toBe(0);
    expect(checkPlanAttestation(p1Brief, project)).toBe('none');
    expect(checkPlanAttestation(legacyBrief, project)).toBe('match');
  });

  it('a PRD linked into a second plans directory is one plan, not several', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');
    mkdirSync(join(project, '.omx', 'plans'), { recursive: true });
    symlinkSync(prd, join(project, '.omx', 'plans', 'prd-a.md'));

    const run = runPlanAttest({}, project);

    expect(run.exitCode).toBe(0);
    expect(Object.keys(registryPlans(project))).toHaveLength(1);
  });

  it('an edit after attestation reads as changed until the plan is attested again', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n- [ ] A\n');
    runPlanAttest({}, project);

    appendFileSync(prd, '- [ ] B\n');
    expect(checkPlanAttestation(prd, project)).toBe('changed');

    expect(runPlanAttest({}, project).exitCode).toBe(0);
    expect(checkPlanAttestation(prd, project)).toBe('match');
  });

  it.each(['../x', 'a/b', '.hidden'])('--target %s is refused as an invalid plan id: exit 2, registry and plan unchanged', (id) => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');
    // A brief at the path `../x` would reach: without the id check the attest would succeed.
    write(join(project, '.omc', 'ultragoal', 'x', 'brief.md'), '# x\n');
    runPlanAttest({}, project);
    const before = JSON.stringify(registryPlans(project));

    const run = runPlanAttest({ target: id }, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain(`invalid plan id: ${id}`);
    expect(JSON.stringify(registryPlans(project))).toBe(before);
    expect(checkPlanAttestation(prd, project)).toBe('match');
  });

  it('a file together with --target fails with code 2 and attests nothing', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');
    write(join(project, '.omc', 'ultragoal', 'plans', 'p1', 'brief.md'), '# p1\n');

    const run = runPlanAttest({ file: prd, target: 'p1' }, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain('give a file or --target, not both');
    expect(registryPlans(project)).toEqual({});
  });

  it.each([{ show: true }, { clear: true }])('--checkbox-only with %o fails with code 2', (operation) => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n- [ ] A\n');
    runPlanAttest({}, project);

    const run = runPlanAttest({ ...operation, checkboxOnly: true }, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain('--checkbox-only applies to attest only');
    expect(checkPlanAttestation(prd, project)).toBe('match');
  });

  it('no PRD and no --target fails with code 2 and changes nothing', () => {
    const project = makeProject();

    const run = runPlanAttest({}, project);

    expect(run.exitCode).toBe(2);
    expect(run.output).toContain('no PRD found in the plans directories');
    expect(registryPlans(project)).toEqual({});
  });

  it('--show and --clear accept an explicit relative file, resolved against the working directory', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n- [ ] A\n');
    runPlanAttest({}, project);
    const relative = join('.omc', 'plans', 'prd-a.md');

    const shown = runPlanAttest({ file: relative, show: true }, project);
    expect(shown.exitCode).toBe(0);
    expect(shown.output).toContain(`${prd}: match`);

    expect(runPlanAttest({ file: relative, clear: true }, project).exitCode).toBe(0);
    expect(checkPlanAttestation(prd, project)).toBe('none');
  });

  it('--clear on a plan without an attested version exits 0, says so and leaves other plans attested', () => {
    const project = makeProject();
    const prd = write(join(project, '.omc', 'plans', 'prd-a.md'), '# PRD\n');
    const p1Brief = write(join(project, '.omc', 'ultragoal', 'plans', 'p1', 'brief.md'), '# p1\n');
    runPlanAttest({ target: 'p1' }, project);

    const cleared = runPlanAttest({ clear: true }, project);

    expect(cleared.exitCode).toBe(0);
    expect(cleared.output).toContain(`no attested version of ${prd}`);
    expect(checkPlanAttestation(p1Brief, project)).toBe('match');
  });
});
