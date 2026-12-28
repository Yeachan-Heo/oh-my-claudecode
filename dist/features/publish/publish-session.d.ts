import type { SessionTarget } from '../session-artifacts.js';
export interface PublishSessionInput {
    readonly projectRoot: string;
    readonly sessionId: string;
    /** The Claude transcripts of the project, as `listProjectTranscripts` returns them. */
    readonly targets: readonly SessionTarget[];
    /** `--yes`: the user accepts that the session becomes public. Without it nothing is sent. */
    readonly confirm: boolean;
    readonly env: NodeJS.ProcessEnv;
    readonly fetchFn: typeof fetch;
}
export interface PublishSessionResult {
    readonly exitCode: number;
    readonly lines: readonly string[];
}
/** The artifact ID of a session: `session-` and the session ID in lowercase, with other characters as hyphens. */
export declare function sessionArtifactId(sessionId: string): string;
/**
 * Renders one session to a static page and publishes it through the artifact core. Exit codes: 0 published or
 * recorded locally, 1 refused or failed, 2 not confirmed (nothing was sent). Without `--yes` the page is rendered,
 * checked by the same refusal as the publish (so both paths reach the same outcome) and kept for the user to read.
 */
export declare function publishSession(input: PublishSessionInput): Promise<PublishSessionResult>;
