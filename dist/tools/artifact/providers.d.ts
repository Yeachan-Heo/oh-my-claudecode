/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 */
import type { ArtifactProviders } from './core.js';
export declare function artifactProviders(env: NodeJS.ProcessEnv): ArtifactProviders;
