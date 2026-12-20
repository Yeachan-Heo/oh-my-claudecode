import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  loadPlaybookCatalog,
  parsePlaybookInvocation,
  PlaybookSelectionError,
  selectSkillPlaybook,
} from '../../src/features/builtin-skills/playbooks.ts';
import { maskInvocationScope, selectSkillInvocationMode } from '../../src/features/builtin-skills/runtime-guidance.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const skills = join(root, 'skills');
const pin = 'c6a1d764ee9eb0308ee099e17c04e566c76128b9';
// This acceptance table comes from the requested 22-recipe source catalog, not the loader.
const expectedOwners = {
  investigation: 'research',
  'bug-fix': 'debug',
  'perf-issue': 'debug',
  hillclimb: 'hillclimb',
  'runtime-forensics': 'debug',
  'trace-forensics': 'trace',
  feature: 'execute',
  refactoring: 'execute',
  prototype: 'architect',
  'visual-parity': 'visual-verdict',
  'authoring-a-skill': 'skill',
  eval: 'arena',
  babysit: 'babysit',
  shipping: 'stacked-delivery',
  'autonomous-run': 'ralph',
  'autopilot-full': 'autopilot',
  'autopilot-stack': 'stacked-delivery',
  'session-pickup': 'recall',
  'pause-safely': 'cancel',
  'multi-phase-plan': 'plan',
  'worktree-cleanup': 'project-session-manager',
  'opening-a-pr': 'pr',
} as const;

function failsWith(code: PlaybookSelectionError['code']) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof PlaybookSelectionError);
    assert.equal(error.code, code);
    return true;
  };
}

