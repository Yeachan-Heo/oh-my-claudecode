/**
 * The providers that the environment configures. A provider with no settings is not registered, so its name
 * is refused by artifact_publish with the list of the configured ones.
 *
 * Cloudflare Pages is registered whenever its credentials are set, with or without OMC_PUBLISH: a published session
 * can still be read and removed with the switch off. Publishing needs the switch; `omc publish` enforces it.
 */
import type { ArtifactProviders } from './core.js';
export declare function artifactProviders(env: NodeJS.ProcessEnv): ArtifactProviders;
