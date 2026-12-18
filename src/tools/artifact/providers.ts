/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 */

import type { OptInEnv } from '../opt-in-tools.js';
import type { ArtifactProvider, ArtifactProviders } from './core.js';
import { s3Provider } from './s3.js';

export function artifactProviders(env: OptInEnv): ArtifactProviders {
  const providers: Record<string, ArtifactProvider> = {};
  const s3 = s3Provider(env);
  if (s3 !== undefined) providers[s3.id] = s3;
  return providers;
}
