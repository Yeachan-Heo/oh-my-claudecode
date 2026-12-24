import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
let host: typeof import('../../src/hooks/auto-slash-command/executor.ts');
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
  // Start tsx's transform service outside the removable project directory.
  // On Windows its child process holds the cwd for the service lifetime.
  host = await import('../../src/hooks/auto-slash-command/executor.ts');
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

function expand(command: string, args = '', executor = host) {
  return executor.executeSlashCommand({ command, args, raw: `/${command} ${args}`.trimEnd() });
}

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function assertNoExecution() {
  assert.equal(existsSync(join(project, '.omc')), false);
  assert.equal(existsSync(state), false);
  assert.deepEqual(readdirSync(join(sandbox, 'home')), []);
}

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

test('real discovery marks bundled provenance without changing canonical command names', () => {
  const commands = host.discoverAllCommands();
  assert.equal(new Set(commands.map((command) => command.name.toLowerCase())).size, commands.length);
  for (const name of ['map', 'execute', 'debug', 'omc-plan', 'psm']) {
    const command = host.findCommand(name);
    assert.ok(command, name);
    assert.equal(command.scope, 'skill');
    assert.equal(command.bundled, true);
    assert.ok(command.path!.startsWith(skillsDir));
  }
  assert.equal(host.findCommand('plan'), null);
  assert.equal(host.findCommand('psm')?.metadata.aliasOf, 'project-session-manager');
});

test('ordinary bundled invocations keep their body and literal arguments without selecting a recipe', () => {
  for (const name of ['map', 'execute', 'debug', 'omc-plan']) {
    const args = 'requested-scope --review';
    const result = expand(name, args);
    assert.equal(result.success, true, result.error);
    assert.ok(result.replacementText!.includes(host.findCommand(name)!.content!.trim()), name);
    assert.ok(result.replacementText!.includes(`**Arguments**: ${args}`));
    assert.doesNotMatch(result.replacementText!, /<selected-playbook\b/);
  }
});

test('map and every native owner append the exact selected recipe as instructions only', () => {
  for (const [id, owner] of Object.entries(owners)) {
    const instructions = readFileSync(join(skillsDir, 'map', 'playbooks', `${id}.md`), 'utf8');
    for (const name of ['map', owner]) {
      const args = `--playbook ${id} "src/file with spaces.ts" --review`;
      const result = expand(name, args);
      assert.equal(result.success, true, `${name}: ${result.error}`);
      assert.ok(result.replacementText!.includes(`<selected-playbook id="${id}" owner="${owner === 'omc-plan' ? 'plan' : owner}"`), name);
      assert.ok(result.replacementText!.includes(instructions.trim()), `${name}: ${id}`);
      assert.ok(result.replacementText!.includes(`**Arguments**: ${args}`));
      assert.ok(result.replacementText!.includes('does not execute a workflow'));
      assert.ok(result.replacementText!.includes('any --review restriction'));
    }
  }
  assertNoExecution();
  assert.deepEqual(readdirSync(config), []);
});

test('canonical case normalization and deprecated owner aliases select the same trusted recipe', () => {
  for (const [name, id] of [['MAP', 'feature'], ['OMC-PLAN', 'multi-phase-plan'], ['psm', 'worktree-cleanup']]) {
    const result = expand(name, `--playbook=${id}`);
    assert.equal(result.success, true, result.error);
    assert.ok(result.replacementText!.includes(`<selected-playbook id="${id}"`));
  }
  assert.match(expand('psm', '--playbook worktree-cleanup').replacementText!, /Deprecated Alias/);
  assert.equal(expand('oh-my-claudecode:map', '--playbook feature').success, false);
});

