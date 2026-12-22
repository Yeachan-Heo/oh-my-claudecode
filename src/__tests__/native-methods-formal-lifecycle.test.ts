import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

vi.mock('../team/model-contract.js', () => ({ isCliAvailable: () => false }));
const processCalls = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const blocked = Object.fromEntries(
    ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'].map(name => [name, vi.fn(() => {
      processCalls.push(name);
      throw new Error('Loaded-contract checks must not launch any process.');
    })]),
  );
  return { ...actual, ...blocked, default: { ...actual, ...blocked } };
});

const originalCwd = process.cwd();
let sandbox: string;
let project: string;

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-native-formal-contract-'));
  project = join(sandbox, 'project');
  const home = join(sandbox, 'home');
  const config = join(home, '.claude');
  mkdirSync(project, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(project, '.omc-workspace'), '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('OMC_HOME', join(home, '.omc'));
  vi.stubEnv('OMC_STATE_DIR', join(sandbox, 'state'));
  vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
  vi.stubEnv('OMC_PLUGIN_ROOT', undefined);
  vi.stubEnv('TLA2TOOLS', undefined);
  vi.stubEnv('JAVA', undefined);
  vi.stubEnv('LEAN_SYSROOT', undefined);
  process.chdir(project);
  vi.resetModules();
  const { setGitShowToplevelProbeForTests } = await import('../lib/worktree-paths.js');
  setGitShowToplevelProbeForTests(() => {
    throw Object.assign(new Error('isolated non-repository fixture'), { status: 128, stderr: 'not a git repository' });
  });
});

