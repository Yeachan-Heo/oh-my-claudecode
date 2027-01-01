import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isAutoUpdateDisabled } from '../lib/security-config.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import bundledPaneRules from './pane-rules.json' with { type: 'json' };
import { BUILTIN_AGENT_TYPES, isBuiltinAgentType, type BuiltinAgentType } from './providers.js';

// The pane patterns live in pane-rules.json so a changed screen string is a data edit, not a code change.
// Each regular expression is stored as its `source` and `flags`, exactly as RegExp reports them.
//
// `startupStatusLines` read a status line that starts with the startup word, inside an optional box border. Behind a
// spinner (a braille frame or one of Claude's spinner glyphs) it may be any length, since it names what loads or
// connects. Without a spinner the line is short, not counting the padding and border of a box. Gemini's own status
// lines are read in their exact form, with or without its spinner, since they can grow long: "Resuming session..."
// alone or opening its MCP progress, and "Connecting to MCP servers... (n/m)" alone or with the servers it waits for.
//
// The file named by OMC_PANE_RULES_FILE may change these patterns without a release. It is read at most every 5 seconds
// and only when that variable is set. The published file that pane-rules-update.ts fetches is a second such file. It is
// read only with OMC_PANE_RULES_UPDATE=1, and it applies only when its version is above the bundled one. A field of a
// provider is taken from the first layer that sets it, in this order: the user's provider field, the fetched provider
// field, the bundled provider field, then the same three layers for the shared fields.

/** One regular expression as RegExp reports it: its source and its flags. */
export interface PatternRule {
  source: string;
  flags: string;
}

/** The rules of one provider. A field it leaves out is the shared one. */
export interface ProviderRules {
  idlePromptLine?: PatternRule;
  busyLines?: PatternRule[];
  startupBannerLines?: PatternRule[];
  loadingLines?: PatternRule[];
  startupStatusLines?: PatternRule[];
  verifiedVersion?: string;
}

/** The patterns every provider reads unless its own rules replace them. */
export interface SharedRules {
  idlePromptLine: PatternRule;
  busyLines: PatternRule[];
  startupBannerLines: PatternRule[];
  loadingLines: PatternRule[];
  startupStatusLines: PatternRule[];
}

/** The fields of the patterns, of a program or of `shared`. */
export const PATTERN_FIELDS = [
  'idlePromptLine',
  'busyLines',
  'startupBannerLines',
  'loadingLines',
  'startupStatusLines',
] as const;
export type PatternField = (typeof PATTERN_FIELDS)[number];

/** A rules file as read. A field it leaves out is not set by it; a complete file sets every shared field. */
export interface PaneRules {
  schema_version?: 1;
  version?: number;
  shared?: Partial<SharedRules>;
  providers?: Record<string, ProviderRules>;
}

/** A complete rules file: the bundled one. */
export interface CompleteRules extends PaneRules {
  version: number;
  shared: SharedRules;
  providers: Record<string, ProviderRules>;
}

/** `skipped` names the providers of a complete file that this release does not know; their rules are left out. */
export type PaneRulesParse =
  | { ok: true; rules: PaneRules; skipped: readonly string[] }
  | { ok: false; error: string };

export interface CompiledPaneFields {
  readonly idlePromptLine: RegExp;
  readonly busyLines: readonly RegExp[];
  readonly startupBannerLines: readonly RegExp[];
  readonly loadingLines: readonly RegExp[];
  readonly startupStatusLines: readonly RegExp[];
  /** Provider version whose recorded frames are in the pane-frame corpus. */
  readonly verifiedVersion: string | null;
  /** The fields whose rule comes from the user's file rather than the bundled one. */
  readonly external: readonly PatternField[];
}

export interface CompiledPaneRules {
  readonly shared: CompiledPaneFields;
  readonly providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>>;
}

export const MAX_RULES_FILE_BYTES = 64 * 1024;
const MAX_PATTERNS_PER_FIELD = 32;
const MAX_PATTERN_LENGTH = 400;
const RELOAD_INTERVAL_MS = 5_000;
/** A rule from a rules file reads only the start of a screen line. */
export const RULES_FILE_LINE_LIMIT = 1_000;

