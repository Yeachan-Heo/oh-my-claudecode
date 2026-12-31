/**
 * Debug adapters the debug tool can start. The built-in table below takes its values (command, arguments, file types,
 * root markers and launch defaults) from oh-my-pi's packages/coding-agent/src/dap/defaults.json, and the selection
 * rules from its dap/config.ts (both MIT). Two files add adapters:
 * - the user file, <OMC home>/dap.json, may define any adapter, including a command, and change a built-in one;
 * - the project file, <project>/.omc/dap.json, is never read for adapters. A checked-out project cannot set the command,
 *   the arguments or the launch defaults of a debug adapter, because those decide what runs on the user's machine.
 *
 * The user file uses the form { "adapters": { "<name>": { ... } } }.
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'path';
import { z } from 'zod';
import { PORT_PLACEHOLDER, type ConnectMode } from './dap-client.js';
import { getProjectOmcDir } from '../../lib/worktree-paths.js';

export interface AttachTarget {
  pid?: number;
  port?: number;
  host?: string;
}

/** The attach arguments of a target, in the names the adapter's DAP server reads. Merged over the attach defaults. */
export type AttachArguments = (target: AttachTarget) => Record<string, unknown>;

export interface AdapterSpec {
  command: string;
  args: string[];
  connectMode: ConnectMode;
  fileTypes: string[];
  rootMarkers: string[];
  launchDefaults: Record<string, unknown>;
  attachDefaults: Record<string, unknown>;
  attachArguments: AttachArguments;
  acceptsDirectoryProgram: boolean;
  skipAttachRequest: boolean;
  /** What to install, shown when the adapter is missing. */
  installHint?: string;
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

const adaptersFileSchema = z.object({ adapters: z.record(z.unknown()) });

/** The pid as the adapter names it, and a port as a top-level host and port. */
function genericAttachArguments(target: AttachTarget): Record<string, unknown> {
  return target.pid !== undefined ? { pid: target.pid } : { port: target.port, host: target.host };
}

/** debugpy reads processId for a pid, and connect for a port that a process opened with debugpy.listen. */
function debugpyAttachArguments(target: AttachTarget): Record<string, unknown> {
  return target.pid !== undefined ? { processId: target.pid } : { connect: { host: target.host, port: target.port } };
}

/** Delve reads processId for a pid of a local attach. */
function dlvAttachArguments(target: AttachTarget): Record<string, unknown> {
  return target.pid !== undefined ? { processId: target.pid } : genericAttachArguments(target);
}

/** lldb-dap does not read a host/port pair; a remote target is the connect:// command of LLDB. */
function lldbAttachArguments(target: AttachTarget): Record<string, unknown> {
  if (target.pid !== undefined) return { pid: target.pid };
  return { attachCommands: [`process connect ${lldbRemoteUrl(target.host ?? '127.0.0.1', target.port)}`] };
}

/** An IPv6 literal needs brackets inside a URL; LLDB would read the extra colons as part of the address. */
function lldbRemoteUrl(host: string, port: number | undefined): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `connect://${bracketed}:${port}`;
}

