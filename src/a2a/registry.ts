/**
 * Remote A2A agent registry: the one list of partner agents that the A2A
 * client reads. Entries come from two files:
 *   - the project file `.omc/a2a-agents.json` (checked into the repository)
 *   - the user file `<getOmcConfigDir()>/a2a-agents.json`
 *
 * Secret values accept `$VAR` (environment) and `!command` (shell). A project
 * file cannot run commands, because the repository it lives in must not be
 * able to execute code on this machine. It cannot read the environment either,
 * and it cannot carry an auth block at all: the hosts that receive a credential
 * come from the user file only. `$$` and `!!` escape a leading `$` or `!` into a literal.
 */

import { execFile } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { z } from 'zod';
import { getProjectOmcDir, getWorktreeRoot } from '../lib/worktree-paths.js';
import { getOmcConfigDir } from '../utils/config-dir.js';

export type SecretSource = 'project' | 'user';

const AGENT_NAME = /^[a-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_SECONDS = 30;

const apiKeyAuth = z.object({
  type: z.literal('apiKey'),
  key: z.string(),
  name: z.string().min(1).optional(),
});

const bearerAuth = z.object({
  type: z.literal('http'),
  scheme: z.string().regex(/^bearer$/i),
  token: z.string(),
});

const basicAuth = z.object({
  type: z.literal('http'),
  scheme: z.string().regex(/^basic$/i),
  username: z.string(),
  password: z.string(),
});

/** Any other IANA scheme (for example Digest): the raw value after the scheme name. */
const rawHttpAuth = z.object({
  type: z.literal('http'),
  scheme: z.string().min(1),
  value: z.string(),
});

const googleCredentialsAuth = z.object({ type: z.literal('google-credentials') });

/** Authorization code flow with PKCE. The endpoints come from the card when they are not set here. */
const oauthAuth = z.object({
  type: z.literal('oauth'),
  client_id: z.string().min(1),
  client_secret: z.string().min(1).optional(),
  scopes: z.array(z.string()).optional(),
  authorization_url: z.string().url().optional(),
  token_url: z.string().url().optional(),
});

const authSchema = z.union([apiKeyAuth, bearerAuth, basicAuth, rawHttpAuth, googleCredentialsAuth, oauthAuth]);

const entrySchema = z
  .object({
    name: z.string().regex(AGENT_NAME, 'name must match [a-z0-9_-]+'),
    agent_card_url: z.string().url().optional(),
    agent_card_json: z.record(z.unknown()).optional(),
    auth: authSchema.optional(),
    timeout: z.number().positive().optional(),
    capabilities: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((entry) => (entry.agent_card_url === undefined) !== (entry.agent_card_json === undefined), {
    message: 'set exactly one of agent_card_url and agent_card_json',
  });

export type A2aAuth = z.infer<typeof authSchema>;
export type OAuthAuth = Extract<A2aAuth, { type: 'oauth' }>;

export interface A2aAgentEntry {
  name: string;
  source: SecretSource;
  /** The file the entry was read from; `enable`/`disable` rewrite this file. */
  file: string;
  agentCardUrl?: string;
  agentCardJson?: Record<string, unknown>;
  auth?: A2aAuth;
  timeoutSeconds: number;
  capabilities: string[];
  enabled: boolean;
}

export interface A2aRegistry {
  agents: A2aAgentEntry[];
  /** One line per file or entry that was rejected. Names and file paths only, never secret values. */
  diagnostics: string[];
}

/**
 * The project file sits at the worktree root, so a run from a subdirectory reads the same file.
 * The file is committed with the project, so it is read from `<root>/.omc` even when OMC_STATE_DIR
 * moves the state dir: getProjectOmcDir ignores that variable, getOmcRoot would not.
 */
export function projectAgentsFile(cwd: string): string {
  const start = resolve(cwd);
  return join(getProjectOmcDir(getWorktreeRoot(start) ?? start), 'a2a-agents.json');
}

/** https, or plain http on loopback: the only transports a credential or an OAuth endpoint may use. */
export function isSecureEndpoint(url: string): boolean {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname));
}

export function userAgentsFile(configDir: string = getOmcConfigDir()): string {
  return join(configDir, 'a2a-agents.json');
}

/** The secret-bearing fields of an entry, with the field name for diagnostics. */
function secretFields(auth: A2aAuth | undefined): Array<[string, string]> {
  if (!auth) return [];
  const fields: Array<[string, string | undefined]> = [];
  if (auth.type === 'apiKey') fields.push(['key', auth.key]);
  else if (auth.type === 'oauth') fields.push(['client_secret', auth.client_secret]);
  else if (auth.type === 'http') {
    if ('token' in auth) fields.push(['token', auth.token]);
    if ('username' in auth) fields.push(['username', auth.username], ['password', auth.password]);
    if ('value' in auth) fields.push(['value', auth.value]);
  }
  return fields.filter((field): field is [string, string] => field[1] !== undefined);
}

function isCommandValue(value: string): boolean {
  return value.startsWith('!') && !value.startsWith('!!');
}

function readEntries(file: string, source: SecretSource, diagnostics: string[]): unknown[] {
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    diagnostics.push(`${file}: not valid JSON; no agents loaded from it`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    diagnostics.push(`${file}: must be a JSON array of agents; no agents loaded from it`);
    return [];
  }
  return parsed.map((raw) => ({ raw, source }));
}

/**
 * Load the project and user agent files. A bad file or entry is reported in
 * `diagnostics` and skipped; the rest still loads. A name present in both files
 * is dropped from both, so the agent cannot be reached by an accident of order.
 */
export function loadA2aRegistry(options: { cwd: string; userConfigDir?: string }): A2aRegistry {
  const diagnostics: string[] = [];
  const projectFile = projectAgentsFile(options.cwd);
  const userFile = userAgentsFile(options.userConfigDir);
  const candidates = [
    ...readEntries(projectFile, 'project', diagnostics),
    ...readEntries(userFile, 'user', diagnostics),
  ] as Array<{ raw: unknown; source: SecretSource }>;

  const loaded: A2aAgentEntry[] = [];
  for (const { raw, source } of candidates) {
    const file = source === 'project' ? projectFile : userFile;
    const label = `${file}: entry ${JSON.stringify(
      typeof (raw as { name?: unknown } | null)?.name === 'string' ? (raw as { name: string }).name : '(unnamed)',
    )}`;
    const result = entrySchema.safeParse(raw);
    if (!result.success) {
      const reason = result.error.issues.map((issue) => issue.message).join('; ');
      diagnostics.push(`${label} rejected: ${reason}`);
      continue;
    }
    const entry = result.data;
    // The project checks here run before any entry is built. resolveSecret repeats them for a project entry built some other
    // way, so a later change to this loader cannot open the project file to a command or an environment read on its own.
    if (source === 'project') {
      const command = secretFields(entry.auth).find(([, value]) => isCommandValue(value));
      if (command) {
        diagnostics.push(
          `${label} rejected: a !command value (${command[0]}) is not allowed in the project file; move the entry to the user file`,
        );
        continue;
      }
      if (entry.auth) {
        diagnostics.push(`${label} rejected: an auth block is not allowed in the project file; move the entry to the user file`);
        continue;
      }
    }
    // An entry with auth sends its credential to the card URL when the card is fetched with credentials, so the card URL must be secure too.
    if (entry.auth && entry.agent_card_url && !isSecureEndpoint(entry.agent_card_url)) {
      diagnostics.push(`${label} rejected: an entry with auth needs an agent_card_url on https or loopback`);
      continue;
    }
    loaded.push({
      name: entry.name,
      source,
      file,
      agentCardUrl: entry.agent_card_url,
      agentCardJson: entry.agent_card_json,
      auth: entry.auth,
      timeoutSeconds: entry.timeout ?? DEFAULT_TIMEOUT_SECONDS,
      capabilities: entry.capabilities ?? [],
      enabled: entry.enabled ?? true,
    });
  }

  // A name that occurs twice is dropped, with one diagnostic for the name: in one file, or in both files.
  const byName = new Map<string, A2aAgentEntry[]>();
  for (const agent of loaded) byName.set(agent.name, [...(byName.get(agent.name) ?? []), agent]);
  for (const [name, same] of byName) {
    if (same.length < 2) continue;
    const files = [...new Set(same.map((agent) => agent.file))];
    if (files.length === 1) {
      diagnostics.push(`entry "${name}" is defined ${same.length} times in ${files[0]}; remove the extra entries (all are dropped)`);
    } else {
      diagnostics.push(`entry "${name}" is defined in both ${projectFile} and ${userFile}; remove one (both are dropped)`);
    }
  }
  const agents = loaded.filter((agent) => (byName.get(agent.name)?.length ?? 0) < 2);
  return { agents, diagnostics };
}

/**
 * Resolve one secret value. Called at request time, not at load time, so a
 * `!command` runs again on every retry and returns a fresh credential.
 */
export async function resolveSecret(
  raw: string,
  source: SecretSource,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (raw.startsWith('$$') || raw.startsWith('!!')) return raw.slice(1);
  const variable = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw);
  if (variable) {
    if (source === 'project') throw new Error(`$${variable[1]} is not read from the project file; move the entry to the user file`);
    const value = env[variable[1]];
    if (value === undefined || value === '') throw new Error(`environment variable ${variable[1]} is not set`);
    return value;
  }
  if (isCommandValue(raw)) {
    if (source === 'project') throw new Error('!command values are not allowed in the project file');
    return runSecretCommand(raw.slice(1), env);
  }
  return raw;
}

