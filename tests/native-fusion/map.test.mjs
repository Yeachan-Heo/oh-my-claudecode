import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../../skills/map/', import.meta.url);
const catalog = JSON.parse(readFileSync(new URL('playbooks/index.json', root))).recipes;
const skill = readFileSync(new URL('SKILL.md', root), 'utf8');
const selector = fileURLToPath(new URL('select.mjs', root));

function registeredSkillName(owner) {
  const source = readFileSync(new URL(`../${owner}/SKILL.md`, root), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1];
  assert.ok(frontmatter, `missing frontmatter for ${owner}`);
  const name = /^name:\s*([a-z0-9][a-z0-9-]*)\s*$/m.exec(frontmatter)?.[1];
  assert.ok(name, `missing registered skill name for ${owner}`);
  return name;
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
      assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
        { skill: `oh-my-claudecode:${registeredSkillName(recipe.owner)}`, args });
    });
  }
}

test('the multi-phase-plan recipe uses the registered skill name, not its directory', () => {
  assert.equal(registeredSkillName('plan'), 'omc-plan');
  const args = '--playbook multi-phase-plan plan the release';
  assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
    { skill: 'oh-my-claudecode:omc-plan', args });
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
  invoke('--playbook constructor', work, /Unknown/);
  invoke('--playbook=constructor', work, /Unknown/);
  invoke('--playbook feature', { ...work, owner: 'debug' }, /Incompatible/);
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
