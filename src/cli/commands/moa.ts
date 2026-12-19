/**
 * `omc moa list`: the mixture-of-agents presets of the selected provider profile.
 * The logic lives in scripts/provider/lib (CommonJS); this file only loads it and prints the result.
 */

import { createRequire } from 'node:module';

export const MOA_HELP = `omc moa - mixture-of-agents presets of the provider proxy

Usage:
  omc moa list [--json]   Show the presets of the selected provider profile

A preset is served as model claude-moa-<preset> when the proxy runs with OMC_MOA=1.
`;

interface MoaPresetListing {
  name: string;
  enabled: boolean;
  default: boolean;
  references: string[];
  aggregator: string;
  fanout: string;
}

interface MoaListing {
  enabled: boolean;
  presets: MoaPresetListing[];
  warning: string;
}

interface ProviderLibraries {
  loadProfile(env: NodeJS.ProcessEnv): { profile: unknown };
  describePresets(profile: unknown, env: NodeJS.ProcessEnv): MoaListing;
}

const require = createRequire(import.meta.url);
const libraries = {
  profile: require('../../../scripts/provider/lib/profile.cjs') as Pick<ProviderLibraries, 'loadProfile'>,
  moa: require('../../../scripts/provider/lib/moa.cjs') as Pick<ProviderLibraries, 'describePresets'>,
};

function formatListing(listing: MoaListing): string {
  const lines = [`OMC_MOA: ${listing.enabled ? 'enabled' : 'disabled (set OMC_MOA=1 on the provider proxy to serve these models)'}`];
  if (listing.presets.length === 0) {
    lines.push('no mixture-of-agents presets in this profile');
  } else {
    lines.push('presets:');
    for (const preset of listing.presets) {
      const flags = [preset.default ? 'default' : '', preset.enabled ? '' : 'disabled'].filter(Boolean).join(', ');
      lines.push(
        `  claude-moa-${preset.name}${flags ? ` (${flags})` : ''}  references: ${preset.references.join(', ')}  aggregator: ${preset.aggregator}  fanout: ${preset.fanout}`,
      );
    }
  }
  lines.push(`warning: ${listing.warning}`);
  return `${lines.join('\n')}\n`;
}

export function moaCommand(args: readonly string[]): void {
  if (args.length === 0 || args[0] !== 'list' || args.slice(1).some((arg) => arg !== '--json')) {
    process.stdout.write(MOA_HELP);
    process.exitCode = args.length === 0 ? 0 : 2;
    return;
  }
  let listing: MoaListing;
  try {
    listing = libraries.moa.describePresets(libraries.profile.loadProfile(process.env).profile, process.env);
  } catch (error) {
    process.stderr.write(`omc moa: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(listing)}\n` : formatListing(listing));
}
