/**
 * `omc doctor providers`: one health table for the providers OMC can drive: the /team CLI providers,
 * the profiles of providers.jsonc, the copilot CLI when OMC_COPILOT_CLI=1 and Jev when it is enabled.
 *
 * Only an explicit call runs it. It reads files, runs each provider CLI with `--version`, and runs
 * `claude auth status` (3 s limit, its output is not printed). With OMC_CODEX_DISCOVERY=1 it asks the codex
 * app-server for its model list and account state (3 s limit; no model call; see codex-model-discovery).
 * It sends no model request.
 * It never reads a key value: a profile shows only which key source it names. The table exits 0
 * whatever it finds; a config that cannot be loaded exits 1, as `omc doctor team-routing` does.
 */

import { resolveExternalModel } from '../../team/stage-router.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { colors } from '../utils/formatting.js';
import { loadConfig } from '../../config/loader.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { parseJevCore, isJevEnabled } from '../../hooks/jev/config.js';
import { apiKeyIsSet, jevProjectDir, keyCheckedWarning } from './jev-status.js';
import { codexDiscoveryTimeoutMs, codexModelListed, discoverCodexModels } from '../../lib/codex-model-discovery.js';
import { probeCli, probeTeamCli, runResolvedCli, type CliProbeResult } from '../../team/cli-detection.js';
import { getCliBinaryName, getContract, resolveDefaultWorkerModel } from '../../team/model-contract.js';
import { parseJsonc } from '../../utils/jsonc.js';
import {
  type PluginConfig,
  type TeamRoleAssignmentSpec,
  type TeamRoleProvider,
} from '../../shared/types.js';
import { isKnownProvider, listKnownProviders } from '../../team/providers.js';

export type ProviderStatus = 'ok' | 'missing' | 'below_floor' | 'blocked';

export interface ProviderRow {
  provider: string;
  kind: 'cli' | 'profile' | 'copilot' | 'jev';
  status: ProviderStatus;
  auth: string;
  model: string;
  cost: 'included' | 'paid' | 'unknown';
  version: string;
  gateway?: 'running' | 'stopped';
  /**
   * codex only, set when OMC_CODEX_DISCOVERY=1: whether the row's model is in the account's list. Null when no list
   * was obtained; absent when codex was not asked.
   */
  modelListed?: boolean | null;
}

/** A repair line. Lower rank is shown first: login, then version floor, then a missing optional CLI. */
export interface Fix {
  rank: number;
  text: string;
}

const AUTH_TIMEOUT_MS = 3000;
const CODEX_DISCOVERY_MAX_MS = 3000;
const VERSION_PATTERN = /(\d+)\.(\d+)(?:\.(\d+))?/;
const MAX_FIXES = 3;

// Commands that log a CLI in, per provider. A provider without an entry has no known login command.
const LOGIN_COMMAND: Partial<Record<TeamRoleProvider, string>> = {
  claude: 'claude auth login',
  codex: 'codex login',
  cursor: 'cursor-agent login',
};

const nonEmpty = (value: string | undefined): string | null => (value !== undefined && value.trim() !== '' ? value.trim() : null);

/** True when `version` (any text holding x.y[.z]) is below `floor` (x.y.z). Unreadable text is never below. */
export function versionBelow(version: string, floor: string): boolean {
  const have = VERSION_PATTERN.exec(version);
  const want = VERSION_PATTERN.exec(floor);
  if (!have || !want) return false;
  for (let i = 1; i <= 3; i += 1) {
    const a = Number(have[i] ?? 0);
    const b = Number(want[i] ?? 0);
    if (a !== b) return a < b;
  }
  return false;
}

/** Login state of claude from `claude auth status`: exit 0 is logged in (JSON), anything else is not. */
function claudeAuth(path: string): string {
  const run = runResolvedCli(path, ['auth', 'status'], AUTH_TIMEOUT_MS);
  if (run.error || run.signal) return 'unknown';
  if (run.status !== 0) return 'none';
  try {
    const doc = JSON.parse(String(run.stdout ?? '')) as { authMethod?: unknown; loginExpiresAt?: unknown };
    const expires = typeof doc.loginExpiresAt === 'string' ? Date.parse(doc.loginExpiresAt) : NaN;
    if (Number.isFinite(expires) && expires <= Date.now()) return 'expired';
    return typeof doc.authMethod === 'string' && doc.authMethod !== '' ? doc.authMethod : 'unknown';
  } catch {
    return 'unknown';
  }
}

