/**
 * Cloudflare Pages as an artifact provider: Direct Upload through the REST API. The deployment request carries a
 * manifest of asset IDs (first 32 hex characters of BLAKE3(base64(bytes) + extension), per the Create a Pages
 * deployment reference). The assets are uploaded first through the upload-token calls that wrangler uses
 * (cloudflare/workers-sdk, packages/wrangler/src/pages/upload.ts, MIT/Apache-2.0). The publish flow follows
 * claude-code-router packages/electron/bundled-plugins/claude-design/index.cjs (MIT); the code is written for OMC.
 *
 * Without credentials nothing is sent: the publish returns a `local` status and the receipt records that.
 */
import type { ArtifactFile, ArtifactProvider } from './core.js';
export interface CloudflarePagesSettings {
    readonly accountId?: string;
    readonly apiToken?: string;
    readonly projectName?: string;
    readonly branch: string;
    /** OMC_PUBLISH_CREATE_PROJECT=1 lets a publish create a project that does not exist yet. */
    readonly createProject: boolean;
}
/** Whether `omc publish` is on: OMC_PUBLISH is exactly 1. */
export declare function publishSwitchOn(env: NodeJS.ProcessEnv): boolean;
export declare function cloudflarePagesSettings(env: NodeJS.ProcessEnv): CloudflarePagesSettings;
/** The asset ID of one file: BLAKE3 over its base64 text and its extension, first 32 hex characters. */
export declare function cloudflarePagesAssetId(file: Pick<ArtifactFile, 'path' | 'bytes'>): string;
export declare function createCloudflarePagesProvider(options: {
    env: NodeJS.ProcessEnv;
    fetchFn: typeof fetch;
}): ArtifactProvider;
