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
import { GitLabProvider } from '../../providers/gitlab.js';

export const GLAB_TIMEOUT_MS = 30_000;
const PROCESS_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const PROJECT_PATTERN = /^[\w.-]+(\/[\w.-]+)+$/;
const HOST_PATTERN = /^\w[\w.-]*$/;
const TOKEN_VARIABLES = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'] as const;
const HOST_VARIABLES = ['GITLAB_HOST', 'GITLAB_URI', 'GITLAB_URL', 'GL_HOST'] as const;

/** Where a request goes: `project` is group/.../name, and `host` is the one host of the request, given to glab each time. */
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

/** The origin remote when it is a GitLab project; undefined otherwise. */
async function originRemote(): Promise<{ host: string; project: string } | undefined> {
  let url: string;
  try {
    url = await runProcess('git', ['remote', 'get-url', 'origin']);
  } catch {
    return undefined;
  }
  if (!new GitLabProvider().detectFromRemote(url)) return undefined;
  return parseRemote(url);
}

/** A host name from GITLAB_HOST and its siblings, which may carry a scheme or a path. */
function envHost(value: string | undefined): string | undefined {
  const match = value ? /^(?:[a-z]+:\/\/)?([^/\s]+)/i.exec(value.trim()) : null;
  return match ? match[1].toLowerCase() : undefined;
}

/** The host the environment names (GITLAB_HOST and its siblings), if any. */
export function environmentHost(): string | undefined {
  for (const name of HOST_VARIABLES) {
    const host = envHost(process.env[name]);
    if (host) return host;
  }
  return undefined;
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

/**
 * With a GitLab token in the environment, requests go only to gitlab.com, the hosts of the environment, the hosts of
 * glab's config and the host of the origin remote. Without a token nothing is checked: glab sends the token only to
 * the host it is configured for.
 */
export function assertHostTrusted(host: string, remoteHost?: string): void {
  if (!TOKEN_VARIABLES.some((name) => process.env[name])) return;
  const trusted = new Set<string>(['gitlab.com']);
  for (const name of HOST_VARIABLES) {
    const envValue = envHost(process.env[name]);
    if (envValue) trusted.add(envValue);
  }
  const config = glabConfigText();
  if (config !== undefined) for (const configured of configHosts(config)) trusted.add(configured);
  if (remoteHost) trusted.add(remoteHost.toLowerCase());
  if (!trusted.has(host.toLowerCase())) {
    throw new Error(`host ${host} is not trusted while a GitLab token is set; use gitlab.com or GITLAB_HOST`);
  }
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
 * a request without any project through (a search over all projects); its project is then empty.
 */
export async function resolveTarget(
  input: { project?: string; host?: string },
  options: { needProject?: boolean } = {},
): Promise<GitlabTarget> {
  if (input.project !== undefined && !isProjectPath(input.project)) {
    throw new Error('project must be a group path with at least one slash, for example group/project');
  }
  if (input.host !== undefined && !HOST_PATTERN.test(input.host)) {
    throw new Error('host must be a host name such as gitlab.com');
  }
  const remote = await originRemote();
  if (input.project === undefined && remote === undefined && options.needProject !== false) {
    throw new Error('project is not given and the origin remote is not a GitLab project; pass project as group/project');
  }
  const project = input.project ?? remote?.project ?? '';
  // The host is fixed here, once: the request's own host; else the host of the origin remote when the project is taken
  // from it; else the host of the environment; else the host of the origin remote; else gitlab.com.
  const host = (
    input.host ??
    (input.project === undefined ? remote?.host : undefined) ??
    environmentHost() ??
    remote?.host ??
    'gitlab.com'
  ).toLowerCase();
  assertHostTrusted(host, remote?.host);
  return { project, host };
}