// Hand-written on purpose: the plugin and hook dist is loaded without node_modules
// (tests/integration/plugin-hud-node-modules-free.test.ts), and this module is part of that closure, so it cannot import
// zod like the rest of src does. Each check throws for the first field it refuses, named by its path.
type FieldPath = readonly (string | number)[];

function reject(path: FieldPath, reason: string): never {
  throw new Error(`invalid pane rules at ${path.join('.') || '(root)'}: ${reason}`);
}

function objectAt(value: unknown, path: FieldPath, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) reject(path, 'expected an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) reject(path, `unrecognized key "${key}"`);
  }
  return record;
}

// A field of a complete file must be there; a field of a file that may set only some of them may be left out.
function fieldAt(record: Record<string, unknown>, key: string, path: FieldPath, complete: boolean): unknown {
  if (!complete) return record[key];
  const value = record[key];
  if (value === undefined) reject([...path, key], 'missing required field');
  return value;
}

function stringAt(value: unknown, path: FieldPath): string {
  if (typeof value !== 'string') reject(path, 'expected a string');
  return value;
}

// Whether a pattern can take exponential or polynomial time, in the parts this check reads. A group that holds an
// alternative, an optional part or a repeat is refused when it is repeated more than three times, or without a bound.
// More than two repeats that can run long may not follow each other, with no group between them. A backreference and a
// lookbehind are refused too. Null when the pattern passes; the pattern has already compiled.
function unsafePatternReason(source: string, flags: string): string | null {
  const unicode = flags.includes('u');
  const groups: { risky: boolean }[] = [];
  let inClass = false;
  // Whether the token just read closed a group, and whether that group holds an alternative or a repeat. Null otherwise.
  let closedGroupRisky: boolean | null = null;
  // How many repeats that can run long follow each other, with no group or alternative between them.
  let chain = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    const afterGroup = closedGroupRisky;
    closedGroupRisky = null;
    if (char === '\\') {
      const next = source[i + 1] ?? '';
      if (!inClass && (/[1-9]/.test(next) || (next === 'k' && source[i + 2] === '<'))) {
        return 'a backreference is not allowed';
      }
      const close = source.indexOf('}', i + 2);
      if (unicode && (next === 'u' || next === 'p' || next === 'P') && source[i + 2] === '{' && close >= 0) i = close;
      else i++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
    } else if (char === '(') {
      if (source[i + 1] === '?') {
        if (source[i + 2] === '<' && (source[i + 3] === '=' || source[i + 3] === '!')) {
          return 'a lookbehind is not allowed';
        }
        // Skips "?:", "?=" and "?!"; a named group "?<name>" keeps its name, which holds no quantifier.
        i += source[i + 2] === '<' ? 1 : 2;
      }
      groups.push({ risky: false });
      chain = 0;
    } else if (char === ')') {
      closedGroupRisky = groups.pop()?.risky ?? false;
      chain = 0;
    } else if (char === '|') {
      for (const group of groups) group.risky = true;
      chain = 0;
    } else {
      const quantifier = quantifierAt(source, i);
      if (quantifier !== null) {
        if (afterGroup === true && quantifier.upper > 3) {
          return 'a group with an alternative, an optional part or a repeat is repeated';
        }
        for (const group of groups) group.risky = true;
        if (quantifier.upper === Infinity) {
          chain += 1;
          if (chain > 2) return 'more than two repeats that can run long follow each other';
        } else {
          chain = 0;
        }
        i += quantifier.length - 1;
      }
    }
  }
  return null;
}

// The quantifier that starts at `index`, with its lazy "?", or null. `upper` is the largest count of repeats: Infinity for
// "*", "+" and "{n,}".
function quantifierAt(source: string, index: number): { length: number; upper: number } | null {
  const char = source[index];
  let length: number;
  let upper: number;
  if (char === '*' || char === '+') {
    length = 1;
    upper = Infinity;
  } else if (char === '?') {
    length = 1;
    upper = 1;
  } else if (char === '{') {
    const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(source.slice(index));
    if (match === null) return null;
    length = match[0].length;
    upper = match[2] === undefined ? Number(match[1]) : match[3] === '' ? Infinity : Number(match[3]);
  } else {
    return null;
  }
  if (source[index + length] === '?') length += 1;
  return { length, upper };
}

