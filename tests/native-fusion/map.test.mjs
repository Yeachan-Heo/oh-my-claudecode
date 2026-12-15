import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../../skills/map/', import.meta.url);
const catalog = JSON.parse(readFileSync(new URL('playbooks/index.json', root))).recipes;
const skill = readFileSync(new URL('SKILL.md', root), 'utf8');
const selector = fileURLToPath(new URL('select.mjs', root));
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
  test(`explicit map work hands ${id} only to ${recipe.owner}`, () => {
    const args = `--playbook ${id} do this task`;
    assert.deepEqual(invoke(args, { intent: 'work' }).dispatch,
      { skill: `oh-my-claudecode:${recipe.owner}`, args });
  });
}

test('map rejects malformed and incompatible requests before handoff', () => {
  const work = { intent: 'work' };
  invoke('--playbook feature --playbook feature', work, /Repeated/);
  invoke('--playbook', work, /Missing/);
  invoke('--playbook constructor', work, /Unknown/);
  invoke('--playbook feature', { ...work, owner: 'debug' }, /Incompatible/);
});

test('quoted, escaped and post-terminator examples stay task data', () => {
  for (const data of ['"--playbook feature"', "'--playbook feature'", '\\--playbook feature', '-- --playbook feature']) {
    assert.equal(invoke(data, { intent: 'work' }), null);
    const args = `--playbook bug-fix repair ${data}`;
    assert.deepEqual(invoke(args, { intent: 'work' }).dispatch, { skill: 'oh-my-claudecode:debug', args });
  }
});