function fixture(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'omc-playbooks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixtureSkills = join(directory, 'skills');
  cpSync(join(skills, 'map', 'playbooks'), join(fixtureSkills, 'map', 'playbooks'), { recursive: true });
  for (const owner of new Set(Object.values(expectedOwners))) {
    mkdirSync(join(fixtureSkills, owner), { recursive: true });
    cpSync(join(skills, owner, 'SKILL.md'), join(fixtureSkills, owner, 'SKILL.md'));
  }
  const indexPath = join(fixtureSkills, 'map', 'playbooks', 'index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  return { directory, skills: fixtureSkills, index, save: () => writeFileSync(indexPath, JSON.stringify(index)) };
}

test('the real bundled catalog is exactly the pinned 22 recipes and native owners', () => {
  const catalog = loadPlaybookCatalog(skills);
  assert.deepEqual(Object.keys(catalog.recipes).sort(), Object.keys(expectedOwners).sort());
  assert.deepEqual(catalog.upstream, { name: 'pstack', version: '0.15.51', commit: pin, author: 'Lauren Tan', license: 'MIT' });
  assert.equal(catalog.schemaVersion, 1);
  assert.ok(Object.isFrozen(catalog));
  assert.ok(Object.isFrozen(catalog.upstream));
  assert.ok(Object.isFrozen(catalog.recipes));
  for (const [id, owner] of Object.entries(expectedOwners)) {
    const recipe = catalog.recipes[id];
    assert.deepEqual(recipe, {
      owner,
      resource: `skills/map/playbooks/${id}.md`,
      source: `skills/poteto-mode/playbooks/${id}.md`,
    });
    assert.ok(Object.isFrozen(recipe));
    assert.throws(() => { (recipe as { owner: string }).owner = 'map'; }, TypeError);
  }
});

test('default invocation is inert and does not even need a catalog', () => {
  const absent = join(tmpdir(), 'omc-no-such-playbook-directory');
  for (const args of ['', 'explain the delivery loop', '-- --playbook feature', '"--playbook feature"', '`--playbook feature`']) {
    assert.equal(parsePlaybookInvocation(args), undefined);
    assert.equal(selectSkillPlaybook('map', args, absent), undefined);
  }
});

test('bare flags select one ID, with optional equals or a fully quoted value', () => {
  const cases = [
    '--playbook feature',
    'build this --playbook feature now',
    '--playbook=feature',
    '--playbook "feature"',
    "--playbook 'feature'",
    '--playbook="feature"',
    '\t--playbook\tfeature\n',
    '"--playbook bug-fix" --playbook feature',
    '`--playbook bug-fix` --playbook feature',
    '``--playbook bug-fix ` quoted`` --playbook feature',
    '```text\n--playbook bug-fix\n``` --playbook feature',
    String.raw`\--playbook bug-fix --playbook feature`,
    String.raw`\\ --playbook feature`,
    String.raw`"--playbook bug-fix" --playbook feature`,
    String.raw`"escaped \" --playbook bug-fix" --playbook feature`,
    '--playbook feature -- --playbook bug-fix "unclosed',
  ];
  for (const args of cases) assert.equal(parsePlaybookInvocation(args), 'feature', args);
});

test('in-word apostrophes preserve subsequent playbook and quality switches', () => {
  for (const contraction of ["don't", "it's", "we're", "l'équipe"]) {
    assert.equal(maskInvocationScope(contraction), contraction);
    for (const selector of ['--playbook feature', '--playbook=feature', "--playbook 'feature'"]) {
      const args = `${contraction} a task ${selector}`;
      assert.equal(parsePlaybookInvocation(args), 'feature', args);
    }
    for (const [skill, mode] of [
      ['ai-slop-cleaner', 'comments'],
      ['ai-slop-cleaner', 'agent-docs'],
      ['technical-writing', 'unslop'],
    ] as const) {
      assert.equal(selectSkillInvocationMode(skill, `${contraction} a task --${mode}`), mode);
    }
    assert.throws(() => parsePlaybookInvocation(`${contraction} --playbook ../feature`), failsWith('invalid-arguments'));
    assert.throws(() => selectSkillPlaybook('map', `${contraction} --playbook not-shipped`, skills), failsWith('unknown-playbook'));
  }
});

test('contractions do not expose quoted selectors or bypass option termination', () => {
  for (const args of [
    "don't '--playbook feature --comments --unslop'",
    "don't \"--playbook feature --comments --unslop\"",
    "'don't --playbook feature --comments --unslop'",
    "don't `--playbook feature --comments --unslop`",
    "don't -- --playbook feature --comments --unslop",
    "don't 'unterminated --playbook feature --comments --unslop",
  ]) {
    assert.equal(parsePlaybookInvocation(args), undefined, args);
    assert.equal(selectSkillInvocationMode('ai-slop-cleaner', args), undefined, args);
    assert.equal(selectSkillInvocationMode('technical-writing', args), undefined, args);
  }
  assert.equal(parsePlaybookInvocation("'don't --playbook bug-fix' --playbook feature"), 'feature');
  assert.equal(selectSkillInvocationMode('ai-slop-cleaner', "'don't --agent-docs' --comments"), 'comments');
  assert.throws(() => selectSkillInvocationMode('ai-slop-cleaner', "don't --comments --agent-docs"), /Conflicting modes/);
});

test('single-quoted scope adjacent to an unquoted prefix keeps playbook selectors literal', () => {
  for (const selector of ['--playbook feature', '--playbook=feature']) {
    const args = `path' ${selector} file.ts'`;
    assert.equal(parsePlaybookInvocation(args), undefined, args);
    assert.equal(parsePlaybookInvocation(`${args} --playbook bug-fix`), 'bug-fix', args);
  }
});

test('a closing single quote followed by an unquoted suffix ends the scope', () => {
  const args = "'src/file.ts'backup --comments --playbook feature";
  assert.equal(selectSkillInvocationMode('ai-slop-cleaner', args), 'comments', args);
  assert.equal(parsePlaybookInvocation(args), 'feature', args);
  assert.throws(() => selectSkillInvocationMode('ai-slop-cleaner', "'src/file.ts'backup --comments --agent-docs"), /Conflicting modes/);
});

test('quoted, escaped, embedded, and post-terminator flags remain task text', () => {
  const cases = [
    "'--playbook feature'",
    '"--playbook" feature',
    '`--playbook` feature',
    '``--playbook feature``',
    '```\n--playbook feature\n```',
    String.raw`\--playbook feature`,
    String.raw`\\--playbook feature`,
    'prefix--playbook feature',
    '"prefix"--playbook feature',
    '-- --playbook feature',
    '"--" -- --playbook feature',
    '`--` -- --playbook feature',
    '-- "unterminated --playbook feature',
  ];
  for (const args of cases) assert.equal(parsePlaybookInvocation(args), undefined, args);
  assert.equal(parsePlaybookInvocation('"--" --playbook feature'), 'feature');
  assert.equal(parsePlaybookInvocation(String.raw`\-- --playbook feature`), 'feature');
});

test('backtick runs and backslash parity cannot expose literal selectors', () => {
  for (let width = 1; width <= 4; width += 1) {
    const ticks = '`'.repeat(width);
    const args = `${ticks}literal \\${ticks} --playbook bug-fix ${ticks} --playbook feature`;
    assert.equal(parsePlaybookInvocation(args), 'feature', args);
  }
  assert.equal(parsePlaybookInvocation(String.raw`"two \\" --playbook feature`), 'feature');
  assert.equal(parsePlaybookInvocation('--playbook feature "unterminated task'), 'feature');
  assert.equal(parsePlaybookInvocation('--playbook feature `unterminated task'), 'feature');
});

test('missing, malformed, and multiple IDs fail closed', () => {
  const malformed = [
    '--playbook', '--playbook ', '--playbook=', '--playbook --',
    '--playbook --other', '--playbook ""', '--playbook `feature`',
    '--playbook ../feature', '--playbook /feature', '--playbook C:/feature',
    '--playbook feature.md', '--playbook FEATURE', '--playbook feature,',
    '--playbook feature/other', '--playbook "feature bug-fix"',
    String.raw`--playbook fe\ature`, '--playbook fe"ature"',
    '--playbook "feature', '--playbook feature\u0000', '--playbook feature\u007f',
  ];
  for (const args of malformed) assert.throws(() => parsePlaybookInvocation(args), failsWith('invalid-arguments'), args);
  for (const args of [
    '--playbook feature --playbook bug-fix',
    '--playbook feature --playbook feature',
    '--playbook=feature --playbook=bug-fix',
    '--playbook feature --playbook',
  ]) assert.throws(() => parsePlaybookInvocation(args), failsWith('conflicting-playbooks'), args);
});

test('the selector rejects unknown IDs and wrong owners rather than falling back', () => {
  for (const id of ['not-shipped', 'constructor', 'to-string']) {
    assert.throws(() => selectSkillPlaybook('map', `--playbook ${id}`, skills), failsWith('unknown-playbook'));
  }
  for (const name of ['review', 'team', 'unknown', '../map', 'oh-my-claudecode:map']) {
    assert.throws(() => selectSkillPlaybook(name, '--playbook feature', skills), failsWith('owner-mismatch'));
  }
});

test('map and each native owner return the exact selected resource, not an execution claim', () => {
  for (const [id, owner] of Object.entries(expectedOwners)) {
    const body = readFileSync(join(root, 'skills', 'map', 'playbooks', `${id}.md`), 'utf8');
    for (const route of ['map', owner]) {
      const selected = selectSkillPlaybook(route, `--playbook ${id} -- leave task untouched`, skills);
      assert.deepEqual(selected, {
        id, owner, resource: `skills/map/playbooks/${id}.md`,
        source: `skills/poteto-mode/playbooks/${id}.md`, instructions: body,
      });
      assert.ok(Object.isFrozen(selected));
    }
  }
  assert.equal(selectSkillPlaybook('omc-plan', '--playbook multi-phase-plan', skills)?.owner, 'plan');
  assert.deepEqual(selectSkillPlaybook('map', '--playbook feature'), selectSkillPlaybook('map', '--playbook feature', skills));
  assert.deepEqual(loadPlaybookCatalog(), loadPlaybookCatalog(skills));
});

test('selected Feature instructions retain the pre-shipping contested-design handoff', () => {
  const instructions = selectSkillPlaybook('map', '--playbook feature', skills)!.instructions;
  const handoff = 'If the design remains contested, route it to [interrogate](../../interrogate/SKILL.md) before shipping.';
  const reviewStep = instructions.split('\n').find((line) => line.includes(handoff));
  assert.ok(reviewStep, 'The selected recipe must route a still-contested design to native interrogate before shipping.');
  assert.ok(reviewStep.includes("Use that native review lane only within the operator's authorization and available reviewer capabilities."));
  assert.ok(reviewStep.includes('If unavailable or not authorized, disclose the unresolved design and the missing review instead of claiming the dispute is settled.'));
  assert.ok(reviewStep.includes('This handoff does not grant arena opt-in, paid-provider use, new permissions, publication, or merge approval.'));
  assert.ok(instructions.indexOf(handoff) < instructions.indexOf('If publication is separately authorized, arrange small ordered changes'));
});

test('selected Hillclimb instructions require an agreed attempt floor even when omitted', () => {
  const instructions = selectSkillPlaybook('map', '--playbook hillclimb', skills)!.instructions;
  const stoppingRule = 'Fix one metric, its preferred direction, a target, and a checkable stopping predicate that requires both the target and a minimum number of attempts.';
  const predicateStep = instructions.split('\n').find((line) => line.includes(stoppingRule));
  assert.ok(predicateStep, 'The selected recipe must require a target and an attempt floor, not just an operator-supplied minimum.');
  assert.ok(predicateStep.includes("Use the operator's supplied target and attempt floor."));
  assert.ok(predicateStep.includes('If either is absent, propose the missing value within the authorized time, cost, and attempt limits and agree it with the operator before running the experiment.'));
  assert.ok(predicateStep.includes('Do not start with a target-only predicate or silently choose a floor that spends an unapproved budget.'));
  assert.ok(predicateStep.includes('Never relax the target or attempt floor to claim success.'));
});

test('the actual resource set is closed, with resolving native links and retained provenance', () => {
  const directory = join(skills, 'map', 'playbooks');
  assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith('.md')).sort(), Object.keys(expectedOwners).map((id) => `${id}.md`).sort());
  for (const [id, owner] of Object.entries(expectedOwners)) {
    const selected = selectSkillPlaybook('map', `--playbook ${id}`, skills)!;
    assert.ok(selected.instructions.includes(`[${owner}](../../${owner}/SKILL.md)`), id);
    assert.ok(selected.instructions.includes(`skills/poteto-mode/playbooks/${id}.md`), id);
    assert.ok(selected.instructions.includes(pin), id);
    for (const link of selected.instructions.matchAll(/\]\(([^)]+)\)/g)) {
      const target = link[1].split('#')[0];
      assert.ok(target && !target.includes('://'), `${id}: local resource required: ${link[1]}`);
      assert.doesNotThrow(() => readFileSync(resolve(directory, target)), `${id}: ${target}`);
    }
    assert.doesNotMatch(selected.instructions, /~\/\.cursor|~\/\.claude\/plugins|upstream-pstack\/|scripts\/watch-pr\/watch-pr|cursor-team-kit/);
  }
});

