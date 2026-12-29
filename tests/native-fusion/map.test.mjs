import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../../skills/map/', import.meta.url);
const catalog = JSON.parse(readFileSync(new URL('playbooks/index.json', root))).recipes;
const skill = readFileSync(new URL('SKILL.md', root), 'utf8');
const selector = fileURLToPath(new URL('select.mjs', root));

function frontmatterFor(owner) {
  const source = readFileSync(new URL(`../${owner}/SKILL.md`, root), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1];
  assert.ok(frontmatter, `missing frontmatter for ${owner}`);
  return frontmatter;
}

function registeredSkillName(owner) {
  const name = /^name:\s*([a-z0-9][a-z0-9-]*)\s*$/m.exec(frontmatterFor(owner))?.[1];
  assert.ok(name, `missing registered skill name for ${owner}`);
  return name;
}

function isOnDemand(owner) {
  const frontmatter = frontmatterFor(owner);
  return /^disable-model-invocation:\s*(?:true|"true"|'true')\s*$/m.test(frontmatter)
    && /^omc-on-demand:\s*true\s*$/m.test(frontmatter);
}

function invoke(args, options = {}, error) {
  const invocation = `/oh-my-claudecode:map ${args}`;
  const result = spawnSync(process.execPath, [selector], {
    input: JSON.stringify({ invocation, ...options }), encoding: 'utf8',
  });
  if (error) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(result.stdout, '');
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('map help selects a resource without issuing a Skill call', () => {
  assert.match(skill, /skills\/map\/select\.mjs/);
  const help = invoke('--playbook feature how does this work?');
  assert.equal(help.resource, 'skills/map/playbooks/feature.md');
  assert.equal(help.dispatch, null);
});

for (const [id, recipe] of Object.entries(catalog)) {
  for (const selector of [`--playbook ${id}`, `--playbook=${id}`]) {
    test(`explicit map work dispatches ${id} with ${selector}`, () => {
      const args = `${selector} do this task`;
      const owner = registeredSkillName(recipe.owner);
      const expected = isOnDemand(recipe.owner)
        ? { skill: 'oh-my-claudecode:skill-router', args: `--load ${owner} -- ${args}` }
        : { skill: `oh-my-claudecode:${owner}`, args };
      assert.deepEqual(invoke(args, { intent: 'work' }).dispatch, expected);
    });
  }
}

test('the multi-phase-plan recipe uses the registered skill name, not its directory', () => {
  assert.equal(registeredSkillName('plan'), 'omc-plan');
  const args = '--playbook multi-phase-plan plan the release';
  assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
    { skill: 'oh-my-claudecode:omc-plan', args });
});

test('map helper refuses wrong command prefixes and missing or non-string invocations', () => {
  const payloads = [
    { invocation: '/oh-my-claudecode:foo --playbook feature implement the endpoint' },
    { invocation: '/oh-my-claudecode:map-extra --playbook feature implement the endpoint' },
    { invocation: 'map --playbook feature implement the endpoint' },
    {},
    { invocation: null },
    { invocation: 42 },
    { invocation: ['/oh-my-claudecode:map --playbook feature implement the endpoint'] },
  ];
  for (const payload of payloads) {
    const result = spawnSync(process.execPath, [selector], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, JSON.stringify(payload));
    assert.match(result.stderr, /Expected \/oh-my-claudecode:map/);
    assert.equal(result.stdout, '');
  }
});

test('map rejects malformed and incompatible requests before handoff', () => {
  const work = { intent: 'work' };
  invoke('--playbook feature --playbook feature', work, /Repeated/);
  invoke('--playbook feature --playbook bug-fix', work, /Repeated/);
  invoke('--playbook feature --playbook=bug-fix', work, /Repeated/);
  invoke('--playbook=feature --playbook bug-fix', work, /Repeated/);
  invoke('--playbook', work, /Missing/);
  invoke('--playbook=', work, /Missing/);
  invoke('--playbook= --playbook feature', work, /Missing/);
  invoke('--playbook --review', work, /Missing playbook ID/);
  invoke('--playbook=--review', work, /Missing playbook ID/);
  invoke('--playbook constructor', work, /Unknown/);
  invoke('--playbook=constructor', work, /Unknown/);
  invoke('--playbook feature', { ...work, owner: 'debug' }, /Incompatible/);
});

