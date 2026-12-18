/**
 * User-defined CLI providers from `team.customProviders`.
 *
 * An entry names a CLI binary and how to launch it. The team runtime treats it
 * like a built-in provider: the same launch, probe and routing paths apply.
 */

import { createHash } from 'crypto';
import type { TeamCustomProviderConfig } from '../shared/types.js';
import type { CliAgentContract } from './model-contract.js';
import { parseCodexJsonlOutput } from './cli-output-parsers.js';
import { isBuiltinAgentType, setCustomProviderNames, type CustomProviderName } from './providers.js';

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

const contracts = new Map<string, CliAgentContract>();
const effortProviders = new Set<string>();
const fingerprints = new Map<string, string>();

/** sha256 of the entry with its keys sorted, so the same entry hashes the same whatever order config lists it in. */
function fingerprintEntry(entry: TeamCustomProviderConfig): string {
  const sorted = Object.fromEntries(
    Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function buildCustomProviderContract(name: string, entry: TeamCustomProviderConfig): CliAgentContract {
  const launchArgs = [...(entry.launchArgs ?? [])];
  return {
    agentType: name as CustomProviderName,
    binary: entry.binary,
    installInstructions: entry.installInstructions
      ?? `Install the ${name} CLI so that "${entry.binary}" is on PATH (team.customProviders.${name}).`,
    supportsPromptMode: entry.supportsPromptMode ?? false,
    promptModeFlag: entry.promptModeFlag,
    buildLaunchArgs(model?: string, reasoningEffort?: string, extraFlags: string[] = []): string[] {
      const args = [...launchArgs];
      if (model && entry.modelFlag) args.push(entry.modelFlag, model);
      if (reasoningEffort && entry.effortFlag) args.push(entry.effortFlag, reasoningEffort);
      return [...args, ...extraFlags];
    },
    parseOutput: entry.outputFormat === 'jsonl-last-message'
      ? parseCodexJsonlOutput
      : (rawOutput: string) => rawOutput.trim(),
  };
}

/**
 * Replace the registry with validated entries. Each entry becomes a contract
 * that `getContract` resolves and that the provider names in routing accept.
 */
export function installCustomProviders(entries: Record<string, TeamCustomProviderConfig>): void {
  contracts.clear();
  effortProviders.clear();
  fingerprints.clear();
  for (const [name, entry] of Object.entries(entries)) {
    contracts.set(name, buildCustomProviderContract(name, entry));
    fingerprints.set(name, fingerprintEntry(entry));
    if (entry.effortFlag !== undefined) effortProviders.add(name);
  }
  setCustomProviderNames([...contracts.keys()]);
}

/** Contract of a registered custom provider, or undefined for any other name. */
export function getCustomProviderContract(name: string): CliAgentContract | undefined {
  return contracts.get(name);
}

/** sha256 of the registered entry of a custom provider, or undefined for any other name. */
export function customProviderFingerprint(name: string): string | undefined {
  return fingerprints.get(name);
}

/** True when the registered custom provider names its effort flag, so it takes a reasoning effort. */
export function customProviderAcceptsEffort(name: string): boolean {
  return effortProviders.has(name);
}

let ignoredWarningShown = false;

/**
 * Register the `team.customProviders` section of a loaded config. Behind the
 * switch `OMC_TEAM_CUSTOM_PROVIDERS=1` (default off): without it the section is
 * ignored, not validated, and one warning says so.
 */
export function registerCustomProviders(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.OMC_TEAM_CUSTOM_PROVIDERS !== '1') {
    if (raw !== undefined && !ignoredWarningShown) {
      ignoredWarningShown = true;
      console.warn('[OMC] team.customProviders is ignored: set OMC_TEAM_CUSTOM_PROVIDERS=1 to enable custom CLI providers.');
    }
    installCustomProviders({});
    return;
  }
  installCustomProviders(validateCustomProviders(raw));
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
