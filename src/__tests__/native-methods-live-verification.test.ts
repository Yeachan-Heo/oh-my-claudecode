import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

vi.mock('../team/model-contract.js', () => ({ isCliAvailable: () => false }));

const originalCwd = process.cwd();
let sandbox: string;
let project: string;
let config: string;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-native-live-contract-'));
  project = join(sandbox, 'project');
  config = join(sandbox, 'home', '.claude');
  mkdirSync(project, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(project, '.omc-workspace'), '');
  vi.stubEnv('HOME', join(sandbox, 'home'));
  vi.stubEnv('USERPROFILE', join(sandbox, 'home'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  vi.stubEnv('XDG_CONFIG_HOME', join(sandbox, 'home', '.config'));
  vi.stubEnv('OMC_HOME', join(sandbox, 'home', '.omc'));
  vi.stubEnv('OMC_STATE_DIR', join(sandbox, 'state'));
  vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
  vi.stubEnv('OMC_PLUGIN_ROOT', undefined);
  process.chdir(project);
  vi.resetModules();
});

afterEach(() => {
  for (const directory of [join(project, '.claude'), join(config, 'skills'), join(sandbox, 'state')]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

afterAll(() => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
  vi.resetModules();
});

function readReferenceClosure(documentPath: string, body: string, documents = new Map<string, string>()): Map<string, string> {
  for (const [, target] of body.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(target)) continue;
    let resourcePath = resolve(dirname(documentPath), target);
    if (statSync(resourcePath).isDirectory()) resourcePath = join(resourcePath, 'README.md');
    if (documents.has(resourcePath)) continue;
    const resource = readFileSync(resourcePath, 'utf8');
    documents.set(resourcePath, resource);
    readReferenceClosure(resourcePath, resource, documents);
  }
  return documents;
}

describe('native application verification loaded contracts, not live acceptance', () => {
  it.each(['create-verification-skill', 'maintain-verification-skill'])(
    'loads %s through the builtin API without user-profile overrides',
    async (name) => {
      const { getBuiltinSkill, getBuiltinSkillPath } = await import('../features/builtin-skills/skills.js');
      const builtin = getBuiltinSkill(name);
      expect(builtin).toMatchObject({ name, description: expect.any(String) });
      expect(getBuiltinSkillPath(name)).toBeTruthy();
      expect(builtin!.template).toContain('appendLedgerEntry(defaultLedgerPath(), entry)');
      expect(builtin!.template).toContain('loaded');
    },
  );

  it('loads clean launch, doctor, real drives, evidence retention, and owned cleanup requirements', async () => {
    const { getBuiltinSkill } = await import('../features/builtin-skills/skills.js');
    const body = getBuiltinSkill('create-verification-skill')!.template;
    for (const section of ['Launch', 'Doctor', 'Drive', 'Evidence', 'Cleanup', 'Helpers and other checks']) {
      expect(body).toContain(`### ${section}`);
    }
    for (const requirement of [
      'empty disposable data directory',
      'build revision',
      'usable readiness',
      'each user entry point and its prerequisites',
      'second read-only view',
      'Never kill by process name',
      'check that evidence still exists',
      'Run cleanup after every failed iteration',
      'loaded contract, not live acceptance',
      'no positive row',
    ]) {
      expect(body).toContain(requirement);
    }
  });

  it('resolves the rendered resource directory and every nested feature-map link', async () => {
    const { getBuiltinSkill, getBuiltinSkillPath } = await import('../features/builtin-skills/skills.js');
    const { summarizeSkillResources } = await import('../utils/skill-resources.js');
    const skillPath = getBuiltinSkillPath('create-verification-skill')!;
    const builtin = getBuiltinSkill('create-verification-skill')!;
    const summary = summarizeSkillResources(skillPath)!;
    expect(summary.entries).toContain('references/');
    expect(resolve(summary.skillDirectory)).toBe(dirname(skillPath));
    expect(builtin.template).toContain(`Skill directory: \`${summary.skillDirectory}\``);
    const documents = readReferenceClosure(skillPath, builtin.template);
    expect([...documents.keys()].map(path => relative(dirname(skillPath), path).replace(/\\/g, '/')).sort()).toEqual([
      'references/feature-map-example/README.md',
      'references/feature-map-example/create-note.md',
      'references/feature-map-example/search.md',
    ]);
    expect(documents.get(join(dirname(skillPath), 'references', 'feature-map-example', 'README.md')))
      .toContain('illustrative map for a fictional Notes app');
    for (const feature of ['create-note.md', 'search.md']) {
      const body = documents.get(join(dirname(skillPath), 'references', 'feature-map-example', feature))!;
      expect([...body.matchAll(/^## (.+)$/gm)].map(match => match[1])).toEqual([
        'Sub-features',
        'How to get to it (user POV)',
        'Driving it with control-notes',
        'Gotchas',
      ]);
      expect(body).toContain('illustrative, not target-repo facts');
    }
  });

  it('loads maintenance ordering and separates drift, driver gaps, regressions, and blockers', async () => {
    const { getBuiltinSkill } = await import('../features/builtin-skills/skills.js');
    const body = getBuiltinSkill('maintain-verification-skill')!.template;
    expect(body.indexOf('## 2. Run the old verification first')).toBeLessThan(body.indexOf('## 3. Check the map against source changes'));
    expect(body.indexOf('## 3. Check the map against source changes')).toBeLessThan(body.indexOf('## 4. Drive every feature live'));
    for (const requirement of [
      'Edit only the selected verification directory',
      'Never weaken coverage or assertions to hide a bug',
      'including current worktree changes',
      'every mapped feature at least once',
      'Doc drift.',
      'Harness gap.',
      'Product regression.',
      'Blocked prerequisite.',
      'Re-drive every corrected helper or recipe live',
      'while proof artifacts remain',
      'not execution of the generated verification',
    ]) {
      expect(body).toContain(requirement);
    }
  });
});
