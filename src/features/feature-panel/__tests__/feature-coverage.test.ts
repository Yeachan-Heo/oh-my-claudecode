import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Effect, FeatureEntry, GroupFile, SettingEntry, Switch } from '../types.js';
import { ENTRY_FILES, type EntryFile } from './feature-names.js';
import {
  NAME_KINDS,
  coverageProblems,
  entryProblems,
  envComparisonsIn,
  readInputs,
  scanNames,
  type Inputs,
  type ScanResult,
  type SourceFile,
} from './coverage-scan.js';
import { FEATURE_REGISTRY, variableOf } from '../registry.js';
// registry.ts must load before builtin.ts: the other order fails at start.
import { platformSwitchName } from '../../../notifications/platforms/registry.js';
import { BUILTIN_PLATFORM_ADAPTERS } from '../../../notifications/platforms/builtin.js';

const FEATURE_DIR = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

// FEATURE_FILE=<name> checks one entries file; without it every file is checked. A missing file fails the run.
const requested = process.env.FEATURE_FILE;
if (requested !== undefined && !(ENTRY_FILES as readonly string[]).includes(requested)) {
  throw new Error(`FEATURE_FILE=${requested} is not an entries file; use one of ${ENTRY_FILES.join(', ')}`);
}
const scope: readonly EntryFile[] = requested === undefined ? ENTRY_FILES : [requested as EntryFile];
const missing = scope.filter((file) => !existsSync(join(FEATURE_DIR, 'entries', `${file}.ts`)));
// A `needs` target can sit in a file that is not loaded, so targets are checked only when every file is loaded.
const complete = requested === undefined;

let scan: ScanResult = { names: [], unsourced: [] };
let production: readonly SourceFile[] = [];
const loaded = new Map<EntryFile, GroupFile>();

beforeAll(async () => {
  const inputs = await readInputs(REPO_ROOT);
  production = inputs.production;
  scan = scanNames(inputs);
  for (const file of scope) {
    if (missing.includes(file)) continue;
    const module = (await import(pathToFileURL(join(FEATURE_DIR, 'entries', `${file}.ts`)).href)) as { default: GroupFile };
    loaded.set(file, module.default);
  }
}, 120_000);

