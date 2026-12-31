import bundledPaneRules from './pane-rules.json' with { type: 'json' };
import { isBuiltinAgentType, type BuiltinAgentType } from './providers.js';

// The pane patterns live in pane-rules.json so a changed screen string is a data edit, not a code change.
// Each regular expression is stored as its `source` and `flags`, exactly as RegExp reports them.
//
// `startupStatusLines` read a status line that starts with the startup word, inside an optional box border. Behind a
// spinner (a braille frame or one of Claude's spinner glyphs) it may be any length, since it names what loads or
// connects. Without a spinner the line is short, not counting the padding and border of a box. Gemini's own status
// lines are read in their exact form, with or without its spinner, since they can grow long: "Resuming session..."
// alone or opening its MCP progress, and "Connecting to MCP servers... (n/m)" alone or with the servers it waits for.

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

export interface PaneRules {
  schema_version: 1;
  version: number;
  shared: {
    idlePromptLine: PatternRule;
    busyLines: PatternRule[];
    startupBannerLines: PatternRule[];
    loadingLines: PatternRule[];
    startupStatusLines: PatternRule[];
  };
  // A provider present here replaces each field it names; a field it leaves out is the shared one.
  providers: Record<string, ProviderRules>;
}

export interface CompiledPaneFields {
  readonly idlePromptLine: RegExp;
  readonly busyLines: readonly RegExp[];
  readonly startupBannerLines: readonly RegExp[];
  readonly loadingLines: readonly RegExp[];
  readonly startupStatusLines: readonly RegExp[];
  /** Provider version whose recorded frames are in the pane-frame corpus. */
  readonly verifiedVersion: string | null;
}

export interface CompiledPaneRules {
  readonly shared: CompiledPaneFields;
  /** Only the built-in providers that have rules of their own. */
  readonly providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>>;
}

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

function requiredField(record: Record<string, unknown>, key: string, path: FieldPath): unknown {
  const value = record[key];
  if (value === undefined) reject([...path, key], 'missing required field');
  return value;
}

function stringAt(value: unknown, path: FieldPath): string {
  if (typeof value !== 'string') reject(path, 'expected a string');
  return value;
}

function patternAt(value: unknown, path: FieldPath): PatternRule {
  const record = objectAt(value, path, ['source', 'flags']);
  const source = stringAt(requiredField(record, 'source', path), [...path, 'source']);
  const flags = stringAt(requiredField(record, 'flags', path), [...path, 'flags']);
  if (!/^[imsu]*$/.test(flags)) reject([...path, 'flags'], 'flags must only contain i, m, s or u');
  try {
    compilePattern({ source, flags });
  } catch (error) {
    reject(path, `not a regular expression: ${(error as SyntaxError).message}`);
  }
  return { source, flags };
}

function patternListAt(value: unknown, path: FieldPath): PatternRule[] {
  if (!Array.isArray(value)) reject(path, 'expected an array');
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
    rules.idlePromptLine = patternAt(record.idlePromptLine, [...path, 'idlePromptLine']);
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

function sharedAt(value: unknown, path: FieldPath): PaneRules['shared'] {
  const record = objectAt(value, path, [
    'idlePromptLine',
    'busyLines',
    'startupBannerLines',
    'loadingLines',
    'startupStatusLines',
  ]);
  return {
    idlePromptLine: patternAt(requiredField(record, 'idlePromptLine', path), [...path, 'idlePromptLine']),
    busyLines: patternListAt(requiredField(record, 'busyLines', path), [...path, 'busyLines']),
    startupBannerLines: patternListAt(
      requiredField(record, 'startupBannerLines', path),
      [...path, 'startupBannerLines'],
    ),
    loadingLines: patternListAt(requiredField(record, 'loadingLines', path), [...path, 'loadingLines']),
    startupStatusLines: patternListAt(
      requiredField(record, 'startupStatusLines', path),
      [...path, 'startupStatusLines'],
    ),
  };
}

function validatePaneRules(value: unknown): PaneRules {
  const root = objectAt(value, [], ['schema_version', 'version', 'shared', 'providers']);
  if (requiredField(root, 'schema_version', []) !== 1) reject(['schema_version'], 'must be 1');
  const version = requiredField(root, 'version', []);
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    reject(['version'], 'must be a positive integer');
  }
  const shared = sharedAt(requiredField(root, 'shared', []), ['shared']);
  const providersValue = requiredField(root, 'providers', []);
  if (typeof providersValue !== 'object' || providersValue === null || Array.isArray(providersValue)) {
    reject(['providers'], 'expected an object');
  }
  const providers: Record<string, ProviderRules> = {};
  for (const [name, entry] of Object.entries(providersValue)) {
    if (!isBuiltinAgentType(name)) reject(['providers', name], 'not a built-in provider');
    providers[name] = providerRulesAt(entry, ['providers', name]);
  }
  return { schema_version: 1, version, shared, providers };
}

export function parsePaneRules(text: string): PaneRules {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`pane rules are not valid JSON: ${(error as SyntaxError).message}`);
  }
  return validatePaneRules(value);
}

export const BUNDLED_PANE_RULES: PaneRules = validatePaneRules(bundledPaneRules);

function compilePattern(pattern: PatternRule): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

function compilePatterns(patterns: readonly PatternRule[]): RegExp[] {
  return patterns.map(compilePattern);
}

export function compilePaneRules(rules: PaneRules): CompiledPaneRules {
  const shared: CompiledPaneFields = {
    idlePromptLine: compilePattern(rules.shared.idlePromptLine),
    busyLines: compilePatterns(rules.shared.busyLines),
    startupBannerLines: compilePatterns(rules.shared.startupBannerLines),
    loadingLines: compilePatterns(rules.shared.loadingLines),
    startupStatusLines: compilePatterns(rules.shared.startupStatusLines),
    verifiedVersion: null,
  };
  const providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>> = {};
  for (const [name, entry] of Object.entries(rules.providers)) {
    if (!isBuiltinAgentType(name)) throw new Error(`pane rules name an unknown provider: ${name}`);
    providers[name] = {
      idlePromptLine: entry.idlePromptLine ? compilePattern(entry.idlePromptLine) : shared.idlePromptLine,
      busyLines: entry.busyLines ? compilePatterns(entry.busyLines) : shared.busyLines,
      startupBannerLines: entry.startupBannerLines
        ? compilePatterns(entry.startupBannerLines)
        : shared.startupBannerLines,
      loadingLines: entry.loadingLines ? compilePatterns(entry.loadingLines) : shared.loadingLines,
      startupStatusLines: entry.startupStatusLines
        ? compilePatterns(entry.startupStatusLines)
        : shared.startupStatusLines,
      verifiedVersion: entry.verifiedVersion ?? null,
    };
  }
  return { shared, providers };
}
