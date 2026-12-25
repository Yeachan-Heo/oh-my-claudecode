import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const skillsDir = join(root, 'skills');
const originalCwd = process.cwd();
const environmentKeys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_STATE_DIR', 'OMC_DISABLE_MULTIREPO', 'PATH'] as const;
const originalEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
const owners = {
  investigation: 'research', 'bug-fix': 'debug', 'perf-issue': 'debug', hillclimb: 'hillclimb',
  'runtime-forensics': 'debug', 'trace-forensics': 'trace', feature: 'execute', refactoring: 'execute',
  prototype: 'architect', 'visual-parity': 'visual-verdict', 'authoring-a-skill': 'skill', eval: 'arena',
  babysit: 'babysit', shipping: 'stacked-delivery', 'autonomous-run': 'ralph', 'autopilot-full': 'autopilot',
  'autopilot-stack': 'stacked-delivery', 'session-pickup': 'recall', 'pause-safely': 'cancel',
  'multi-phase-plan': 'omc-plan', 'worktree-cleanup': 'project-session-manager', 'opening-a-pr': 'pr',
} as const;
let sandbox: string;
let project: string;
let config: string;
let state: string;
let native: typeof import('../../src/features/builtin-skills/skills.ts');
let installer: typeof import('../../src/installer/index.ts');

before(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-playbook-host-'));
  project = join(sandbox, 'project');
  config = join(sandbox, 'config');
  state = join(sandbox, 'state');
  for (const dir of [project, config, join(sandbox, 'home'), join(sandbox, 'empty-path')]) mkdirSync(dir);
  // Runtime guidance must not probe installed provider CLIs during deterministic host tests.
  process.env.PATH = join(sandbox, 'empty-path');
  process.env.HOME = join(sandbox, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.XDG_CONFIG_HOME = join(sandbox, 'xdg');
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.OMC_STATE_DIR = state;
  process.env.OMC_DISABLE_MULTIREPO = '1';
  native = await import('../../src/features/builtin-skills/skills.ts');
  installer = await import('../../src/installer/index.ts');
  process.chdir(project);
  native.clearSkillsCache();
});

