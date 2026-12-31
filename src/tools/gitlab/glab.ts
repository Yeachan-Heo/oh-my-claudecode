/**
 * The glab CLI behind gitlab_view and gitlab_write: calls without a shell, the project and host of a request, and the
 * host-trust guard. The operations follow the GitLab tool documented in oh-my-pi (docs/tools/gitlab.md, MIT); the code is
 * written here. Tokens never reach an argument list: they stay in glab's own configuration and in the environment.
 */

import { execFile } from 'child_process';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { redactTokens } from '../../notifications/redact.js';
import { providerOfHost } from '../../providers/index.js';

export const GLAB_TIMEOUT_MS = 30_000;
const PROCESS_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const PROJECT_PATTERN = /^[\w.-]+(\/[\w.-]+)+$/;
const PROJECT_ID_PATTERN = /^[1-9]\d*$/;
const HOST_PATTERN = /^\w[\w.-]*$/;
const TOKEN_VARIABLES = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'] as const;
const HOST_VARIABLES = ['GITLAB_HOST', 'GITLAB_URI', 'GITLAB_URL', 'GL_HOST'] as const;

/** Where a request goes: `project` is group/.../name (or a numeric project id, where resolveTarget allows one), and `host` is the one host of the request, given to glab each time. */
export interface GitlabTarget {
  project: string;
  host: string;
}

/** The environment and the time limit of one process run. */
export interface ProcessOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * The environment of git calls: git never waits for a password on the terminal of the MCP host. A missing credential
 * fails the call instead. The ssh command is set by the worktree code, which keeps the user's own one.
 */
export const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'true',
};

/** Runs a process without a shell. The text of `input` goes to its stdin; the error text is redacted. */
export function runProcess(file: string, args: string[], input = '', options: ProcessOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: options.timeoutMs ?? GLAB_TIMEOUT_MS,
        env: options.env ?? process.env,
        maxBuffer: PROCESS_MAX_BUFFER_BYTES,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = error.killed ? 'timed out' : stderr.trim() || error.message;
          reject(new Error(redactTokens(`${file} ${args.slice(0, 2).join(' ')} failed: ${detail}`)));
          return;
        }
        resolve(stdout);
      },
    );
    // A child that exits before it reads its input raises EPIPE here. Its exit code already reports the failure.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/** One glab api call. A body goes to stdin as JSON; a GET has no body. */
export function glabApi(
  endpoint: string,
  options: { host?: string; method?: 'POST' | 'PUT'; body?: unknown } = {},
): Promise<string> {
  const args = ['api', endpoint];
  if (options.method) args.push('--method', options.method);
  if (options.body !== undefined) args.push('--header', 'Content-Type: application/json', '--input', '-');
  if (options.host) args.push('--hostname', options.host);
  return runProcess('glab', args, options.body === undefined ? '' : JSON.stringify(options.body));
}

/** The JSON reply of a glab api call. */
export async function glabJson<T = unknown>(
  target: GitlabTarget,
  endpoint: string,
  options: { method?: 'POST' | 'PUT'; body?: unknown } = {},
): Promise<T> {
  const text = await glabApi(endpoint, { ...options, host: target.host });
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`glab api ${endpoint} did not return JSON`);
  }
}

/** The page size of a list call: the largest GitLab gives. A list is read for at most MAX_PAGES pages. */
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
export const LIST_LIMIT = PAGE_SIZE * MAX_PAGES;

/** The entries of a GitLab list, page by page up to LIST_LIMIT; `complete` is false when the limit cut the list short. */
export async function glabPages<T>(target: GitlabTarget, endpoint: string): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  const joiner = endpoint.includes('?') ? '&' : '?';
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await glabJson<T[]>(target, `${endpoint}${joiner}per_page=${PAGE_SIZE}&page=${page}`);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, complete: true };
  }
  return { items, complete: false };
}

/** The line that says a list is incomplete, so that no reader takes a cut list for the whole of it. */
export function listIncomplete(what: string): string {
  return `${what} list incomplete: only the first ${LIST_LIMIT} entries are read`;
}

/** A project path: group segments and a name, none of them `.` or `..` (a worktree path is built from it). */
export function isProjectPath(value: string): boolean {
  return PROJECT_PATTERN.test(value) && value.split('/').every((segment) => !/^\.+$/.test(segment));
}

