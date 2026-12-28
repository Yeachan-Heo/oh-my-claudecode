import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { RETIRED_KEYS } from '../../../config/retired-keys.js';
import { REGISTRY } from '../registry.js';
import { retiredReason } from '../retired-reason.js';
import type { Switch } from '../types.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const REPO_PATH = /(?:src|scripts|skills)\/[\w./-]+\.(?:ts|mjs|cjs|md|js)/g;
const SCHEMA_PATH = resolve(REPO_ROOT, 'docs/schemas/omc.schema.json');

const internal = REGISTRY.internal;

/** Internal names of this change, by exact name, or by prefix when the name ends with a dot. */
const SCOPE = [
  'OMC_AUTOPILOT_NEEDS_FIX_FAILS',
  'OMC_WORKFLOW_REGISTRY',
  'OMC_ROUTING_DEFAULT_TIER',
  'OMC_ROUTING_ENABLED',
  'OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER',
  'OMC_DELEGATION_ROUTING_ENABLED',
  'OMC_PARALLEL_EXECUTION',
  'omc-jsonc:features.parallelExecution',
  'omc-jsonc:externalModels.rolePreferences',
  'omc-jsonc:externalModels.taskPreferences',
  'omc-jsonc:routing.',
  'omc-jsonc:startupCodebaseMap.',
  'omc-jsonc:delegationRouting.',
];

function inScope(name: string): boolean {
  return SCOPE.some((key) => (key.endsWith('.') ? name.startsWith(key) : name === key));
}

/** Keys the panel connects and shows to the user. Each must be shown, and none may sit in the internal list. */
const SHOWN_KEYS = [
  'permissions.maxBackgroundTasks',
  'taskSizeDetection.enabled',
  'taskSizeDetection.smallWordLimit',
  'promptPrerequisites.enabled',
  'autopilot.maxIterations',
  'planOutput.directory',
  'magicKeywords',
  'team.ops.maxAgents',
  'routing.modelAliases',
  'guards.factcheck.enabled',
  'guards.factcheck.mode',
  'OMC_HOST_LOAD_GATE',
  'OMC_MAX_SIBLING_SESSIONS',
  'OMC_PROMPT_PREREQUISITES_SKIP_FENCES',
  'OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS',
  'security.disableProjectSkills',
  'security.disableAutoUpdate',
  'security.disableRemoteMcp',
  'security.disableExternalLLM',
  'security.restrictToolPaths',
  'security.pythonSandbox',
  'silentAutoUpdate',
  'OMC_SLASH_SEED_AFTER_FILTERS',
] as const;

/** The bare name of a switch: its variable, or the dotted path of a config switch (the file is not part of the name). */
function switchName(sw: Switch): string | undefined {
  switch (sw.kind) {
    case 'env':
    case 'list':
    case 'manual':
      return sw.env;
    case 'command':
      return sw.env?.env;
    case 'config':
      return sw.path;
  }
}

/** A setting name without its file prefix: `omc-jsonc:routing.defaultTier` is `routing.defaultTier`. */
function bareName(name: string): string {
  return name.replace(/^omc-(?:jsonc|config):/, '');
}

/** The names a user switches: a feature's own switch, and an option. */
function switchedNames(): Set<string> {
  const names = new Set<string>();
  for (const feature of REGISTRY.features) {
    const name = switchName(feature.switch);
    if (name !== undefined) names.add(name);
  }
  for (const setting of REGISTRY.settings) {
    if (setting.kind === 'option') names.add(bareName(setting.name));
  }
  return names;
}

/** Whether the panel shows a key: a feature, an option or a value, or the text of a manual instruction that names it. */
function isShown(key: string): boolean {
  const names = switchedNames();
  for (const setting of REGISTRY.settings) names.add(bareName(setting.name));
  const instructions = REGISTRY.features.flatMap((feature) => (feature.switch.kind === 'manual' ? [feature.switch.howTo] : []));
  return (
    names.has(key) ||
    [...names].some((name) => name.startsWith(`${key}.`)) ||
    instructions.some((text) => text.includes(key))
  );
}

/** Whether the internal list names a key, with or without its file prefix, or a path under it. */
function isInternal(key: string): boolean {
  return internal.some((entry) =>
    [key, `omc-jsonc:${key}`, `omc-config:${key}`].some((name) => entry.name === name || entry.name.startsWith(`${name}.`)),
  );
}

/** The name a retired key has in the internal list: a dotted path is a config key of the user files. */
function internalNameOf(name: string): string {
  return name.includes('.') ? `omc-jsonc:${name}` : name;
}

