/**
 * Debug adapters the debug tool can start. Two files add adapters:
 * - the user file, <OMC home>/dap.json, may define any adapter, including a command;
 * - the project file, <project>/.omc/dap.json, may only change the args and the defaults of an adapter that is built
 *   in. A command, a new name, or any other field in it is ignored with a warning, so a checked-out project cannot
 *   make the tool run a program the user did not configure.
 *
 * Both files use the form { "adapters": { "<name>": { ... } } }.
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'fs';
import { delimiter, isAbsolute, join, resolve } from 'path';
import { z } from 'zod';
import type { ConnectMode } from './dap-client.js';

export interface AdapterSpec {
  command: string;
  args: string[];
  connectMode: ConnectMode;
  fileTypes: string[];
  rootMarkers: string[];
  launchDefaults: Record<string, unknown>;
  attachDefaults: Record<string, unknown>;
  acceptsDirectoryProgram: boolean;
  skipAttachRequest: boolean;
}

/** An adapter whose command was found on this machine. */
export interface ResolvedAdapter extends AdapterSpec {
  name: string;
  executable: string;
}

export interface AdapterConfig {
  adapters: Record<string, AdapterSpec>;
  /** Lines that say what was ignored in a file. The tool prints them on stderr. */
  warnings: string[];
}

const PROJECT_FIELDS = ['args', 'launchDefaults', 'attachDefaults'];

const userEntrySchema = z.object({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  connectMode: z.enum(['stdio', 'socket', 'tcp']).optional(),
  fileTypes: z.array(z.string()).optional(),
  rootMarkers: z.array(z.string()).optional(),
  launchDefaults: z.record(z.unknown()).optional(),
  attachDefaults: z.record(z.unknown()).optional(),
  acceptsDirectoryProgram: z.boolean().optional(),
  skipAttachRequest: z.boolean().optional(),
});

const projectEntrySchema = z.object({
  args: z.array(z.string()).optional(),
  launchDefaults: z.record(z.unknown()).optional(),
  attachDefaults: z.record(z.unknown()).optional(),
});

const adaptersFileSchema = z.object({ adapters: z.record(z.unknown()) });

/** Built-in adapters. The project file may change these; the user file may replace them. */
const BUILTIN_ADAPTERS: Record<string, AdapterSpec> = {};

function readAdaptersFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = adaptersFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${path} must be an object with an "adapters" object`);
  return parsed.data.adapters;
}

/**
 * The adapters for a project and a user directory. `projectRoot` holds the project file (.omc/dap.json), `userRoot`
 * the user file (dap.json). Files that do not exist are skipped.
 * @throws Error when the user file, or the project file, is not valid JSON of the right shape.
 */
export function loadAdapterConfig(projectRoot: string, userRoot: string): AdapterConfig {
  const adapters: Record<string, AdapterSpec> = { ...BUILTIN_ADAPTERS };
  const warnings: string[] = [];

  const projectAdapters = readAdaptersFile(join(projectRoot, '.omc', 'dap.json'));
  for (const [name, raw] of Object.entries(projectAdapters ?? {})) {
    const entry = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    for (const field of Object.keys(entry)) {
      if (!PROJECT_FIELDS.includes(field)) {
        warnings.push(
          `.omc/dap.json: field "${field}" of adapter ${name} is ignored; the project file can only set ${PROJECT_FIELDS.join(', ')}`,
        );
      }
    }
    const picked: Record<string, unknown> = {};
    for (const field of PROJECT_FIELDS) if (field in entry) picked[field] = entry[field];
    const parsed = projectEntrySchema.safeParse(picked);
    if (!parsed.success) {
      warnings.push(`.omc/dap.json: adapter ${name} is ignored; ${parsed.error.issues[0]?.message ?? 'invalid fields'}`);
      continue;
    }
    const base = adapters[name];
    if (!base) {
      warnings.push(`.omc/dap.json: ${name} is not a built-in adapter; define it in the user dap.json`);
      continue;
    }
    adapters[name] = { ...base, ...definedFields(parsed.data) };
  }

  const userAdapters = readAdaptersFile(join(userRoot, 'dap.json'));
  for (const [name, raw] of Object.entries(userAdapters ?? {})) {
    const parsed = userEntrySchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`dap.json: adapter ${name} is invalid: ${parsed.error.issues[0]?.message ?? 'bad fields'}`);
    }
    const entry = parsed.data;
    const base = adapters[name];
    const command = entry.command ?? base?.command;
    if (!command) throw new Error(`dap.json: adapter ${name} needs a command`);
    adapters[name] = {
      command,
      args: entry.args ?? base?.args ?? [],
      connectMode: entry.connectMode ?? base?.connectMode ?? 'stdio',
      fileTypes: entry.fileTypes ?? base?.fileTypes ?? [],
      rootMarkers: entry.rootMarkers ?? base?.rootMarkers ?? [],
      launchDefaults: entry.launchDefaults ?? base?.launchDefaults ?? {},
      attachDefaults: entry.attachDefaults ?? base?.attachDefaults ?? {},
      acceptsDirectoryProgram: entry.acceptsDirectoryProgram ?? base?.acceptsDirectoryProgram ?? false,
      skipAttachRequest: entry.skipAttachRequest ?? base?.skipAttachRequest ?? false,
    };
  }

  return { adapters, warnings };
}

function definedFields<T extends Record<string, unknown>>(fields: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(fields) as Array<keyof T>) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out;
}

/**
 * The executable for `command`: an absolute or relative path (resolved against `cwd`), or a name looked up on PATH.
 * Returns null when it is not there.
 */
export function findExecutable(command: string, cwd: string): string | null {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const path = resolve(cwd, command);
    return isExecutableFile(path) ? path : null;
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The adapter `name`, with its command found.
 * @throws Error when the name is unknown or the command is not installed.
 */
export function resolveAdapter(name: string, cwd: string, config: AdapterConfig): ResolvedAdapter {
  const spec = config.adapters[name];
  if (!spec) {
    const known = Object.keys(config.adapters);
    throw new Error(
      `Unknown debug adapter: ${name}. ${known.length > 0 ? `Known adapters: ${known.join(', ')}.` : 'No adapters are configured.'} Define it in dap.json.`,
    );
  }
  const executable = findExecutable(spec.command, cwd);
  if (!executable) {
    throw new Error(`No debugger adapter available: ${name} needs ${spec.command}, which is not installed or not on PATH.`);
  }
  return { ...spec, name, executable };
}