test('broken or missing resources propagate failures and never return partial instructions', (t) => {
  const f = fixture(t);
  rmSync(join(f.skills, 'map', 'playbooks', 'feature.md'));
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('resource-unavailable'));
  writeFileSync(join(f.skills, 'map', 'playbooks', 'feature.md'), '   \n');
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('resource-unavailable'));
});

test('a missing native owner is not silently replaced by another workflow', (t) => {
  const f = fixture(t);
  rmSync(join(f.skills, 'execute', 'SKILL.md'));
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('resource-unavailable'));
});

test('untrusted catalog IDs, owners, paths, and provenance fail at the boundary', async (t) => {
  const mutations = [
    (index: any) => { index.recipes.feature.resource = 'skills/map/playbooks/../SKILL.md'; },
    (index: any) => { index.recipes.feature.resource = 'C:/outside.md'; },
    (index: any) => { index.recipes.feature.resource = 'skills/map/playbooks/bug-fix.md'; },
    (index: any) => { index.recipes.feature.resource = 'skills\\map\\playbooks\\feature.md'; },
    (index: any) => { index.recipes.feature.source = '../../outside.md'; },
    (index: any) => { index.recipes.feature.owner = '../execute'; },
    (index: any) => { index.recipes.feature.owner = 'map'; },
    (index: any) => { index.recipes['../feature'] = index.recipes.feature; delete index.recipes.feature; },
    (index: any) => { index.recipes.feature = null; },
    (index: any) => { index.recipes = []; },
    (index: any) => { index.schemaVersion = 2; },
    (index: any) => { index.upstream.commit = 'not-a-pin'; },
  ];
  for (const [number, mutate] of mutations.entries()) {
    await t.test(`invalid catalog ${number + 1}`, (subtest) => {
      const f = fixture(subtest);
      mutate(f.index);
      f.save();
      assert.throws(() => loadPlaybookCatalog(f.skills), failsWith('invalid-catalog'));
    });
  }
});

test('invalid JSON and an absent index cannot be mistaken for a default recipe', (t) => {
  const f = fixture(t);
  const index = join(f.skills, 'map', 'playbooks', 'index.json');
  writeFileSync(index, '{broken');
  assert.throws(() => loadPlaybookCatalog(f.skills), failsWith('invalid-catalog'));
  rmSync(index);
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('resource-unavailable'));
});

test('a catalog directory junction outside the supplied skills root is rejected', (t) => {
  const f = fixture(t);
  const directory = join(f.skills, 'map', 'playbooks');
  const outside = join(f.directory, 'outside');
  cpSync(directory, outside, { recursive: true });
  rmSync(directory, { recursive: true });
  symlinkSync(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('invalid-catalog'));
});

test('an owner junction outside the supplied skills root is rejected', (t) => {
  const f = fixture(t);
  const owner = join(f.skills, 'execute');
  const outside = join(f.directory, 'external-owner');
  cpSync(owner, outside, { recursive: true });
  rmSync(owner, { recursive: true });
  symlinkSync(outside, owner, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => selectSkillPlaybook('map', '--playbook feature', f.skills), failsWith('invalid-catalog'));
});