test('explicit unknown, missing, malformed, conflicting and wrong-owner selections fail the command', () => {
  for (const [name, args, message] of [
    ['map', '--playbook not-shipped', /Unknown bundled playbook/],
    ['map', '--playbook', /requires/], ['map', '--playbook=', /requires/],
    ['map', '--playbook ../feature', /requires/],
    ['map', '--playbook feature --playbook bug-fix', /exactly one/],
    ['debug', '--playbook feature', /belongs to execute/],
    ['omc-plan', '--playbook feature', /belongs to execute/],
  ] as const) {
    const result = expand(name, args);
    assert.equal(result.success, false, `${name}: ${args}`);
    assert.match(result.error!, message);
    assert.equal(result.replacementText, undefined);
  }
  assertNoExecution();
});

test('quoted, escaped, backtick and post-terminator selectors stay literal on the actual executor', () => {
  const ticks = String.fromCharCode(96);
  for (const args of [
    '"--playbook feature"', "'--playbook feature'", '"--playbook" feature',
    String.raw`\--playbook feature`, String.raw`\\--playbook feature`,
    '-- --playbook feature', '"--playbook not-shipped" -- --playbook bug-fix',
    'prefix--playbook feature', '"prefix"--playbook feature',
    ...[1, 2, 3, 4].map((width) => `${ticks.repeat(width)}scope --playbook not-shipped${ticks.repeat(width)}`),
  ]) {
    const result = expand('map', args);
    assert.equal(result.success, true, `${args}: ${result.error}`);
    assert.doesNotMatch(result.replacementText!, /<selected-playbook\b/);
    assert.ok(result.replacementText!.includes(`**Arguments**: ${args}`));
  }
  for (const args of [
    '"--playbook bug-fix" --playbook feature', '--playbook "feature"', "--playbook='feature'",
    '``scope ` --playbook bug-fix`` --playbook feature -- --playbook not-shipped',
  ]) {
    const result = expand('map', args);
    assert.equal(result.success, true, result.error);
    assert.match(result.replacementText!, /<selected-playbook id="feature"/);
  }
});

