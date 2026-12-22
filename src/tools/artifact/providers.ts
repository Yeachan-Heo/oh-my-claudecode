/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 *
 * Cloudflare Pages is registered only while `omc publish` is on and its credentials are set. Without it, a
 * published session could not be removed from OMC: its receipt names a provider that nothing registers.
 */

import type { ArtifactProvider, ArtifactProviders } from './core.js';
import { cloudflareProvider } from './cloudflare.js';
import { cloudflarePagesSettings, createCloudflarePagesProvider, publishSwitchOn } from './cloudflare-pages.js';
import { s3Provider } from './s3.js';
import { vercelProvider } from './vercel.js';

function cloudflarePagesProvider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined {
  if (!publishSwitchOn(env)) return undefined;
  const settings = cloudflarePagesSettings(env);
  if (settings.accountId === undefined || settings.apiToken === undefined) return undefined;
  const provider = createCloudflarePagesProvider({ env, fetchFn: fetch });
  // The tool path reads and removes only. Publishing goes through `omc publish`, which masks secrets and asks for consent.
  return {
    ...provider,
    async publish() {
      throw new Error('Cloudflare Pages publishes only through omc publish: set OMC_PUBLISH=1 and run `omc publish <session-id> --yes`.');
    },
  };
}

export function artifactProviders(env: NodeJS.ProcessEnv): ArtifactProviders {
  const providers: Record<string, ArtifactProvider> = {};
  for (const provider of [s3Provider(env), vercelProvider(env), cloudflareProvider(env), cloudflarePagesProvider(env)]) {
    if (provider !== undefined) providers[provider.id] = provider;
  }
  return providers;
}