describe('feature coverage', () => {
  it('finds every name of the closed list in a source', () => {
    expect(scan.unsourced).toEqual([]);
  });

  it('has a name of every kind, so no kind passes empty', () => {
    expect([...new Set(scan.names.map((name) => name.kind))].sort()).toEqual([...NAME_KINDS].sort());
  });

  it('has every entries file of the scope', () => {
    expect(missing).toEqual([]);
  });

  it('places every name of the checked files in its file, exactly once', () => {
    expect(coverageProblems(scan.names, loaded)).toEqual([]);
  });

  it('gives the switch of every command-line feature a reader in src outside the feature panel', () => {
    // A command-line feature's switch is read by omc itself. A variable that only a script under scripts/ reads is not seen by
    // omc, and the panel would show it on or off for the wrong place; such a feature is a session feature.
    const readers = production.filter((file) => file.path.startsWith('src/'));
    const unread = FEATURE_REGISTRY.flatMap((entry) => {
      const name = entry.surface === 'cli' ? variableOf(entry.switch) : undefined;
      if (name === undefined || !/^OMC_[A-Z0-9_]+$/.test(name)) return [];
      const word = new RegExp(`\\b${name}\\b`);
      return readers.some((file) => word.test(file.text)) ? [] : [`${entry.id}: ${name}`];
    });
    expect(unread).toEqual([]);
  });

  it('keeps the entries well formed: ids, effects, lengths, docs and needs', () => {
    expect(entryProblems(loaded, { complete, docExists: (doc) => existsSync(join(REPO_ROOT, doc)) })).toEqual([]);
  });

  it('lists the on value and every effect mode among the modes of each switch', () => {
    const problems: string[] = [];
    for (const [file, group] of loaded) {
      const owners: { label: string; switch: Switch; effects: Effect[] }[] = [
        ...group.features.map((feature) => ({ label: `${file}: feature ${feature.id}`, switch: feature.switch, effects: feature.effects })),
        ...group.settings.flatMap((setting) =>
          setting.kind === 'option' ? [{ label: `${file}: option ${setting.name}`, switch: setting.switch, effects: setting.effects }] : [],
        ),
      ];
      for (const owner of owners) {
        const sw = owner.switch;
        const modes = sw.kind === 'env' ? sw.modes : undefined;
        if (modes === undefined) {
          for (const effect of owner.effects) {
            if (effect.mode !== undefined) problems.push(`${owner.label}: effect mode ${effect.mode} with no modes list`);
          }
          continue;
        }
        const listed = modes.map((mode) => mode.value);
        if (sw.kind === 'env' && !listed.includes(sw.on)) problems.push(`${owner.label}: on value ${sw.on} is not in modes`);
        for (const effect of owner.effects) {
          if (effect.mode !== undefined && !listed.includes(effect.mode)) problems.push(`${owner.label}: effect mode ${effect.mode} is not in modes`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('the built-in platform adapters', () => {
  it('has a feature for each, whose env switch is its platform switch', () => {
    const switches = new Set(FEATURE_REGISTRY.flatMap((feature) => (feature.switch.kind === 'env' ? [feature.switch.env] : [])));
    const unlisted = BUILTIN_PLATFORM_ADAPTERS.map((adapter) => adapter.id).filter((id) => !switches.has(platformSwitchName(id)));
    expect(unlisted).toEqual([]);
  });
});

describe('the checks on sample data', () => {
  const emptyFile: SourceFile = { path: 'sample.txt', text: '' };
  const sample = (text: string): SourceFile => ({ path: 'src/sample.ts', text });
  const inputsWith = (patch: Partial<Inputs>): Inputs => ({
    production: [],
    docs: [],
    inventory: { path: 'tests/fixtures/omc-env-inventory.json', text: '{"variables":[]}' },
    schema: { path: 'docs/schemas/omc.schema.json', text: '{"properties":{}}' },
    toolGroups: { source: emptyFile, names: [] },
    policies: { source: emptyFile, names: [] },
    closedList: emptyFile,
    ...patch,
  });
  const emptyGroup = (features: FeatureEntry[] = []): GroupFile => ({ features, settings: [], internal: [] });
  const inMemory = (features: FeatureEntry[]): Map<EntryFile, GroupFile> =>
    new Map<EntryFile, GroupFile>([['memory', emptyGroup(features)]]);
  const feature = (id: string, extra: Partial<FeatureEntry> = {}): FeatureEntry => ({
    id,
    group: 'code',
    title: id,
    summary: id,
    switch: { kind: 'env', env: `OMC_${id.toUpperCase().replace(/-/g, '_')}`, on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
    ...extra,
  });
  /** The problems of one name that the scan finds in the sample, when its file has no entries. */
  function unplacedProblems(patch: Partial<Inputs>, name: string): string[] {
    const record = scanNames(inputsWith(patch)).names.find((entry) => entry.name === name);
    if (record === undefined) throw new Error(`the scan does not find ${name}`);
    return coverageProblems([record], new Map<EntryFile, GroupFile>([[record.file, emptyGroup()]]));
  }

  it('finds a variable read and compared with === "1"', () => {
    expect([...envComparisonsIn(sample("if (process.env.OMC_NEW_THING === '1') run();"))].map(([name]) => name)).toEqual([
      'OMC_NEW_THING',
    ]);
  });

  it('finds a variable read and compared with !== "0"', () => {
    expect([...envComparisonsIn(sample("if (process.env.OMC_NEW_OFF !== '0') run();"))].map(([name]) => name)).toEqual([
      'OMC_NEW_OFF',
    ]);
  });

  it('finds a comparison through a constant holding the name, and through a variable bound to the read', () => {
    const text = "const ENV_X = 'OMC_CONST_SW';\nif (process.env[ENV_X] === '1') run();\nconst raw = process.env.OMC_BOUND_SW ?? '';\nif (raw.trim() === 'strict') run();";
    expect([...envComparisonsIn(sample(text)).keys()].sort()).toEqual(['OMC_BOUND_SW', 'OMC_CONST_SW']);
  });

  it('does not take a read without a comparison, or a name built at run time, for a switch', () => {
    const text = 'const v = process.env.OMC_PLAIN_VALUE;\nif (process.env[`OMC_OP_${key}`] === "1") run();';
    expect([...envComparisonsIn(sample(text)).keys()]).toEqual([]);
  });

  it('reports a new variable read with === "1" as not placed', () => {
    const problems = unplacedProblems({ production: [sample("if (process.env.OMC_NEW_THING === '1') run();")] }, 'OMC_NEW_THING');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('OMC_NEW_THING');
  });

  it('reports a new variable read with !== "0" as not placed', () => {
    const problems = unplacedProblems({ production: [sample("if (process.env.OMC_NEW_OFF !== '0') run();")] }, 'OMC_NEW_OFF');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('OMC_NEW_OFF');
  });

  it('reports a new tool group as not placed', () => {
    const toolGroups = { source: { path: 'scripts/lib/tool-groups.mjs', text: "'sqlite'\n'newgroup'" }, names: ['sqlite', 'newgroup'] };
    const problems = unplacedProblems({ toolGroups }, 'tools-newgroup');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('tools-newgroup');
  });

  it('reports a new schema key as not placed', () => {
    const schema = { path: 'docs/schemas/omc.schema.json', text: '{"properties":{"newKey":{"type":"boolean"}}}' };
    const problems = unplacedProblems({ schema }, 'omc-jsonc:newKey');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('omc-jsonc:newKey');
  });

  it('reports a feature without effects', () => {
    const noEffects = { ...feature('no-effects'), effects: undefined } as unknown as FeatureEntry;
    expect(entryProblems(inMemory([noEffects]), { complete: false, docExists: () => true })).toEqual([
      'no-effects: no effects list',
    ]);
  });

  it('reports a duplicate id', () => {
    const twice = [feature('dup', { switch: { kind: 'env', env: 'OMC_DUP_A', on: '1', off: '0' } }), feature('dup', { switch: { kind: 'env', env: 'OMC_DUP_B', on: '1', off: '0' } })];
    expect(entryProblems(inMemory(twice), { complete: false, docExists: () => true })).toEqual([
      'duplicate feature id: dup',
    ]);
  });

  it('reports a loop in needs', () => {
    const loop = [feature('a', { needs: [{ kind: 'feature', anyOf: ['b'] }] }), feature('b', { needs: [{ kind: 'feature', anyOf: ['a'] }] })];
    expect(entryProblems(inMemory(loop), { complete: false, docExists: () => true })).toEqual([
      'needs loop: a -> b -> a',
    ]);
  });

  it('reports an effect of an unknown kind, and accepts the new kinds', () => {
    const effects = [
      { kind: 'runs-program', text: 'Starts a server.', when: 'on' },
      { kind: 'makes-coffee', text: 'Makes coffee.', when: 'on' },
    ] as unknown as Effect[];
    expect(entryProblems(inMemory([feature('odd', { effects })]), { complete: false, docExists: () => true })).toEqual([
      'odd: unknown effect kind makes-coffee',
    ]);
  });

  it('reports onDefersToReader without a reader or on a switch that is not an env one, and accepts it with both', () => {
    const env = { kind: 'env' as const, env: 'OMC_TEST_DEFER', on: '1', off: '0' };
    expect(entryProblems(inMemory([feature('no-reader', { switch: env, onDefersToReader: true })]), { complete: false, docExists: () => true })).toEqual([
      'no-reader: onDefersToReader needs a reader and an env switch',
    ]);
    const list = { kind: 'list' as const, env: 'OMC_ENABLE_TOOLS' as const, item: 'x' };
    expect(entryProblems(inMemory([feature('list', { switch: list, reader: 'NOTIFY', onDefersToReader: true })]), { complete: false, docExists: () => true })).toEqual([
      'list: onDefersToReader needs a reader and an env switch',
    ]);
    expect(entryProblems(inMemory([feature('ok', { switch: env, reader: 'NOTIFY', onDefersToReader: true })]), { complete: false, docExists: () => true })).toEqual([]);
  });

  it('reports a setting whose feature no entry defines, only when complete', () => {
    const group: GroupFile = { features: [feature('a')], settings: [{ kind: 'value', name: 'OMC_ORPHAN', feature: 'missing' }], internal: [] };
    const loadedMap = new Map<EntryFile, GroupFile>([['code', group]]);
    expect(entryProblems(loadedMap, { complete: false, docExists: () => true })).toEqual([]);
    expect(entryProblems(loadedMap, { complete: true, docExists: () => true })).toEqual([
      'OMC_ORPHAN: feature missing, which no entry defines',
    ]);
  });

  it('refuses a readByOmc value whose name looks like a secret', () => {
    const group: GroupFile = {
      features: [feature('a')],
      settings: [{ kind: 'value', name: 'OMC_TEST_API_KEY', feature: 'a', readByOmc: true }],
      internal: [],
    };
    expect(entryProblems(new Map<EntryFile, GroupFile>([['code', group]]), { complete: false, docExists: () => true })).toEqual([
      'OMC_TEST_API_KEY: a secret cannot be read by the omc commands from settings.json (readByOmc)',
    ]);
  });

  it('reads a count ending in TOKENS as a count, not as a secret, and refuses a manual switch named as one', () => {
    const counted: GroupFile = {
      features: [feature('a')],
      settings: [{ kind: 'value', name: 'OMC_SPEND_LAUNCH_BOUND_TOKENS', feature: 'a', readByOmc: true }],
      internal: [],
    };
    expect(entryProblems(new Map<EntryFile, GroupFile>([['code', counted]]), { complete: false, docExists: () => true })).toEqual([]);

    const secretSwitch: GroupFile = {
      features: [{ ...feature('b'), switch: { kind: 'manual', env: 'OMC_TEST_WEBHOOK_URL', howTo: 'Set it.', readByOmc: true } }],
      settings: [],
      internal: [],
    };
    expect(entryProblems(new Map<EntryFile, GroupFile>([['code', secretSwitch]]), { complete: false, docExists: () => true })).toEqual([
      'b: a secret cannot be read by the omc commands from settings.json (readByOmc)',
    ]);
  });

  it('does not count a command item as a place of its adapter', () => {
    const policy = (item: string): SettingEntry => ({
      kind: 'option',
      name: `policy:${item}`,
      feature: 'code',
      title: item,
      summary: item,
      switch: { kind: 'command', adapter: 'policy', item },
      whenUnset: { state: 'off' },
      effects: [],
    });
    const group: GroupFile = { features: [], settings: [policy('a'), policy('b')], internal: [] };
    expect(coverageProblems([], new Map<EntryFile, GroupFile>([['code', group]]))).toEqual([]);
  });

  it('accepts a well-formed entry', () => {
    expect(entryProblems(inMemory([feature('ok')]), { complete: false, docExists: () => true })).toEqual([]);
  });
});
