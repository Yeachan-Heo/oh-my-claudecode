import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import {
  composeStandingPrinciples,
  loadPrincipleLibrary,
  loadStandingPrinciples,
  parsePrincipleLibrary,
  readCanonicalPrinciples,
  unwrapStandingPrinciples,
} from '../../src/agents/standing-principles.ts';
import {
  parseGuidanceBlock,
  PLAYBOOKS_END_MARKER,
  PLAYBOOKS_START_MARKER,
  PRINCIPLES_END_MARKER,
  PRINCIPLES_START_MARKER,
  projectStandingPrinciples,
  readGuidanceBlock,
  renderPlaybookCatalogSection,
  renderPlaybookSelector,
  writeGuidanceBlock,
} from '../../src/agents/native-guidance.ts';
import { loadPlaybookCatalog, parsePlaybookInvocation } from '../../src/features/builtin-skills/playbooks.ts';
import { maskInvocationScope, selectSkillInvocationMode } from '../../src/features/builtin-skills/runtime-guidance.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const agentsDir = join(root, 'agents');
const skillsDir = join(root, 'skills');
const generator = join(root, 'scripts', 'build-native-guidance.ts');
const laneFiles = ['analyst', 'architect', 'code-reviewer', 'code-simplifier', 'critic', 'debugger', 'designer',
  'document-specialist', 'executor', 'explore', 'git-master', 'planner', 'qa-tester', 'scientist',
  'security-reviewer', 'test-engineer', 'tracer', 'verifier', 'writer'];
const catalog = loadPlaybookCatalog(skillsDir);
const owners = ['map', ...new Set(Object.values(catalog.recipes).map((recipe) => recipe.owner))].sort();
let sandbox: string;

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-native-guidance-'));
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function runGenerator(tree: string, args: string[] = []) {
  return spawnSync(process.execPath, ['--import', 'tsx', generator, tree, ...args], {
    cwd: tree, encoding: 'utf8', timeout: 120_000,
  });
}