test('map helper refuses malformed playbook IDs', () => {
  for (const id of ['../feature', 'FEATURE', 'feature_one', '-feature', '"../feature"', "'bug fix'", '"feature "']) {
    invoke(`--playbook ${id} do it`, { intent: 'work' }, /Invalid playbook ID/);
    invoke(`--playbook=${id} do it`, { intent: 'work' }, /Invalid playbook ID/);
  }
});

test('matching explicit owner dispatches work and selects help without dispatch', () => {
  const args = '--playbook feature implement the endpoint';
  const work = invoke(args, { intent: 'work', owner: 'execute' });
  assert.equal(work.owner, 'execute');
  assert.deepEqual(work.dispatch, { skill: 'oh-my-claudecode:execute', args });
  const help = invoke(args, { owner: 'execute' });
  assert.equal(help.owner, 'execute');
  assert.equal(help.dispatch, null);
  const planArgs = '--playbook multi-phase-plan plan the release';
  assert.deepEqual(invoke(planArgs, { intent: 'work', owner: 'plan' }).dispatch,
    { skill: 'oh-my-claudecode:omc-plan', args: planArgs });
  assert.equal(invoke(planArgs, { owner: 'plan' }).dispatch, null);
});

test('map rejects control characters in invocation arguments', () => {
  const work = { intent: 'work' };
  for (const control of ['\u0001', '\u000b', '\u007f']) {
    invoke(`--playbook feature do this${control} task`, work, /Control characters/);
  }
  invoke('--playbook feature\u0001 do this task', work, /Control characters/);
});

test('quoted, escaped and post-terminator examples stay task data', () => {
  const data = [
    '"--playbook feature"', "'--playbook feature'", '\\--playbook feature',
    '"--playbook=feature"', "'--playbook=feature'", '\\--playbook=feature',
    '-- --playbook feature', '-- --playbook=feature',
    '``example --playbook feature task``',
    '``literal \\``` --playbook=feature -- ``',
    '``example `inner --playbook feature` task``', '`example ``inner --playbook feature`` end`',
  ];
  for (const example of data) {
    assert.equal(invoke(example, { intent: 'work' }), null);
    const args = `--playbook=bug-fix repair ${example}`;
    assert.deepEqual(invoke(args, { intent: 'work' }).dispatch, { skill: 'oh-my-claudecode:debug', args });
  }
});

test('even backslash runs leave the following quote active', () => {
  const work = { intent: 'work' };
  for (const quote of ['"', "'", '`']) {
    const example = `\\\\${quote}see --playbook feature here${quote}`;
    assert.equal(invoke(example, work), null, example);
    const args = `--playbook bug-fix repair ${example}`;
    assert.deepEqual(invoke(args, work).dispatch, { skill: 'oh-my-claudecode:debug', args });
  }
  for (const quote of ['"', '`']) {
    const closed = `update ${quote}path\\\\${quote} --playbook feature`;
    assert.deepEqual(invoke(closed, work).dispatch, { skill: 'oh-my-claudecode:execute', args: closed });
    const open = `update ${quote}path\\${quote} --playbook feature`;
    assert.equal(invoke(open, work), null, open);
  }
});

test('literal backslashes inside single-quoted spans leave the closing quote active', () => {
  const work = { intent: 'work' };
  for (const backslashes of ['\\', '\\\\']) {
    const args = `update 'path${backslashes}' --playbook feature`;
    assert.deepEqual(invoke(args, work).dispatch, { skill: 'oh-my-claudecode:execute', args });
  }
});