function cliAuth(provider: TeamRoleProvider, probe: CliProbeResult): string {
  switch (provider) {
    case 'claude':
      return probe.found && probe.path ? claudeAuth(probe.path) : 'n/a';
    case 'codex':
      if (existsSync(join(homedir(), '.codex', 'auth.json'))) return 'oauth';
      return nonEmpty(process.env.OPENAI_API_KEY) ? 'env_key' : 'none';
    case 'cursor':
      // cursor-agent keeps its own login (`cursor-agent login`), which is not read here, so an unset key is not 'none'.
      return nonEmpty(process.env.CURSOR_API_KEY) ? 'env_key' : 'unknown';
    default:
      // The login state of gemini, grok and antigravity is not known from their documentation yet.
      return 'unknown';
  }
}

function modelOf(provider: TeamRoleProvider, cfg: PluginConfig): string {
  const specs = Object.values(cfg.team?.roleRouting ?? {}) as Array<TeamRoleAssignmentSpec | undefined>;
  const routed = specs.find((spec) => spec?.provider === provider && nonEmpty(spec.model) !== null);
  // A tier name (HIGH, MEDIUM, LOW) is the model the worker runs with, so it is resolved here the way the stage router resolves it.
  if (provider === 'codex' && routed) return resolveExternalModel('codex', routed.model, cfg);
  return nonEmpty(routed?.model) ?? resolveDefaultWorkerModel(provider, process.env, cfg.externalModels?.defaults) ?? '-';
}

async function cliRow(provider: TeamRoleProvider, cfg: PluginConfig, projectDir: string): Promise<{ row: ProviderRow; fixes: Fix[] }> {
  const probe = probeTeamCli(provider);
  const auth = cliAuth(provider, probe);
  const version = nonEmpty(probe.version) ?? '';
  const floor = cfg.team?.providerMinVersions?.[provider];
  const fixes: Fix[] = [];

  let status: ProviderStatus = 'ok';
  if (provider !== 'claude' && isExternalLLMDisabled(projectDir)) {
    // The security policy refuses the contract and the probe, so there is nothing to install or log in to.
    status = 'blocked';
  } else if (!probe.found) {
    status = 'missing';
    fixes.push({ rank: 2, text: getContract(provider).installInstructions });
  } else {
    if (floor && version && versionBelow(version, floor)) {
      status = 'below_floor';
      fixes.push({ rank: 1, text: `update ${getCliBinaryName(provider)} to ${floor} or newer (team.providerMinVersions.${provider})` });
    }
    const login = LOGIN_COMMAND[provider];
    if (login && (auth === 'expired' || auth === 'none')) fixes.push({ rank: 0, text: login });
  }

  const row: ProviderRow = {
    provider,
    kind: 'cli',
    status,
    auth,
    model: modelOf(provider, cfg),
    cost: cfg.team?.providerBilling?.[provider] ?? 'unknown',
    version: version || '-',
  };
  if (provider === 'codex' && process.env.OMC_CODEX_DISCOVERY === '1') {
    const timeoutMs = Math.min(codexDiscoveryTimeoutMs(), CODEX_DISCOVERY_MAX_MS);
    row.modelListed = probe.found ? codexModelListed(await discoverCodexModels({ binary: probe.path, timeoutMs }), row.model) : null;
  }
  return { row, fixes };
}

// muse is an `omc ask` provider that /team does not route, so the table lists it beside the team providers.
const ASK_ONLY_CLI_PROVIDERS = ['muse'];

