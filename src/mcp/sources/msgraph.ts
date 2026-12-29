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
import { handleRecordingNotification, parseRecordingResource, sttTemplateFrom } from '../../integrations/msgraph/recording.js';
import {
  enqueueTranscriptNotification,
  handleTranscriptNotification,
  interruptedJobs,
  isTransient,
  parseTranscriptResource,
  TRANSCRIPT_RETRY_DELAYS_MS,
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

/**
 * One item of a batch. A change notification names a resource; a lifecycle notification names a subscription and one of
 * the events in LIFECYCLE_EVENTS. The id is Graph's, or a digest of the item's own fields when Graph sends none.
 */
export type GraphNotification =
  | { kind: 'change'; id: string; subscriptionId: string; resource: string; changeType: string }
  | { kind: 'lifecycle'; id: string; subscriptionId: string; lifecycleEvent: string };

export interface MsgraphReceiverOptions {
  config: MsgraphReceiverConfig;
  /** Takes one notification. A rejection makes the receiver answer 5xx, so Graph sends the batch again. */
  onNotification: (notification: GraphNotification) => void | Promise<void>;
}

export interface MsgraphReceiver {
  readonly port: number;
  /** Takes the id out of the remembered ones, so its next delivery is taken again. */
  forget(id: string): void;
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
  const { config, onNotification } = options;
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
    const notifications = parseNotifications(body, config.clientState);
    if (notifications === 'forbidden') return reject(res, 403);
    if (notifications === null) return reject(res, 400);
    if (notifications.some((item) => item.kind === 'change' && !acceptedResource(item.resource, config.acceptedResources))) {
      return reject(res, 400);
    }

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
        forget: (id) => seen.forget(id),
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
 * notification runs its transcript job; a recording notification runs its recording job when OMC_MSGRAPH_STT_CMD is set;
 * any other notification is one plain event.
 */
export function createMsgraphSource(env: NodeJS.ProcessEnv): ChannelSourceFactory {
  return async (ctx: ChannelSourceContext) => {
    const config = readReceiverConfig(env);
    const graph = createGraphClient({ credentials: readGraphCredentials(env) });
    const sttTemplate = sttTemplateFrom(env);
    const retryDelaysMs = retryDelaysFrom(env);
    const emit = (eventId: string, event: { content: string; meta: Record<string, string> }) =>
      ctx.emit({ eventId, content: event.content, meta: event.meta });
    const runJob = async (notification: { id: string; resource: string }): Promise<void> => {
      if (parseTranscriptResource(notification.resource)) {
        const outcome = await handleTranscriptNotification(notification, {
          omcRoot: ctx.omcRoot,
          graph,
          retryDelaysMs,
          signal: ctx.signal,
          emit,
        });
        if (outcome === 'failed') {
          console.error(`[omc-channel] msgraph transcript of notification ${notification.id} failed; see msgraph/jobs.json`);
        }
      } else if (parseRecordingResource(notification.resource)) {
        // Without OMC_MSGRAPH_STT_CMD the job fails at once, after it has removed the media a killed process left behind.
        const outcome = await handleRecordingNotification(notification, {
          omcRoot: ctx.omcRoot,
          graph,
          sttTemplate,
          retryDelaysMs,
          signal: ctx.signal,
          env,
          emit,
        });
        if (outcome === 'failed') {
          console.error(`[omc-channel] msgraph recording of notification ${notification.id} failed; see msgraph/jobs.json`);
        }
      }
    };
    // Graph asks for a new expiry when a subscription needs reauthorization. The renewal runs after the lifecycle event is
    // taken and after Graph's 202, so the answer does not wait for it. A failed renewal is logged and reported to the session
    // under its own event id. A transient failure forgets the Graph id, so Graph's next reminder is taken and renews again.
    // That reminder is a new delivery: every accepted lifecycle delivery has its own event id, so it is not swallowed by the
    // still pending entry of the first one. A refused renewal keeps the id, and the subscription ends at its expiry.
    // The run id is new at each start of the source: a delivery pending from an earlier start keeps its old id and is
    // redelivered, so a reminder of this start never matches it.
    const run = randomUUID();
    const lifecycleAttempts = new Map<string, number>();
    const lifecycleEventId = (notificationId: string): string =>
      `${notificationId}:${run}:${lifecycleAttempts.get(notificationId) ?? 1}`;
    const renewSubscription = async (subscriptionId: string, notificationId: string, eventId: string): Promise<void> => {
      try {
        await graph.updateSubscriptionExpiration(subscriptionId, new Date(Date.now() + SUBSCRIPTION_LIFETIME_MS).toISOString());
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[omc-channel] msgraph subscription ${subscriptionId} was not renewed: ${reason}`);
        if (isTransient(error)) {
          receiver.forget(notificationId);
          lifecycleAttempts.set(notificationId, (lifecycleAttempts.get(notificationId) ?? 1) + 1);
        }
        await ctx
          .emit({
            eventId: `${eventId}:renewal-failed`,
            content: `Microsoft Graph subscription ${subscriptionId} was not renewed: ${reason}`,
            meta: { lifecycle_event: 'reauthorizationRequired' },
          })
          .catch(() => false);
      }
    };
    const receiver = await startReceiver({
      config,
      onNotification: async (notification) => {
        if (notification.kind === 'lifecycle') {
          const eventId = lifecycleEventId(notification.id);
          const delivered = await ctx.emit({
            eventId,
            content: `Microsoft Graph lifecycle event ${notification.lifecycleEvent} for subscription ${notification.subscriptionId}`,
            meta: { lifecycle_event: notification.lifecycleEvent },
          });
          if (!delivered) throw new Error(`the channel did not take notification ${notification.id}`);
          if (notification.lifecycleEvent === 'reauthorizationRequired') {
            void renewSubscription(notification.subscriptionId, notification.id, eventId);
          }
          return;
        }
        if (parseTranscriptResource(notification.resource) || (sttTemplate !== undefined && parseRecordingResource(notification.resource))) {
          // The pending transcript job is written before Graph gets 202, so a restart can resume it. A job can wait minutes
          // between retries or download a long recording, so it runs on its own and does not hold Graph's answer.
          enqueueTranscriptNotification(notification, ctx.omcRoot);
          runJob(notification).catch((error: unknown) => {
            console.error(`[omc-channel] msgraph notification failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          return;
        }
        if (parseRecordingResource(notification.resource)) {
          // Without OMC_MSGRAPH_STT_CMD nothing is downloaded. The session is told that the recording was not transcribed.
          const delivered = await ctx.emit({
            eventId: notification.id,
            content: `Microsoft Graph ${notification.changeType} notification for ${notification.resource}: not downloaded or transcribed, OMC_MSGRAPH_STT_CMD is not set`,
            meta: { change_type: notification.changeType },
          });
          if (!delivered) throw new Error(`the channel did not take notification ${notification.id}`);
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
    });
    // A job that a restart interrupted runs again. A state file that cannot be read is logged; the source still starts.
    try {
      for (const job of interruptedJobs(ctx.omcRoot)) {
        runJob(job).catch((error: unknown) => {
          console.error(`[omc-channel] msgraph job ${job.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } catch (error) {
      console.error(`[omc-channel] msgraph jobs.json cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (ctx.signal.aborted) await receiver.close();
    else ctx.signal.addEventListener('abort', () => void receiver.close(), { once: true });
  };
}

/** The retry waits of transcript jobs: the default three with OMC_MSGRAPH_TRANSCRIPT_RETRY=1, none otherwise. */
export function retryDelaysFrom(env: NodeJS.ProcessEnv): readonly number[] {
  return env.OMC_MSGRAPH_TRANSCRIPT_RETRY === '1' ? TRANSCRIPT_RETRY_DELAYS_MS : [];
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

/**
 * The notifications of a batch, or 'forbidden' when a clientState is wrong or missing, or null when the body is not a
 * batch of well-formed notifications.
 */
function parseNotifications(body: string, clientState: string): GraphNotification[] | 'forbidden' | null {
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
  const out: GraphNotification[] = [];
  for (const item of items as Record<string, unknown>[]) {
    const subscriptionId = typeof item.subscriptionId === 'string' ? item.subscriptionId : '';
    if (typeof item.lifecycleEvent === 'string') {
      if (!LIFECYCLE_EVENTS.has(item.lifecycleEvent) || subscriptionId.length === 0) return null;
      // A missed notification without an id is a separate reminder each time, so it gets a new key, as an update without an etag does.
      const id =
        nonEmpty(item.id) ??
        (item.lifecycleEvent === 'missed'
          ? randomUUID()
          : notificationKey(['lifecycle', subscriptionId, item.lifecycleEvent, String(item.subscriptionExpirationDateTime ?? '')]));
      out.push({ kind: 'lifecycle', id, subscriptionId, lifecycleEvent: item.lifecycleEvent });
      continue;
    }
    if (typeof item.resource !== 'string' || typeof item.changeType !== 'string') return null;
    // A transcript has one key whichever subscription delivers it, so overlapping subscriptions give one event.
    const keyFields =
      parseTranscriptResource(item.resource) === null
        ? [subscriptionId, item.resource, item.changeType]
        : [item.resource, item.changeType];
    const id = nonEmpty(item.id) ?? changeKey(item, ['change', ...keyFields]);
    out.push({ kind: 'change', id, subscriptionId, resource: item.resource, changeType: item.changeType });
  }
  return out;
}

/** The lifecycle events Graph sends. Any other value is refused, because the event text reaches the session. */
const LIFECYCLE_EVENTS = new Set(['reauthorizationRequired', 'subscriptionRemoved', 'missed']);

/** Graph's id when it sends one. The id is optional in the change notification schema. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A key for an item without an id, from its own fields: the same item always gives the same key. */
function notificationKey(fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/**
 * The key of a change notification without an id. A redelivery gets the same key. An update without an etag looks the same
 * as the next update of its resource, so it gets a new key: a repeat is better than a loss.
 */
function changeKey(item: Record<string, unknown>, fields: string[]): string {
  const etag = isRecord(item.resourceData) ? item.resourceData['@odata.etag'] : undefined;
  if (etag !== undefined) return notificationKey([...fields, String(etag)]);
  return item.changeType === 'updated' ? randomUUID() : notificationKey(fields);
}

/**
 * Whether the list covers the resource. A transcript notification names the transcript under its organizer, not the resource
 * that was subscribed to, so an entry for a subscription that sends it covers it too.
 */
function acceptedResource(resource: string, accepted: readonly string[]): boolean {
  // Graph writes a user id as users('id') or as users/id; an entry names the second form.
  const names = [resource, resource.replace(/^users\('([^']+)'\)\//, 'users/$1/')];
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
