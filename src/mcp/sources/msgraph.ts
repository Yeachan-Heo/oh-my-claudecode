/**
 * Microsoft Graph change notifications as a channel source. Graph posts notifications to a public HTTPS URL. A reverse
 * proxy terminates TLS and forwards them to this listener, which by default binds to loopback. Each accepted
 * notification is one durable channel event, so it waits in pending.jsonl until the model calls channel_ack.
 * The source runs only when OMC_CHANNEL_SOURCES names it, and it is a singleton: one session holds the port.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, BlockList, isIP } from 'node:net';
import { createGraphClient, readGraphCredentials, SUBSCRIPTION_LIFETIME_MS } from '../../integrations/msgraph/client.js';
import {
  enqueueTranscriptNotification,
  handleTranscriptNotification,
  parseTranscriptResource,
  resumeTranscriptJobs,
  TRANSCRIPT_RETRY_DELAYS_MS,
  type TranscriptDeps,
} from '../../integrations/msgraph/transcript.js';
import { type ChannelSourceContext, type ChannelSourceFactory, registerChannelSource } from '../channel-sources.js';

export interface MsgraphReceiverConfig {
  /** Graph echoes this value in every notification. A notification with another value is refused. */
  clientState: string;
  /** Resource names a notification may carry. An entry ending in `*` matches by prefix. */
  acceptedResources: readonly string[];
  /** Peers allowed to connect. Empty means any peer, which is allowed only with a loopback bind. */
  allowedCidrs: readonly string[];
  bind: string;
  port: number;
  path: string;
  maxBodyBytes: number;
}

export interface GraphNotification {
  id: string;
  resource: string;
  changeType: string;
}

/** A notice about a subscription itself, such as reauthorizationRequired. It names no resource. */
export interface GraphLifecycleNotification {
  subscriptionId: string;
  lifecycleEvent: string;
}

export interface MsgraphReceiverOptions {
  config: MsgraphReceiverConfig;
  /** Takes one notification. A rejection makes the receiver answer 5xx, so Graph sends the batch again. */
  onNotification: (notification: GraphNotification) => void | Promise<void>;
  /** Takes one lifecycle notification. Repeats are passed on: Graph asks again with the same content. */
  onLifecycle: (notification: GraphLifecycleNotification) => void | Promise<void>;
}

export interface MsgraphReceiver {
  readonly port: number;
  close(): Promise<void>;
}

const DEFAULT_BIND = '127.0.0.1';
const DEFAULT_PATH = '/msgraph';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
/** How many notification ids the receiver remembers to drop repeats. */
const DEDUP_CAPACITY = 5000;