afterEach(() => {
  for (const directory of [join(project, '.claude'), join(sandbox, 'home', '.claude', 'skills'), join(sandbox, 'state')]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

afterAll(async () => {
  const { setGitShowToplevelProbeForTests } = await import('../lib/worktree-paths.js');
  setGitShowToplevelProbeForTests();
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
  vi.resetModules();
});

describe('native formal-verification loaded lifecycle contracts, not proof acceptance', () => {
  it.each(['create-formal-verification-skill', 'maintain-formal-verification-skill'])(
    'loads %s through the real builtin and slash-command APIs',
    async (name) => {
      const { getBuiltinSkill, getBuiltinSkillPath } = await import('../features/builtin-skills/skills.js');
      const { executeSlashCommand, findCommand } = await import('../hooks/auto-slash-command/executor.js');
      const builtin = getBuiltinSkill(name)!;
      expect(builtin).toMatchObject({ name, description: expect.any(String) });
      expect(findCommand(name)?.path).toBe(getBuiltinSkillPath(name));
      const result = executeSlashCommand({ command: name, args: '', raw: `/${name}` });
      expect(result.success).toBe(true);
      expect(result.replacementText).toContain(builtin.template);
      expect(result.replacementText).toContain('appendLedgerEntry(defaultLedgerPath(), entry)');
      expect(result.replacementText).toContain('verifier-blocked');
      expect(result.replacementText).not.toContain('/pstack:');
    },
  );

  it('loads explicit source coverage, synchronization, assumptions, bounds, replay, and actual-code detection', async () => {
    const { getBuiltinSkill } = await import('../features/builtin-skills/skills.js');
    const body = getBuiltinSkill('create-formal-verification-skill')!.template;
    for (const requirement of [
      'covered files, functions, and source locations',
      'code-to-abstraction mapping',
      'assumptions register',
      'Mark `(!)`',
      'Record bounds',
      'exact installed tool version',
      'synchronization commit',
      'diff identity',
      'Replay those steps against the real implementation',
      'intentional break in the actual covered code',
      'Mutating only a toy model does not satisfy this check',
      'original result returns',
      'generated-input checks against the actual code and label them testing, not proof',
      'Do not auto-install',
      'does not prove a generated formal check ran',
    ]) {
      expect(body).toContain(requirement);
    }
  });

  it.each(['create-formal-verification-skill', 'maintain-formal-verification-skill'])(
    'resolves %s statechart guidance to the canonical native skill without copying its commands',
    async (name) => {
      const { getBuiltinSkill, getBuiltinSkillPath } = await import('../features/builtin-skills/skills.js');
      const { resolveQualityGateSkillPath } = await import('../config/quality-gates.js');
      const { executeSlashCommand } = await import('../hooks/auto-slash-command/executor.js');
      const sourcePath = getBuiltinSkillPath(name)!;
      const body = getBuiltinSkill(name)!.template;
      const link = body.match(/\[`statechart`\]\(([^)]+)\)/);
      expect(link).not.toBeNull();
      const target = resolve(dirname(sourcePath), link![1]);
      expect(target).toBe(getBuiltinSkillPath('statechart'));
      expect(target).toBe(resolveQualityGateSkillPath('statechart'));
      expect(readFileSync(target, 'utf8')).toContain('name: statechart');
      const loaded = executeSlashCommand({ command: 'statechart', args: '', raw: '/statechart' });
      expect(loaded.success).toBe(true);
      expect(loaded.replacementText).toContain(getBuiltinSkill('statechart')!.template);
      expect(body).toMatch(/machine-specific.*commands, options, or script paths/);
      expect(body).not.toMatch(/(?:npx|node|bun|python3?)\s+[^\n]*statechart/);
      expect(body).not.toContain('statechart/scripts/');
    },
  );

  it.each(['create-formal-verification-skill', 'maintain-formal-verification-skill'])(
    '%s delivers a blocked missing-tool path before execution or statechart handoff, without launching processes',
    async (name) => {
      const { executeSlashCommand } = await import('../hooks/auto-slash-command/executor.js');
      const callsBefore = processCalls.length;
      const loaded = executeSlashCommand({ command: name, args: 'Use an owned fixture. No tools may be installed.', raw: `/${name}` });
      expect(loaded.success).toBe(true);
      expect(process.env.TLA2TOOLS).toBeUndefined();
      expect(process.env.JAVA).toBeUndefined();
      expect(process.env.LEAN_SYSROOT).toBeUndefined();
      const body = loaded.replacementText!;
      const boundaryStart = body.indexOf('### Safe prerequisites before execution');
      const handoff = body.indexOf('invoke the canonical [`statechart`]');
      expect(boundaryStart).toBeGreaterThanOrEqual(0);
      expect(handoff).toBeGreaterThan(boundaryStart);
      if (name === 'maintain-formal-verification-skill') {
        expect(body.indexOf('Execute each check as recorded')).toBeGreaterThan(boundaryStart);
      }
      const boundary = body.slice(boundaryStart, body.indexOf('\n## ', boundaryStart));
      expect(boundary).toMatch(/absolute[\s\S]*existing[\s\S]*approved[\s\S]*`TLA2TOOLS`[\s\S]*`JAVA`/);
      expect(boundary).toMatch(/no no-install flag/i);
      expect(boundary).toMatch(/without `TLA2TOOLS`[\s\S]*`mise install`[\s\S]*`JAVA`/i);
      expect(boundary).toMatch(/do not[\s\S]*tool.manager.*shim/i);
      expect(boundary).toMatch(/owned scratch fixture[\s\S]*new or empty output/i);
      expect(boundary).toMatch(/`LEAN_SYSROOT`[\s\S]*absolute[\s\S]*approved[\s\S]*`bin\/lean`[\s\S]*`bin\/lake`/);
      expect(boundary).toMatch(/missing, unapproved, or unsafe to probe[\s\S]*stop before[\s\S]*helper/i);
      expect(boundary).toContain('`blocked` and `verifier-blocked`');
      expect(boundary).toContain('unattempted command');
      expect(boundary).toMatch(/do not request installation/i);
      expect(boundary).toMatch(/statechart.*required[\s\S]*formal.*blocked[\s\S]*TLC passed/i);
      expect(boundary).toMatch(/(generated|maintained) skill/);
      expect(processCalls.slice(callsBefore)).toEqual([]);
    },
  );

  it('loads old-check-first maintenance, all covered changes, justified promises, and blocked synchronization rules', async () => {
    const { getBuiltinSkill } = await import('../features/builtin-skills/skills.js');
    const body = getBuiltinSkill('maintain-formal-verification-skill')!.template;
    expect(body.indexOf('## 2. Run the old check before editing')).toBeLessThan(body.indexOf('## 3. Inspect every covered change since synchronization'));
    expect(body.indexOf('## 3. Inspect every covered change since synchronization')).toBeLessThan(body.indexOf('## 4. Update from code before looking for a pass'));
    for (const requirement of [
      '`in-sync`',
      '`updated` and `product-bug` can coexist',
      'include uncommitted changes',
      'renamed, moved, split, and extracted functions',
      'new writers of the guarded state',
      'code-to-abstraction mapping',
      'old promise wording, the new promise wording, and the cited justification',
      'every bound reduction',
      'actual covered code in an isolated scratch copy',
      'replay the counterexample against real code',
      'For a blocked check, retain the prior synchronization commit',
      'generated-input checks must call the actual code',
      'as testing, not proof',
      'Loaded-contract tests do not establish',
    ]) {
      expect(body).toContain(requirement);
    }
  });

  it('resolves an existing project formal check ahead of isolated user copies in both native APIs', async () => {
    const { resolveQualityGateSkillPath } = await import('../config/quality-gates.js');
    const { executeSlashCommand, findCommand } = await import('../hooks/auto-slash-command/executor.js');
    const { getOmcRoot } = await import('../lib/worktree-paths.js');
    const name = 'verify-formal-lock-ownership';
    const projectPath = join(getOmcRoot(), 'skills', name, 'SKILL.md');
    const userPath = join(process.env.CLAUDE_CONFIG_DIR!, 'skills', name, 'SKILL.md');
    for (const [path, identity] of [[projectPath, 'Project formal contract fixture'], [userPath, 'Isolated user formal fixture']]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `---\nname: ${name}\ndescription: ${identity}\n---\n\n# ${identity}\n`);
    }
    expect(resolveQualityGateSkillPath(name)).toBe(projectPath);
    expect(findCommand(name)?.path).toBe(projectPath);
    const loaded = executeSlashCommand({ command: name, args: '', raw: `/${name}` });
    expect(loaded.success).toBe(true);
    expect(loaded.replacementText).toContain('# Project formal contract fixture');
    expect(loaded.replacementText).not.toContain('Isolated user formal fixture');
  });

  it('records only this suite\'s unit-test evidence through the locked ledger API in isolated state', async () => {
    const { appendLedgerEntry, defaultLedgerPath, readLedger } = await import('../features/verification-ledger/index.js');
    const ledgerPath = defaultLedgerPath();
    expect(relativeToSandbox(ledgerPath)).toBe(true);
    const evidence = 'Vitest native-methods-formal-lifecycle loaded-contract checks; no generated verifier or actual-code mutation executed';
    await appendLedgerEntry(ledgerPath, {
      ts: '2026-12-13T00:00:00.000Z',
      kind: 'native-methods-loaded-contract',
      verdict: 'unit-test-verified',
      evidence,
    });
    expect(await readLedger(ledgerPath)).toEqual([{
      ts: '2026-12-13T00:00:00.000Z',
      kind: 'native-methods-loaded-contract',
      ref: undefined,
      sha: undefined,
      verdict: 'unit-test-verified',
      evidence,
      verifier: undefined,
    }]);
    expect(readFileSync(ledgerPath, 'utf8').split('\n')[0]).toBe('ts\tkind\tref\tsha\tverdict\tevidence\tverifier');
  });
});

function relativeToSandbox(path: string): boolean {
  return path.startsWith(`${sandbox}/`) || path.startsWith(`${sandbox}\\`);
}
