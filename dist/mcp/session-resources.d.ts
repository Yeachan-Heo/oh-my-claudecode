/**
 * Session transcripts of the current project as MCP resources (`omc-session://<uuid>`).
 *
 * Behind OMC_SESSION_RESOURCES=1. The host lists these resources after `@` and attaches one without
 * a model call. Only project transcripts are listed or read; the text is the slimmed session (see
 * slim.ts), redacted and capped at 32000 characters.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
/** A request for a session resource that does not name one of this project's sessions. */
export declare class SessionResourceError extends Error {
}
export declare function sessionResourcesEnabled(): boolean;
/** A transcript is read only when its real path stays inside its own project directory. */
export declare function isConfinedTranscript(filePath: string): boolean;
/**
 * The resources of this project's newest sessions, named by their title or first prompt. `projectDir` is the directory
 * Claude Code was started in (CLAUDE_PROJECT_DIR); its sessions are listed too when it is inside `projectRoot`.
 */
export declare function listSessionResources(projectRoot: string, projectDir?: string): Promise<{
    uri: string;
    name: string;
    mimeType: string;
}[]>;
/** The slimmed text of one session of this project, under a header that names it. Throws SessionResourceError. */
export declare function readSessionResource(projectRoot: string, uri: string, projectDir?: string): Promise<string>;
/** Registers the SDK 1.x list and read handlers. Call only when `resources` was declared in the capabilities. */
export declare function registerSessionResources(server: Server, projectRoot: string, projectDir?: string): void;