/** Every outermost JSON object written as an example in a manual instruction: from `{"` to its matching `}`. */
function jsonExamples(text: string): string[] {
  const out: string[] = [];
  let end = -1;
  for (let start = text.indexOf('{"'); start !== -1; start = end === -1 ? -1 : text.indexOf('{"', end)) {
    let depth = 0;
    end = -1;
    for (let i = start; i < text.length && end === -1; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) end = i + 1;
    }
    // An unclosed example is kept whole, so that the parse below fails on it.
    out.push(end === -1 ? text.slice(start) : text.slice(start, end));
  }
  return out;
}

const reasons = internal.filter((entry) => inScope(entry.name));

describe('reader reasons of the config and team keys', () => {
  it('finds the scoped internal names', () => {
    const names = reasons.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining([
      'OMC_AUTOPILOT_NEEDS_FIX_FAILS',
      'OMC_WORKFLOW_REGISTRY',
      'omc-jsonc:routing.defaultTier',
      'omc-jsonc:startupCodebaseMap.maxFiles',
      'omc-jsonc:delegationRouting.enabled',
    ]));
  });

  it.each(reasons.map((entry) => [entry.name, entry.reason] as const))('%s names existing repository paths and claims no dead reader', (name, reason) => {
    expect(reason).not.toMatch(/no code (reads|calls)|nothing reads/i);
    const paths = reason.match(REPO_PATH) ?? [];
    expect(paths.length, `${name} names no repository path`).toBeGreaterThan(0);
    for (const path of paths) {
      expect(existsSync(resolve(REPO_ROOT, path)), `${name} names ${path}, which does not exist`).toBe(true);
    }
  });

  it('states that OMC_WORKFLOW_REGISTRY is read by the hook path of the alias warning', () => {
    const entry = internal.find((item) => item.name === 'OMC_WORKFLOW_REGISTRY');
    expect(entry?.reason).toContain('isRegistryEnabled (src/workflow/registry.ts)');
    expect(entry?.reason).toContain('scripts/keyword-detector.mjs');
  });
});

describe('keys the panel connects are shown to the user, not kept internal', () => {
  it.each(SHOWN_KEYS.map((key) => [key] as const))('%s is shown', (key) => {
    expect(isShown(key)).toBe(true);
  });

  it.each(SHOWN_KEYS.map((key) => [key] as const))('%s is not an internal name', (key) => {
    expect(isInternal(key)).toBe(false);
  });
});

describe('retired keys are listed with the reason of their table row, and are never a visible switch', () => {
  const RETIRED_NAMES = RETIRED_KEYS.flatMap((row) => row.names);

  it('finds retired names in the internal lists', () => {
    const found = RETIRED_NAMES.filter((name) => internal.some((entry) => entry.name === internalNameOf(name)));
    expect(found.length).toBeGreaterThan(10);
  });

  it.each(RETIRED_NAMES.map((name) => [name] as const))('%s has the reason of its row in every internal entry', (name) => {
    const entries = internal.filter((entry) => entry.name === internalNameOf(name));
    expect(entries.length, `${name} is in no internal list`).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.reason).toBe(retiredReason(name));
    }
  });

  it.each(RETIRED_NAMES.map((name) => [name] as const))('%s is not a visible feature or option', (name) => {
    expect(switchedNames().has(name)).toBe(false);
  });
});

describe('manual instructions: the JSON examples parse and pass their schema', () => {
  // Type alias, as in config-schema.test.ts: ajv.compile takes an object with an index signature.
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv({ strict: false, allErrors: true });
  const validate = ajv.compile(schema);
  // The answer of a delivery check (scripts/lib/delivery-check.mjs): a verdict of these four, and a reason when it gives one. The config
  // schema describes omc config files, so the check's answer is validated against this contract instead.
  const verdictValidate = ajv.compile({
    type: 'object',
    required: ['verdict'],
    properties: { verdict: { enum: ['accepted', 'pending', 'repair', 'refused'] }, reason: { type: 'string' } },
  });
  const examples = REGISTRY.features.flatMap((feature) =>
    feature.switch.kind === 'manual'
      ? jsonExamples(feature.switch.howTo).map((text) => [feature.id, text, feature.id === 'delivery-check' ? verdictValidate : validate] as const)
      : [],
  );

  it('finds the examples in the manual instructions', () => {
    expect(examples.length).toBeGreaterThan(0);
  });

  it.each(examples.map(([id, text, check], index) => [`${id} example ${index + 1}`, text, check] as const))('%s parses and validates', (_name, text, check) => {
    const data: unknown = JSON.parse(text);
    expect(check(data), JSON.stringify(check.errors)).toBe(true);
  });
});
