/** Check configured team providers and report launch failures as diagnostic warnings. */

import { colors } from '../utils/formatting.js';
import { loadConfig } from '../../config/loader.js';
import { probeTeamCli } from '../../team/cli-detection.js';
import { getCliBinaryName } from '../../team/model-contract.js';
import type { TeamRoleProvider } from '../../shared/types.js';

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
  let providers: Set<TeamRoleProvider>;
  try {
    providers = collectConfiguredProviders();
  } catch (err) {
    console.error(`[OMC] Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const probes = [...providers].map(probeProvider);
  const missing = probes.filter((p) => !p.found);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          probes,
          missing: missing.map((p) => p.provider),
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
  }

  // Never error on missing providers — AC-11 says warn, not error.
  return 0;
}