function patternAt(value: unknown, path: FieldPath): PatternRule {
  const record = objectAt(value, path, ['source', 'flags']);
  const source = stringAt(requiredField(record, 'source', path), [...path, 'source']);
  const flags = stringAt(requiredField(record, 'flags', path), [...path, 'flags']);
  if (!['', 'i', 'u', 'iu', 'ui'].includes(flags)) reject([...path, 'flags'], 'flags must only contain i and u');
  if (source === '') reject([...path, 'source'], 'the pattern is empty');
  if (Array.from(source).length > MAX_PATTERN_LENGTH) {
    reject([...path, 'source'], `the pattern is longer than ${MAX_PATTERN_LENGTH} characters`);
  }
  try {
    compilePattern({ source, flags });
  } catch (error) {
    reject(path, `not a regular expression: ${(error as SyntaxError).message}`);
  }
  const unsafe = unsafePatternReason(source, flags);
  if (unsafe !== null) reject([...path, 'source'], unsafe);
  return { source, flags };
}

// The idle prompt is the line the input box is drawn on. A pattern that matches an empty line would read every screen as
// ready, so a file with one is refused.
function promptAt(value: unknown, path: FieldPath): PatternRule {
  const pattern = patternAt(value, path);
  if (new RegExp(pattern.source, pattern.flags).test('')) {
    reject(path, 'matches an empty line; a prompt must need a character');
  }
  return pattern;
}

function requiredField(record: Record<string, unknown>, key: string, path: FieldPath): unknown {
  const value = record[key];
  if (value === undefined) reject([...path, key], 'missing required field');
  return value;
}

function patternListAt(value: unknown, path: FieldPath): PatternRule[] {
  if (!Array.isArray(value)) reject(path, 'expected an array');
  if (value.length > MAX_PATTERNS_PER_FIELD) reject(path, `more than ${MAX_PATTERNS_PER_FIELD} patterns`);
  return value.map((item, index) => patternAt(item, [...path, index]));
}

function providerRulesAt(value: unknown, path: FieldPath): ProviderRules {
  const record = objectAt(value, path, [
    'idlePromptLine',
    'busyLines',
    'startupBannerLines',
    'loadingLines',
    'startupStatusLines',
    'verifiedVersion',
  ]);
  const rules: ProviderRules = {};
  if (record.idlePromptLine !== undefined) {
    rules.idlePromptLine = promptAt(record.idlePromptLine, [...path, 'idlePromptLine']);
  }
  if (record.busyLines !== undefined) rules.busyLines = patternListAt(record.busyLines, [...path, 'busyLines']);
  if (record.startupBannerLines !== undefined) {
    rules.startupBannerLines = patternListAt(record.startupBannerLines, [...path, 'startupBannerLines']);
  }
  if (record.loadingLines !== undefined) {
    rules.loadingLines = patternListAt(record.loadingLines, [...path, 'loadingLines']);
  }
  if (record.startupStatusLines !== undefined) {
    rules.startupStatusLines = patternListAt(record.startupStatusLines, [...path, 'startupStatusLines']);
  }
  if (record.verifiedVersion !== undefined) {
    const version = stringAt(record.verifiedVersion, [...path, 'verifiedVersion']);
    if (!/^\d+(\.\d+)+$/.test(version)) reject([...path, 'verifiedVersion'], 'verifiedVersion must look like 2.1.325');
    rules.verifiedVersion = version;
  }
  return rules;
}

function sharedAt(value: unknown, path: FieldPath, complete: boolean): Partial<SharedRules> {
  const record = objectAt(value, path, PATTERN_FIELDS);
  const shared: Partial<SharedRules> = {};
  const idlePromptLine = fieldAt(record, 'idlePromptLine', path, complete);
  if (idlePromptLine !== undefined) shared.idlePromptLine = promptAt(idlePromptLine, [...path, 'idlePromptLine']);
  const busyLines = fieldAt(record, 'busyLines', path, complete);
  if (busyLines !== undefined) shared.busyLines = patternListAt(busyLines, [...path, 'busyLines']);
  const startupBannerLines = fieldAt(record, 'startupBannerLines', path, complete);
  if (startupBannerLines !== undefined) {
    shared.startupBannerLines = patternListAt(startupBannerLines, [...path, 'startupBannerLines']);
  }
  const loadingLines = fieldAt(record, 'loadingLines', path, complete);
  if (loadingLines !== undefined) shared.loadingLines = patternListAt(loadingLines, [...path, 'loadingLines']);
  const startupStatusLines = fieldAt(record, 'startupStatusLines', path, complete);
  if (startupStatusLines !== undefined) {
    shared.startupStatusLines = patternListAt(startupStatusLines, [...path, 'startupStatusLines']);
  }
  return shared;
}