function runSecretCommand(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  const windows = process.platform === 'win32';
  // cmd /s strips the outer pair of quotes; the command is passed verbatim so Node does not escape the quotes inside it.
  const [file, args] = windows
    ? ['cmd', ['/d', '/s', '/c', `"${command}"`]]
    : ['/bin/sh', ['-c', command]];
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: COMMAND_TIMEOUT_MS, windowsHide: true, windowsVerbatimArguments: windows }, (error, stdout) => {
      if (error) {
        // The command text is not echoed: it may contain a secret.
        reject(new Error(`!command for a secret value failed (exit ${String(error.code ?? 'unknown')})`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export function findAgent(registry: A2aRegistry, name: string): A2aAgentEntry | undefined {
  return registry.agents.find((agent) => agent.name === name);
}

/** Write `enabled` for a named entry into the file that defines it. Other fields are kept as they are. */
export function setAgentEnabled(
  registry: A2aRegistry,
  name: string,
  enabled: boolean,
): { ok: true; file: string } | { ok: false; reason: string } {
  const agent = findAgent(registry, name);
  if (!agent) return { ok: false, reason: `no agent named "${name}"` };
  // The loader drops a null element and keeps the others, so a null must not stop the search.
  const raw = JSON.parse(readFileSync(agent.file, 'utf8')) as Array<Record<string, unknown> | null>;
  const matches = raw.filter((item): item is Record<string, unknown> => item?.name === name);
  if (matches.length === 0) return { ok: false, reason: `"${name}" is not in ${agent.file}` };
  // The loader drops a name that occurs twice, so which copy would change is ambiguous: refuse instead of picking one.
  if (matches.length > 1) {
    return { ok: false, reason: `"${name}" appears ${matches.length} times in ${agent.file}; remove the extra entries` };
  }
  const [entry] = matches;
  entry.enabled = enabled;
  writeFileSync(agent.file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return { ok: true, file: agent.file };
}