/** Reads the receiver settings. Throws, naming the variable, when the source must not start. */
export function readReceiverConfig(env: NodeJS.ProcessEnv): MsgraphReceiverConfig {
  const clientState = env.OMC_MSGRAPH_CLIENT_STATE;
  if (!clientState) {
    throw new Error('OMC_MSGRAPH_CLIENT_STATE is not set: the msgraph source refuses notifications without a client state');
  }
  const acceptedResources = (env.OMC_MSGRAPH_ACCEPTED_RESOURCES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (acceptedResources.length === 0) throw new Error('OMC_MSGRAPH_ACCEPTED_RESOURCES is not set: list the resources to accept');
  const port = Number(env.OMC_MSGRAPH_PORT);
  if (!env.OMC_MSGRAPH_PORT || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('OMC_MSGRAPH_PORT must be a port number from 1 to 65535');
  }
  const bind = env.OMC_MSGRAPH_BIND || DEFAULT_BIND;
  const path = env.OMC_MSGRAPH_PATH || DEFAULT_PATH;
  if (!path.startsWith('/')) throw new Error('OMC_MSGRAPH_PATH must start with /');
  const allowedCidrs = parseCidrs(env.OMC_MSGRAPH_ALLOWED_CIDRS);
  if (!isLoopback(bind) && allowedCidrs.length === 0) {
    throw new Error('OMC_MSGRAPH_ALLOWED_CIDRS is required when OMC_MSGRAPH_BIND is not a loopback address');
  }
  return {
    clientState,
    acceptedResources,
    allowedCidrs,
    bind,
    port,
    path,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  };
}

/** Starts the HTTP listener. A notification passes the checks in order and reaches `onNotification` once per id. */
export function startReceiver(options: MsgraphReceiverOptions): Promise<MsgraphReceiver> {
  const { config, onNotification, onLifecycle } = options;
  const peers = config.allowedCidrs.length > 0 ? blockListOf(config.allowedCidrs) : undefined;
  const seen = new IdSet(DEDUP_CAPACITY);
  const counters = { accepted: 0, duplicates: 0, rejected: 0 };
  const reject = (res: ServerResponse, status: number, headers?: Record<string, string>): void => {
    counters.rejected += 1;
    res.writeHead(status, headers);
    res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.origin !== undefined) return reject(res, 403);
    if (!peerAllowed(peers, req.socket.remoteAddress)) return reject(res, 403);
    const url = new URL(req.url ?? '/', 'http://receiver.invalid');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ...counters }));
      return;
    }
    if (url.pathname !== config.path) {
      res.writeHead(404);
      res.end();
      return;
    }
    // Graph sends the validation token once, when the subscription is created. Echoing it proves the URL is ours.
    const validationToken = url.searchParams.get('validationToken');
    if (validationToken !== null) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(validationToken);
      return;
    }
    if (req.method === 'GET') return reject(res, 400);
    if (req.method !== 'POST') return reject(res, 405);

    const body = await readBody(req, config.maxBodyBytes);
    if (body === null) return reject(res, 413, { Connection: 'close' });
    const batch = parseNotifications(body, config.clientState);
    if (batch === 'forbidden') return reject(res, 403);
    if (batch === null) return reject(res, 400);
    const { notifications, lifecycle } = batch;
    if (notifications.some((item) => !acceptedResource(item.resource, config.acceptedResources))) return reject(res, 400);

    for (const notification of lifecycle) await onLifecycle(notification);
    for (const notification of notifications) {
      if (!seen.add(notification.id)) {
        counters.duplicates += 1;
        continue;
      }
      counters.accepted += 1;
      try {
        await onNotification(notification);
      } catch {
        // Not taken: the id is forgotten, so the redelivery is taken, and Graph gets a 5xx for this batch.
        seen.forget(notification.id);
        return reject(res, 500);
      }
    }
    res.writeHead(202);
    res.end();
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) reject(res, 500);
    });
  });
  return new Promise<MsgraphReceiver>((resolve, fail) => {
    server.once('error', fail);
    server.listen(config.port, config.bind, () => {
      server.off('error', fail);
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/**
 * Registers the source. It refuses to start, with a message, unless the receiver settings and the app registration are
 * complete. Events carry no sender, so the source is trusted: the clientState check is the authentication. A transcript
 * notification runs its transcript job; any other notification is one plain event.
 */
export function createMsgraphSource(env: NodeJS.ProcessEnv): ChannelSourceFactory {
  return async (ctx: ChannelSourceContext) => {
    const config = readReceiverConfig(env);
    const graph = createGraphClient({ credentials: readGraphCredentials(env) });
    const retryDelaysMs = env.OMC_MSGRAPH_TRANSCRIPT_RETRY === '1' ? TRANSCRIPT_RETRY_DELAYS_MS : [];
    const transcriptDeps: TranscriptDeps = {
      omcRoot: ctx.omcRoot,
      graph,
      env,
      retryDelaysMs,
      signal: ctx.signal,
      emit: (eventId, event) => ctx.emit({ eventId, content: event.content, meta: event.meta }),
    };
    const runTranscript = async (notification: GraphNotification): Promise<void> => {
      if (parseTranscriptResource(notification.resource)) {
        const outcome = await handleTranscriptNotification(notification, transcriptDeps);
        if (outcome === 'failed') {
          console.error(`[omc-channel] msgraph transcript of notification ${notification.id} failed; see msgraph/jobs.json`);
        }
      }
    };
    const receiver = await startReceiver({
      config,
      onNotification: async (notification) => {
        if (parseTranscriptResource(notification.resource)) {
          // The pending job is written before Graph gets 202, so a restart can resume it. A job can wait minutes between
          // retries, so it runs on its own and does not hold Graph's answer.
          enqueueTranscriptNotification(notification, ctx.omcRoot);
          runTranscript(notification).catch((error: unknown) => {
            console.error(`[omc-channel] msgraph notification failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          return;
        }
        // A plain notification gets 202 only once the channel has taken it; otherwise Graph sends it again.
        const delivered = await ctx.emit({
          eventId: notification.id,
          content: `Microsoft Graph ${notification.changeType} notification for ${notification.resource}`,
          meta: { change_type: notification.changeType },
        });
        if (!delivered) throw new Error(`the channel did not take notification ${notification.id}`);
      },
      onLifecycle: async ({ subscriptionId, lifecycleEvent }) => {
        if (lifecycleEvent === 'reauthorizationRequired') {
          // Graph stops the notifications of a subscription that does not answer. A renewal also reauthorizes it. It runs on
          // its own, so Graph gets its 202 at once; Graph asks again when the renewal fails.
          graph
            .updateSubscriptionExpiration(subscriptionId, new Date(Date.now() + SUBSCRIPTION_LIFETIME_MS).toISOString())
            .catch((error: unknown) => {
              console.error(`[omc-channel] msgraph subscription ${subscriptionId} was not reauthorized: ${error instanceof Error ? error.message : String(error)}`);
            });
          return;
        }
        const delivered = await ctx.emit({
          eventId: randomUUID(),
          content: `Microsoft Graph reported ${lifecycleEvent} for subscription ${subscriptionId}: some notifications may be missing`,
          meta: { change_type: lifecycleEvent },
        });
        if (!delivered) throw new Error(`the channel did not take the ${lifecycleEvent} notice of subscription ${subscriptionId}`);
      },
    });
    if (ctx.signal.aborted) await receiver.close();
    else ctx.signal.addEventListener('abort', () => void receiver.close(), { once: true });
    // Transcript jobs left pending by an earlier process are resumed now that the source is listening again.
    void resumeTranscriptJobs(transcriptDeps).catch((error: unknown) => {
      console.error(`[omc-channel] msgraph transcript resume failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
}

registerChannelSource('msgraph', createMsgraphSource(process.env), { singleton: true, durable: true, trusted: true });

/** The body as text, or null when it is larger than the limit. The rest of a too-large body is read and dropped. */
function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', fail);
  });
}

interface NotificationBatch {
  notifications: GraphNotification[];
  lifecycle: GraphLifecycleNotification[];
}

/**
 * The change and lifecycle notifications of a batch, or 'forbidden' when a clientState is wrong or missing, or null when the body is not a
 * batch of well-formed notifications.
 */
function parseNotifications(body: string, clientState: string): NotificationBatch | 'forbidden' | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  const value = isRecord(raw) ? raw.value : undefined;
  if (!Array.isArray(value)) return null;
  const items: unknown[] = value;
  for (const item of items) {
    if (!isRecord(item)) return null;
    if (!sameSecret(item.clientState, clientState)) return 'forbidden';
  }
  const notifications: GraphNotification[] = [];
  const lifecycle: GraphLifecycleNotification[] = [];
  for (const item of items as Record<string, unknown>[]) {
    if (typeof item.lifecycleEvent === 'string') {
      if (typeof item.subscriptionId !== 'string' || item.subscriptionId.length === 0) return null;
      lifecycle.push({ subscriptionId: item.subscriptionId, lifecycleEvent: item.lifecycleEvent });
      continue;
    }
    const { id, resource, changeType } = item;
    if (typeof resource !== 'string' || typeof changeType !== 'string') return null;
    if (id !== undefined && id !== null && (typeof id !== 'string' || id.length === 0)) return null;
    notifications.push({ id: id ?? derivedId(item, resource, changeType), resource, changeType });
  }
  return { notifications, lifecycle };
}

/**
 * The id of a notification that Graph sent without one, as it does for transcripts. A redelivery gets the same id. An update
 * without an etag looks the same as the next update of its resource, so it gets a new id: a repeat is better than a loss.
 */
function derivedId(item: Record<string, unknown>, resource: string, changeType: string): string {
  const etag = isRecord(item.resourceData) ? item.resourceData['@odata.etag'] : undefined;
  if (changeType === 'updated' && etag === undefined) return randomUUID();
  return digest(JSON.stringify([item.subscriptionId, changeType, resource, etag])).toString('hex');
}

/**
 * Whether the list covers the resource. A transcript notification names the transcript under its organizer, not the resource
 * that was subscribed to, so an entry for a subscription that sends it covers it too.
 */
function acceptedResource(resource: string, accepted: readonly string[]): boolean {
  const names = [resource];
  const transcript = parseTranscriptResource(resource);
  if (transcript) {
    names.push(
      'communications/onlineMeetings/getAllTranscripts',
      `communications/onlineMeetings/${transcript.meetingId}/transcripts`,
      `users/${transcript.userId}/onlineMeetings/getAllTranscripts`,
    );
  }
  return accepted.some((entry) => names.some((name) => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : name === entry)));
}

/** Compares two secrets through their digests, so the comparison takes the same time for any length. */
function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  return timingSafeEqual(digest(given), digest(expected));
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopback(bind: string): boolean {
  return bind === 'localhost' || bind === '::1' || bind.startsWith('127.');
}

/** Parses `addr/prefix` entries. A malformed entry is named in the error. */
function parseCidrs(value: string | undefined): string[] {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const entry of entries) {
    const [address, prefixText] = entry.split('/');
    const type = isIP(address ?? '');
    const maxPrefix = type === 4 ? 32 : 128;
    // An empty prefix ('addr/') is refused: Number('') is 0, which would match every address.
    if (type === 0 || prefixText === undefined || !/^\d{1,3}$/.test(prefixText) || Number(prefixText) > maxPrefix) {
      throw new Error(`OMC_MSGRAPH_ALLOWED_CIDRS entry is not an address with a prefix: ${entry}`);
    }
  }
  return entries;
}

/** A BlockList that holds the allowed peers. `check` returns true for a peer inside one of them. */
function blockListOf(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefixText] = entry.split('/');
    list.addSubnet(address ?? '', Number(prefixText), isIP(address ?? '') === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}

function peerAllowed(peers: BlockList | undefined, remoteAddress: string | undefined): boolean {
  if (!peers) return true;
  // A dual-stack listener reports an IPv4 peer as an IPv4-mapped IPv6 address.
  const address = remoteAddress?.startsWith('::ffff:') && isIP(remoteAddress.slice(7)) === 4 ? remoteAddress.slice(7) : remoteAddress;
  const type = isIP(address ?? '');
  if (type === 0) return false;
  return peers.check(address ?? '', type === 6 ? 'ipv6' : 'ipv4');
}

/** A bounded set of ids: the oldest id is forgotten when the set is full. */
class IdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity: number) {}

  forget(id: string): void {
    this.ids.delete(id);
  }

  /** Returns false when the id is already in the set. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next();
      if (!oldest.done) this.ids.delete(oldest.value);
    }
    return true;
  }
}
