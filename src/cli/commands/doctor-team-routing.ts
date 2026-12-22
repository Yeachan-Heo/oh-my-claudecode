/** Check configured team providers and report launch failures as diagnostic warnings. */

import { colors } from '../utils/formatting.js';
import { loadConfig } from '../../config/loader.js';
import { probeTeamCli } from '../../team/cli-detection.js';
import { getCliBinaryName } from '../../team/model-contract.js';
import { resolveRoleAssignment } from '../../team/stage-router.js';
import {
  codexWorkerHome,
  parseWorkerPermissionSwitch,
  readOnlyAgentRoles,
  type WorkerPermissionSwitch,
} from '../../team/worker-permissions.js';
import { codexMcpServers, restrictedSurfaceEnabled } from '../../../scripts/lib/restricted-surface.mjs';
import type { CliHome, TeamRoleProvider } from '../../shared/types.js';

interface ProviderProbe {
  provider: TeamRoleProvider;
  binary: string;
  found: boolean;
  path?: string;
  version?: string;
  error?: string;
}

function probeProvider(provider: TeamRoleProvider): ProviderProbe {
  return { provider, binary: getCliBinaryName(provider), ...probeTeamCli(provider) };
}

/** Providers that have a permission profile under the guarded and probe switches. */
const PROFILE_PROVIDERS: readonly TeamRoleProvider[] = ['claude', 'codex'];

/**
 * Permission posture of the team workers: the switch, the providers with a profile and the configured providers that
 * keep the bypass. The guarded profile of Claude uses acceptEdits until the owner host probe confirms auto mode.
 */
export function permissionPostureLines(
  mode: WorkerPermissionSwitch,
  providers: ReadonlySet<TeamRoleProvider>,
): string[] {
  if (mode === 'bypass') return ['permissions: bypass (all providers)'];
  const bypassed = [...providers].filter((provider) => !PROFILE_PROVIDERS.includes(provider)).sort();
  const line = `permissions: ${mode} (${PROFILE_PROVIDERS.join(', ')})${bypassed.length > 0 ? `; bypass: ${bypassed.join(', ')}` : ''}`;
  return mode === 'guarded' ? [line, 'claude guarded: acceptEdits, auto mode not probed'] : [line];
}

/**
 * Restricted surface of the read roles: for the default Codex home and for each read role whose account names another
 * home, one line with the Codex MCP servers that a read-only run switches off, then one line per server or config the
 * restriction skips. Empty when OMC_RESTRICTED_SURFACE=0. An unreadable Codex config is reported in the skipped lines; only
 * an explicit OMC_RESTRICTED_SURFACE=1 makes it an error line. A home that cannot be told is reported instead of counted.
 */
export function readRoleLines(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  if (!restrictedSurfaceEnabled(env, true)) return [];
  try {
    const cfg = loadConfig();
    const lines = codexRoleLines('read roles', env, undefined, cwd);
    for (const role of [...readOnlyAgentRoles()].sort()) {
      const assignment = resolveRoleAssignment(role as Parameters<typeof resolveRoleAssignment>[0], cfg);
      if (assignment.provider !== 'codex' || assignment.cliHome === undefined) continue;
      lines.push(...codexRoleLines(`read roles ${role} (account ${assignment.cliHome.account})`, env, assignment.cliHome, cwd));
    }
    return lines;
  } catch (err) {
    return [`read roles: ${err instanceof Error ? err.message : String(err)}`];
  }
}

function codexRoleLines(label: string, env: NodeJS.ProcessEnv, cliHome: CliHome | undefined, cwd: string): string[] {
  const home = codexWorkerHome(env, cliHome);
  if ('unknown' in home) return [`${label}: not switched off, the Codex home is unknown (${home.unknown})`];
  const { names, skipped } = codexMcpServers({ env: home.env, cwd });
  return [`${label}: mcp off (${names.length} codex servers)`, ...skipped.map((note) => `${label}: ${note}`)];
}

function collectConfiguredProviders(): Set<TeamRoleProvider> {
  const cfg = loadConfig();
  const providers = new Set<TeamRoleProvider>();
  // Always include claude so orchestrator presence is reported.
  providers.add('claude');

  const roleRouting = cfg.team?.roleRouting ?? {};
  for (const spec of Object.values(roleRouting)) {
    const provider = spec?.provider as TeamRoleProvider | undefined;
    if (provider === 'claude' || provider === 'codex' || provider === 'gemini' || provider === 'grok' || provider === 'cursor' || provider === 'antigravity') {
      providers.add(provider);
    }
  }
  return providers;
}

export async function doctorTeamRoutingCommand(options: { json?: boolean }): Promise<number> {
  let mode: WorkerPermissionSwitch;
  try {
    mode = parseWorkerPermissionSwitch(process.env.OMC_TEAM_WORKER_PERMISSIONS);
  } catch (err) {
    console.error(`[OMC] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let providers: Set<TeamRoleProvider>;
  try {
    providers = collectConfiguredProviders();
  } catch (err) {
    console.error(`[OMC] Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const probes = [...providers].map(probeProvider);
  const missing = probes.filter((p) => !p.found);
  // The read roles run the restricted surface only under guarded; bypass and probe launch them without it.
  const permissionLines = [...permissionPostureLines(mode, providers), ...(mode === 'guarded' ? readRoleLines() : [])];

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          probes,
          missing: missing.map((p) => p.provider),
          permissions: { mode, lines: permissionLines },
        },
        null,
        2,
      ),
    );
  } else {
    console.log(colors.bold('Team role routing — provider CLI probe'));
    for (const p of probes) {
      if (p.found) {
        const resolvedPath = p.path ? `: ${p.path}` : '';
        const version = p.version ? ` (${p.version})` : p.error ? ' (version unavailable)' : '';
        console.log(`  ${colors.green('✓')} ${p.provider}${resolvedPath}${version}`);
      } else {
        console.log(
          `  ${colors.yellow('⚠')} ${p.provider}: unavailable for /team workers — ${p.error ?? 'provider preflight failed'}`,
        );
      }
    }
    if (missing.length === 0) {
      console.log(colors.green('\nAll configured providers are available.'));
    } else {
      console.log(
        colors.yellow(
          `\n${missing.length} unavailable provider${missing.length === 1 ? '' : 's'}. Team startup fails if a worker selects an unavailable provider. Check its CLI setup or update team.roleRouting.`,
        ),
      );
    }
    for (const line of permissionLines) {
      console.log(line);
    }
  }

  // Never error on missing providers — AC-11 says warn, not error.
  return 0;
}