/** A numeric project id: a positive number, as GitLab's API takes it (projects/42). */
export function isProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}

/** The endpoint path of a project: the path with every slash encoded, as the GitLab API wants it. */
export function projectEndpoint(project: string): string {
  return `projects/${encodeURIComponent(project)}`;
}

/** The project and host of a git remote URL (https, ssh or scp form), or undefined when it has no project path. */
export function parseRemote(url: string): { host: string; project: string } | undefined {
  const text = url.trim();
  const match =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/?$/i.exec(text) ??
    /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+?)\/?$/.exec(text);
  if (!match) return undefined;
  const project = match[2].replace(/\.git$/, '');
  if (!isProjectPath(project)) return undefined;
  return { host: match[1].toLowerCase(), project };
}

/** The URL of the origin remote; undefined when there is none or git cannot tell. */
async function originUrl(): Promise<string | undefined> {
  try {
    return await runProcess('git', ['remote', 'get-url', 'origin']);
  } catch {
    return undefined;
  }
}

/**
 * The origin remote as a GitLab project: its host is a GitLab one, or glab's config lists it. Only the host decides: the user,
 * the port and the path of the URL do not.
 */
function gitlabRemote(url: string, configuredHosts: string[]): { host: string; project: string } | undefined {
  const remote = parseRemote(url);
  if (remote === undefined) return undefined;
  if (providerOfHost(remote.host) !== 'gitlab' && !configuredHosts.includes(remote.host)) return undefined;
  return remote;
}

/** A host name from GITLAB_HOST and its siblings, which may carry a scheme or a path. */
function envHost(value: string | undefined): string | undefined {
  const match = value ? /^(?:[a-z]+:\/\/)?([^/\s]+)/i.exec(value.trim()) : null;
  return match ? match[1].toLowerCase() : undefined;
}

/** The hosts the environment names (GITLAB_HOST and its siblings), in the order of HOST_VARIABLES. */
export function environmentHosts(): string[] {
  return HOST_VARIABLES.map((name) => envHost(process.env[name])).filter((host): host is string => host !== undefined);
}

/** The first host the environment names (GITLAB_HOST and its siblings), if any. */
export function environmentHost(): string | undefined {
  return environmentHosts()[0];
}

