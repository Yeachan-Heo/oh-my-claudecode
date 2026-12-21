/**
 * Administrator configuration of the external memory provider, named by OMC_MEMORY_EXTERNAL_CONFIG (an absolute path,
 * empty means off). It is read once per process. Any invalid part makes the whole configuration unavailable, so a
 * half-valid file never searches or deletes anything. The credential is never in this file: tokenEnv names the
 * environment variable that holds it.
 *
 * Source of the safeguards (bounded file, closed dialect, canonical repository root, endpoint rules): qwen-code
 * (Apache-2.0), docs/design/direct-external-context-auto-recall.md and external-context-mem0-auto-recall.md.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, parse as parsePath, sep } from 'node:path';
import { z } from 'zod';
import { endpointAllowed } from '../../hooks/memory-recall/judge.js';

const MAX_FILE_BYTES = 64 * 1024;

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const fieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
// One static path: no query, no escapes, no traversal, no repeated slash.
const staticPath = z.string().min(1).max(128)
  .regex(/^\/[A-Za-z0-9._/-]*$/)
  .refine(path => !path.includes('..') && !path.includes('//'), 'path must not traverse or repeat slashes');

/** The closed grammar of the service's wire format. Nothing here is a template or a header choice. */
const dialectSchema = z.object({
  dialectVersion: z.literal(1),
  id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  auth: z.enum(['authorization-token', 'authorization-bearer', 'x-api-key']),
  search: z.object({
    path: staticPath,
    queryField: fieldName,
    userIdLocation: z.enum(['json', 'json.filters']),
    userIdField: fieldName,
    limitField: fieldName,
    collection: z.enum(['results', 'root']),
  }).strict(),
  record: z.object({
    pathPrefix: staticPath.refine(path => path.endsWith('/'), 'pathPrefix must end with /'),
    pathSuffix: z.enum(['', '/']),
    idField: z.enum(['id', 'memory_id']),
    contentField: z.enum(['memory', 'content', 'text']),
    userIdField: z.enum(['user_id', 'userId']),
    notFound: z.literal('http-404'),
  }).strict(),
}).strict();

const configSchema = z.object({
  provider: z.object({
    // Informational only: no code path branches on it. The wire format comes from the dialect file.
    type: z.enum(['mem0', 'http', 'claude-mem']),
    baseUrl: z.string().min(1).max(512),
    tokenEnv: envName,
    // The dialect file of mem0 and http. claude-mem has a fixed wire format and no dialect file.
    dialectPath: z.string().min(1).max(4096).optional(),
  }).strict(),
  scope: z.object({ userId: z.string().min(1).max(256) }).strict(),
  autoRecall: z.object({
    repositoryRoot: z.string().min(1).max(4096),
    timeoutMs: z.number().int().min(1).max(5000).default(1500),
  }).strict().optional(),
  delete: z.object({
    enabled: z.boolean(),
    timeoutMs: z.number().int().min(1).max(10000).default(10000),
  }).strict().optional(),
}).strict();

export type Dialect = z.infer<typeof dialectSchema>;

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

type ConfigFile = z.infer<typeof configSchema>;

/** The configuration file named by the environment, validated, or null when it is off or invalid. */
function readConfigFile(env: NodeJS.ProcessEnv): ConfigFile | null {
  const file = (env.OMC_MEMORY_EXTERNAL_CONFIG ?? '').trim();
  if (file === '') return null;
  try {
    return configSchema.parse(JSON.parse(readBounded(file)));
  } catch {
    return null;
  }
}

/** The configuration of mem0 or http, or null when it is off, invalid, or names claude-mem. */
export function loadProviderConfig(env: NodeJS.ProcessEnv = process.env): ProviderConfig | null {
  const parsed = readConfigFile(env);
  if (parsed === null || parsed.provider.type === 'claude-mem' || parsed.provider.dialectPath === undefined) return null;
  try {
    const baseUrl = originOf(parsed.provider.baseUrl);
    if (baseUrl === null) return null;
    const dialect = dialectSchema.parse(JSON.parse(readBounded(parsed.provider.dialectPath)));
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
export function loadClaudeMemConfig(env: NodeJS.ProcessEnv = process.env): ClaudeMemConfig | null {
  const parsed = readConfigFile(env);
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
