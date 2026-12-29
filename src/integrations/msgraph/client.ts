/**
 * Microsoft Graph client for the msgraph channel source and the `omc msgraph` commands. It takes an application token
 * with the client credentials flow and calls the v1.0 endpoints. `fetch` is a parameter, so tests answer it with
 * fakes. A secret never appears in an error message.
 */

import { BlockList, isIP } from 'node:net';

export const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const LOGIN_BASE_URL = 'https://login.microsoftonline.com';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const HOUR_MS = 3_600_000;
/** A subscription is created with this lifetime, under the 72-hour limit for transcript subscriptions. */
export const SUBSCRIPTION_LIFETIME_MS = 70 * HOUR_MS;
/** `maintain` renews a subscription that expires within this window. */
export const RENEW_WITHIN_MS = 24 * HOUR_MS;
/** A token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 60_000;
/** The timeout of one Graph call. */
const JSON_TIMEOUT_MS = 30_000;
/** The timeout of a recording download, which can be large. */
const RECORDING_TIMEOUT_MS = 10 * 60_000;
/** A recording above this size is refused before it is stored. */
export const MAX_RECORDING_BYTES = 1024 ** 3;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface GraphCredentials {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface GraphSubscription {
  id: string;
  resource?: string;
  notificationUrl?: string;
  expirationDateTime: string;
}

export interface NewSubscription {
  resource: string;
  notificationUrl: string;
  /** Graph sends lifecycle events here. Subscriptions longer than one hour on Teams resources require it. */
  lifecycleNotificationUrl: string;
  clientState: string;
  expirationDateTime: string;
}

export interface GraphClient {
  tokenHealth(): Promise<{ expiresAt: string }>;
  createSubscription(input: NewSubscription): Promise<GraphSubscription>;
  listSubscriptions(): Promise<GraphSubscription[]>;
  updateSubscriptionExpiration(id: string, expirationDateTime: string): Promise<GraphSubscription>;
  /**
   * The transcript text (WebVTT, or plain text when speaker attribution is off), or null when Graph has no content for it (yet). An application token reads a meeting only
   * through the user who organized it, so the path names that user.
   */
  transcriptContent(userId: string, meetingId: string, transcriptId: string): Promise<string | null>;
  /** The contentCorrelationId of the recording, which links it to the transcript of the same call. */
  recordingCorrelationId(userId: string, meetingId: string, recordingId: string): Promise<string | undefined>;
  /** The contentCorrelationId of every transcript of the meeting. */
  transcriptCorrelationIds(userId: string, meetingId: string): Promise<string[]>;
  /** The recording's bytes as a response to read as a stream. Refused when the size is known to be over the limit. */
  recordingContent(userId: string, meetingId: string, recordingId: string): Promise<Response>;
}

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

/** Reads the three app registration values. A refusal names the variable and never prints a value. */
export function readGraphCredentials(env: NodeJS.ProcessEnv): GraphCredentials {
  const tenantId = required(env, 'MSGRAPH_TENANT_ID');
  if (!/^[A-Za-z0-9.-]{1,255}$/.test(tenantId)) throw new Error('MSGRAPH_TENANT_ID must be a tenant id or a domain name');
  return {
    tenantId,
    clientId: required(env, 'MSGRAPH_CLIENT_ID'),
    clientSecret: required(env, 'MSGRAPH_CLIENT_SECRET'),
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export interface GraphClientOptions {
  credentials: GraphCredentials;
  fetch?: FetchLike;
  now?: () => number;
}

export function createGraphClient(options: GraphClientOptions): GraphClient {
  const { credentials } = options;
  const now = options.now ?? (() => Date.now());
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  let token: { value: string; expiresAt: number } | undefined;

  async function accessToken(): Promise<{ value: string; expiresAt: number }> {
    if (token && token.expiresAt - now() > TOKEN_MARGIN_MS) return token;
    const response = await fetchFn(`${LOGIN_BASE_URL}/${credentials.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        scope: GRAPH_SCOPE,
        grant_type: 'client_credentials',
      }).toString(),
    });
    if (!response.ok) throw new GraphError(`token request failed: HTTP ${response.status}${await errorCode(response)}`, response.status);
    const reply = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof reply.access_token !== 'string') throw new GraphError('token request returned no access token', response.status);
    const lifetimeSeconds = typeof reply.expires_in === 'number' ? reply.expires_in : 3600;
    token = { value: reply.access_token, expiresAt: now() + lifetimeSeconds * 1000 };
    return token;
  }

  async function request(
    method: string,
    url: string,
    body?: unknown,
    accept?: string,
    timeoutMs = JSON_TIMEOUT_MS,
  ): Promise<Response> {
    const { value } = await accessToken();
    const headers: Record<string, string> = { Authorization: `Bearer ${value}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (accept !== undefined) headers.Accept = accept;
    return fetchFn(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return {
    async tokenHealth() {
      const { expiresAt } = await accessToken();
      return { expiresAt: new Date(expiresAt).toISOString() };
    },

    async createSubscription(input) {
      const response = await request('POST', `${GRAPH_BASE_URL}/subscriptions`, {
        changeType: 'created',
        notificationUrl: input.notificationUrl,
        lifecycleNotificationUrl: input.lifecycleNotificationUrl,
        resource: input.resource,
        expirationDateTime: input.expirationDateTime,
        clientState: input.clientState,
      });
      await expectOk(response, 'create subscription');
      return (await response.json()) as GraphSubscription;
    },

    async listSubscriptions() {
      const subscriptions: GraphSubscription[] = [];
      let url: string | undefined = `${GRAPH_BASE_URL}/subscriptions`;
      while (url !== undefined) {
        // The token is sent only to Graph, so a next link that points elsewhere is refused.
        if (!url.startsWith(`${GRAPH_BASE_URL}/`)) throw new GraphError('list subscriptions: next link is not a Graph URL', 0);
        const response = await request('GET', url);
        await expectOk(response, 'list subscriptions');
        const page = (await response.json()) as { value?: GraphSubscription[]; '@odata.nextLink'?: string };
        subscriptions.push(...(page.value ?? []));
        url = page['@odata.nextLink'];
      }
      return subscriptions;
    },

    async updateSubscriptionExpiration(id, expirationDateTime) {
      const response = await request('PATCH', `${GRAPH_BASE_URL}/subscriptions/${encodeURIComponent(id)}`, { expirationDateTime });
      await expectOk(response, 'renew subscription');
      return (await response.json()) as GraphSubscription;
    },

    async transcriptContent(userId, meetingId, transcriptId) {
      const path = `${GRAPH_BASE_URL}/users/${encodeURIComponent(userId)}/onlineMeetings/${encodeURIComponent(meetingId)}/transcripts/${encodeURIComponent(transcriptId)}/content`;
      let response = await request('GET', `${path}?$format=text/vtt`, undefined, 'text/vtt');
      // A tenant that turns speaker attribution off refuses the VTT format. The same transcript comes back as plain text without it.
      if (response.status === 403 && (await innerErrorCode(response.clone())) === 'SpeakerAttributionNotAllowed') {
        response = await request('GET', path, undefined, 'application/vnd.microsoft.graph.transcript+text');
      }
      if (response.status === 404) return null;
      await expectOk(response, 'transcript content');
      return response.text();
    },

    async recordingCorrelationId(userId, meetingId, recordingId) {
      const response = await request(
        'GET',
        `${GRAPH_BASE_URL}/users/${encodeURIComponent(userId)}/onlineMeetings/${encodeURIComponent(meetingId)}/recordings/${encodeURIComponent(recordingId)}`,
      );
      await expectOk(response, 'get recording');
      const recording = (await response.json()) as { contentCorrelationId?: unknown };
      return typeof recording.contentCorrelationId === 'string' ? recording.contentCorrelationId : undefined;
    },

    async transcriptCorrelationIds(userId, meetingId) {
      const ids: string[] = [];
      let url: string | undefined = `${GRAPH_BASE_URL}/users/${encodeURIComponent(userId)}/onlineMeetings/${encodeURIComponent(meetingId)}/transcripts`;
      while (url !== undefined) {
        // The token is sent only to Graph, so a next link that points elsewhere is refused.
        if (!url.startsWith(`${GRAPH_BASE_URL}/`)) throw new GraphError('list transcripts: next link is not a Graph URL', 0);
        const response = await request('GET', url);
        await expectOk(response, 'list transcripts');
        const page = (await response.json()) as { value?: { contentCorrelationId?: unknown }[]; '@odata.nextLink'?: string };
        for (const item of page.value ?? []) {
          if (typeof item.contentCorrelationId === 'string') ids.push(item.contentCorrelationId);
        }
        url = page['@odata.nextLink'];
      }
      return ids;
    },

    async recordingContent(userId, meetingId, recordingId) {
      const response = await request(
        'GET',
        `${GRAPH_BASE_URL}/users/${encodeURIComponent(userId)}/onlineMeetings/${encodeURIComponent(meetingId)}/recordings/${encodeURIComponent(recordingId)}/content`,
        undefined,
        undefined,
        RECORDING_TIMEOUT_MS,
      );
      await expectOk(response, 'recording content');
      if (Number(response.headers.get('content-length') ?? 0) > MAX_RECORDING_BYTES) {
        throw new GraphError('recording is larger than 1 GiB', 413);
      }
      return response;
    },
  };
}

export interface RenewalResult {
  renewed: GraphSubscription[];
  /** Each failed renewal; the other subscriptions are still tried. */
  failed: { id: string; error: string }[];
}

/**
 * Renews every subscription of the app that expires within RENEW_WITHIN_MS of `nowMs`, to SUBSCRIPTION_LIFETIME_MS from
 * it. Nothing is scheduled here: the caller runs it from cron or a timer.
 */
export async function renewDueSubscriptions(client: GraphClient, nowMs: number): Promise<RenewalResult> {
  const newExpiry = new Date(nowMs + SUBSCRIPTION_LIFETIME_MS).toISOString();
  const result: RenewalResult = { renewed: [], failed: [] };
  for (const subscription of await client.listSubscriptions()) {
    const expires = Date.parse(subscription.expirationDateTime);
    if (!Number.isFinite(expires) || expires - nowMs > RENEW_WITHIN_MS) continue;
    try {
      result.renewed.push(await client.updateSubscriptionExpiration(subscription.id, newExpiry));
    } catch (error) {
      result.failed.push({ id: subscription.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** Addresses that a Graph notification URL must not use: loopback, private, link-local, and unique-local ranges. */
const NON_PUBLIC = new BlockList();
NON_PUBLIC.addSubnet('0.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('10.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('100.64.0.0', 10, 'ipv4');
NON_PUBLIC.addSubnet('127.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('169.254.0.0', 16, 'ipv4');
NON_PUBLIC.addSubnet('172.16.0.0', 12, 'ipv4');
NON_PUBLIC.addSubnet('192.168.0.0', 16, 'ipv4');
NON_PUBLIC.addSubnet('::', 128, 'ipv6');
NON_PUBLIC.addSubnet('::1', 128, 'ipv6');
NON_PUBLIC.addSubnet('fc00::', 7, 'ipv6');
NON_PUBLIC.addSubnet('fe80::', 10, 'ipv6');
/** Kept apart: a BlockList matches every IPv4 address against an IPv4-mapped IPv6 rule, so it cannot sit in NON_PUBLIC. */
const NON_PUBLIC_MAPPED = new BlockList();
NON_PUBLIC_MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6');

/**
 * True for an https URL whose host is not a name of this machine and not a loopback, private or link-local address.
 * It does not resolve names: DNS is the owner's responsibility, and Graph checks reachability itself.
 */
export function isPublicHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  const type = isIP(host);
  if (type === 0) return true;
  if (type === 4) return !NON_PUBLIC.check(host, 'ipv4');
  return !NON_PUBLIC.check(host, 'ipv6') && !NON_PUBLIC_MAPPED.check(host, 'ipv6');
}

async function expectOk(response: Response, what: string): Promise<void> {
  if (response.ok) return;
  throw new GraphError(`${what}: HTTP ${response.status}${await errorCode(response)}`, response.status);
}

/** The innerError code of a failed Graph response, or nothing. The message of the error is never copied. */
async function innerErrorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { innerError?: { code?: unknown } } };
    const code = body.error?.innerError?.code;
    return typeof code === 'string' ? code : '';
  } catch {
    return '';
  }
}

/** The Graph error code of a failed response, or nothing. The message of the error is never copied. */
async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    const code = typeof body.error === 'string' ? body.error : (body.error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? ` ${code.slice(0, 100)}` : '';
  } catch {
    return '';
  }
}
