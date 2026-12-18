/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 */

import type { OptInEnv } from '../opt-in-tools.js';
import type { ArtifactProvider, ArtifactProviders } from './core.js';
import { cloudflareProvider } from './cloudflare.js';
import { s3Provider } from './s3.js';
import { vercelProvider } from './vercel.js';

export function artifactProviders(env: OptInEnv): ArtifactProviders {
  const providers: Record<string, ArtifactProvider> = {};
  for (const provider of [s3Provider(env), vercelProvider(env), cloudflareProvider(env)]) {
    if (provider !== undefined) providers[provider.id] = provider;
  }
  return providers;
}
