export const NAME_PATTERN: RegExp;
export const KINDS: readonly string[];
export const NONCE_TTL_MS: number;

export class SecretError extends Error {}

export type SecretKind = 'protected' | 'env';

export interface SecretMetadata {
  name: string;
  kind: SecretKind;
  allowedHosts: string[];
  updatedAt: string;
}

export interface SecretEntry extends SecretMetadata {
  value: string;
}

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
export function issueNonce(dir: string, name: string, now?: number): string;
export function redeemNonce(dir: string, name: string, nonce: string, now?: number): string;
export function loadEntries(dir: string): SecretEntry[];
export function listRequests(dir: string): SecretRequest[];
