/**
 * The artifact tools: artifact_publish, artifact_list and artifact_delete. They belong to the opt-in group `artifact`
 * (OMC_ENABLE_TOOLS=artifact) and publish to a public URL, so publishing needs confirm_public: true.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
import { type ArtifactProviders } from './artifact/core.js';
export interface ArtifactToolDeps {
    readonly providers: ArtifactProviders;
    /** The project root. Defaults to the working directory's project root. */
    readonly root?: string;
}
/** The three artifact tools. Errors come back as isError text with credential-shaped tokens masked. */
export declare function artifactTools(deps: ArtifactToolDeps): ToolDef[];