/** Built-in adapters. The user file may change or replace them; the project file cannot. */
const BUILTIN_ADAPTERS: Record<string, AdapterSpec> = {
  gdb: {
    command: 'gdb',
    args: ['--interpreter=dap'],
    connectMode: 'stdio',
    fileTypes: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.rs'],
    rootMarkers: ['Makefile', 'CMakeLists.txt', 'Cargo.toml', 'compile_commands.json'],
    launchDefaults: { stopOnEntry: true, stopAtBeginningOfMainSubprogram: true },
    attachDefaults: {},
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    attachArguments: genericAttachArguments,
    installHint: 'Install GDB 14 or newer, which has the DAP interpreter (gdb --interpreter=dap).',
  },
  'lldb-dap': {
    command: 'lldb-dap',
    args: [],
    connectMode: 'stdio',
    fileTypes: ['.c', '.cc', '.cpp', '.cxx', '.rs', '.swift'],
    rootMarkers: ['Package.swift', 'Cargo.toml', 'Makefile', 'CMakeLists.txt'],
    launchDefaults: { stopOnEntry: true },
    attachDefaults: {},
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    attachArguments: lldbAttachArguments,
    installHint: 'Install LLDB and put lldb-dap on PATH.',
  },
  codelldb: {
    command: 'codelldb',
    args: ['--port', PORT_PLACEHOLDER],
    connectMode: 'tcp',
    fileTypes: ['.c', '.cc', '.cpp', '.cxx', '.rs'],
    rootMarkers: ['Cargo.toml', 'CMakeLists.txt', 'Makefile', 'compile_commands.json'],
    launchDefaults: { stopOnEntry: true },
    attachDefaults: {},
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    attachArguments: genericAttachArguments,
    installHint: 'Install CodeLLDB and put codelldb on PATH.',
  },
  debugpy: {
    command: 'python3',
    // A -c bootstrap, not -m: it drops the cwd that Python prepends while keeping user-site packages, which -I/-s would drop.
    args: [
      '-c',
      'import sys; sys.path[:] = [p for p in sys.path if p not in ("", ".")]; import runpy; runpy.run_module("debugpy.adapter", run_name="__main__", alter_sys=True)',
    ],
    connectMode: 'stdio',
    fileTypes: ['.py'],
    rootMarkers: ['pyproject.toml', 'setup.py', 'requirements.txt', 'Pipfile'],
    launchDefaults: { justMyCode: false, stopOnEntry: true },
    attachDefaults: { justMyCode: false },
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    attachArguments: debugpyAttachArguments,
    installHint: 'Install debugpy for the python3 on PATH: python3 -m pip install debugpy.',
  },
  dlv: {
    command: 'dlv',
    args: ['dap', `--listen=127.0.0.1:${PORT_PLACEHOLDER}`],
    connectMode: 'tcp',
    fileTypes: ['.go'],
    rootMarkers: ['go.mod', 'go.sum', 'go.work'],
    // Delve writes program output to its own stdio unless outputMode is remote; the client never reads that stdio.
    launchDefaults: { mode: 'debug', stopOnEntry: true, outputMode: 'remote' },
    attachDefaults: { mode: 'local' },
    acceptsDirectoryProgram: true,
    skipAttachRequest: false,
    attachArguments: dlvAttachArguments,
    installHint: 'Install Delve: go install github.com/go-delve/delve/cmd/dlv@latest.',
  },
};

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
 * The adapters for a user directory (`userRoot` holds the user file, dap.json). `projectRoot` only names the project whose
 * .omc/dap.json is ignored: the tool warns about that file. A missing user file is skipped.
 * @throws Error when the user file is not valid JSON of the right shape.
 */
export function loadAdapterConfig(projectRoot: string, userRoot: string): AdapterConfig {
  const adapters: Record<string, AdapterSpec> = { ...BUILTIN_ADAPTERS };
  const warnings: string[] = [];

  if (existsSync(join(getProjectOmcDir(projectRoot), 'dap.json'))) {
    warnings.push(
      '.omc/dap.json in the project is ignored: a project cannot set how a debug adapter runs; define adapters in the user dap.json',
    );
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
      attachArguments: base?.attachArguments ?? genericAttachArguments,
      acceptsDirectoryProgram: entry.acceptsDirectoryProgram ?? base?.acceptsDirectoryProgram ?? false,
      skipAttachRequest: entry.skipAttachRequest ?? base?.skipAttachRequest ?? false,
    };
  }

  return { adapters, warnings };
}

/**
 * The executable for `command`: an absolute or relative path (resolved against `cwd`), or a name looked up on PATH.
 * Returns null when it is not there.
 */
export function findExecutable(command: string, cwd: string): string | null {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return firstExecutable(executableNames(resolve(cwd, command)));
  }
  const path = process.env.PATH === undefined ? defaultExecutablePath() : process.env.PATH;
  for (const dir of path.split(delimiter)) {
    // A relative PATH entry belongs to the adapter's cwd, not to the host process's working directory. On POSIX an
    // empty entry means the cwd too ('::/usr/bin'); on Windows an empty entry is not a search directory.
    const searchDir = dir === '' ? (process.platform === 'win32' ? null : resolve(cwd)) : isAbsolute(dir) ? dir : resolve(cwd, dir);
    if (!searchDir) continue;
    const found = firstExecutable(executableNames(join(searchDir, command)));
    if (found) return found;
  }
  return null;
}

/** What execvp searches when PATH is absent: glibc's _CS_PATH on Linux and macOS. */
function defaultExecutablePath(): string {
  return process.platform === 'win32' ? process.env.Path ?? '' : '/usr/local/bin:/usr/bin:/bin';
}