/** The hosts that glab's config.yml lists under `hosts:`; the file is read for its host names only. */
export function configHosts(text: string): string[] {
  const hosts: string[] = [];
  let inHosts = false;
  // glab indents by two, four or more spaces; the host keys are the shallowest keys under `hosts:`.
  let hostIndent = -1;
  for (const line of text.split('\n')) {
    if (/^hosts:\s*$/.test(line)) {
      inHosts = true;
      hostIndent = -1;
      continue;
    }
    if (/^\S/.test(line)) {
      inHosts = false;
      continue;
    }
    const key = /^(\s+)["']?([\w.:-]+)["']?:\s*$/.exec(line);
    if (!inHosts || !key) continue;
    if (hostIndent === -1) hostIndent = key[1].length;
    if (key[1].length === hostIndent) hosts.push(key[2].toLowerCase());
  }
  return hosts;
}

/** The default host of glab's config.yml: its top-level `host:` key; undefined when there is none. */
export function configDefaultHost(text: string): string | undefined {
  const match = /^host:[ \t]*["']?([^\s"'#]+)/m.exec(text);
  return match ? match[1].toLowerCase() : undefined;
}

function glabConfigText(): string | undefined {
  const dir = process.env.GLAB_CONFIG_DIR
    ? process.env.GLAB_CONFIG_DIR
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'glab-cli');
  try {
    return readFileSync(join(dir, 'config.yml'), 'utf8');
  } catch {
    return undefined;
  }
}

/** What glab's config.yml names: the hosts under `hosts:` and the default host; empty when there is no config file. */
function glabConfig(): { hosts: string[]; defaultHost?: string } {
  const text = glabConfigText();
  return text === undefined ? { hosts: [] } : { hosts: configHosts(text), defaultHost: configDefaultHost(text) };
}

/**
 * With a GitLab token in the environment, a request goes only to a trusted host: one that the environment, glab's config or a
 * GitLab origin remote names, or gitlab.com when no other host is named. An origin on another forge is not named. Without a
 * token nothing is checked: glab sends the token only to the host it is configured for.
 */
export function assertHostTrusted(host: string, trusted: string[], named: string[]): void {
  if (!TOKEN_VARIABLES.some((name) => process.env[name])) return;
  const target = host.toLowerCase();
  const otherNamed = named.some((name) => name !== 'gitlab.com');
  if (trusted.includes(target) || (target === 'gitlab.com' && !otherNamed)) return;
  throw new Error(
    `host ${host} is not trusted with the GitLab token: only the hosts of GITLAB_HOST, glab's config and a GitLab origin remote are; set GITLAB_HOST to ${host} to use it`,
  );
}

/** The host of a request that names none: gitlab.com, but only when no other host is named. */
function defaultHost(named: string[]): string {
  if (named.some((name) => name !== 'gitlab.com')) {
    throw new Error('no GitLab host is chosen for this request: set GITLAB_HOST to its host, or pass host');
  }
  return 'gitlab.com';
}

/** The credential parts of glab in use: the host, the token variables and glab's config file; undefined when there is none. */
export function credentialParts(): string[] | undefined {
  const parts = [`host:${environmentHost() ?? 'gitlab.com'}`];
  let found = false;
  for (const name of TOKEN_VARIABLES) {
    const value = process.env[name];
    if (value) {
      found = true;
      parts.push(`${name}=${value}`);
    }
  }
  const config = glabConfigText();
  if (config !== undefined) {
    found = true;
    parts.push(`config:${config}`);
  }
  return found ? parts : undefined;
}

/**
 * Checks the project and host of a request and resolves what is missing from the origin remote. `needProject` false lets
 * a request without any project through (a search over all projects); its project is then empty. `projectId` lets the
 * project be a positive numeric id, as GitLab's API takes it (projects/42); it is off for writes, which need a path.
 */
export async function resolveTarget(
  input: { project?: string; host?: string },
  options: { needProject?: boolean; projectId?: boolean } = {},
): Promise<GitlabTarget> {
  const idAllowed = options.projectId === true;
  const isId = idAllowed && isProjectId(input.project ?? '');
  if (input.project !== undefined && !isProjectPath(input.project) && !isId) {
    throw new Error(
      idAllowed
        ? 'project must be a group path with at least one slash, for example group/project, or a positive project id'
        : 'project must be a group path with at least one slash, for example group/project',
    );
  }
  if (input.host !== undefined && !HOST_PATTERN.test(input.host)) {
    throw new Error('host must be a host name such as gitlab.com');
  }
  const url = await originUrl();
  const origin = url === undefined ? undefined : parseRemote(url);
  const config = glabConfig();
  const remote = url === undefined ? undefined : gitlabRemote(url, config.hosts);
  if (input.project === undefined && remote === undefined && options.needProject !== false) {
    throw new Error('project is not given and the origin remote is not a GitLab project; pass project as group/project');
  }
  const project = input.project ?? remote?.project ?? '';
  // The hosts a token may go to: the environment's, glab's config's and a GitLab origin's.
  const trusted = [
    ...environmentHosts(),
    ...config.hosts,
    ...(config.defaultHost === undefined ? [] : [config.defaultHost]),
    ...(remote === undefined ? [] : [remote.host]),
  ];
  // The hosts a default host must not pass over: the trusted ones, and the origin when no forge knows its URL. An origin on
  // github.com or another known forge names no GitLab host.
  const named = [
    ...trusted,
    ...(origin !== undefined && remote === undefined && providerOfHost(origin.host) === 'unknown' ? [origin.host] : []),
  ];
  // The host is fixed here, once: the request's own host; else the origin remote when the project is taken from it (a search
  // over all projects takes none, so it goes to the environment first); else the environment; else the origin remote when
  // glab knows it; else the default host of glab's config; else gitlab.com, but only when no other host is named.
  const projectFromRemote = input.project === undefined && remote !== undefined && options.needProject !== false;
  const host = (
    input.host ??
    (projectFromRemote ? remote?.host : undefined) ??
    environmentHost() ??
    remote?.host ??
    config.defaultHost ??
    defaultHost(named)
  ).toLowerCase();
  assertHostTrusted(host, trusted, named);
  return { project, host };
}
