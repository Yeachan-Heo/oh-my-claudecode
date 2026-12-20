export const NAME_PATTERN: RegExp;
export const KINDS: readonly string[];
export const NONCE_TTL_MS: number;
export const POLICIES: readonly string[];

export class SecretError extends Error {}

export type SecretKind = 'protected' | 'env';
export type OpPolicy = 'auto' | 'approve' | 'deny';

export interface SecretMetadata {
  name: string;
  kind: SecretKind | 'op';
  allowedHosts: string[];
  updatedAt: string;
  /** 1Password items only. */
  policy?: OpPolicy;
  /** 1Password items only: the end of the current grant, or null. */
  grantUntil?: string | null;
}

export interface SecretEntry extends SecretMetadata {
  /** Stored values only: a 1Password item keeps none. */
  value?: string;
  source?: 'op';
  ref?: string;
  grantTtlHours?: number;
}

export type NonceTarget = { source: 'env'; value: string } | { source: 'op'; ref: string };

export interface SecretRequest {
  name: string;
  reason: string;
  allowedHosts: string[];
  requestedAt: string;
}

export type SecretRequestState =
  | ({ state: 'stored' } & SecretMetadata)
  | { state: 'pending'; name: string; command: string };

export function secretsDir(env?: Record<string, string | undefined>): string;
export function readStore(dir: string): {
  version: number;
  entries: SecretEntry[];
  requests: SecretRequest[];
  nonces: Array<{ name: string; digest: string; expiresAt: number }>;
};
export function withLock<T>(lock: string, action: () => T): T;
export function validateName(name: string): string;
export function normalizeHosts(hosts: readonly string[] | undefined): string[];
export function setSecret(
  dir: string,
  input: { name: string; kind?: string; value: string; allowedHosts?: readonly string[] },
  now?: number,
): SecretMetadata;
export function listSecrets(dir: string): SecretMetadata[];
export function deleteSecret(dir: string, name: string): boolean;
export function requestSecret(
  dir: string,
  input: { name: string; reason?: string; allowedHosts?: readonly string[] },
  now?: number,
): SecretRequestState;
export function setOpItem(
  dir: string,
  input: { name: string; ref: string; policy: OpPolicy | string; grantTtlHours?: number; allowedHosts?: readonly string[] },
  now?: number,
): SecretMetadata;
export function grantOp(dir: string, name: string, now?: number): SecretMetadata;
export function grantActive(entry: SecretEntry, now?: number): boolean;
export function issueNonce(dir: string, name: string, now?: number): string;
export function redeemNonce(dir: string, name: string, nonce: string, now?: number): string;
export function redeemNonceTarget(dir: string, name: string, nonce: string, now?: number): NonceTarget;
export function loadEntries(dir: string): SecretEntry[];
export function listRequests(dir: string): SecretRequest[];
