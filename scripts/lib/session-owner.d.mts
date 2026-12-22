export function sessionOwnerProbeMs(platform?: string): number;

export const SESSION_OWNER_PROBE_MS: number;

export type SessionOwnership = 'off' | 'observe' | 'enforce';
export type ClaimResult = 'claimed' | 'held' | 'unknown' | 'invalid';
export type OwnerCheck = 'own' | 'foreign' | 'unknown' | 'invalid';

export interface SessionOwnerOptions {
  /** Start identity probe of a PID, bounded by the timeout in milliseconds. Defaults to the cache-occupancy identity. */
  probe?: (pid: number, timeoutMs: number) => string | null;
}

export function resolveHostPid(env?: NodeJS.ProcessEnv): number;
export function ownershipMode(env?: NodeJS.ProcessEnv): SessionOwnership;
export function claimSession(sessionId: string, pid: number, startIdentity: string | null, options?: SessionOwnerOptions): ClaimResult;
export function checkOwner(sessionId: string, pid: number, options?: SessionOwnerOptions): OwnerCheck;
export function releaseSession(sessionId: string, pid: number): boolean;
