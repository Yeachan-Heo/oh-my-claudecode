import type { PhotonLineConfig } from './imessage.js';

/**
 * Photon's cloud: a project id and secret to the project's dedicated iMessage lines, each with a gRPC address and a
 * short-lived token. The token endpoint is the one Photon's own SDK uses; the request shape follows the claude-mem
 * iMessage observer (src/integrations/imessage-observer/photon-cloud.ts, Apache-2.0). A shared line cannot see group
 * chats, so it is refused. The project secret is only sent to Photon and is never logged.
 */

export const PHOTON_CLOUD_URL = 'https://spectrum.photon.codes';

/** Tokens are renewed once 80% of their lifetime has passed. */
const RENEW_AT_FRACTION = 0.8;
const REQUEST_TIMEOUT_MS = 10_000;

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

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<FetchResponse>;

export interface CloudOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  now?: () => number;
}

/** A failed call to Photon. `fatal` means that retrying cannot help: bad credentials, no line, or a shared line. */
export class PhotonCloudError extends Error {
  readonly fatal: boolean;

  constructor(message: string, readonly status?: number, fatal?: boolean) {
    super(message);
    this.name = 'PhotonCloudError';
    this.fatal = fatal ?? (status === 401 || status === 403 || status === 404);
  }
}

export const SHARED_LINE_MESSAGE = 'Your Photon project uses a shared iMessage line. Shared lines cannot join'
  + ' group chats, so there is nothing for the observer to hear. Group chats need a dedicated line, which'
  + ' is part of Photon\'s Business plan.';

const defaultFetch: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

export async function issueImessageTokens(credentials: PhotonProjectCredentials, options: CloudOptions = {}): Promise<PhotonTokenData> {
  const doFetch = options.fetch ?? defaultFetch;
  const base = options.baseUrl ?? PHOTON_CLOUD_URL;
  const basic = Buffer.from(`${credentials.projectId}:${credentials.projectSecret}`).toString('base64');
  const response = await doFetch(`${base}/projects/${encodeURIComponent(credentials.projectId)}/imessage/tokens`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new PhotonCloudError('Photon did not accept the project id and secret. Run: omc observe setup imessage', response.status);
    }
    if (response.status === 404) {
      throw new PhotonCloudError('Photon has no iMessage line for this project yet. Add one on the Photon dashboard, then run setup again.', 404);
    }
    throw new PhotonCloudError(`Photon could not issue iMessage tokens (HTTP ${response.status}).`, response.status);
  }
  const body = await response.json() as { succeed?: boolean; data?: PhotonTokenData } | null;
  const data = body?.data;
  if (!body?.succeed || !data || (data.type !== 'shared' && data.type !== 'dedicated')) {
    // Retrying cannot fix an answer this version cannot read.
    throw new PhotonCloudError('Photon returned an answer the observer does not understand. Update the observer, then run: omc observe setup imessage', response.status, true);
  }
  return data;
}

/**
 * The project's dedicated lines, one listener config each. The token of a line is read at connect time and renewed
 * from Photon when the last one is close to expiry. Throws for a shared line.
 */
export async function dedicatedLines(credentials: PhotonProjectCredentials, options: CloudOptions = {}): Promise<PhotonLineConfig[]> {
  const now = options.now ?? Date.now;
  let data = await issueImessageTokens(credentials, options);
  let fetchedAt = now();
  let renewing: Promise<void> | undefined;
  const current = async (): Promise<PhotonTokenData> => {
    // A token without a usable lifetime is renewed every minute, rather than never.
    const lifetimeMs = Number.isFinite(data.expiresIn) && data.expiresIn > 0 ? data.expiresIn * 1000 * RENEW_AT_FRACTION : 60_000;
    if (now() - fetchedAt >= lifetimeMs) {
      // Lines that need a token at the same time share one request.
      renewing ??= issueImessageTokens(credentials, options)
        .then((fresh) => {
          data = fresh;
          fetchedAt = now();
        })
        .finally(() => {
          renewing = undefined;
        });
      await renewing;
    }
    return data;
  };
  const initial = data;
  if (initial.type === 'shared') throw new PhotonCloudError(SHARED_LINE_MESSAGE, undefined, true);
  return Object.keys(initial.auth).sort().map((id) => ({
    label: initial.numbers[id] ?? id,
    address: `${id}.imsg.photon.codes:443`,
    token: async () => {
      const fresh = await current();
      if (fresh.type !== 'dedicated' || !fresh.auth[id]) {
        throw new PhotonCloudError(`Photon no longer lists the line ${id}. Run: omc observe setup imessage`, undefined, true);
      }
      return fresh.auth[id];
    },
  }));
}