test('project commands, user commands and all custom skill locations retain precedence and ordinary semantics', async () => {
  const { getOmcRoot } = await import('../../src/lib/worktree-paths.ts');
  const paths = [
    join(project, '.claude', 'commands', 'map.md'), join(config, 'commands', 'map.md'),
    join(project, '.claude', 'skills', 'map', 'SKILL.md'), join(getOmcRoot(), 'skills', 'map', 'SKILL.md'),
    join(project, '.agents', 'skills', 'map', 'SKILL.md'), join(config, 'skills', 'map', 'SKILL.md'),
  ];
  const args = '--playbook unknown-custom-value --playbook feature --review';
  try {
    for (const [index, path] of paths.entries()) write(path, `---\nname: map\ndescription: Override ${index}\n---\nOverride ${index}: $ARGUMENTS\n`);
    for (const [index, path] of paths.entries()) {
      assert.equal(host.findCommand('map')?.path, path);
      assert.notEqual(host.findCommand('map')?.bundled, true);
      const result = expand('map', args);
      assert.equal(result.success, true, result.error);
      assert.ok(result.replacementText!.includes(`Override ${index}: ${args}`));
      assert.doesNotMatch(result.replacementText!, /<selected-playbook\b|## Bundled playbooks/);
      rmSync(path);
    }
    assert.equal(host.findCommand('map')?.bundled, true);
  } finally {
    for (const path of paths) rmSync(path, { force: true });
    rmSync(join(project, '.claude'), { recursive: true, force: true });
    rmSync(join(project, '.agents'), { recursive: true, force: true });
    rmSync(join(config, 'commands'), { recursive: true, force: true });
    rmSync(join(config, 'skills'), { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('custom same-name quality skills keep their accepted mode handling without bundled playbooks', () => {
  const path = join(config, 'skills', 'ai-slop-cleaner', 'SKILL.md');
  write(path, '---\nname: ai-slop-cleaner\n---\nCustom quality body\n');
  try {
    const result = expand('ai-slop-cleaner', '--comments --playbook unrecognized src/a.ts --review');
    assert.equal(result.success, true, result.error);
    assert.match(result.replacementText!, /<selected-mode skill="ai-slop-cleaner" mode="comments"/);
    assert.match(result.replacementText!, /Custom quality body/);
    assert.doesNotMatch(result.replacementText!, /<selected-playbook\b|## Bundled playbooks/);
    assert.equal(expand('ai-slop-cleaner', '--comments --agent-docs').success, false);
  } finally {
    rmSync(join(config, 'skills'), { recursive: true, force: true });
  }
});

test('shell-looking task arguments stay literal and selecting recipes writes no runtime state', () => {
  const sentinel = join(sandbox, 'argument-executed');
  const args = `--playbook feature --review\n!node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'bad')"`;
  const result = expand('map', args);
  assert.equal(result.success, true, result.error);
  assert.ok(result.replacementText!.includes(args));
  assert.equal(existsSync(sentinel), false);
  assertNoExecution();
});

// Copy the real relative-import graph so tsx runs the source loaders under an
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
  for (const entry of ['src/features/builtin-skills/skills.ts', 'src/hooks/auto-slash-command/executor.ts']) copy(join(root, entry));
  symlinkSync(join(root, 'node_modules'), join(targetRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
}

test('the real installer copier preserves selection in compact and full-body layouts', async (t) => {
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
  // These copied paths are new even with a warm transform cache. Import them
  // outside the removable cwd too, then run every host check in the project.
  const projectCwd = process.cwd();
  process.chdir(originalCwd);
  let fullNative: typeof native;
  let compactNative: typeof native;
  let fullHost: typeof host;
  let compactHost: typeof host;
  try {
    fullNative = await import(pathToFileURL(join(source, 'src/features/builtin-skills/skills.ts')).href);
    compactNative = await import(pathToFileURL(join(installed, 'src/features/builtin-skills/skills.ts')).href);
    fullHost = await import(pathToFileURL(join(source, 'src/hooks/auto-slash-command/executor.ts')).href);
    compactHost = await import(pathToFileURL(join(installed, 'src/hooks/auto-slash-command/executor.ts')).href);
  } finally {
    process.chdir(projectCwd);
  }
  const resource = join(installed, 'skills', 'map', 'playbooks', 'feature.md');
  const originalInstructions = readFileSync(resource, 'utf8');

  await t.test('native loaders and slash executors use the same real resource before and after compaction', () => {
    assert.match(readFileSync(join(installed, 'skills', 'execute', 'SKILL.md'), 'utf8'), /omc-full-body:/);
    assert.match(readFileSync(join(installed, 'skills', 'execute', 'SKILL.md'), 'utf8'),
      /--playbook ID or --playbook=ID: read \.\.\/map\/playbooks\/index\.json, then \.\.\/map\/playbooks\/<ID>\.md/);
    assert.equal(readFileSync(join(installed, 'skill-bodies', 'execute', 'SKILL.md'), 'utf8'), readFileSync(join(source, 'skills', 'execute', 'SKILL.md'), 'utf8'));
    for (const [loader, executor, packageRoot] of [[fullNative, fullHost, source], [compactNative, compactHost, installed]] as const) {
      assert.equal(loader.getSkillsDir(), join(packageRoot, 'skills'));
      const template = loader.getBuiltinSkill('execute')!.template;
      assert.ok(template.includes('## Bundled playbooks'));
      assert.ok(template.includes('`../map/playbooks/feature.md`'));
      assert.ok(!template.includes(packageRoot.replace(/\\/g, '/')), 'no absolute install path in projected guidance');
      assert.ok(template.includes(native.getBuiltinSkill('execute')!.template.split('## Bundled playbooks')[0].trim()));
      assert.doesNotMatch(template, /OMC:COMPACT-PLUGIN-SKILL/);
      // The relative recipe path resolves from the skill directory in both layouts.
      assert.ok(existsSync(join(packageRoot, 'skills', 'execute', '..', 'map', 'playbooks', 'feature.md')));
      const result = expand('execute', '--playbook feature src/a.ts --review', executor);
      assert.equal(result.success, true, result.error);
      assert.ok(result.replacementText!.includes(originalInstructions.trim()));
      assert.ok(result.replacementText!.includes(executor.findCommand('execute')!.content!.trim()));
      assert.doesNotMatch(result.replacementText!, /OMC:COMPACT-PLUGIN-SKILL/);
    }
  });

  await t.test('selected instructions never pass through live-data expansion or argument substitution', () => {
    const sentinel = join(sandbox, 'resource-executed');
    const extra = `\n!node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'bad')"\n$ARGUMENTS\n`;
    writeFileSync(resource, originalInstructions + extra);
    try {
      const result = expand('map', '--playbook feature ordinary-task', compactHost);
      assert.equal(result.success, true, result.error);
      assert.ok(result.replacementText!.includes(extra.trim()));
      assert.equal(existsSync(sentinel), false);
      assertNoExecution();
    } finally {
      writeFileSync(resource, originalInstructions);
    }
  });

  await t.test('unavailable recipe and invalid catalog fail explicit commands without breaking ordinary invocations', () => {
    const indexPath = join(installed, 'skills', 'map', 'playbooks', 'index.json');
    const originalIndex = readFileSync(indexPath, 'utf8');
    for (const [brokenPath, brokenContent, expected] of [[resource, '', /empty/], [indexPath, '{broken', /not valid JSON/]] as const) {
      writeFileSync(brokenPath, brokenContent);
      try {
        compactNative.clearSkillsCache();
        assert.ok(compactNative.getBuiltinSkill('execute'));
        const result = expand('map', '--playbook feature', compactHost);
        assert.equal(result.success, false);
        assert.match(result.error!, expected);
        assert.equal(result.replacementText, undefined);
        assert.equal(expand('map', 'ordinary-task', compactHost).success, true);
      } finally {
        writeFileSync(resource, originalInstructions);
        writeFileSync(indexPath, originalIndex);
      }
    }
    rmSync(resource);
    try {
      const result = expand('map', '--playbook feature', compactHost);
      assert.equal(result.success, false);
      assert.match(result.error!, /unavailable/);
      assert.equal(result.replacementText, undefined);
    } finally {
      writeFileSync(resource, originalInstructions);
    }
  });

  await t.test('full-body escapes stay contained while in-package bodies and runtime settings still resolve', () => {
    const skillPath = join(installed, 'skills', 'deep-interview', 'SKILL.md');
    const shim = readFileSync(skillPath, 'utf8');
    write(join(config, 'settings.json'), JSON.stringify({ omc: { deepInterview: { ambiguityThreshold: 0.35 } } }));
    write(join(project, '.claude', 'settings.json'), JSON.stringify({ omc: { deepInterview: { ambiguityThreshold: 0.15 } } }));
    try {
      compactNative.clearSkillsCache();
      assert.match(compactNative.getBuiltinSkill('deep-interview')!.template, /15%/);
      writeFileSync(skillPath, shim.replace(/omc-full-body:.*$/m, `omc-full-body: ${JSON.stringify('../../../outside-body.md')}`));
      write(join(sandbox, 'outside-body.md'), 'OUTSIDE BODY MUST NOT LOAD');
      compactNative.clearSkillsCache();
      assert.doesNotMatch(compactNative.getBuiltinSkill('deep-interview')!.template, /OUTSIDE BODY MUST NOT LOAD/);
      assert.doesNotMatch(expand('deep-interview', '', compactHost).replacementText!, /OUTSIDE BODY MUST NOT LOAD/);
    } finally {
      writeFileSync(skillPath, shim);
      rmSync(join(config, 'settings.json'), { force: true });
      rmSync(join(project, '.claude'), { recursive: true, force: true });
      compactNative.clearSkillsCache();
    }
  });
});