/** A writable copy of the sources the generator reads and writes. */
function copyTree(): string {
  const target = join(sandbox, `tree-${Math.random().toString(16).slice(2)}`);
  cpSync(agentsDir, join(target, 'agents'), { recursive: true });
  for (const owner of owners) {
    mkdirSync(join(target, 'skills', owner), { recursive: true });
    cpSync(join(skillsDir, owner, 'SKILL.md'), join(target, 'skills', owner, 'SKILL.md'));
  }
  mkdirSync(join(target, 'skills', 'principles'), { recursive: true });
  cpSync(join(skillsDir, 'principles', 'SKILL.md'), join(target, 'skills', 'principles', 'SKILL.md'));
  cpSync(join(skillsDir, 'map', 'playbooks'), join(target, 'skills', 'map', 'playbooks'), { recursive: true });
  cpSync(join(root, 'scripts'), join(target, 'scripts'), { recursive: true });
  cpSync(join(root, 'src'), join(target, 'src'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(target, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return target;
}

test('the committed tree is exactly the generator projection and regeneration is idempotent', () => {
  const fresh = runGenerator(root, ['--check']);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /38 projections fresh/);
  const before = laneFiles.map((lane) => readFileSync(join(agentsDir, `${lane}.md`), 'utf8'));
  const rebuilt = runGenerator(root);
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.deepEqual(laneFiles.map((lane) => readFileSync(join(agentsDir, `${lane}.md`), 'utf8')), before);
});

test('every lane agent carries its composed block exactly once, after the authored body', () => {
  const library = loadPrincipleLibrary(root);
  assert.equal(library.sections.size, 24);
  for (const lane of laneFiles) {
    const source = readFileSync(join(agentsDir, `${lane}.md`), 'utf8');
    const expected = composeStandingPrinciples(library, lane);
    const block = parseGuidanceBlock(source, PRINCIPLES_START_MARKER, PRINCIPLES_END_MARKER);
    assert.ok(block, lane);
    assert.equal(block.content.trimEnd(), expected, lane);
    assert.equal(source.split(PRINCIPLES_START_MARKER).length - 1, 1, lane);
    assert.ok(block.before.includes('</Agent_Prompt>'), `${lane}: authored body precedes the block`);
    const titles = [...block.content.trimEnd().matchAll(/^### (.+)$/gm)].map((match) => match[1]);
    assert.equal(new Set(titles).size, titles.length, lane);
    assert.equal(loadStandingPrinciples(lane, root), expected, lane);
  }
});

test('every catalog owner carries its relative catalog exactly once and resolves from the skill directory', () => {
  const seen = new Set<string>();
  for (const owner of owners) {
    const source = readFileSync(join(skillsDir, owner, 'SKILL.md'), 'utf8');
    const block = parseGuidanceBlock(source, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER);
    assert.ok(block, owner);
    assert.equal(block.content.trimEnd(), renderPlaybookCatalogSection(owner, catalog), owner);
    assert.equal(source.split(PLAYBOOKS_START_MARKER).length - 1, 1, owner);
    assert.ok(!block.content.includes(root.replace(/\\/g, '/')), `${owner}: no absolute path`);
    const prefix = owner === 'map' ? 'playbooks' : '../map/playbooks';
    for (const id of Object.entries(catalog.recipes)
      .filter(([, recipe]) => owner === 'map' || recipe.owner === owner).map(([id]) => id)) {
      const pointer = `${prefix}/${id}.md`;
      assert.ok(block.content.includes(pointer), `${owner}: ${id}`);
      const resolved = join(skillsDir, owner, pointer);
      assert.ok(existsSync(resolved), `${owner}: ${resolved}`);
      // The relative pointer stays inside the bundled skills tree.
      const rel = relative(skillsDir, resolved);
      assert.ok(!rel.startsWith('..'), `${owner}: ${rel}`);
      seen.add(id);
    }
  }
  assert.equal(seen.size, 22);
});

test('word-internal apostrophes preserve mode selectors while quoted modes stay literal', () => {
  for (const prose of ["update the user's guide", "don't change behavior"]) {
    assert.equal(maskInvocationScope(prose), prose);
    for (const [skill, mode] of [
      ['ai-slop-cleaner', 'comments'],
      ['ai-slop-cleaner', 'agent-docs'],
      ['technical-writing', 'unslop'],
    ]) {
      const args = `${prose} --${mode}`;
      assert.equal(selectSkillInvocationMode(skill, args), mode, args);
      assert.equal(selectSkillInvocationMode(skill, `${prose} 'literal scope' --${mode}`), mode);
      assert.equal(selectSkillInvocationMode(skill, `"${args}"`), undefined);
      assert.equal(selectSkillInvocationMode(skill, `${prose} '--${mode}'`), undefined);
      assert.equal(selectSkillInvocationMode(skill, `${prose} -- --${mode}`), undefined);
    }
    assert.throws(() => selectSkillInvocationMode('ai-slop-cleaner', `${prose} --comments --agent-docs`), /Conflicting modes/);
  }
});

test('single-quoted scope adjacent to an unquoted prefix stays literal', () => {
  const args = "path' --comments file.ts'";
  assert.equal(maskInvocationScope(args), `path${'x'.repeat(args.length - 4)}`);
  for (const [skill, mode] of [
    ['ai-slop-cleaner', 'comments'],
    ['ai-slop-cleaner', 'agent-docs'],
    ['technical-writing', 'unslop'],
  ] as const) {
    const scoped = `path' --${mode} file.ts'`;
    assert.equal(selectSkillInvocationMode(skill, scoped), undefined, scoped);
    assert.equal(selectSkillInvocationMode(skill, `${scoped} --${mode}`), mode, scoped);
  }
});

test('the compacted shim delivers the full selector contract with a relative catalog and resource pointer', () => {
  for (const owner of owners) {
    const selector = renderPlaybookSelector(owner, catalog);
    assert.ok(selector.length > 0, owner);
    const prefix = owner === 'map' ? 'playbooks' : '../map/playbooks';
    // Both selector forms, and the exact relative catalog and resource pointers.
    assert.ok(selector.includes('--playbook ID'), owner);
    assert.ok(selector.includes('--playbook=ID'), owner);
    assert.ok(selector.includes(`${prefix}/index.json`), owner);
    assert.ok(selector.includes(`${prefix}/<ID>.md`), owner);
    assert.ok(!selector.includes(root.replace(/\\/g, '/')), `${owner}: no absolute path`);
    assert.ok(existsSync(join(skillsDir, owner, `${prefix}/index.json`)), `${owner}: catalog resolves`);
    // Literal forms, bare --, errors without fallback, ordinary behavior,
    // read-before-proceed, non-execution, and scope.
    assert.match(selector, /Quoted, escaped, or backticked flags and text after bare -- stay literal/, owner);
  // The producer and the parser agree on what stays literal.
  assert.equal(parsePlaybookInvocation('"a --playbook feature"'), undefined, owner);
  assert.equal(parsePlaybookInvocation('`--playbook feature`'), undefined, owner);
  assert.equal(parsePlaybookInvocation('task -- --playbook feature'), undefined, owner);
  assert.equal(parsePlaybookInvocation('--playbook feature'), 'feature', owner);
  assert.equal(parsePlaybookInvocation('--playbook=feature'), 'feature', owner);
    assert.match(selector, /Missing, unknown, conflicting, or wrong-owner: error, never ordinary fallback/, owner);
    assert.match(selector, /No selector: ordinary behavior/, owner);
    assert.match(selector, /before proceeding/, owner);
    assert.match(selector, /No execution, state, permission, or approval/, owner);
    assert.match(selector, /keep scope and --review/, owner);
  }
  assert.equal(renderPlaybookSelector('technical-writing', catalog), '');
});

test('malformed, duplicated, half, and reordered markers fail without a partial write', () => {
  const document = `Authored\n${PLAYBOOKS_START_MARKER}\nblock\n${PLAYBOOKS_END_MARKER}\nTail\n`;
  assert.deepEqual(parseGuidanceBlock(document, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER),
    { content: 'block\n', before: 'Authored\n', after: 'Tail\n' });
  const malformed = [
    `Half\n${PLAYBOOKS_START_MARKER}\nblock\n`,
    `Half\nblock\n${PLAYBOOKS_END_MARKER}\n`,
    `${PLAYBOOKS_START_MARKER}\nblock\n${PLAYBOOKS_END_MARKER}\n${PLAYBOOKS_START_MARKER}\nblock\n${PLAYBOOKS_END_MARKER}\n`,
    `${PLAYBOOKS_START_MARKER}\nblock\n${PLAYBOOKS_END_MARKER}\n${PLAYBOOKS_END_MARKER}\n`,
    `${PLAYBOOKS_END_MARKER}\nblock\n${PLAYBOOKS_START_MARKER}\n`,
  ];
  for (const source of malformed) {
    assert.throws(() => parseGuidanceBlock(source, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER), /Malformed native guidance markers/);
  }
  assert.equal(parseGuidanceBlock('plain authored text\n', PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER), undefined);
  const tree = copyTree();
  const lanePath = join(tree, 'agents', 'executor.md');
  const broken = readFileSync(lanePath, 'utf8').replace(PRINCIPLES_END_MARKER, '');
  writeFileSync(lanePath, broken);
  const result = runGenerator(tree);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Malformed native guidance markers/);
  assert.equal(readFileSync(lanePath, 'utf8'), broken, 'no partial write on an invalid input');

  // A later target with a malformed other-family marker must not let an
  // earlier stale target be rewritten first.
  const ordered = copyTree();
  const analystPath = join(ordered, 'agents', 'analyst.md');
  const analystSource = readFileSync(analystPath, 'utf8');
  const staleAnalyst = analystSource.replace(
    new RegExp(`\\n?${PRINCIPLES_START_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${PRINCIPLES_END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`), '');
  assert.notEqual(staleAnalyst, analystSource);
  writeFileSync(analystPath, staleAnalyst);
  const architectPath = join(ordered, 'agents', 'architect.md');
  const brokenOther = `${readFileSync(architectPath, 'utf8')}\n${PLAYBOOKS_START_MARKER}\nhalf pair\n`;
  writeFileSync(architectPath, brokenOther);
  const orderedResult = runGenerator(ordered);
  assert.equal(orderedResult.status, 1);
  assert.match(orderedResult.stderr, /Malformed native guidance markers/);
  assert.equal(readFileSync(analystPath, 'utf8'), staleAnalyst, 'no earlier target is written before a later invalid input fails');
  assert.equal(readFileSync(architectPath, 'utf8'), brokenOther);
});

test('check mode reports generated drift but keeps authored edits outside the block', () => {
  const drift: Array<[string, (tree: string) => void, RegExp]> = [
    ['principle leaf', (tree) => writeFileSync(join(tree, 'skills', 'principles', 'SKILL.md'),
      readFileSync(join(tree, 'skills', 'principles', 'SKILL.md'), 'utf8').replace('Bias to deletion and the smallest change that solves the', 'DRIFTED LEAF TEXT. Bias to deletion and the smallest change that solves the')), /agents\/executor\.md/],
    ['distribution map', (tree) => writeFileSync(join(tree, 'skills', 'principles', 'SKILL.md'),
      readFileSync(join(tree, 'skills', 'principles', 'SKILL.md'), 'utf8').replace('| `critic` | Attack the premise |', '| `critic` | Foundational Thinking |')), /agents\/critic\.md/],
    ['catalog owner', (tree) => writeFileSync(join(tree, 'skills', 'map', 'playbooks', 'index.json'),
      readFileSync(join(tree, 'skills', 'map', 'playbooks', 'index.json'), 'utf8').replace('"feature": { "owner": "execute"', '"feature": { "owner": "debug"')), /skills\/map\/SKILL\.md/],
  ];
  for (const [label, mutate, expected] of drift) {
    const tree = copyTree();
    mutate(tree);
    const result = runGenerator(tree, ['--check']);
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, expected, label);
    // Write mode reconciles the projection without touching the canonical source.
    const write = runGenerator(tree);
    assert.equal(write.status, 0, `${label}: ${write.stderr}`);
    assert.equal(runGenerator(tree, ['--check']).status, 0, label);
  }

  // Authored text outside the markers is not generated drift: check stays
  // green and write mode keeps the edit and does not rewrite the block.
  const authored: Array<[string, string, (source: string) => string]> = [
    ['agent body', join('agents', 'executor.md'), (source) => source.replace('<Constraints>', '<Constraints>\n    - A new authored constraint.\n')],
    ['skill body', join('skills', 'execute', 'SKILL.md'), (source) => source.replace('## Rules', '## More Rules\n\nAn authored addition.\n\n## Rules')],
  ];
  for (const [label, file, edit] of authored) {
    const tree = copyTree();
    const path = join(tree, file);
    const edited = edit(readFileSync(path, 'utf8'));
    writeFileSync(path, edited);
    const result = runGenerator(tree, ['--check']);
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const write = runGenerator(tree);
    assert.equal(write.status, 0, `${label}: ${write.stderr}`);
    assert.equal(readFileSync(path, 'utf8'), edited, `${label}: authored edit preserved`);
  }
});

test('an oversized or escaping canonical resource fails before any projection is written', () => {
  const oversized = copyTree();
  writeFileSync(join(oversized, 'skills', 'principles', 'SKILL.md'),
    readFileSync(join(oversized, 'skills', 'principles', 'SKILL.md'), 'utf8') + 'x'.repeat(64 * 1024));
  const lane = join(oversized, 'agents', 'executor.md');
  const before = readFileSync(lane, 'utf8');
  const result = runGenerator(oversized);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /resource unavailable/);
  assert.equal(readFileSync(lane, 'utf8'), before);

  const escaping = copyTree();
  const outside = join(sandbox, 'outside-principles.md');
  writeFileSync(outside, readFileSync(join(escaping, 'skills', 'principles', 'SKILL.md'), 'utf8'));
  rmSync(join(escaping, 'skills', 'principles', 'SKILL.md'));
  symlinkSync(outside, join(escaping, 'skills', 'principles', 'SKILL.md'), 'file');
  const escaped = runGenerator(escaping);
  assert.equal(escaped.status, 1);
  assert.match(escaped.stderr, /resource unavailable/);
});

test('the marker-aware composition keeps the block once for raw, projected, archived, and injected prompts', () => {
  const principles = loadStandingPrinciples('executor', root);
  const authored = 'Authored task text.\n\nSecond paragraph.';
  assert.deepEqual(unwrapStandingPrinciples(authored, principles), { principles, rest: authored });
  const projected = `${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}\n\n${authored}`;
  assert.deepEqual(unwrapStandingPrinciples(projected, principles), { principles, rest: authored });
  const archived = `Frontmatter stripped.\n\n${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}\n\n${authored}`;
  assert.deepEqual(unwrapStandingPrinciples(archived, principles), { principles, rest: `Frontmatter stripped.\n\n${authored}` });
  const trailing = `${authored}\n\n${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}`;
  assert.deepEqual(unwrapStandingPrinciples(trailing, principles), { principles, rest: authored });
  assert.deepEqual(unwrapStandingPrinciples(`${principles}\n\n${authored}`, principles), { principles, rest: authored });
  // A stale generated block is replaced, and malformed or duplicated markers still throw.
  const stale = `${PRINCIPLES_START_MARKER}\nOld text.\n${PRINCIPLES_END_MARKER}\n\n${authored}`;
  assert.deepEqual(unwrapStandingPrinciples(stale, principles), { principles, rest: authored });
  for (const source of [
    `${PRINCIPLES_START_MARKER}\n${principles}\n`,
    `${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}\n${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}\n`,
  ]) {
    assert.throws(() => unwrapStandingPrinciples(source, principles), /malformed or duplicated/);
  }
});

test('the canonical parser rejects each malformed library shape and accepts CRLF', () => {
  const canonical = readCanonicalPrinciples(root);
  const crlf = parsePrincipleLibrary(canonical.replace(/\n/g, '\r\n'));
  assert.equal(crlf.sections.size, 24);
  assert.deepEqual([...crlf.lanes.keys()], [...parsePrincipleLibrary(canonical).lanes.keys()]);
  const mutations: Array<[string, RegExp]> = [
    [canonical.replace('# Engineering Principles', '# Other resource'), /catalog is invalid/],
    [canonical.replace('### Build the lever', '## Build the lever'), /catalog is invalid/],
    [canonical.replace('### Build the lever', '### Laziness Protocol'), /catalog is invalid/],
    [canonical.replace('| `critic` | Attack the premise |', '| `critic` | Invented principle |'), /catalog is invalid/],
    [canonical.replace('| `critic` | Attack the premise |', '| `critic` | M |'), /catalog is invalid/],
    [canonical.replace(/^\| every lane \|.*\n/m, ''), /catalog is invalid/],
    [canonical.split('## Distribution map')[0], /catalog is invalid/],
  ];
  for (const [source, expected] of mutations) assert.throws(() => parsePrincipleLibrary(source), expected);
});

test('writeGuidanceBlock preserves authored text and readGuidanceBlock detects stale content', () => {
  const original = 'Head\n\n<!-- omc-native-guidance:playbooks:start -->\nold\n<!-- omc-native-guidance:playbooks:end -->\n\nTail\n';
  const written = writeGuidanceBlock(original, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, 'new');
  assert.equal(written, 'Head\n\n<!-- omc-native-guidance:playbooks:start -->\nnew\n<!-- omc-native-guidance:playbooks:end -->\n\nTail\n');
  assert.equal(writeGuidanceBlock(written, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, 'new'), written);
  assert.throws(() => readGuidanceBlock(written, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, 'other'), /Stale native guidance block/);
  assert.equal(readGuidanceBlock(written, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, 'new'), 'new\n');
  const appended = writeGuidanceBlock('Only authored\n', PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, 'block');
  assert.equal(appended, 'Only authored\n\n<!-- omc-native-guidance:playbooks:start -->\nblock\n<!-- omc-native-guidance:playbooks:end -->\n');
});

test('agent frontmatter and task text stay authored outside the generated block', () => {
  for (const lane of laneFiles) {
    const source = readFileSync(join(agentsDir, `${lane}.md`), 'utf8');
    assert.match(source, new RegExp(`^---\\nname: ${lane}\\n`), lane);
    const block = parseGuidanceBlock(source, PRINCIPLES_START_MARKER, PRINCIPLES_END_MARKER)!;
    assert.match(block.before, /<\/Agent_Prompt>\n\n$/, `${lane}: authored body precedes the projection`);
    assert.equal(block.after, '', lane);
    assert.ok(!block.before.includes('## Standing engineering principles'), lane);
  }
});