test('equals selectors preserve the exact raw arguments', () => {
  const args = '  --playbook=feature do this task  ';
  assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
    { skill: 'oh-my-claudecode:execute', args });
});

test('assignment-prefixed quoted examples stay task data while real selectors dispatch', () => {
  const example = "update README with example='demo --playbook feature text'";
  assert.equal(invoke(example, { intent: 'work' }), null);
  const args = `--playbook bug-fix ${example}`;
  assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
    { skill: 'oh-my-claudecode:debug', args });
  const prose = "update the user's guide --playbook feature";
  assert.deepEqual(invoke(prose, { intent: 'work' }).dispatch,
    { skill: 'oh-my-claudecode:execute', args: prose });
});

test('fully quoted playbook IDs normalize before catalog validation', () => {
  for (const selector of ['--playbook "feature"', "--playbook 'feature'", '--playbook="feature"', "--playbook='feature'"]) {
    const args = `${selector} implement the endpoint`;
    assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
      { skill: 'oh-my-claudecode:execute', args });
  }
  invoke('--playbook "not-shipped" implement', { intent: 'work' }, /Unknown/);
});

test('unmatched task prose delimiters do not reject a valid selection', () => {
  for (const task of ['fix the 6" display layout', 'fix the ` display layout', '"unterminated task', '`unterminated task']) {
    const args = `--playbook feature ${task}`;
    assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
      { skill: 'oh-my-claudecode:execute', args });
  }
  assert.equal(invoke('fix the 6" display layout', { intent: 'work' }), null);
  assert.equal(invoke('fix the ` display layout', { intent: 'work' }), null);
});

