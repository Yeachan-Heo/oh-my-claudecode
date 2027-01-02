/**
 * Administrator configuration of the external memory provider, named by OMC_MEMORY_EXTERNAL_CONFIG (an absolute path,
 * empty means off). Every call to loadProviderConfig or loadClaudeMemConfig reads the file again: nothing here is cached, so a
 * changed file takes effect at the next call. Any invalid part makes the whole configuration unavailable, so a
 * half-valid file never searches or deletes anything. The credential is never in this file: tokenEnv names the
 * environment variable that holds it, and that name must start with OMC_. The file itself must lie outside the project:
 * project settings can point OMC_MEMORY_EXTERNAL_CONFIG at a file inside the repository, so it is refused after its path
 * is resolved (symlinks and /proc/self/cwd included).
 *
 * Source of the safeguards (bounded file, closed dialect, canonical repository root, endpoint rules): qwen-code
 * (Apache-2.0), docs/design/direct-external-context-auto-recall.md and external-context-mem0-auto-recall.md.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse as parsePath, resolve, sep } from 'node:path';
import { endpointAllowed } from '../../hooks/memory-recall/judge.js';

const MAX_FILE_BYTES = 64 * 1024;

// Plain checks, not zod: the plugin cache has no node_modules, and hook code loads this module. Each check refuses by
// throwing, and every caller turns the throw into null, so an invalid file applies nothing.
function refuse(): never {
  throw new Error('invalid configuration');
}

/** A JSON object with no key outside `keys`: an array, null or any other key refuses it. Required keys fail in their own reader. */
function objectOf(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse();
  if (Object.keys(value).some(key => !keys.includes(key))) refuse();
  return value as Record<string, unknown>;
}

/** A string of min to max characters. */
function textOf(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) refuse();
  return value;
}

/** A string that matches the pattern. */
function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) refuse();
  return value;
}

/** One of the listed strings. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find(option => option === value);
  if (match === undefined) refuse();
  return match;
}

/** The one literal value allowed. */
function literalOf<T extends string | number>(value: unknown, expected: T): T {
  if (value !== expected) refuse();
  return expected;
}

/** A safe integer from min to max. */
function integerIn(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) refuse();
  return value;
}

function booleanOf(value: unknown): boolean {
  if (typeof value !== 'boolean') refuse();
  return value;
}

