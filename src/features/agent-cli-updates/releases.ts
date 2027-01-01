/**
 * Where the latest version of each agent CLI is published. Claude Code has its own line in the session start and is not here.
 * A custom provider from `team.customProviders` has no source and is skipped by the caller.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolvePreflightBinaryPath } from '../../team/cli-detection.js';
import type { BuiltinAgentType } from '../../team/providers.js';
import { compareVersions } from '../../utils/semver-compare.js';

const RELEASE_TIMEOUT_MS = 5000;
const NPM_REGISTRY = 'https://registry.npmjs.org';
const CURSOR_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const ANTIGRAVITY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

const NPM_PACKAGES: Partial<Record<BuiltinAgentType, string>> = {
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
  blackbox: '@blackbox_ai/blackbox-cli',
};

const RELEASE_SOURCE_AGENTS: ReadonlySet<string> = new Set<BuiltinAgentType>([
  'codex',
  'gemini',
  'opencode',
  'blackbox',
  'cursor',
  'antigravity',
  'grok',
  'openhands',
]);

export interface ReleaseDeps {
  fetchText(url: string): Promise<string>;
  /** Stdout of `grok update --check --json`. */
  runGrokUpdateCheck(): Promise<string>;
}

const execFileAsync = promisify(execFile);

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.text();
}

async function runGrokUpdateCheck(): Promise<string> {
  const { stdout } = await execFileAsync(resolvePreflightBinaryPath('grok').path, ['update', '--check', '--json'], {
    timeout: RELEASE_TIMEOUT_MS,
    windowsHide: true,
  });
  return stdout;
}

export const defaultReleaseDeps: ReleaseDeps = { fetchText, runGrokUpdateCheck };

export function isReleaseSourceAgent(agent: string): boolean {
  return RELEASE_SOURCE_AGENTS.has(agent);
}

function npmBase(): string {
  return (process.env.OMC_UPDATE_REGISTRY_BASE?.trim() || NPM_REGISTRY).replace(/\/+$/, '');
}

function jsonField(text: string, path: string[]): string | undefined {
  let value: unknown = JSON.parse(text);
  for (const key of path) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === 'string' ? value : undefined;
}

async function npmLatest(packageName: string, deps: ReleaseDeps): Promise<string | undefined> {
  return jsonField(await deps.fetchText(`${npmBase()}/${packageName}/latest`), ['version']);
}

// Antigravity publishes one manifest per platform and architecture. Platforms without a manifest have no source.
function antigravityManifestUrl(): string | undefined {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : undefined;
  const platform = process.platform === 'darwin' || process.platform === 'linux' ? process.platform : undefined;
  if (!arch || !platform) return undefined;
  return `${ANTIGRAVITY_MANIFEST_BASE}/${platform}_${arch}.json`;
}

// The cursor entry of the ACP registry; its `agents` list of { id, version } entries is the assumed shape.
function cursorLatest(text: string): string | undefined {
  const agents: unknown = (JSON.parse(text) as { agents?: unknown }).agents;
  if (!Array.isArray(agents)) return undefined;
  const entry = agents.find((item): item is { id: string; version: string } => typeof item === 'object' && item !== null
    && (item as { id?: unknown }).id === 'cursor' && typeof (item as { version?: unknown }).version === 'string');
  return entry?.version;
}

// The last non-empty line of the Grok output is the JSON object with `latestVersion`.
function grokLatest(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return last === undefined ? undefined : jsonField(last, ['latestVersion']);
}

/**
 * The latest published version of an agent CLI, or undefined when the agent has no source on this platform. `installed` picks
 * the npm package of opencode: `opencode-ai` before 2.0.0, `@opencode/cli` from 2.0.0.
 * Throws when the source cannot be read; the caller keeps the previous data then.
 */
export async function latestRelease(agent: BuiltinAgentType, installed: string, deps: ReleaseDeps = defaultReleaseDeps): Promise<string | undefined> {
  const npmPackage = NPM_PACKAGES[agent];
  if (npmPackage) return npmLatest(npmPackage, deps);
  switch (agent) {
    case 'opencode':
      return npmLatest(compareVersions(installed, '2.0.0') >= 0 ? '@opencode/cli' : 'opencode-ai', deps);
    case 'cursor':
      return cursorLatest(await deps.fetchText(CURSOR_REGISTRY_URL));
    case 'antigravity': {
      const url = antigravityManifestUrl();
      return url ? jsonField(await deps.fetchText(url), ['version']) : undefined;
    }
    case 'grok':
      return grokLatest(await deps.runGrokUpdateCheck());
    case 'openhands':
      return jsonField(await deps.fetchText('https://pypi.org/pypi/openhands/json'), ['info', 'version']);
    default:
      return undefined;
  }
}