test('standalone skill copies resolve the helper without plugin environment metadata', (t) => {
  assert.match(skill, /\$\{CLAUDE_SKILL_DIR\}\/select\.mjs/);
  const workspace = mkdtempSync(join(tmpdir(), 'omc-map-standalone-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const installedSkills = join(workspace, 'skills');
  const skillsRoot = fileURLToPath(new URL('..', root));
  cpSync(join(skillsRoot, 'map'), join(installedSkills, 'map'), { recursive: true });
  cpSync(join(skillsRoot, 'plan'), join(installedSkills, 'omc-plan'), { recursive: true });
  for (const name of ['map', 'omc-plan']) writeFileSync(join(installedSkills, name, '.omc-managed'), 'omc-managed\n');
  // An unmarked directory is the user's own skill and must never receive the task.
  for (const name of ['plan', 'execute']) {
    mkdirSync(join(installedSkills, name));
    writeFileSync(join(installedSkills, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  }
  const standaloneSelector = join(installedSkills, 'map', 'select.mjs');
  const env = { ...process.env };
  delete env.CLAUDE_SKILL_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_PLUGIN_ROOT;
  const args = '--playbook multi-phase-plan plan the release';
  const result = spawnSync(process.execPath, [standaloneSelector], {
    input: JSON.stringify({ invocation: `/oh-my-claudecode:map ${args}`, intent: 'work' }),
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).dispatch, { skill: 'omc-plan', args });
  const unmanaged = spawnSync(process.execPath, [standaloneSelector], {
    input: JSON.stringify({ invocation: '/oh-my-claudecode:map --playbook feature add it', intent: 'work' }),
    encoding: 'utf8',
    env,
  });
  assert.equal(unmanaged.status, 1);
  assert.match(unmanaged.stderr, /Missing native owner skill/);
  assert.equal(unmanaged.stdout, '');
});

test('standalone fallback layout dispatches the registered skill name', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'omc-map-fallback-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const installedSkills = join(workspace, 'skills');
  const skillsRoot = fileURLToPath(new URL('..', root));
  // The fallback install copies raw directory names, so plan/ holds the omc-plan frontmatter.
  for (const name of ['map', 'plan']) {
    cpSync(join(skillsRoot, name), join(installedSkills, name), { recursive: true });
    writeFileSync(join(installedSkills, name, '.omc-managed'), 'omc-managed\n');
  }
  const env = { ...process.env };
  delete env.CLAUDE_SKILL_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_PLUGIN_ROOT;
  const args = '--playbook multi-phase-plan plan the release';
  const result = spawnSync(process.execPath, [join(installedSkills, 'map', 'select.mjs')], {
    input: JSON.stringify({ invocation: `/oh-my-claudecode:map ${args}`, intent: 'work' }),
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).dispatch, { skill: 'omc-plan', args });
});

function createCatalogFixture(t, { ownerSkill = '---\nname: fixture-owner\n---\n' } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'omc-map-mismatch-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const mapDir = join(workspace, 'skills', 'map');
  mkdirSync(join(mapDir, 'playbooks'), { recursive: true });
  mkdirSync(join(workspace, 'skills', 'fixture-owner'));
  cpSync(selector, join(mapDir, 'select.mjs'));
  writeFileSync(join(workspace, 'skills', 'fixture-owner', 'SKILL.md'), ownerSkill);
  const run = (resource, banner) => {
    writeFileSync(join(mapDir, 'playbooks', 'index.json'),
      JSON.stringify({ recipes: { fixture: { owner: 'fixture-owner', resource } } }));
    writeFileSync(join(mapDir, 'playbooks', 'fixture.md'), `${banner}\n`);
    return spawnSync(process.execPath, [join(mapDir, 'select.mjs')], {
      input: JSON.stringify({ invocation: '/oh-my-claudecode:map --playbook fixture do it', intent: 'work' }),
      encoding: 'utf8',
    });
  };
  return {
    run,
    resource: 'skills/map/playbooks/fixture.md',
    banner: 'Native owner: [fixture-owner](../../fixture-owner/SKILL.md)',
  };
}

test('resource-path catalog disagreement refuses without a dispatch', (t) => {
  const { run, banner } = createCatalogFixture(t);
  const valid = run('skills/map/playbooks/fixture.md', banner);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).dispatch.skill, 'oh-my-claudecode:fixture-owner');
  const refused = run('skills/map/playbooks/other.md', banner);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Catalog and recipe disagree/);
  assert.equal(refused.stdout, '');
});

test('owner-banner catalog disagreement refuses without a dispatch', (t) => {
  const { run, resource } = createCatalogFixture(t);
  const valid = run(resource, 'Native owner: [fixture-owner](../../fixture-owner/SKILL.md)');
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).dispatch.skill, 'oh-my-claudecode:fixture-owner');
  const refused = run(resource, 'Native owner: [debug](../../debug/SKILL.md)');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Catalog and recipe disagree/);
  assert.equal(refused.stdout, '');
});