after(() => {
  native?.clearSkillsCache();
  process.chdir(originalCwd);
  for (const key of environmentKeys) {
    const value = originalEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (sandbox) rmSync(sandbox, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('native cached templates expose only applicable trusted recipe resources, without selecting one', () => {
  for (const [name, ids, owner] of [
    ['execute', ['feature', 'refactoring'], 'execute'], ['debug', ['bug-fix', 'perf-issue', 'runtime-forensics'], 'debug'],
    ['omc-plan', ['multi-phase-plan'], 'plan'], ['map', Object.keys(owners), 'map'],
  ] as const) {
    const skill = native.getBuiltinSkill(name);
    assert.ok(skill, name);
    assert.ok(skill.template.includes('## Bundled playbooks'), name);
    // Projected paths are relative to the skill directory, never absolute install paths.
    const prefix = owner === 'map' ? '`playbooks' : '`../map/playbooks';
    const projected = skill.template.slice(skill.template.indexOf('## Bundled playbooks'));
    const nextHeading = projected.indexOf('\n## ', 1);
    const section = nextHeading < 0 ? projected : projected.slice(0, nextHeading);
    assert.ok(section.includes(`${prefix}/index.json`), name);
    for (const id of ids) assert.ok(section.includes(`${prefix}/${id}.md`), `${name}: ${id}`);
    assert.ok(!section.includes(skillsDir.replace(/\\/g, '/')), `${name}: no absolute path in the projected catalog`);
    assert.ok(skill.template.includes('selects exactly one listed recipe'));
    assert.doesNotMatch(skill.template, /<selected-playbook\b/);
    assert.ok(skill.template.includes('Selection does not execute a workflow'));
  }
  assert.doesNotMatch(native.getBuiltinSkill('technical-writing')!.template, /## Bundled playbooks/);
  assert.equal(native.renderBundledSkillBody('execute', 'Custom skill body'), 'Custom skill body');
});

// Copy the real relative-import graph so tsx runs the source loader under an
// installed package root. No generated production build or replacement modules.
function copyHostRuntime(targetRoot: string) {
  const seen = new Set<string>();
  function copy(source: string) {
    if (seen.has(source)) return;
    seen.add(source);
    const target = join(targetRoot, relative(root, source));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
    if (!/\.(?:ts|mjs|cjs|js)$/.test(source)) return;
    const imports = ts.preProcessFile(readFileSync(source, 'utf8'), true, true).importedFiles;
    for (const imported of imports) {
      if (!imported.fileName.startsWith('.')) continue;
      let dependency = resolve(dirname(source), imported.fileName);
      if (!existsSync(dependency) && dependency.endsWith('.js')) dependency = dependency.slice(0, -3) + '.ts';
      assert.ok(existsSync(dependency), `Missing real runtime import ${dependency}`);
      copy(dependency);
    }
  }
  copy(join(root, 'src/features/builtin-skills/skills.ts'));
  symlinkSync(join(root, 'node_modules'), join(targetRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
}

test('the real installer copier preserves native bundled templates in compact and full-body layouts', async (t) => {
  const source = join(sandbox, 'payload');
  const installed = join(sandbox, 'installed');
  for (const entry of ['package.json', '.claude-plugin/plugin.json', 'commands/omc-setup.md', 'hooks/hooks.json', 'dist/hooks/skill-bridge.cjs', 'bridge/cli.cjs', 'bridge/claude-md-coordinator.cjs']) {
    const target = join(source, entry);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, entry), target);
  }
  for (const dir of readdirSync(skillsDir, { withFileTypes: true })) {
    const body = join(skillsDir, dir.name, 'SKILL.md');
    if (!dir.isDirectory() || !existsSync(body)) continue;
    mkdirSync(join(source, 'skills', dir.name), { recursive: true });
    cpSync(body, join(source, 'skills', dir.name, 'SKILL.md'));
  }
  cpSync(join(skillsDir, 'map', 'playbooks'), join(source, 'skills', 'map', 'playbooks'), { recursive: true });
  cpSync(join(root, 'agents'), join(source, 'agents'), { recursive: true });
  copyHostRuntime(source);
  const copied = installer.copyPluginSyncPayload(source, [installed]);
  assert.deepEqual(copied.errors, []);
  assert.equal(copied.synced, true);
  copyHostRuntime(installed);
  // The copied runtime paths are new, so import them outside the removable cwd.
  const projectCwd = process.cwd();
  process.chdir(originalCwd);
  let fullNative: typeof native;
  let compactNative: typeof native;
  try {
    fullNative = await import(pathToFileURL(join(source, 'src/features/builtin-skills/skills.ts')).href);
    compactNative = await import(pathToFileURL(join(installed, 'src/features/builtin-skills/skills.ts')).href);
  } finally {
    process.chdir(projectCwd);
  }

  await t.test('native loaders expose the same bundled execute catalog in both layouts', () => {
    assert.match(readFileSync(join(installed, 'skills', 'execute', 'SKILL.md'), 'utf8'), /omc-full-body:/);
    assert.equal(readFileSync(join(installed, 'skill-bodies', 'execute', 'SKILL.md'), 'utf8'), readFileSync(join(source, 'skills', 'execute', 'SKILL.md'), 'utf8'));
    for (const [loader, packageRoot] of [[fullNative, source], [compactNative, installed]] as const) {
      assert.equal(loader.getSkillsDir(), join(packageRoot, 'skills'));
      const template = loader.getBuiltinSkill('execute')!.template;
      assert.ok(template.includes('## Bundled playbooks'));
      assert.ok(template.includes('`../map/playbooks/feature.md`'));
      assert.ok(!template.includes(packageRoot.replace(/\\/g, '/')), 'no absolute install path in projected guidance');
      assert.ok(template.includes(native.getBuiltinSkill('execute')!.template.split('## Bundled playbooks')[0].trim()));
      assert.doesNotMatch(template, /OMC:COMPACT-PLUGIN-SKILL/);
      // The relative recipe path resolves from the skill directory in both layouts.
      assert.ok(existsSync(join(packageRoot, 'skills', 'execute', '..', 'map', 'playbooks', 'feature.md')));
    }
  });
});
