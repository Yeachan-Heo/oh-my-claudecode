import type { PhotonLineConfig } from './imessage.js';
/**
 * Photon's cloud: a project id and secret to the project's dedicated iMessage lines, each with a gRPC address and a
 * short-lived token. The token endpoint is the one Photon's own SDK uses; the request shape follows the claude-mem
 * iMessage observer (src/integrations/imessage-observer/photon-cloud.ts, Apache-2.0). A shared line cannot see group
 * chats, so it is refused. The project secret is only sent to Photon and is never logged.
 */
export declare const PHOTON_CLOUD_URL = "https://spectrum.photon.codes";
export interface PhotonProjectCredentials {
    projectId: string;
    projectSecret: string;
}
interface SharedTokenData {
    type: 'shared';
    token: string;
    expiresIn: number;
}
interface DedicatedTokenData {
    type: 'dedicated';
    auth: Record<string, string>;
    numbers: Record<string, string | null>;
    expiresIn: number;
}
export type PhotonTokenData = SharedTokenData | DedicatedTokenData;
export interface FetchResponse {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
}
export type FetchLike = (url: string, init: {
    method: string;
    headers: Record<string, string>;
}) => Promise<FetchResponse>;
export interface CloudOptions {
    fetch?: FetchLike;
    baseUrl?: string;
    now?: () => number;
}
/** A failed call to Photon. `fatal` means that retrying cannot help: bad credentials, no line, or a shared line. */
export declare class PhotonCloudError extends Error {
    readonly status?: number | undefined;
    readonly fatal: boolean;
    constructor(message: string, status?: number | undefined, fatal?: boolean);
}
export declare const SHARED_LINE_MESSAGE: string;
export declare function issueImessageTokens(credentials: PhotonProjectCredentials, options?: CloudOptions): Promise<PhotonTokenData>;
/**
 * The project's dedicated lines, one listener config each. The token of a line is read at connect time and renewed
 * from Photon when the last one is close to expiry. Throws for a shared line.
 */
export declare function dedicatedLines(credentials: PhotonProjectCredentials, options?: CloudOptions): Promise<PhotonLineConfig[]>;
export {};