test('owner frontmatter forms accepted by skill discovery stay callable', (t) => {
  const frontmatters = [
    'name: "fixture-owner"', "name: 'fixture-owner'", 'name: fixture-owner # callable name',
    'name: "fixture-owner" # callable name', '  name: fixture-owner\n  description: Indented.',
  ].map(fields => `---\n${fields}\n---\n`);
  for (const ownerSkill of [...frontmatters, '\uFEFF---\r\nname: fixture-owner\r\n---\r\n']) {
    const { run, resource, banner } = createCatalogFixture(t, { ownerSkill });
    const result = run(resource, banner);
    assert.equal(result.status, 0, `${ownerSkill}${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).dispatch.skill, 'oh-my-claudecode:fixture-owner');
  }
  for (const manual of ['"true"', "'true'", 'true # manual only']) {
    const { run, resource, banner } = createCatalogFixture(t, {
      ownerSkill: `---\nname: fixture-owner\ndisable-model-invocation: ${manual}\n---\n`,
    });
    const result = run(resource, banner);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).dispatch, null, manual);
  }
});

test('owners without a registered skill name refuse without a dispatch', (t) => {
  for (const ownerSkill of [
    '---\ndescription: Missing registered name.\n---\n',
    '---\nname: Fixture_Owner\n---\n',
    '---\nname: \n---\n',
    'No frontmatter at all\n',
  ]) {
    const { run, resource, banner } = createCatalogFixture(t, { ownerSkill });
    const refused = run(resource, banner);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Missing registered skill name/);
    assert.equal(refused.stdout, '');
  }
});

test('manual-only owners select their recipe while returning no dispatch', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'omc-map-manual-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const mapDir = join(workspace, 'skills', 'map');
  const ownerDir = join(workspace, 'skills', 'manual-owner');
  mkdirSync(join(mapDir, 'playbooks'), { recursive: true });
  mkdirSync(ownerDir, { recursive: true });
  cpSync(selector, join(mapDir, 'select.mjs'));
  writeFileSync(join(mapDir, 'playbooks', 'index.json'), JSON.stringify({
    recipes: {
      'manual-fixture': {
        owner: 'manual-owner',
        resource: 'skills/map/playbooks/manual-fixture.md',
        source: 'skills/poteto-mode/playbooks/manual-fixture.md',
      },
    },
  }));
  writeFileSync(join(mapDir, 'playbooks', 'manual-fixture.md'),
    'Native owner: [manual-owner](../../manual-owner/SKILL.md)\n');
  writeFileSync(join(ownerDir, 'SKILL.md'),
    '---\nname: manual-owner\ndescription: Manual-only fixture owner.\ndisable-model-invocation: true\n---\n');
  const args = '--playbook manual-fixture do this task';
  const result = spawnSync(process.execPath, [join(mapDir, 'select.mjs')], {
    input: JSON.stringify({ invocation: `/oh-my-claudecode:map ${args}`, intent: 'work' }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    id: 'manual-fixture',
    owner: 'manual-owner',
    resource: 'skills/map/playbooks/manual-fixture.md',
    dispatch: null,
  });
});

test('on-demand manual owners dispatch through the model-invoked router', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'omc-map-on-demand-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const mapDir = join(workspace, 'skills', 'map');
  const ownerDir = join(workspace, 'skills', 'manual-owner');
  const routerDir = join(workspace, 'skills', 'skill-router');
  mkdirSync(join(mapDir, 'playbooks'), { recursive: true });
  mkdirSync(ownerDir, { recursive: true });
  mkdirSync(routerDir, { recursive: true });
  cpSync(selector, join(mapDir, 'select.mjs'));
  writeFileSync(join(mapDir, 'playbooks', 'index.json'), JSON.stringify({
    recipes: {
      'on-demand-fixture': {
        owner: 'manual-owner',
        resource: 'skills/map/playbooks/on-demand-fixture.md',
        source: 'skills/poteto-mode/playbooks/on-demand-fixture.md',
      },
    },
  }));
  writeFileSync(join(mapDir, 'playbooks', 'on-demand-fixture.md'),
    'Native owner: [manual-owner](../../manual-owner/SKILL.md)\n');
  writeFileSync(join(ownerDir, 'SKILL.md'),
    '---\nname: manual-owner\ndescription: On-demand fixture owner.\ndisable-model-invocation: true\nomc-on-demand: true\n---\n');
  writeFileSync(join(routerDir, 'SKILL.md'), '---\nname: skill-router\n---\n');
  const args = '--playbook on-demand-fixture do this task';
  const result = spawnSync(process.execPath, [join(mapDir, 'select.mjs')], {
    input: JSON.stringify({ invocation: `/oh-my-claudecode:map ${args}`, intent: 'work' }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    id: 'on-demand-fixture',
    owner: 'manual-owner',
    resource: 'skills/map/playbooks/on-demand-fixture.md',
    dispatch: { skill: 'oh-my-claudecode:skill-router', args: `--load manual-owner -- ${args}` },
  });
});