/** A row for an ask-only CLI. Only presence and version are probed, because its login and model sources are not known. */
function askOnlyRow(name: string, projectDir: string): { row: ProviderRow; fixes: Fix[] } {
  const probe = probeCli(name);
  return {
    row: {
      provider: name,
      kind: 'cli',
      // `omc ask` refuses every provider but claude when external LLMs are disabled.
      status: isExternalLLMDisabled(projectDir) ? 'blocked' : probe.found ? 'ok' : 'missing',
      auth: 'unknown',
      model: '-',
      cost: 'unknown',
      version: nonEmpty(probe.version) ?? '-',
    },
    fixes: [],
  };
}

/** Whether the process of a gateway state directory is alive: pid and port files valid, signal 0 accepted. */
function gatewayRunning(dir: string): boolean {
  const pid = readInteger(join(dir, 'proxy.pid'));
  const port = readInteger(join(dir, 'proxy.port'));
  if (!Number.isInteger(pid) || pid < 2 || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readInteger(file: string): number {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return /^\d+$/.test(text) ? parseInt(text, 10) : NaN;
  } catch {
    return NaN;
  }
}

function expandHome(value: string): string {
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
}

/** The file that providers.jsonc is read from, the same choice the provider launcher makes. */
function profilesFile(): string {
  const explicit = nonEmpty(process.env.OMC_PROVIDER_PROFILES_FILE);
  if (explicit) return resolve(expandHome(explicit));
  const configHome = nonEmpty(process.env.XDG_CONFIG_HOME) ?? join(nonEmpty(process.env.HOME) ?? homedir(), '.config');
  return join(configHome, 'claude-omc', 'providers.jsonc');
}

/** The first key source a profile names, or the account count. The key itself is never read. */
function keySourceOf(profile: Record<string, unknown>): string {
  const apiKey = profile.apiKey;
  if (apiKey && typeof apiKey === 'object' && !Array.isArray(apiKey)) {
    return Object.keys(apiKey)[0] ?? 'missing';
  }
  if (Array.isArray(profile.accounts) && profile.accounts.length > 0) return `accounts:${profile.accounts.length}`;
  return 'missing';
}

function modelIdOf(profile: Record<string, unknown>): string {
  const models = profile.models as Record<string, unknown> | undefined;
  if (!models || typeof models !== 'object') return '-';
  const tier = typeof models.default === 'string' ? models.default : 'sonnet';
  const entry = models[tier] as { id?: unknown } | undefined;
  return entry && typeof entry.id === 'string' ? entry.id : '-';
}

/** One row per profile in providers.jsonc, or one row naming the file when it cannot be read. */
function profileRows(): ProviderRow[] {
  const file = profilesFile();
  if (!existsSync(file)) return [];
  let doc: unknown;
  try {
    doc = parseJsonc(readFileSync(file, 'utf8'));
  } catch {
    return [{ provider: basename(file), kind: 'profile', status: 'missing', auth: 'unreadable', model: '-', cost: 'unknown', version: '-' }];
  }
  const profiles = (doc as { profiles?: unknown } | null)?.profiles;
  if (!profiles || typeof profiles !== 'object') return [];

  return Object.entries(profiles as Record<string, unknown>).map(([name, entry]): ProviderRow => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { provider: name, kind: 'profile', status: 'missing', auth: 'unreadable', model: '-', cost: 'unknown', version: '-' };
    }
    const profile = entry as Record<string, unknown>;
    const auth = keySourceOf(profile);
    const stateDir = nonEmpty(process.env.OMC_PROVIDER_STATE_DIR)
      ?? (typeof profile.stateDir === 'string' && nonEmpty(profile.stateDir) ? expandHome(profile.stateDir) : join(homedir(), '.omc', 'state', 'provider', name));
    const proxyDir = nonEmpty(process.env.OMC_PROVIDER_PROXY_DIR) ?? join(resolve(stateDir), 'proxy');
    return {
      provider: name,
      kind: 'profile',
      status: auth === 'missing' ? 'missing' : 'ok',
      auth,
      model: modelIdOf(profile),
      cost: 'unknown',
      version: '-',
      gateway: gatewayRunning(proxyDir) ? 'running' : 'stopped',
    };
  });
}

