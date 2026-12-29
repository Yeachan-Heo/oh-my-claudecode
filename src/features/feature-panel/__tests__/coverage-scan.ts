/**
 * Collects the names of the feature panel's closed list from six sources and assigns each name to one entries file. The
 * closed list and its file tables are in feature-names.ts; `feature-coverage.test.ts` checks the entries against this scan.
 *
 * The sources are: the public variables of tests/fixtures/omc-env-inventory.json; the first column of the tables in
 * docs/*.md; the OMC_ variables that src/ and scripts/ compare with a value (`=== '1'`, `!== '0'`, `.includes('x')`, a
 * named constant, or a variable bound to the read); the tool groups (OPT_IN_GROUPS) and the channel sources
 * (registerChannelSource); the leaves of docs/schemas/omc.schema.json and the config keys of the closed list; and the
 * policies (POLICIES) with the command and manual ids.
 *
 * A name goes to the file of the closed-list entry it is listed under. Any other name goes to the file whose entry shares
 * the longest leading run of words with it. The names that share no word are sorted and split evenly over the entries files.
 *
 *   npx tsx src/features/feature-panel/__tests__/coverage-scan.ts               summary: names and bytes per file
 *   npx tsx src/features/feature-panel/__tests__/coverage-scan.ts --file memory  the names of one file, each with a place
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRegistry } from '../registry.js';
import { EFFECT_KINDS, leafNeeds, type Effect, type FeatureEntry, type GroupFile, type GroupId, type Switch } from '../types.js';
import {
  COMMAND_IDS,
  CONFIG_COMMAND_ROWS,
  CONFIG_ROWS,
  ENTRY_FILES,
  GROUP_NAMES,
  MANUAL_IDS,
  TOOL_GROUP_ROWS,
  type EntryFile,
} from './feature-names.js';

export const NAME_KINDS = ['env', 'config', 'command', 'manual', 'tool-group', 'channel', 'policy'] as const;
export type NameKind = (typeof NAME_KINDS)[number];

/** A file of the repository (`path` is relative to the root, with `/`) and its text. */
export interface SourceFile {
  path: string;
  text: string;
}

/** Everything the scan reads. `readInputs` fills it from the repository; tests may fill it with sample text. */
export interface Inputs {
  /** The production files of src/ and scripts/: no tests, no feature-panel files. */
  production: readonly SourceFile[];
  /** docs/*.md */
  docs: readonly SourceFile[];
  /** tests/fixtures/omc-env-inventory.json */
  inventory: SourceFile;
  /** docs/schemas/omc.schema.json */
  schema: SourceFile;
  /** The source that exports OPT_IN_GROUPS, and the group names it lists. */
  toolGroups: { source: SourceFile; names: readonly string[] };
  /** The source that defines POLICIES, and the policy names it lists. */
  policies: { source: SourceFile; names: readonly string[] };
  /** feature-names.ts: where the closed list is written down. */
  closedList: SourceFile;
}

export interface NameRecord {
  name: string;
  kind: NameKind;
  file: EntryFile;
  /** `path:line` where the code reads the name, or where a source lists it when no code reads it. */
  place: string;
}

export interface ScanResult {
  /** Every name found in a source, sorted by name. */
  names: NameRecord[];
  /** Closed-list names that no source produced. */
  unsourced: string[];
}

