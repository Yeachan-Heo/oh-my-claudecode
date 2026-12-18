/**
 * User-defined CLI providers from `team.customProviders`.
 *
 * An entry names a CLI binary and how to launch it. The team runtime treats it
 * like a built-in provider: the same launch, probe and routing paths apply.
 */

import type { TeamCustomProviderConfig } from '../shared/types.js';
import { isBuiltinAgentType } from './providers.js';

const CUSTOM_PROVIDER_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const BARE_BINARY_NAME = /^[A-Za-z0-9._-]+$/;
const FLAG = /^--?[A-Za-z0-9][A-Za-z0-9-]*$/;
const OUTPUT_FORMATS = ['text', 'jsonl-last-message'] as const;
const ENTRY_FIELDS = new Set([
  'binary',
  'installInstructions',
  'launchArgs',
  'modelFlag',
  'effortFlag',
  'promptModeFlag',
  'supportsPromptMode',
  'outputFormat',
]);

function fail(path: string, message: string): never {
  const at = path === '' ? 'team.customProviders' : `team.customProviders.${path}`;
  throw new Error(`[OMC] ${at}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateFlag(name: string, field: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !FLAG.test(value)) {
    fail(`${name}.${field}`, 'must be a single option such as "-p" or "--model"');
  }
  return value;
}

function validateEntry(name: string, raw: unknown): TeamCustomProviderConfig {
  if (!isPlainObject(raw)) fail(name, 'must be an object');
  for (const key of Object.keys(raw)) {
    if (!ENTRY_FIELDS.has(key)) fail(`${name}.${key}`, 'field is not allowed');
  }

  if (typeof raw.binary !== 'string' || !BARE_BINARY_NAME.test(raw.binary)) {
    fail(`${name}.binary`, 'must be a bare executable name (letters, digits, ".", "_", "-")');
  }

  const entry: TeamCustomProviderConfig = { binary: raw.binary };

  if (raw.installInstructions !== undefined) {
    if (typeof raw.installInstructions !== 'string' || raw.installInstructions.trim() === '') {
      fail(`${name}.installInstructions`, 'must be a non-empty string');
    }
    entry.installInstructions = raw.installInstructions;
  }

  if (raw.launchArgs !== undefined) {
    if (!Array.isArray(raw.launchArgs)
      || raw.launchArgs.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      fail(`${name}.launchArgs`, 'must be an array of strings');
    }
    entry.launchArgs = [...raw.launchArgs];
  }

  const modelFlag = validateFlag(name, 'modelFlag', raw.modelFlag);
  if (modelFlag !== undefined) entry.modelFlag = modelFlag;
  const effortFlag = validateFlag(name, 'effortFlag', raw.effortFlag);
  if (effortFlag !== undefined) entry.effortFlag = effortFlag;
  const promptModeFlag = validateFlag(name, 'promptModeFlag', raw.promptModeFlag);
  if (promptModeFlag !== undefined) entry.promptModeFlag = promptModeFlag;

  if (raw.supportsPromptMode !== undefined) {
    if (typeof raw.supportsPromptMode !== 'boolean') {
      fail(`${name}.supportsPromptMode`, 'must be a boolean');
    }
    entry.supportsPromptMode = raw.supportsPromptMode;
  }

  if (raw.outputFormat !== undefined) {
    if (!OUTPUT_FORMATS.includes(raw.outputFormat as typeof OUTPUT_FORMATS[number])) {
      fail(`${name}.outputFormat`, `must be one of ${OUTPUT_FORMATS.join(', ')}`);
    }
    entry.outputFormat = raw.outputFormat as typeof OUTPUT_FORMATS[number];
  }

  return entry;
}

/**
 * Validate the raw `team.customProviders` section. Throws a descriptive error
 * naming the offending provider and field. Returns an empty registry when the
 * section is absent.
 */
export function validateCustomProviders(raw: unknown): Record<string, TeamCustomProviderConfig> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) fail('', 'must be an object');

  const registry: Record<string, TeamCustomProviderConfig> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (isBuiltinAgentType(name)) fail(name, 'collides with built-in provider');
    if (!CUSTOM_PROVIDER_NAME.test(name)) {
      fail(name, 'name must match /^[a-z][a-z0-9-]{0,30}$/');
    }
    registry[name] = validateEntry(name, entry);
  }
  return registry;
}
