/**
 * The connection to Azure DevOps (opt-in: OMC_TASK_ADO=1): the organization or URL, the projects and the token. The token is read
 * from AZURE_DEVOPS_PAT, else from the `pat` key of ~/.omc/ado.json, which must be readable by its owner only. Nothing here prints
 * or stores the token; callers name the variable and the file when they report that the token is missing.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type LocalStatus = 'pending' | 'in_progress' | 'completed' | 'abandoned';
/** The Azure DevOps state of each local status that is sent to the service. abandoned tasks are not sent. */
export type StateMap = Record<'pending' | 'in_progress' | 'completed', string>;

export interface AdoConnection {
  /** The base URL without a trailing slash: https://dev.azure.com/<org>, or the URL of an on-premises server. */
  baseUrl: string;
  pat: string;
  stateMap: StateMap;
  /** Syncs between two reconciliation scans (ado.reconcile_interval in the token file; default 10). */
  reconcileInterval: number;
}

export type Resolved<T> = { ok: true; value: T } | { ok: false; reason: string };

export const DEFAULT_STATE_MAP: StateMap = { pending: 'New', in_progress: 'Active', completed: 'Closed' };
export const DEFAULT_RECONCILE_INTERVAL = 10;

const ORG = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The user's home directory as the environment names it (HOME), else the OS home directory. */
function userHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

/** The path of the token file: ~/.omc/ado.json under the home directory the environment names (HOME), else the user's home. */
export function adoConfigPath(env: NodeJS.ProcessEnv): string {
  return join(userHomeDir(env), '.omc', 'ado.json');
}

/** The token file, parsed. A missing file is an empty object; a file that is not a private JSON object is a reason to refuse. */
function readTokenFile(env: NodeJS.ProcessEnv): Resolved<Record<string, unknown>> {
  const path = adoConfigPath(env);
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return { ok: true, value: {} };
  }
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) return { ok: false, reason: `${path} must be mode 0600` };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: `${path} is not a JSON object` };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, reason: `${path} is not valid JSON` };
  }
}

/**
 * The base URL: AZURE_DEVOPS_URL, else the cloud address of AZURE_DEVOPS_ORG. Plain http is allowed for loopback addresses only. An address
 * with a login or a password is refused, and the refusal does not repeat it: status prints the URL, and the credential would reach the output.
 */
export function resolveBaseUrl(env: NodeJS.ProcessEnv): Resolved<string> {
  const url = env.AZURE_DEVOPS_URL?.trim();
  const org = env.AZURE_DEVOPS_ORG?.trim();
  let base: string;
  if (url) {
    base = url.replace(/\/+$/, '');
  } else if (org) {
    if (!ORG.test(org)) return { ok: false, reason: `invalid organization name: ${org}` };
    base = `https://dev.azure.com/${org}`;
  } else {
    return { ok: false, reason: 'ado.org not configured: set AZURE_DEVOPS_ORG or AZURE_DEVOPS_URL' };
  }
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    // the address is not repeated: an unparsable one may still carry a login or a password
    return { ok: false, reason: 'invalid ADO URL: set AZURE_DEVOPS_URL to an https address' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'the ADO URL must not contain a login or a password: set AZURE_DEVOPS_URL to the address alone' };
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))) {
    return { ok: false, reason: 'HTTPS required for ADO connections' };
  }
  return { ok: true, value: base };
}

/** The token: AZURE_DEVOPS_PAT, else the `pat` key of the token file. */
export function resolveToken(env: NodeJS.ProcessEnv): Resolved<string> {
  const fromEnv = env.AZURE_DEVOPS_PAT?.trim();
  if (fromEnv) return { ok: true, value: fromEnv };
  const file = readTokenFile(env);
  if (!file.ok) return file;
  const pat = typeof file.value.pat === 'string' ? file.value.pat.trim() : '';
  if (pat) return { ok: true, value: pat };
  return { ok: false, reason: `ado.pat not configured: set AZURE_DEVOPS_PAT or the pat key of ${adoConfigPath(env)}` };
}

/** The state map: the defaults, with the state_map keys of the token file on top. Values are the state names of the process template. */
function resolveStateMap(file: Record<string, unknown>): Resolved<StateMap> {
  const map: StateMap = { ...DEFAULT_STATE_MAP };
  if (file.state_map === undefined) return { ok: true, value: map };
  const custom = file.state_map;
  if (custom === null || typeof custom !== 'object' || Array.isArray(custom)) return { ok: false, reason: 'state_map must be an object' };
  for (const key of ['pending', 'in_progress', 'completed'] as const) {
    const value = (custom as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') return { ok: false, reason: `state_map.${key} must be a state name` };
    map[key] = value.trim();
  }
  return { ok: true, value: map };
}

function resolveReconcileInterval(file: Record<string, unknown>): Resolved<number> {
  if (file.reconcile_interval === undefined) return { ok: true, value: DEFAULT_RECONCILE_INTERVAL };
  const value = file.reconcile_interval;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 1000) {
    return { ok: false, reason: 'reconcile_interval must be a whole number from 1 to 1000' };
  }
  return { ok: true, value: value as number };
}

/** The connection the commands use: the URL, the token, the state map and the reconciliation interval. */
export function resolveConnection(env: NodeJS.ProcessEnv): Resolved<AdoConnection> {
  const baseUrl = resolveBaseUrl(env);
  if (!baseUrl.ok) return baseUrl;
  const token = resolveToken(env);
  if (!token.ok) return token;
  const file = readTokenFile(env);
  if (!file.ok) return file;
  const stateMap = resolveStateMap(file.value);
  if (!stateMap.ok) return stateMap;
  const interval = resolveReconcileInterval(file.value);
  if (!interval.ok) return interval;
  return {
    ok: true,
    value: { baseUrl: baseUrl.value, pat: token.value, stateMap: stateMap.value, reconcileInterval: interval.value },
  };
}

/**
 * The projects of the sync, the first one primary: AZURE_DEVOPS_PROJECTS (comma separated) wins over AZURE_DEVOPS_PROJECT.
 */
export function resolveProjects(env: NodeJS.ProcessEnv): Resolved<string[]> {
  const many = (env.AZURE_DEVOPS_PROJECTS ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
  if (many.length > 0) return { ok: true, value: many };
  const one = env.AZURE_DEVOPS_PROJECT?.trim();
  if (one) return { ok: true, value: [one] };
  return { ok: false, reason: 'no project configured: set AZURE_DEVOPS_PROJECT or AZURE_DEVOPS_PROJECTS' };
}