/** A value that turns a switch on or off, or names a mode: `1`, `0`, `true`, `off`, `strict`. */
const VALUE_WORD = /^(?:1|0|true|false|on|off|[a-z][a-z0-9-]{0,23})$/i;
/** An OMC_ variable name written out. A trailing underscore (a name built at run time, such as OMC_OP_) does not match. */
const ENV_NAME = /\bOMC_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g;
const COMPARE = /(===|!==|==|!=)\s*(?:(['"`])([^'"`\n]*)\2|([A-Za-z_$][\w$]*))/g;
const INCLUDES = /\.includes\(\s*(['"`])([^'"`\n]*)\1\s*\)/g;
const LITERAL_BEFORE = /(['"`])([^'"`\n]*)\1\s*(?:===|!==|==|!=)\s*(?:[\w$]+\??\.)*$/;
const BOUND_BY_READ = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=[^=\n]*$/;
const SKIP_DIRS = new Set(['node_modules', '__tests__', 'test', 'tests', 'dist']);
const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

const isEnvName = (text: string): boolean => /^[A-Z][A-Z0-9_]*$/.test(text);
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function lineOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** The first line of the source that quotes `literal`, as `path:line`; line 1 when none does. */
function placeOfLiteral(source: SourceFile, literal: string): string {
  const needles = [`'${literal}'`, `"${literal}"`, `\`${literal}\``];
  const index = source.text.split('\n').findIndex((text) => needles.some((needle) => text.includes(needle)));
  return `${source.path}:${index < 0 ? 1 : index + 1}`;
}

/** The closed list as `name → file`. Variables are written without OMC_; a config key is `<file>:<path>`. */
function closedListNames(): { name: string; file: EntryFile }[] {
  const listed: { name: string; file: EntryFile }[] = [];
  for (const group of Object.keys(GROUP_NAMES) as GroupId[]) {
    for (const raw of GROUP_NAMES[group]) listed.push({ name: isEnvName(raw) ? `OMC_${raw}` : raw, file: group });
  }
  for (const row of TOOL_GROUP_ROWS) {
    for (const tool of row.tools) listed.push({ name: `tools-${tool}`, file: 'tool-groups' });
    for (const source of row.channels) listed.push({ name: `channel-${source}`, file: 'tool-groups' });
  }
  for (const row of CONFIG_ROWS) listed.push({ name: `${row.file}:${row.path}`, file: 'config' });
  for (const row of CONFIG_COMMAND_ROWS) listed.push({ name: row.id, file: 'config' });
  return listed;
}

/** The words of a name, upper-cased: `OMC_MEMORY_BACKUP` → MEMORY BACKUP; `omc-jsonc:autopilot.qa` → AUTOPILOT QA. */
export function wordsOf(name: string): string[] {
  const bare = name.slice(name.indexOf(':') + 1).replace(/^(OMC_|tools-|channel-)/, '');
  return bare
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toUpperCase());
}

/** The entries file whose listed name shares the longest leading run of words with `words`; undefined when none shares one. */
function fileByLeadingWords(
  words: readonly string[],
  pool: readonly { words: readonly string[]; file: EntryFile }[],
): EntryFile | undefined {
  let best: EntryFile | undefined;
  let bestLength = 0;
  for (const entry of pool) {
    let length = 0;
    while (length < words.length && length < entry.words.length && words[length] === entry.words[length]) length++;
    if (length > bestLength) {
      bestLength = length;
      best = entry.file;
    }
  }
  return best;
}

/** The first place where each OMC_ variable is written in the production code; a line that mentions `env` wins. */
function envPlaces(production: readonly SourceFile[]): Map<string, string> {
  const anyPlace = new Map<string, string>();
  const readPlace = new Map<string, string>();
  for (const file of production) {
    file.text.split('\n').forEach((line, index) => {
      for (const match of line.matchAll(ENV_NAME)) {
        const place = `${file.path}:${index + 1}`;
        if (!anyPlace.has(match[0])) anyPlace.set(match[0], place);
        if (/env/i.test(line) && !readPlace.has(match[0])) readPlace.set(match[0], place);
      }
    });
  }
  return new Map([...anyPlace].map(([name, place]): [string, string] => [name, readPlace.get(name) ?? place]));
}

/** True when the value that follows or precedes the read at `site` in its statement is a boolean or mode word. */
function valueCompared(
  text: string,
  site: { start: number; end: number },
  constants: ReadonlyMap<string, string>,
): boolean {
  const lineStart = text.lastIndexOf('\n', site.start - 1) + 1;
  const statementBefore = text.slice(lineStart, site.start);
  const before = statementBefore.slice(statementBefore.lastIndexOf(';') + 1);
  // The rest of the statement, at most 160 characters: a comparison after the read belongs to the same statement.
  const after = text.slice(site.end, site.end + 160);
  const cut = after.search(/[;\n]/);
  const head = cut < 0 ? after : after.slice(0, cut);

  const values: string[] = [];
  for (const compare of head.matchAll(COMPARE)) values.push(compare[3] ?? constants.get(compare[4]) ?? '');
  for (const include of head.matchAll(INCLUDES)) values.push(include[2]);
  const literalBefore = LITERAL_BEFORE.exec(before);
  if (literalBefore) values.push(literalBefore[2]);
  const binding = BOUND_BY_READ.exec(before);
  if (binding) {
    const bound = new RegExp(
      `\\b${escapeRe(binding[1])}\\b(?:\\??\\.trim\\(\\))?\\s*(?:===|!==|==|!=)\\s*(['"\`])([^'"\`\\n]*)\\1`,
      'g',
    );
    for (const compare of text.matchAll(bound)) values.push(compare[2]);
  }
  return values.some((value) => VALUE_WORD.test(value));
}

/**
 * The OMC_ variables that one production file reads and compares with a value: written out (`process.env.OMC_X === '1'`),
 * or held by a constant (`const X = 'OMC_X'`, then `process.env[X] !== '0'`). The value must be a boolean word or a
 * lower-case mode word. Maps each name to the line of its first compared read.
 */
export function envComparisonsIn(file: SourceFile): Map<string, number> {
  const text = file.text;
  const constants = new Map<string, string>();
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(['"`])([^'"`\n]*)\2/g)) {
    constants.set(match[1], match[3]);
  }
  const sites: { name: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(ENV_NAME)) {
    const start = match.index ?? 0;
    sites.push({ name: match[0], start, end: start + match[0].length });
  }
  for (const match of text.matchAll(/\benv\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g)) {
    const name = constants.get(match[1]);
    if (name !== undefined && /^OMC_[A-Z0-9_]+$/.test(name)) {
      const start = match.index ?? 0;
      sites.push({ name, start, end: start + match[0].length });
    }
  }

  const found = new Map<string, number>();
  for (const site of sites) {
    if (!found.has(site.name) && valueCompared(text, site, constants)) found.set(site.name, lineOfIndex(text, site.start));
  }
  return found;
}

/** The OMC_ variables in a docs table: the first cell of a row starts with the name, in backticks or not. */
function docNames(file: SourceFile): { name: string; line: number }[] {
  const out: { name: string; line: number }[] = [];
  file.text.split('\n').forEach((text, index) => {
    if (!text.startsWith('|')) return;
    const first = text.split('|')[1]?.trim() ?? '';
    const match = /^`?(OMC_[A-Z0-9]+(?:_[A-Z0-9]+)*)(?![A-Za-z0-9_])/.exec(first);
    if (match) out.push({ name: match[1], line: index + 1 });
  });
  return out;
}

/** The public variables of the inventory fixture (`class: "public"`). */
function inventoryPublicNames(file: SourceFile): { name: string; line: number }[] {
  const data = JSON.parse(file.text) as { variables: { name: string; class: string }[] };
  const lines = file.text.split('\n');
  return data.variables
    .filter((entry) => entry.class === 'public')
    .map((entry) => {
      const index = lines.findIndex((text) => text.includes(`"name": "${entry.name}"`));
      return { name: entry.name, line: index < 0 ? 1 : index + 1 };
    });
}

interface SchemaNode {
  $ref?: string;
  properties?: Record<string, SchemaNode>;
  allOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
}

/** One key of a schema path, and the definition its value refers to (`#/definitions/<ref>`), when it does. */
interface Step {
  key: string;
  ref?: string;
}

const refName = (ref: string | undefined): string | undefined => /^#\/definitions\/(.+)$/.exec(ref ?? '')?.[1];

/**
 * The dotted paths of the schema's leaves (a node without properties), with the `$`-keys of the root left out. `$ref`s to
 * `#/definitions/…` are followed; a reference already on the way down is not, so a recursive schema ends.
 */
export function schemaLeaves(file: SourceFile): { path: string; line: number }[] {
  const root = JSON.parse(file.text) as SchemaNode & { definitions?: Record<string, SchemaNode> };
  const definitions = root.definitions ?? {};
  const lines = file.text.split('\n');
  const leaves = new Map<string, Step[]>();

  const resolveRef = (
    node: SchemaNode,
    refs: readonly string[],
  ): { node: SchemaNode; refs: readonly string[] } | undefined => {
    let current = node;
    let seen = refs;
    while (current.$ref !== undefined) {
      const name = /^#\/definitions\/(.+)$/.exec(current.$ref)?.[1];
      if (name === undefined || seen.includes(name) || definitions[name] === undefined) return undefined;
      seen = [...seen, name];
      current = definitions[name];
    }
    return { node: current, refs: seen };
  };

  const walk = (node: SchemaNode, path: readonly Step[], refs: readonly string[]): void => {
    const start = resolveRef(node, refs);
    if (start === undefined) return;
    const props = new Map<string, SchemaNode>();
    const collect = (next: SchemaNode, seen: readonly string[]): void => {
      const resolved = resolveRef(next, seen);
      if (resolved === undefined) return;
      for (const [key, value] of Object.entries(resolved.node.properties ?? {})) if (!props.has(key)) props.set(key, value);
      for (const branch of [...(resolved.node.allOf ?? []), ...(resolved.node.anyOf ?? []), ...(resolved.node.oneOf ?? [])]) {
        collect(branch, resolved.refs);
      }
    };
    collect(start.node, start.refs);
    if (props.size === 0) {
      if (path.length > 0) leaves.set(path.map((step) => step.key).join('.'), [...path]);
      return;
    }
    for (const [key, value] of props) {
      if (path.length === 0 && key.startsWith('$')) continue;
      walk(value, [...path, { key, ref: refName(value.$ref) }], start.refs);
    }
  };
  walk(root, [], []);

  return [...leaves].map(([path, steps]) => ({ path, line: keyLine(lines, steps) }));
}

/**
 * The line of a key path in the schema text. Each key is searched after the line of the key before it. A value that is a
 * `$ref` continues in its definition, so the search jumps to that definition's line first. A key that cannot be found
 * gives the line of the deepest key found above it.
 */
function keyLine(lines: readonly string[], steps: readonly Step[]): number {
  const find = (key: string, after: number): number => {
    const pattern = new RegExp(`"${escapeRe(key)}"\\s*:`);
    return lines.findIndex((text, i) => i >= after && pattern.test(text));
  };
  const definitions = find('definitions', 0);
  let from = 0;
  let line = 1;
  for (const step of steps) {
    const index = find(step.key, from);
    if (index < 0) return line;
    line = index + 1;
    from = index + 1;
    if (step.ref === undefined) continue;
    const target = find(step.ref, definitions < 0 ? 0 : definitions);
    if (target < 0) return line;
    line = target + 1;
    from = target + 1;
  }
  return line;
}

/** Scans the code and assigns every name found to one entries file. Throws when the closed list names a name twice. */
export function scanNames(inputs: Inputs): ScanResult {
  const found = new Map<string, { kind: NameKind; place: string }>();
  const add = (name: string, kind: NameKind, place: string): void => {
    if (!found.has(name)) found.set(name, { kind, place });
  };

  const codePlaces = envPlaces(inputs.production);
  for (const file of inputs.production) {
    for (const [name, line] of envComparisonsIn(file)) add(name, 'env', `${file.path}:${line}`);
    for (const match of file.text.matchAll(/registerChannelSource\(\s*['"]([a-z0-9-]+)['"]/g)) {
      add(`channel-${match[1]}`, 'channel', `${file.path}:${lineOfIndex(file.text, match.index ?? 0)}`);
    }
  }
  for (const group of inputs.toolGroups.names) add(`tools-${group}`, 'tool-group', placeOfLiteral(inputs.toolGroups.source, group));
  for (const policy of inputs.policies.names) add(`policy:${policy}`, 'policy', placeOfLiteral(inputs.policies.source, policy));
  for (const doc of inputs.docs) {
    for (const { name, line } of docNames(doc)) add(name, 'env', codePlaces.get(name) ?? `${doc.path}:${line}`);
  }
  for (const { name, line } of inventoryPublicNames(inputs.inventory)) {
    add(name, 'env', codePlaces.get(name) ?? `${inputs.inventory.path}:${line}`);
  }
  for (const { path, line } of schemaLeaves(inputs.schema)) add(`omc-jsonc:${path}`, 'config', `${inputs.schema.path}:${line}`);
  for (const row of CONFIG_ROWS) add(`${row.file}:${row.path}`, 'config', placeOfLiteral(inputs.closedList, row.path));
  for (const row of CONFIG_COMMAND_ROWS) add(row.id, 'command', placeOfLiteral(inputs.closedList, row.id));
  for (const id of COMMAND_IDS) add(id, 'command', placeOfLiteral(inputs.closedList, id));
  for (const id of MANUAL_IDS) add(id, 'manual', placeOfLiteral(inputs.closedList, id));

  const listed = closedListNames();
  const fileOfListed = new Map<string, EntryFile>();
  for (const { name, file } of listed) {
    if (fileOfListed.has(name)) throw new Error(`the closed list names ${name} twice`);
    fileOfListed.set(name, file);
  }
  const pool = listed.map(({ name, file }) => ({ words: wordsOf(name), file }));

  const names: NameRecord[] = [];
  const unassigned: { name: string; kind: NameKind; place: string }[] = [];
  for (const [name, { kind, place }] of found) {
    const file = fileOfListed.get(name) ?? fileByLeadingWords(wordsOf(name), pool);
    if (file !== undefined) names.push({ name, kind, file, place });
    else unassigned.push({ name, kind, place });
  }
  unassigned.sort(byName);
  unassigned.forEach((entry, index) => {
    names.push({ ...entry, file: ENTRY_FILES[Math.floor((index * ENTRY_FILES.length) / unassigned.length)] });
  });
  names.sort(byName);

  const unsourced = [...new Set(listed.map(({ name }) => name))].filter((name) => !found.has(name));
  return { names, unsourced };
}

/** The text of one entries file's names: a header, then `name, kind, place` per line. */
export function renderFile(scan: ScanResult, file: EntryFile): string {
  const rows = scan.names.filter((name) => name.file === file);
  const header = `# ${file}.ts: ${rows.length} names; each line is name, kind, and the place where the code reads it`;
  return [header, ...rows.map((row) => `${row.name}\t${row.kind}\t${row.place}`)].join('\n') + '\n';
}

function productionFiles(root: string, dir: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && path !== 'src/features/feature-panel') walk(path);
        continue;
      }
      if (/\.(ts|tsx|mts|mjs|cjs|js)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.(m|c)?ts$/.test(entry.name)) {
        out.push({ path, text: readFileSync(join(root, path), 'utf8') });
      }
    }
  };
  walk(dir);
  return out;
}

/** Reads the repository into the scan's inputs. Imports the two registries (OPT_IN_GROUPS, POLICIES) from their modules. */
export async function readInputs(root: string): Promise<Inputs> {
  const read = (path: string): SourceFile => ({ path, text: readFileSync(join(root, path), 'utf8') });
  const production = [...productionFiles(root, 'src'), ...productionFiles(root, 'scripts')].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const docs = readdirSync(join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => read(`docs/${name}`));
  const toolGroupsSource = read('scripts/lib/tool-groups.mjs');
  const policySource = read('scripts/lib/tool-policy-catalog.mjs');
  const toolGroups = (await import(pathToFileURL(join(root, toolGroupsSource.path)).href)) as {
    OPT_IN_GROUPS: readonly string[];
  };
  const catalog = (await import(pathToFileURL(join(root, policySource.path)).href)) as {
    POLICIES: readonly { name: string }[];
  };
  return {
    production,
    docs,
    inventory: read('tests/fixtures/omc-env-inventory.json'),
    schema: read('docs/schemas/omc.schema.json'),
    toolGroups: { source: toolGroupsSource, names: toolGroups.OPT_IN_GROUPS },
    policies: { source: policySource, names: catalog.POLICIES.map((policy) => policy.name) },
    closedList: read('src/features/feature-panel/__tests__/feature-names.ts'),
  };
}

// ----- coverage checks, used by feature-coverage.test.ts -----

/**
 * A name an entry claims. A list item shares its variable with the other items, and a command item shares its adapter with
 * the other items, so those claims do not count as a place.
 */
export interface Claim {
  name: string;
  counts: boolean;
}

function switchClaims(sw: Switch): Claim[] {
  switch (sw.kind) {
    case 'env':
      return [{ name: sw.env, counts: true }];
    case 'list':
      return [{ name: sw.env, counts: false }];
    case 'config':
      return [
        { name: `${sw.file}:${sw.path}`, counts: true },
        ...(sw.env === undefined ? [] : [{ name: sw.env, counts: true }]),
      ];
    case 'command':
      return [
        { name: sw.adapter, counts: sw.item === undefined },
        ...(sw.env === undefined ? [] : [{ name: sw.env.env, counts: true }]),
      ];
    case 'manual':
      return sw.env === undefined ? [] : [{ name: sw.env, counts: true }];
  }
}

/** The claims of each entry of one file: one list per feature, per setting and per internal name. */
function claimsOf(file: GroupFile): Claim[][] {
  return [
    ...file.features.map((feature: FeatureEntry) => [{ name: feature.id, counts: true }, ...switchClaims(feature.switch)]),
    ...file.settings.map((setting) =>
      setting.kind === 'option'
        ? [{ name: setting.name, counts: true }, ...switchClaims(setting.switch)]
        : [{ name: setting.name, counts: true }],
    ),
    ...file.internal.map((entry) => [{ name: entry.name, counts: true }]),
  ];
}

/** Every name one entries file places. */
export function placedIn(file: GroupFile): Set<string> {
  return new Set(claimsOf(file).flat().map((claim) => claim.name));
}

/** How many entries claim each name, across the files. Each entry counts once per name. */
export function countPlacements(files: readonly GroupFile[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const claims of claimsOf(file)) {
      for (const name of new Set(claims.filter((claim) => claim.counts).map((claim) => claim.name))) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/**
 * Names that the loaded entries files do not place, or place more than once. Only names assigned to a loaded file are
 * checked: an entries file that does not exist yet has no names to place.
 */
export function coverageProblems(names: readonly NameRecord[], loaded: ReadonlyMap<EntryFile, GroupFile>): string[] {
  const problems: string[] = [];
  const placed = new Map([...loaded].map(([file, group]): [EntryFile, Set<string>] => [file, placedIn(group)]));
  for (const record of names) {
    const own = placed.get(record.file);
    if (own === undefined || own.has(record.name)) continue;
    const elsewhere = [...placed]
      .filter(([file, set]) => file !== record.file && set.has(record.name))
      .map(([file]) => `${file}.ts`);
    const hint = elsewhere.length === 0 ? '' : `; placed in ${elsewhere.join(', ')} instead`;
    problems.push(`${record.name} (${record.kind}, ${record.place}): not placed in ${record.file}.ts${hint}`);
  }
  for (const [name, count] of countPlacements([...loaded.values()])) {
    if (count > 1) problems.push(`${name}: placed ${count} times`);
  }
  return problems;
}

/** The cycles of the `needs` graph, each a list of feature ids that starts and ends with the same id. */
export function needCycles(features: readonly FeatureEntry[]): string[][] {
  const edges = new Map<string, string[]>(
    features.map((feature): [string, string[]] => [
      feature.id,
      feature.needs.flatMap(leafNeeds).flatMap((need) => (need.kind === 'feature' ? need.anyOf : [])),
    ]),
  );
  const cycles: string[][] = [];
  const done = new Set<string>();
  const visit = (id: string, stack: readonly string[]): void => {
    const at = stack.indexOf(id);
    if (at >= 0) {
      cycles.push([...stack.slice(at), id]);
      return;
    }
    if (done.has(id) || !edges.has(id)) return;
    for (const next of edges.get(id) ?? []) visit(next, [...stack, id]);
    done.add(id);
  };
  for (const id of edges.keys()) visit(id, []);
  return cycles;
}

/**
 * A variable name that looks like a credential: it ends in the word (`..._TOKEN`, `..._API_KEY`, `..._WEBHOOK_URL`). Entries have no
 * secret marker, so the name is the test. A plural such as `..._TOKENS` is a count, not a credential.
 */
const SECRET_NAME = /(TOKEN|KEY|SECRET|PASSWORD|WEBHOOK)(_URL)?$/;

/**
 * Problems in the loaded entries: duplicate ids or variables (buildRegistry throws on the first), missing `effects`,
 * effects of an unknown kind, over-long titles or summaries, docs paths that do not exist, a setting whose `feature` or a
 * `needs` target that no entry defines (only when `complete`), loops in `needs`, and a `readByOmc` value whose name looks like
 * a secret (the setting has no secret marker, so the name decides).
 */
export function entryProblems(
  loaded: ReadonlyMap<EntryFile, GroupFile>,
  options: { complete: boolean; docExists: (docPath: string) => boolean },
): string[] {
  const problems: string[] = [];
  const files = [...loaded.values()];
  try {
    buildRegistry(files);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  const features = files.flatMap((file) => file.features);
  const featureIds = new Set(features.map((feature) => feature.id));
  const settings = files.flatMap((file) => file.settings);

  const checkText = (owner: string, title: string, summary: string): void => {
    if (title.length > 40) problems.push(`${owner}: title is ${title.length} characters, the limit is 40`);
    if (summary.length > 110) problems.push(`${owner}: summary is ${summary.length} characters, the limit is 110`);
  };
  const checkEffects = (owner: string, effects: unknown): void => {
    if (!Array.isArray(effects)) {
      problems.push(`${owner}: no effects list`);
      return;
    }
    for (const effect of effects as Effect[]) {
      if (!EFFECT_KINDS.includes(effect.kind)) problems.push(`${owner}: unknown effect kind ${effect.kind}`);
    }
  };
  for (const feature of features) {
    if (feature.switch.kind === 'manual' && feature.switch.readByOmc === true && feature.switch.env !== undefined && SECRET_NAME.test(feature.switch.env)) {
      problems.push(`${feature.id}: a secret cannot be read by the omc commands from settings.json (readByOmc)`);
    }
    checkEffects(feature.id, feature.effects);
    if (feature.onDefersToReader === true && (feature.reader === undefined || feature.switch.kind !== 'env')) {
      problems.push(`${feature.id}: onDefersToReader needs a reader and an env switch`);
    }
    checkText(feature.id, feature.title, feature.summary);
    if (!options.docExists(feature.docs.split('#')[0])) problems.push(`${feature.id}: docs ${feature.docs} does not exist`);
    for (const need of feature.needs.flatMap(leafNeeds)) {
      if (need.kind !== 'feature' || !options.complete) continue;
      for (const target of need.anyOf) {
        if (!featureIds.has(target)) problems.push(`${feature.id}: needs feature ${target}, which no entry defines`);
      }
    }
  }
  for (const setting of settings) {
    if (options.complete && !featureIds.has(setting.feature)) {
      problems.push(`${setting.name}: feature ${setting.feature}, which no entry defines`);
    }
    if (setting.kind === 'value' && setting.readByOmc === true && SECRET_NAME.test(setting.name)) {
      problems.push(`${setting.name}: a secret cannot be read by the omc commands from settings.json (readByOmc)`);
    }
    if (setting.kind !== 'option') continue;
    checkEffects(setting.name, setting.effects);
    checkText(setting.name, setting.title, setting.summary);
  }
  for (const cycle of needCycles(features)) problems.push(`needs loop: ${cycle.join(' -> ')}`);
  return problems;
}

// ----- command line -----

function summary(scan: ScanResult): string {
  const rows = ENTRY_FILES.map((file) => {
    const count = scan.names.filter((name) => name.file === file).length;
    const bytes = Buffer.byteLength(renderFile(scan, file));
    return `${file.padEnd(14)} ${String(count).padStart(5)} names ${String(bytes).padStart(8)} bytes`;
  });
  const bytes = ENTRY_FILES.reduce((sum, file) => sum + Buffer.byteLength(renderFile(scan, file)), 0);
  const lines = [...rows, `${'total'.padEnd(14)} ${String(scan.names.length).padStart(5)} names ${String(bytes).padStart(8)} bytes`];
  if (scan.unsourced.length > 0) lines.push(`listed but found in no source: ${scan.unsourced.join(', ')}`);
  return lines.join('\n') + '\n';
}

async function main(argv: readonly string[]): Promise<number> {
  const at = argv.indexOf('--file');
  const file = at < 0 ? undefined : argv[at + 1];
  if (at >= 0 && (file === undefined || !(ENTRY_FILES as readonly string[]).includes(file))) {
    process.stderr.write(`--file takes one of: ${ENTRY_FILES.join(', ')}\n`);
    return 2;
  }
  const scan = scanNames(await readInputs(REPO_ROOT));
  process.stdout.write(file === undefined ? summary(scan) : renderFile(scan, file as EntryFile));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
