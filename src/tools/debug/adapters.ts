/**
 * Debug adapters the debug tool can start. The built-in table below takes its values (command, arguments, file types,
 * root markers and launch defaults) from oh-my-pi's packages/coding-agent/src/dap/defaults.json, and the selection
 * rules from its dap/config.ts (both MIT). Two files add adapters:
 * - the user file, <OMC home>/dap.json, may define any adapter, including a command;
 * - the project file, <project>/.omc/dap.json, may only change the args and the defaults of an adapter that is built
 *   in. A command, a new name, or any other field in it is ignored with a warning, so a checked-out project cannot
 *   make the tool run a program the user did not configure.
 *
 * Both files use the form { "adapters": { "<name>": { ... } } }.
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'path';
import { z } from 'zod';
import { PORT_PLACEHOLDER, type ConnectMode } from './dap-client.js';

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

/** Replaced in an argument by the path of dapDebugServer.js (see resolveJsDebugServer). */
const JS_DEBUG_SERVER_PLACEHOLDER = '$' + '{jsDebugServer}';

/** Built-in adapters. The project file may change these; the user file may replace them. */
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
    installHint: 'Install CodeLLDB and put codelldb on PATH.',
  },
  debugpy: {
    command: 'python3',
    args: ['-m', 'debugpy.adapter'],
    connectMode: 'stdio',
    fileTypes: ['.py'],
    rootMarkers: ['pyproject.toml', 'setup.py', 'requirements.txt', 'Pipfile'],
    launchDefaults: { justMyCode: false, stopOnEntry: true },
    attachDefaults: { justMyCode: false },
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    installHint: 'Install debugpy for the python3 on PATH: python3 -m pip install debugpy.',
  },
  dlv: {
    command: 'dlv',
    args: ['dap', `--listen=127.0.0.1:${PORT_PLACEHOLDER}`],
    connectMode: 'tcp',
    fileTypes: ['.go'],
    rootMarkers: ['go.mod', 'go.sum', 'go.work'],
    launchDefaults: { mode: 'debug', stopOnEntry: true },
    attachDefaults: { mode: 'local' },
    acceptsDirectoryProgram: true,
    skipAttachRequest: false,
    installHint: 'Install Delve: go install github.com/go-delve/delve/cmd/dlv@latest.',
  },
  rdbg: {
    command: 'rdbg',
    args: ['--open', '--command', '--'],
    connectMode: 'stdio',
    fileTypes: ['.rb', '.rake', '.gemspec'],
    rootMarkers: ['Gemfile', 'Rakefile', '.ruby-version'],
    launchDefaults: { type: 'rdbg' },
    attachDefaults: { type: 'rdbg' },
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    installHint: 'Install the debug gem: gem install debug.',
  },
  // The adapter is vscode-js-debug's dapDebugServer.js, run with node. It is not an npm package.
  'js-debug-adapter': {
    command: 'node',
    args: [JS_DEBUG_SERVER_PLACEHOLDER, PORT_PLACEHOLDER, '127.0.0.1'],
    connectMode: 'tcp',
    fileTypes: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'],
    rootMarkers: ['package.json', 'tsconfig.json', 'jsconfig.json'],
    launchDefaults: { request: 'launch', type: 'pwa-node', stopOnEntry: true },
    attachDefaults: { request: 'attach', type: 'pwa-node' },
    acceptsDirectoryProgram: false,
    skipAttachRequest: false,
    installHint:
      'Download dapDebugServer.js from the vscode-js-debug releases and set JS_DEBUG_DAP_SERVER=<path to dapDebugServer.js>.',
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
 * dapDebugServer.js for js-debug-adapter: JS_DEBUG_DAP_SERVER, then the paths the Mason and the release-tarball
 * installs use. Returns null when none exists.
 */
export function resolveJsDebugServer(): string | null {
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
  const candidates = [
    ...(process.env.JS_DEBUG_DAP_SERVER ? [resolve(process.env.JS_DEBUG_DAP_SERVER)] : []),
    join(dataHome, 'nvim', 'mason', 'packages', 'js-debug-adapter', 'js-debug', 'src', 'dapDebugServer.js'),
    join(homedir(), '.local', 'opt', 'js-debug', 'src', 'dapDebugServer.js'),
  ];
  return candidates.find((candidate) => isFile(candidate)) ?? null;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The adapter `name`, with its command and its arguments resolved.
 * @throws Error when the name is unknown, or the command or the js-debug server is not installed.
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
  let args = spec.args;
  if (spec.args.some((arg) => arg.includes(JS_DEBUG_SERVER_PLACEHOLDER))) {
    const server = resolveJsDebugServer();
    if (!server) {
      throw new Error(`No debugger adapter available: ${name} needs dapDebugServer.js, which was not found.${hint}`);
    }
    args = spec.args.map((arg) => arg.split(JS_DEBUG_SERVER_PLACEHOLDER).join(server));
  }
  // node is the usual runner; a bun-only install runs the same script with the binary that runs OMC.
  const executable = findExecutable(spec.command, cwd) ?? (spec.command === 'node' ? process.execPath : null);
  if (!executable) {
    throw new Error(`No debugger adapter available: ${name} needs ${spec.command}, which is not installed or not on PATH.${hint}`);
  }
  return { ...spec, args, name, executable };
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
  if (command === 'node' || command === 'nodejs') return 'js-debug-adapter';
  if (/^python\d*(\.\d+)?$/.test(command)) return 'debugpy';
  if (command === 'ruby') return 'rdbg';
  return undefined;
}

/** Whether a V8 inspector answers on host:port (node --inspect). */
async function isV8Inspector(host: string, port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return false;
    const body = (await response.json()) as Record<string, unknown>;
    return typeof body['V8-Version'] === 'string';
  } catch {
    return false;
  }
}

export interface AttachTarget {
  pid?: number;
  port?: number;
  host?: string;
}

/**
 * The adapter for an attach whose adapter is not named. A pid picks the adapter of its runtime; a port picks
 * js-debug-adapter when a V8 inspector answers there, debugpy otherwise. Then the native debuggers, then any adapter.
 */
export async function selectAttachAdapter(
  target: AttachTarget,
  cwd: string,
  config: AdapterConfig,
): Promise<ResolvedAdapter> {
  const preferred: string[] = [];
  if (target.pid !== undefined) {
    const runtime = runtimeAdapterForPid(target.pid);
    if (runtime) preferred.push(runtime);
  }
  if (target.port !== undefined) {
    if (await isV8Inspector(target.host ?? '127.0.0.1', target.port)) preferred.push('js-debug-adapter');
    preferred.push('debugpy');
  }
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