// A complete file may name a program this release does not know, since a newer release can add one. Its entry is left
// out and named in `skipped`, so the rest of the file still applies. A user's file refuses such a name.
function providersAt(value: unknown, complete: boolean, skipped: string[]): Record<string, ProviderRules> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) reject(['providers'], 'expected an object');
  const providers: Record<string, ProviderRules> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!isBuiltinAgentType(name)) {
      if (!complete) reject(['providers', name], 'not a built-in provider');
      skipped.push(name);
      continue;
    }
    providers[name] = providerRulesAt(entry, ['providers', name]);
  }
  return providers;
}

function validateRules(value: unknown, complete: boolean, skipped: string[]): PaneRules {
  const root = objectAt(value, [], ['schema_version', 'version', 'shared', 'providers']);
  const rules: PaneRules = {};
  const schemaVersion = fieldAt(root, 'schema_version', [], complete);
  if (schemaVersion !== undefined) {
    if (schemaVersion !== 1) reject(['schema_version'], 'must be 1');
    rules.schema_version = 1;
  }
  const version = fieldAt(root, 'version', [], complete);
  if (version !== undefined) {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      reject(['version'], 'must be a positive integer');
    }
    rules.version = version;
  }
  const shared = fieldAt(root, 'shared', [], complete);
  if (shared !== undefined) rules.shared = sharedAt(shared, ['shared'], complete);
  if (root.providers !== undefined) rules.providers = providersAt(root.providers, complete, skipped);
  return rules;
}