function fieldName(value: unknown): string {
  return matching(value, /^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
}

/** One static path: no query, no escapes, no traversal, no repeated slash. */
function staticPath(value: unknown): string {
  const path = matching(textOf(value, 1, 128), /^\/[A-Za-z0-9._/-]*$/);
  if (path.includes('..') || path.includes('//')) refuse();
  return path;
}

function pathPrefixOf(value: unknown): string {
  const prefix = staticPath(value);
  if (!prefix.endsWith('/')) refuse();
  return prefix;
}

// The allowed values of the closed grammar. The types are derived from these lists, so a value cannot be accepted
// without being part of its type.
const AUTH = ['authorization-token', 'authorization-bearer', 'x-api-key'] as const;
const USER_ID_LOCATION = ['json', 'json.filters'] as const;
const COLLECTION = ['results', 'root'] as const;
const PATH_SUFFIX = ['', '/'] as const;
const ID_FIELD = ['id', 'memory_id'] as const;
const CONTENT_FIELD = ['memory', 'content', 'text'] as const;
const RECORD_USER_ID_FIELD = ['user_id', 'userId'] as const;
const PROVIDER_TYPE = ['mem0', 'http', 'claude-mem'] as const;

/** The closed grammar of the service's wire format. Nothing here is a template or a header choice. */
export type Dialect = {
  dialectVersion: 1;
  id: string;
  auth: (typeof AUTH)[number];
  search: {
    path: string;
    queryField: string;
    userIdLocation: (typeof USER_ID_LOCATION)[number];
    userIdField: string;
    limitField: string;
    collection: (typeof COLLECTION)[number];
  };
  record: {
    pathPrefix: string;
    pathSuffix: (typeof PATH_SUFFIX)[number];
    idField: (typeof ID_FIELD)[number];
    contentField: (typeof CONTENT_FIELD)[number];
    userIdField: (typeof RECORD_USER_ID_FIELD)[number];
    notFound: 'http-404';
  };
};

function dialectOf(value: unknown): Dialect {
  const dialect = objectOf(value, ['dialectVersion', 'id', 'auth', 'search', 'record']);
  const search = objectOf(dialect.search, ['path', 'queryField', 'userIdLocation', 'userIdField', 'limitField', 'collection']);
  const record = objectOf(dialect.record, ['pathPrefix', 'pathSuffix', 'idField', 'contentField', 'userIdField', 'notFound']);
  return {
    dialectVersion: literalOf(dialect.dialectVersion, 1),
    id: matching(dialect.id, /^[A-Za-z0-9._-]{1,64}$/),
    auth: oneOf(dialect.auth, AUTH),
    search: {
      path: staticPath(search.path),
      queryField: fieldName(search.queryField),
      userIdLocation: oneOf(search.userIdLocation, USER_ID_LOCATION),
      userIdField: fieldName(search.userIdField),
      limitField: fieldName(search.limitField),
      collection: oneOf(search.collection, COLLECTION),
    },
    record: {
      pathPrefix: pathPrefixOf(record.pathPrefix),
      pathSuffix: oneOf(record.pathSuffix, PATH_SUFFIX),
      idField: oneOf(record.idField, ID_FIELD),
      contentField: oneOf(record.contentField, CONTENT_FIELD),
      userIdField: oneOf(record.userIdField, RECORD_USER_ID_FIELD),
      notFound: literalOf(record.notFound, 'http-404'),
    },
  };
}

interface ConfigFile {
  provider: {
    // Informational only: no code path branches on it. The wire format comes from the dialect file.
    type: (typeof PROVIDER_TYPE)[number];
    baseUrl: string;
    tokenEnv: string;
    // The dialect file of mem0 and http. claude-mem has a fixed wire format and no dialect file.
    dialectPath?: string;
  };
  scope: { userId: string };
  autoRecall?: { repositoryRoot: string; timeoutMs: number };
  delete?: { enabled: boolean; timeoutMs: number };
}

function configOf(value: unknown): ConfigFile {
  const config = objectOf(value, ['provider', 'scope', 'autoRecall', 'delete']);
  const provider = objectOf(config.provider, ['type', 'baseUrl', 'tokenEnv', 'dialectPath']);
  const scope = objectOf(config.scope, ['userId']);
  return {
    provider: {
      type: oneOf(provider.type, PROVIDER_TYPE),
      baseUrl: textOf(provider.baseUrl, 1, 512),
      // Project settings can set any variable, so the credential must be an OMC_ name: never GITHUB_TOKEN or
      // ANTHROPIC_API_KEY. The same rule as the judge key (JUDGE_KEY_NAME in judge.ts).
      tokenEnv: matching(provider.tokenEnv, /^OMC_[A-Z0-9_]+$/),
      dialectPath: provider.dialectPath === undefined ? undefined : textOf(provider.dialectPath, 1, 4096),
    },
    scope: { userId: textOf(scope.userId, 1, 256) },
    autoRecall: config.autoRecall === undefined ? undefined : autoRecallOf(config.autoRecall),
    delete: config.delete === undefined ? undefined : deleteOf(config.delete),
  };
}

function autoRecallOf(value: unknown): NonNullable<ConfigFile['autoRecall']> {
  const autoRecall = objectOf(value, ['repositoryRoot', 'timeoutMs']);
  return {
    repositoryRoot: textOf(autoRecall.repositoryRoot, 1, 4096),
    timeoutMs: autoRecall.timeoutMs === undefined ? 1500 : integerIn(autoRecall.timeoutMs, 1, 5000),
  };
}

function deleteOf(value: unknown): NonNullable<ConfigFile['delete']> {
  const remove = objectOf(value, ['enabled', 'timeoutMs']);
  return {
    enabled: booleanOf(remove.enabled),
    timeoutMs: remove.timeoutMs === undefined ? 10000 : integerIn(remove.timeoutMs, 1, 10000),
  };
}

export interface ProviderConfig {
  /** Informational only: the behaviour comes from the dialect, never from this value. */
  type: 'mem0' | 'http';
  /** Origin of the service (scheme, host, port). Paths come from the dialect. */
  baseUrl: string;
  tokenEnv: string;
  dialect: Dialect;
  scopeUserId: string;
  /** Automatic recall in the prompt hook, or null when only the on-demand tools exist. */
  autoRecall: { repositoryRoot: string; timeoutMs: number } | null;
  /** The explicit get and forget tools, or null when they are not configured. */
  delete: { enabled: boolean; timeoutMs: number } | null;
}

function readBounded(file: string): string {
  if (!isAbsolute(file)) throw new Error('path must be absolute');
  const info = statSync(file);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('not a regular file within 64 KiB');
  return readFileSync(file, 'utf8');
}

/** The origin of an address that may carry the credential: https, or http for a literal loopback address. */
function originOf(raw: string): string | null {
  if (!endpointAllowed(raw)) return null;
  const url = new URL(raw);
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.origin;
}

/** The real path of the repository root; the filesystem root is refused. */
function repositoryRootOf(raw: string): string {
  if (!isAbsolute(raw)) throw new Error('repositoryRoot must be absolute');
  const real = realpathSync(raw);
  if (parsePath(real).root === real) throw new Error('repositoryRoot must not be the filesystem root');
  return real;
}

/**
 * Whether a .git file links a submodule: its `gitdir:` names a `modules` directory of a repository, either directly under
 * `.git` or under `.git/worktrees/<id>` (git keeps the submodules of a linked worktree there). A nested submodule lies
 * under its parent's `modules` directory and matches the same way. A linked worktree of the superproject names
 * `.git/worktrees/<id>` with no `modules` below it, so it is not a submodule link.
 */
function isSubmoduleLink(gitFile: string): boolean {
  let text: string;
  try {
    text = readBounded(gitFile);
  } catch {
    return false;
  }
  const match = /^gitdir:\s*(\S.*?)\s*$/m.exec(text);
  if (!match) return false;
  const parts = resolve(dirname(gitFile), match[1]).split(sep);
  return parts.some((part, index) => part === '.git' && (
    parts[index + 1] === 'modules' || (parts[index + 1] === 'worktrees' && parts[index + 3] === 'modules')
  ));
}

/**
 * The project of a working directory: the nearest directory above it, from its real path, that holds a .git entry, or
 * the directory itself when there is none. A submodule's .git file does not end the project: the superproject above it
 * does, so the superproject's configuration lies inside the project. The filesystem is read, not git: GIT_* variables
 * from project settings (GIT_WORK_TREE) would move the root to a subdirectory, so the file of a repository would pass
 * as outside it.
 */
export function projectRootOf(cwd: string): string {
  const start = realpathSync(cwd);
  let dir = start;
  let submodule: string | null = null;
  for (;;) {
    const gitEntry = join(dir, '.git');
    if (existsSync(gitEntry)) {
      if (!isSubmoduleLink(gitEntry)) return dir;
      if (submodule === null) submodule = dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return submodule ?? start;
    dir = parent;
  }
}

/**
 * The real path of the configuration file. Refused when it lies inside the project of any of these directories, whose
 * settings may have named it: the working directory of the process and each directory given. None replaces another,
 * because project settings can set CLAUDE_PROJECT_DIR too.
 */
function configFileOutsideProjects(file: string, directories: Array<string | undefined>): string {
  if (!isAbsolute(file)) throw new Error('path must be absolute');
  const real = realpathSync(file);
  for (const directory of [process.cwd(), ...directories]) {
    if (directory && isInsideRepository(projectRootOf(directory), real)) {
      throw new Error('configuration must not lie inside the project');
    }
  }
  return real;
}

/**
 * The configuration file named by the environment, validated, or null when it is off or invalid. The file must lie outside
 * the project of the working directory, of CLAUDE_PROJECT_DIR, and of projectRoot (any directory inside the project the
 * caller works on). A project is the nearest directory with a .git entry at or above that directory.
 */
function readConfigFile(env: NodeJS.ProcessEnv, projectRoot?: string): ConfigFile | null {
  const named = (env.OMC_MEMORY_EXTERNAL_CONFIG ?? '').trim();
  if (named === '') return null;
  try {
    return configOf(JSON.parse(readBounded(configFileOutsideProjects(named, [env.CLAUDE_PROJECT_DIR, projectRoot]))));
  } catch {
    return null;
  }
}

/** The configuration of mem0 or http, or null when it is off, invalid, or names claude-mem. */
export function loadProviderConfig(env: NodeJS.ProcessEnv = process.env, projectRoot?: string): ProviderConfig | null {
  const parsed = readConfigFile(env, projectRoot);
  if (parsed === null || parsed.provider.type === 'claude-mem' || parsed.provider.dialectPath === undefined) return null;
  try {
    const baseUrl = originOf(parsed.provider.baseUrl);
    if (baseUrl === null) return null;
    const dialect = dialectOf(JSON.parse(readBounded(parsed.provider.dialectPath)));
    return {
      type: parsed.provider.type,
      baseUrl,
      tokenEnv: parsed.provider.tokenEnv,
      dialect,
      scopeUserId: parsed.scope.userId,
      autoRecall: parsed.autoRecall
        ? { repositoryRoot: repositoryRootOf(parsed.autoRecall.repositoryRoot), timeoutMs: parsed.autoRecall.timeoutMs }
        : null,
      delete: parsed.delete ?? null,
    };
  } catch {
    return null;
  }
}

/** The claude-mem provider: its context endpoint, the project slug of the repository, and the recall scope. */
export interface ClaudeMemConfig {
  /** Origin of the service (scheme, host, port). */
  baseUrl: string;
  tokenEnv: string;
  /** The `project` parameter: the name of the repository root, reduced to safe characters. */
  project: string;
  repositoryRoot: string;
  timeoutMs: number;
}

/** The claude-mem configuration with automatic recall, or null when it is off, invalid, or names another provider. */
export function loadClaudeMemConfig(env: NodeJS.ProcessEnv = process.env, projectRoot?: string): ClaudeMemConfig | null {
  const parsed = readConfigFile(env, projectRoot);
  if (parsed === null || parsed.provider.type !== 'claude-mem' || parsed.autoRecall === undefined) return null;
  try {
    const baseUrl = originOf(parsed.provider.baseUrl);
    if (baseUrl === null) return null;
    const repositoryRoot = repositoryRootOf(parsed.autoRecall.repositoryRoot);
    return {
      baseUrl,
      tokenEnv: parsed.provider.tokenEnv,
      project: basename(repositoryRoot).replace(/[^A-Za-z0-9._-]/g, '-') || 'project',
      repositoryRoot,
      timeoutMs: parsed.autoRecall.timeoutMs,
    };
  } catch {
    return null;
  }
}

/**
 * Whether cwd is the repository root or below it. Both sides are resolved with realpath first; a textual prefix is
 * never enough (`/repo-other` is not inside `/repo`).
 */
export function isInsideRepository(repositoryRoot: string, cwd: string): boolean {
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    return false;
  }
  return real === repositoryRoot || real.startsWith(repositoryRoot + sep);
}
