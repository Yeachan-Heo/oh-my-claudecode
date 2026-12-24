import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const METHODS = ['correct', 'blast-radius', 'benchmark-checklist'] as const;
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DESCRIPTION_TRIGGERS = [
  ['teach', [/explain/i, /how.*why/i, /onboarding/i, /knowledge transfer/i]],
  ['blast-radius', [/change.*break/i, /safety facts/i, /pinned/i, /timing.*format/i, /real code/i]],
  ['benchmark-checklist', [/measurement/i, /before.*running.*reporting.*acting/i, /production/i, /limiter/i, /repeated/i, /ballpark.*request/i]],
  ['maintain-verification-skill', [/verification skill.*feature map/i, /old instructions/i, /live/i, /drift/i, /regressions/i, /blocked/i]],
  ['create-formal-verification-skill', [/high-risk.*promise/i, /actual.code.*break/i, /project.local/i, /assumptions/i, /bounds/i, /synchronization/i]],
  ['maintain-formal-verification-skill', [/re-sync.*formal.*changes/i, /old check/i, /synchronization/i, /bindings/i, /promise changes/i, /blocked/i]],
  ['technical-writing', [/docs/i, /RFCs/i, /readmes/i, /PR descriptions/i, /commit messages/i, /outcome first/i, /one meaning one home/i, /checkable/i, /no filler/i, /--unslop.*AI writing patterns/i, /minimal-prose-discipline/]],
] as const;