function copilotRow(projectDir: string): { row: ProviderRow; fixes: Fix[] } | null {
  if (process.env.OMC_COPILOT_CLI !== '1') return null;
  const probe = probeCli('copilot');
  const blocked = isExternalLLMDisabled(projectDir);
  return {
    row: {
      provider: 'copilot',
      kind: 'copilot',
      status: blocked ? 'blocked' : probe.found ? 'ok' : 'missing',
      auth: 'unknown',
      model: '-',
      cost: 'unknown',
      version: nonEmpty(probe.version) ?? '-',
    },
    fixes: blocked || probe.found ? [] : [{ rank: 2, text: 'install the GitHub Copilot CLI (copilot) on PATH, or unset OMC_COPILOT_CLI' }],
  };
}

function jevRow(projectDir: string): ProviderRow | null {
  const core = parseJevCore({ ...process.env, CLAUDE_PROJECT_DIR: projectDir });
  // The switch withholds a set key from a remote endpoint: the row stays, blocked, so the key is not reported as missing.
  if (!core.masterOff && core.endpointProfileReason === 'external_llm_disabled' && apiKeyIsSet(process.env)) {
    return { provider: 'jev', kind: 'jev', status: 'blocked', auth: 'key', model: '-', cost: 'unknown', version: '-' };
  }
  if (!isJevEnabled(core)) return null;
  return { provider: 'jev', kind: 'jev', status: 'ok', auth: core.apiKey !== null ? 'key' : 'loopback', model: '-', cost: 'unknown', version: '-' };
}

/** Repair lines in rank order, at most MAX_FIXES. */
export function rankFixes(fixes: Fix[]): string[] {
  return [...fixes].sort((a, b) => a.rank - b.rank).slice(0, MAX_FIXES).map((fix) => fix.text);
}

function listedNote(listed: boolean | null | undefined): string {
  if (listed === undefined) return '';
  if (listed === null) return ' (no list)';
  return listed ? ' (listed)' : ' (not listed)';
}

function printTable(rows: ProviderRow[]): void {
  const cellsOf = (row: ProviderRow): string[] => [
    row.provider,
    row.status,
    row.gateway ? `${row.auth} (gateway ${row.gateway})` : row.auth,
    `${row.model}${listedNote(row.modelListed)}`,
    row.cost,
    row.version,
  ];
  const header = ['Provider', 'Status', 'Auth', 'Model', 'Cost', 'Version'];
  const cells = rows.map(cellsOf);
  const widths = header.map((title, i) => Math.max(title.length, ...cells.map((line) => line[i].length)));
  const line = (values: string[]) => values.map((value, i) => value.padEnd(widths[i])).join('  ').trimEnd();
  console.log(line(header));
  for (const values of cells) console.log(line(values));
}

export async function doctorProvidersCommand(options: { json?: boolean }): Promise<number> {
  let cfg: PluginConfig;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error(`[OMC] Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // The security switch is read from the project anchor outside a session, as the Jev status reads it; a project file that cannot be parsed is named once.
  const projectDir = jevProjectDir(process.env, keyCheckedWarning(process.env));
  // A custom provider named like an ask-only CLI already has its team row.
  const cli = [
    ...(await Promise.all(listKnownProviders().map((provider) => cliRow(provider as TeamRoleProvider, cfg, projectDir)))),
    ...ASK_ONLY_CLI_PROVIDERS.filter((name) => !isKnownProvider(name)).map((name) => askOnlyRow(name, projectDir)),
  ];
  const copilot = copilotRow(projectDir);
  const jev = jevRow(projectDir);
  const rows = [
    ...cli.map((entry) => entry.row),
    ...profileRows(),
    ...(copilot ? [copilot.row] : []),
    ...(jev ? [jev] : []),
  ];
  const fixes = rankFixes([...cli.flatMap((entry) => entry.fixes), ...(copilot?.fixes ?? [])]);

  if (options.json) {
    console.log(JSON.stringify({ providers: rows, fixes }, null, 2));
  } else {
    console.log(colors.bold('Provider health: omc doctor providers'));
    printTable(rows);
    if (fixes.length === 0) {
      console.log(colors.green('\nNo fix needed.'));
    } else {
      console.log('');
      for (const text of fixes) console.log(`fix: ${text}`);
    }
  }
  return 0;
}