function isComplete(rules: PaneRules): rules is CompleteRules {
  return (
    rules.version !== undefined &&
    rules.shared !== undefined &&
    PATTERN_FIELDS.every((field) => rules.shared?.[field] !== undefined)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Checks a parsed rules file. A complete one must set its version and every shared field.
function checkRules(value: unknown, complete: boolean): PaneRulesParse {
  const skipped: string[] = [];
  try {
    const rules = validateRules(value, complete, skipped);
    if (complete && !isComplete(rules)) {
      return { ok: false, error: 'invalid pane rules at (root): a complete file sets version and every shared field' };
    }
    return { ok: true, rules, skipped };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * Reads a rules file. A complete one (the bundled or published file) must set its version and every shared field, and may
 * name providers this release does not know, which are listed in `skipped`; the user's file may set one field, needs no
 * version and refuses such a name. Never throws: a file that does not check is refused with its error.
 */
export function parsePaneRules(text: string, options: { complete: boolean }): PaneRulesParse {
  if (Buffer.byteLength(text, 'utf8') > MAX_RULES_FILE_BYTES) {
    return { ok: false, error: 'the file is larger than 64 KiB' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `pane rules are not valid JSON: ${errorMessage(error)}` };
  }
  return checkRules(value, options.complete);
}

function bundledRules(): CompleteRules {
  const checked = checkRules(bundledPaneRules, true);
  if (!checked.ok || !isComplete(checked.rules)) {
    throw new Error(`bundled pane rules are invalid: ${checked.ok ? 'incomplete' : checked.error}`);
  }
  if (checked.skipped.length > 0) {
    throw new Error(`bundled pane rules are invalid: providers.${checked.skipped[0]}: not a built-in provider`);
  }
  return checked.rules;
}

export const BUNDLED_PANE_RULES: CompleteRules = bundledRules();

function compilePattern(pattern: PatternRule): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

function compilePatterns(patterns: readonly PatternRule[]): RegExp[] {
  return patterns.map(compilePattern);
}

/** One rules file among the layers, in order of precedence. `external` is false for the bundled file only. */
interface RulesLayer {
  readonly rules: PaneRules;
  readonly external: boolean;
}

type FieldValue<F extends PatternField> = F extends 'idlePromptLine' ? PatternRule : PatternRule[];

interface ResolvedField<T> {
  readonly value: T;
  readonly external: boolean;
}

// The first layer that sets the field: the provider's field in each layer, then the shared field in each layer.
function resolveField<F extends PatternField>(
  layers: readonly RulesLayer[],
  program: BuiltinAgentType | null,
  field: F,
): ResolvedField<FieldValue<F>> {
  const candidates: { value: unknown; external: boolean }[] = [];
  if (program !== null) {
    for (const layer of layers) {
      candidates.push({ value: layer.rules.providers?.[program]?.[field], external: layer.external });
    }
  }
  for (const layer of layers) {
    candidates.push({ value: layer.rules.shared?.[field], external: layer.external });
  }
  const hit = candidates.find((candidate) => candidate.value !== undefined);
  // The bundled file sets every shared field, so a layer list that ends with it always finds one.
  if (hit === undefined) throw new Error(`no pane rules set ${field}`);
  return { value: hit.value as FieldValue<F>, external: hit.external };
}

function resolveVersion(layers: readonly RulesLayer[], program: BuiltinAgentType): string | null {
  for (const layer of layers) {
    const version = layer.rules.providers?.[program]?.verifiedVersion;
    if (version !== undefined) return version;
  }
  return null;
}

function compileFields(layers: readonly RulesLayer[], program: BuiltinAgentType | null): CompiledPaneFields {
  const idlePromptLine = resolveField(layers, program, 'idlePromptLine');
  const busyLines = resolveField(layers, program, 'busyLines');
  const startupBannerLines = resolveField(layers, program, 'startupBannerLines');
  const loadingLines = resolveField(layers, program, 'loadingLines');
  const startupStatusLines = resolveField(layers, program, 'startupStatusLines');
  const resolved = { idlePromptLine, busyLines, startupBannerLines, loadingLines, startupStatusLines };
  return {
    idlePromptLine: compilePattern(idlePromptLine.value),
    busyLines: compilePatterns(busyLines.value),
    startupBannerLines: compilePatterns(startupBannerLines.value),
    loadingLines: compilePatterns(loadingLines.value),
    startupStatusLines: compilePatterns(startupStatusLines.value),
    verifiedVersion: program === null ? null : resolveVersion(layers, program),
    external: PATTERN_FIELDS.filter((field) => resolved[field].external),
  };
}

function compileLayers(layers: readonly RulesLayer[], programs: readonly BuiltinAgentType[]): CompiledPaneRules {
  const providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>> = {};
  for (const program of programs) providers[program] = compileFields(layers, program);
  return { shared: compileFields(layers, null), providers };
}

/** The bundled rules, compiled. */
export function compilePaneRules(rules: CompleteRules): CompiledPaneRules {
  return compileLayers([{ rules, external: false }], BUILTIN_AGENT_TYPES);
}

// The programs that a rules file may change. Claude's rules are always the bundled ones.
const RULES_FILE_PROGRAMS = BUILTIN_AGENT_TYPES.filter((program) => program !== 'claude');

interface FileStamp {
  readonly mtimeMs: number;
  readonly size: number;
  readonly regular: boolean;
}

/** A rules file as last read. `rules` is null when the file is absent or does not check. */
interface RulesSource {
  readonly path: string;
  readonly stamp: FileStamp | null;
  readonly rules: PaneRules | null;
}

let checkedAt = Number.NEGATIVE_INFINITY;
let userSource: RulesSource | null = null;
let active: CompiledPaneRules | null = null;
let activeUser: PaneRules | null = null;
let downloadedSource: RulesSource | null = null;
let activeDownloaded: PaneRules | null = null;
const warnedMessages = new Set<string>();

function warnOnceMessage(message: string): void {
  if (warnedMessages.has(message)) return;
  warnedMessages.add(message);
  console.warn(message);
}

function warnOnce(path: string, reason: string): void {
  warnOnceMessage(`Pane rules in ${path} were ignored: ${reason}`);
}

// The path must be absolute, so every process reads the same file, and a relative one is never read from the working
// directory.
function userRulesPath(): string | null {
  const value = process.env.OMC_PANE_RULES_FILE;
  if (value === undefined || value.trim() === '') return null;
  if (!isAbsolute(value)) {
    warnOnce(value, 'the path is not absolute');
    return null;
  }
  return value;
}

/** The published rules file in the state directory. pane-rules-update.ts writes it. */
export function downloadedRulesPath(): string {
  return getGlobalOmcStatePath('pane-rules', 'rules-v1.json');
}

/**
 * Whether the published rules are fetched and used: OMC_PANE_RULES_UPDATE is 1 and auto-update is not disabled. Without it
 * no request is made and the published file is not read.
 */
export function paneRulesUpdateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_PANE_RULES_UPDATE === '1' && !isAutoUpdateDisabled();
}

// The published layer applies only when its version is above the bundled one, so a stale file cannot lower the rules.
function downloadedRules(): PaneRules | null {
  if (!paneRulesUpdateEnabled()) {
    downloadedSource = null;
    return null;
  }
  downloadedSource = refreshSource(downloadedSource, downloadedRulesPath(), true);
  const rules = downloadedSource.rules;
  return rules !== null && (rules.version ?? 0) > BUNDLED_PANE_RULES.version ? rules : null;
}

function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// The stamp of the file, or null when it is absent or cannot be read. Only a missing file is silent.
function fileStamp(path: string): FileStamp | null {
  try {
    const stat = statSync(path);
    return { mtimeMs: stat.mtimeMs, size: stat.size, regular: stat.isFile() };
  } catch (error) {
    if (!isMissingFile(error)) warnOnce(path, errorMessage(error));
    return null;
  }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

// Reads the file again only when its modification time or size has changed; the previous object is kept otherwise. A file
// that cannot be checked or read has no stamp, so the next check tries it again.
function refreshSource(previous: RulesSource | null, path: string, complete: boolean): RulesSource {
  const stamp = fileStamp(path);
  if (stamp === null) return { path, stamp: null, rules: null };
  if (previous !== null && previous.path === path && sameStamp(previous.stamp, stamp)) return previous;
  // A FIFO or a directory is refused before it is read: reading a FIFO would block the process.
  if (!stamp.regular) {
    warnOnce(path, 'it is not a regular file');
    return { path, stamp, rules: null };
  }
  if (stamp.size > MAX_RULES_FILE_BYTES) {
    warnOnce(path, 'the file is larger than 64 KiB');
    return { path, stamp, rules: null };
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    warnOnce(path, errorMessage(error));
    return { path, stamp: null, rules: null };
  }
  const parsed = parsePaneRules(text, { complete });
  if (!parsed.ok) {
    warnOnce(path, parsed.error);
    return { path, stamp, rules: null };
  }
  for (const name of parsed.skipped) {
    warnOnceMessage(`Pane rules in ${path} skip providers.${name}: not a built-in provider, so its rules are not used`);
  }
  return { path, stamp, rules: parsed.rules };
}

/**
 * The rules the pane readers use: the user's file and the published file layered over the bundled rules. Without
 * OMC_PANE_RULES_FILE no user file is touched, and without OMC_PANE_RULES_UPDATE=1 no published file is read. Each file is
 * checked at most every 5 seconds, so a long-running process takes a changed file without a restart. A file that is removed
 * falls back to the layers below it.
 */
export function activePaneRules(now: number = Date.now()): CompiledPaneRules {
  if (active !== null && now >= checkedAt && now - checkedAt < RELOAD_INTERVAL_MS) return active;
  checkedAt = now;
  const userPath = userRulesPath();
  userSource = userPath === null ? null : refreshSource(userSource, userPath, false);
  const user = userSource?.rules ?? null;
  const downloaded = downloadedRules();
  if (active === null || user !== activeUser || downloaded !== activeDownloaded) {
    const layers: RulesLayer[] = [];
    if (user !== null) layers.push({ rules: user, external: true });
    if (downloaded !== null) layers.push({ rules: downloaded, external: true });
    layers.push({ rules: BUNDLED_PANE_RULES, external: false });
    active = compileLayers(layers, RULES_FILE_PROGRAMS);
    activeUser = user;
    activeDownloaded = downloaded;
  }
  return active;
}

/** Forgets the file read, its warnings and the clock of the last check. For tests. */
export function resetPaneRulesCacheForTests(): void {
  checkedAt = Number.NEGATIVE_INFINITY;
  userSource = null;
  downloadedSource = null;
  active = null;
  activeUser = null;
  activeDownloaded = null;
  warnedMessages.clear();
}