/** On Windows a command is a file with one of the PATHEXT extensions (gdb is gdb.exe). The PATHEXT launchers come
 * before the extensionless name: npm installs a POSIX shim beside the .cmd launcher, and the shim cannot start on Windows. */
function executableNames(path: string): string[] {
  if (process.platform !== 'win32') return [path];
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  if (extensions.includes(extname(path).toLowerCase())) return [path];
  return [...extensions.map((extension) => path + extension), path];
}

function firstExecutable(candidates: string[]): string | null {
  return candidates.find(isExecutableFile) ?? null;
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
 * The adapter `name`, with its command and its arguments resolved.
 * @throws Error when the name is unknown, or the command is not installed.
 */
export function resolveAdapter(name: string, cwd: string, config: AdapterConfig): ResolvedAdapter {
  const spec = config.adapters[name];
  if (!spec) {
    const known = Object.keys(config.adapters);
    throw new Error(
      `Unknown debug adapter: ${name}. ${known.length > 0 ? `Known adapters: ${known.join(', ')}.` : 'No adapters are configured.'} Define it in dap.json.`,
    );
  }
  const hint = spec.installHint ? ` ${spec.installHint}` : '';
  const executable = findExecutable(spec.command, cwd);
  if (!executable) {
    throw new Error(`No debugger adapter available: ${name} needs ${spec.command}, which is not installed or not on PATH.${hint}`);
  }
  return { ...spec, name, executable };
}

/** Whether any directory from `start` up to the filesystem root holds one of the markers. */
function hasRootMarker(start: string, markers: string[]): boolean {
  let dir = start;
  for (;;) {
    if (markers.some((marker) => existsSync(join(dir, marker)))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * The adapters that handle the file type of `program` (an absolute path), the ones with a root marker above the
 * program first, then the table order. Empty when the file has no extension or no adapter lists it.
 */
export function adaptersForProgram(program: string, config: AdapterConfig): string[] {
  const extension = extname(program).toLowerCase();
  if (extension === '') return [];
  const start = dirname(program);
  const matched = Object.entries(config.adapters)
    .filter(([, spec]) => spec.fileTypes.some((type) => type.toLowerCase() === extension))
    .map(([name, spec], index) => ({ name, index, rooted: hasRootMarker(start, spec.rootMarkers) }));
  matched.sort((left, right) => Number(right.rooted) - Number(left.rooted) || left.index - right.index);
  return matched.map((entry) => entry.name);
}

/**
 * The adapter for a launch whose adapter is not named: the first matching one that resolves. When matches exist and
 * none resolves, the error of the first is thrown, so the install advice reaches the user.
 */
export function resolveAdapterForProgram(program: string, cwd: string, config: AdapterConfig): ResolvedAdapter {
  const names = adaptersForProgram(program, config);
  if (names.length === 0) {
    throw new Error(`No debugger adapter matches ${program}. Name an adapter from dap.json with adapter.`);
  }
  let firstError: unknown;
  for (const name of names) {
    try {
      return resolveAdapter(name, cwd, config);
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError instanceof Error ? firstError : new Error(String(firstError));
}

/** The adapter for a runtime, from the executable name of a process (Linux /proc). Undefined when unknown. */
function runtimeAdapterForPid(pid: number): string | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return undefined;
  let command: string;
  try {
    command = readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return undefined;
  }
  if (/^python\d*(\.\d+)?$/.test(command)) return 'debugpy';
  if (command === 'ruby') return 'rdbg';
  return undefined;
}

/**
 * The adapter for an attach whose adapter is not named. A pid picks the adapter of its runtime; a port picks debugpy.
 * Then the native debuggers, then any adapter.
 */
export function selectAttachAdapter(target: AttachTarget, cwd: string, config: AdapterConfig): ResolvedAdapter {
  const preferred: string[] = [];
  if (target.pid !== undefined) {
    const runtime = runtimeAdapterForPid(target.pid);
    if (runtime) preferred.push(runtime);
  }
  if (target.port !== undefined) preferred.push('debugpy');
  preferred.push('gdb', 'lldb-dap', ...Object.keys(config.adapters));
  let firstError: unknown;
  for (const name of preferred) {
    if (!config.adapters[name]) continue;
    try {
      return resolveAdapter(name, cwd, config);
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError instanceof Error ? firstError : new Error('No debugger adapter is available for attach.');
}