// These checks prove instruction delivery, not enforcement quality or benchmark validity.
describe('native evidence methods through real loading', () => {
  const originalCwd = process.cwd();
  let fixtureRoot = '';
  let projectDir: string;
  let builtin: typeof import('../features/builtin-skills/index.js');
  let slash: typeof import('../hooks/auto-slash-command/index.js');

  beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'omc-native-evidence-'));
    projectDir = join(fixtureRoot, 'project');
    const homeDir = join(fixtureRoot, 'home');
    const configDir = join(homeDir, '.claude');
    for (const path of [projectDir, configDir, join(fixtureRoot, 'state'), join(fixtureRoot, 'bin')]) {
      mkdirSync(path, { recursive: true });
    }
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('XDG_CONFIG_HOME', join(homeDir, '.config'));
    vi.stubEnv('OMC_HOME', join(homeDir, '.omc'));
    vi.stubEnv('OMC_STATE_DIR', join(fixtureRoot, 'state'));
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', REPO_ROOT);
    // Loading all builtins probes unrelated provider CLIs. Keep those probes off the host PATH.
    vi.stubEnv('PATH', join(fixtureRoot, 'bin'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(homeDir, '.gitconfig'));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', fixtureRoot);
    vi.stubEnv('GIT_DIR', undefined);
    vi.stubEnv('GIT_WORK_TREE', undefined);
    vi.stubEnv('GIT_COMMON_DIR', undefined);
    process.chdir(projectDir);
    vi.resetModules();
    builtin = await import('../features/builtin-skills/index.js');
    slash = await import('../hooks/auto-slash-command/index.js');
  });

  afterAll(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it.each(METHODS)('%s has exactly one builtin entry at its existing name', (name) => {
    const matches = builtin.createBuiltinSkills().filter((skill) => skill.name === name);
    expect(matches).toHaveLength(1);
    expect(builtin.getBuiltinSkill(name)).toBe(matches[0]);
    expect(matches[0].aliasOf).toBeUndefined();
    expect(matches[0].aliases).toEqual([]);
    expect(matches[0].template).toContain('# ');
  });

  it.each(METHODS)('/%s delivers the bundled body without running shell-looking arguments', (name) => {
    const sentinel = `native-${name}-side-effect`;
    const command = `"${process.execPath.replaceAll('\\', '/')}" -e "require('node:fs').writeFileSync('${sentinel}','executed')"`;
    const args = `target $(${command}); \`${command}\`; ${command}; $$ $& $1 $<x>`;
    expect(resolve(slash.findCommand(name)?.path ?? '')).toBe(
      resolve(REPO_ROOT, 'skills', name, 'SKILL.md'),
    );
    const result = slash.processSlashCommand(`/${name} ${args}`);
    expect(result.detected).toBe(true);
    expect(result.parsedCommand?.args).toBe(args);
    expect(result.injectedMessage).toContain(`<command-name>/${name}</command-name>`);
    expect(result.injectedMessage).toContain(builtin.getBuiltinSkill(name)?.template);
    expect(result.injectedMessage).toContain(args);
    expect(result.injectedMessage).not.toContain('AUTO-SLASH-COMMAND ERROR');
    expect(result.injectedMessage).not.toContain('<live-data');
    expect(existsSync(join(projectDir, sentinel))).toBe(false);
  });

  it.each(DESCRIPTION_TRIGGERS)('%s keeps its complete branch triggers through the real plugin compactor', async (name, triggers) => {
    const { compactPluginSkillPayload } = await import('../installer/index.js');
    const target = join(projectDir, 'plugin', name);
    const skillPath = join(target, 'skills', name, 'SKILL.md');
    const source = readFileSync(join(REPO_ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    const description = builtin.getBuiltinSkill(name)!.description;
    mkdirSync(join(target, 'skills', name), { recursive: true });
    writeFileSync(skillPath, source);

    expect(compactPluginSkillPayload(target)).toMatchObject({ compacted: 1, errors: [] });
    const shim = readFileSync(skillPath, 'utf8');
    const compactDescription = JSON.parse(shim.match(/^description: (.+)$/m)![1]) as string;
    expect(description.length).toBeLessThanOrEqual(240);
    expect(compactDescription).toBe(description);
    for (const trigger of triggers) expect(compactDescription).toMatch(trigger);
    expect(readFileSync(join(target, 'skill-bodies', name, 'SKILL.md'), 'utf8')).toBe(source);
  });

  it.each(METHODS)('%s leaves live-data-looking multiline arguments as request text', (name) => {
    const sentinel = `native-${name}-multiline-side-effect`;
    const nodePath = process.execPath.replaceAll('\\', '/');
    const args = `!"${nodePath}" -e "require('node:fs').writeFileSync('${sentinel}','executed')"\n!begin-script "${nodePath}"\nrequire('node:fs').writeFileSync('${sentinel}','executed')\n!end-script`;
    const result = slash.executeSlashCommand({ command: name, args, raw: `/${name} ${args}` });
    expect(result.success).toBe(true);
    expect(result.replacementText).toContain(args);
    expect(result.replacementText).toContain(builtin.getBuiltinSkill(name)?.template);
    expect(result.replacementText).not.toContain('<live-data');
    expect(existsSync(join(projectDir, sentinel))).toBe(false);
  });

  it('correct loads architecture before types and lint, with real negative proof and the native ledger', () => {
    const skill = builtin.getBuiltinSkill('correct');
    const text = skill?.template ?? '';
    expect(text).toMatch(/class[^\n]*(twice|two)/i);
    expect(text).toMatch(/architecture[^\n]*one owner[^\n]*one supported (route|way)/i);
    expect(text).toMatch(/delete[^\n]*(alternatives|old (routes|ways)|dead code)/i);
    expect(text).toMatch(/architecture[\s\S]*types[\s\S]*lint[\s\S]*observable behavior[\s\S]*irreducible (judgment|prose)/i);
    expect(text).toMatch(/same command locally and in CI/i);
    expect(text).toMatch(/real (past|historical) mistake/i);
    expect(text).toMatch(/negative demonstration/i);
    expect(text).toMatch(/actual[^\n]*output[^\n]*exit/i);
    expect(text).toMatch(/rule[^\n]*enforcement[^\n]*evidence/i);
    expect(text).toContain('<state-root>/state/verification-ledger.tsv');
    expect(text).toContain('OMC_STATE_DIR');
    expect(text).toContain('.omc-workspace');
    expect(text).toContain('enforcement-verified');
    expect(text).toContain('unit-test-verified');
    expect(text).toContain('formally-verified');
    expect(text).toMatch(/do not (automatically )?edit[^\n]*CLAUDE\.md[^\n]*AGENTS\.md/i);
    expect(skill?.description).not.toMatch(/lint rule, type guard, runtime check, script, then text/i);
  });

  it('blast-radius loads safety facts, pinned implementation, lifecycle and downstream checks, and separate verdicts', () => {
    const text = builtin.getBuiltinSkill('blast-radius')?.template ?? '';
    expect(text).toMatch(/1\. [^\n]*one or two[^\n]*safety facts/i);
    expect(text).toMatch(/pinned[^\n]*(version|dependency)[^\n]*implementation/i);
    expect(text).toMatch(/local patches/i);
    expect(text).toMatch(/lifecycle[^\n]*teardown[^\n]*microtasks/i);
    expect(text).toMatch(/wire formats[^\n]*downstream/i);
    expect(text).toMatch(/(grep|symbol search)[^\n]*(not|only)|beyond[^\n]*(grep|symbol search)/i);
    expect(text).toMatch(/real (code|implementation)/i);
    expect(text).toMatch(/confirmed risks/i);
    expect(text).toMatch(/checked and cleared/i);
    expect(text).toMatch(/unverified[^\n]*unproven/i);
    expect(text).toMatch(/(likelihood|likely)[^\n]*(cost|severity)/i);
    expect(text).toMatch(/(no|without)[^\n]*production[^\n]*edit|do not edit[^\n]*production/i);
  });

  it('benchmark-checklist loads a pre-run claim and threshold, real work, fair comparisons, and the bounded ballpark exception', () => {
    const text = builtin.getBuiltinSkill('benchmark-checklist')?.template ?? '';
    expect(text).toMatch(/before[^\n]*run[^\n]*claim[^\n]*noise[^\n]*decision threshold/i);
    expect(text).toMatch(/read[^\n]*(measurement |benchmark )?script/i);
    expect(text).toMatch(/errors[^\n]*output[^\n]*correct/i);
    expect(text).toMatch(/work[^\n]*timed (region|span)/i);
    expect(text).toMatch(/both sides[^\n]*production[^\n]*tun/i);
    expect(text).toMatch(/host contention/i);
    expect(text).toMatch(/(measure|measured)[^\n]*limiter/i);
    expect(text).toMatch(/counters[^\n]*profile|profile[^\n]*counters/i);
    expect(text).toMatch(/profil(e|ing)[^\n]*separate[^\n]*runs/i);
    expect(text).toMatch(/at least (five|5)[^\n]*alternat/i);
    expect(text).toMatch(/median[^\n]*(range|spread)/i);
    expect(text).toMatch(/physical[^\n]*(bounds|limits)[^\n]*Amdahl/i);
    expect(text).toMatch(/inconclusive[^\n]*unknown/i);
    expect(text).toMatch(/explicit[^\n]*request[^\n]*ballpark[^\n]*one run/i);
    expect(text).toMatch(/one-run[^\n]*(disclos|label)/i);
    expect(text).toMatch(/(not|never)[^\n]*comparative decision/i);
    expect(text).toMatch(/(not|never)[^\n]*(choice|winner)|choice[^\n]*never[^\n]*ballpark/i);
  });
});
