import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { ChannelGate } from './channel-gate.js';
import {
  acquireLease,
  isRefusedRename,
  LEASE_REFRESH_MS,
  type LeaseOwner,
  processLeaseOwner,
  refreshLease,
  releaseLease,
} from './channel-lease.js';
import { PendingChannelStore, channelAckTool } from './channel-pending.js';
import {
  createChannelServer,
  pollChannelInbox,
  type RunChannelServerOptions,
  registerChannelTool,
  runChannelServer,
  sendChannelEvent,
} from './channel-server.js';
import { rememberEmittedChat } from '../notifications/channel-actions.js';
import {
  type ChannelSourceContext,
  channelSourceNames,
  getChannelSource,
  type RegisteredChannelSource,
  registerChannelSource,
} from './channel-sources.js';

/** Which registered sources this process starts. Built before the server exists, so the instructions can name them. */
export interface ChannelSourcePlan {
  readonly omcRoot: string;
  readonly owner: LeaseOwner;
  readonly started: readonly RegisteredChannelSource[];
  /** Singleton sources whose lease a live session already holds. */
  readonly heldElsewhere: readonly string[];
  /** Singleton sources this process holds the lease of. */
  readonly leases: readonly { name: string; path: string }[];
  readonly unknown: readonly string[];
}

export interface ChannelRuntime {
  /** Events the sender gate dropped since start. */
  dropped(): number;
  /** Stops the sources, waits for their factories to end, then releases the leases. */
  close(): Promise<void>;
}

export function planChannelSources(
  names: readonly string[],
  options: { omcRoot: string; owner?: LeaseOwner },
): ChannelSourcePlan {
  const owner = options.owner ?? processLeaseOwner;
  const started: RegisteredChannelSource[] = [];
  const heldElsewhere: string[] = [];
  const leases: { name: string; path: string }[] = [];
  const unknown: string[] = [];
  for (const name of new Set(names)) {
    const source = getChannelSource(name);
    if (!source) {
      unknown.push(name);
      continue;
    }
    if (source.singleton) {
      const path = join(source.stateDir?.() ?? join(options.omcRoot, 'state', 'channel'), `${name}.lease`);
      if (!acquireLease(path, owner)) {
        heldElsewhere.push(name);
        continue;
      }
      leases.push({ name, path });
    }
    started.push(source);
  }
  return { omcRoot: options.omcRoot, owner, started, heldElsewhere, leases, unknown };
}

/**
 * The plan for the names that OMC_CHANNEL_SOURCES lists in `env`: the inbox when it is unset. Without OMC_CHANNEL=1 the
 * session does not take channel events, so no source starts and no lease is taken.
 */
export function planChannelSourcesFromEnv(
  env: { readonly OMC_CHANNEL?: string; readonly OMC_CHANNEL_SOURCES?: string },
  options: { omcRoot: string; owner?: LeaseOwner },
): ChannelSourcePlan {
  return planChannelSources(env.OMC_CHANNEL === '1' ? channelSourceNames(env.OMC_CHANNEL_SOURCES) : [], options);
}

/** Instruction lines for the server: sources another session holds, and how to acknowledge durable events. */
export function sourceInstructions(plan: ChannelSourcePlan): string[] {
  const lines = plan.heldElsewhere.map(
    (name) => `Source "${name}" runs in another session and is not started here.`,
  );
  if (plan.started.some((source) => source.durable)) {
    lines.push(
      'After you handle a channel event that has an event_id in its meta, call channel_ack with that event_id. When the meta has parts, call channel_ack only after all parts of the event have arrived.',
    );
  }
  return lines;
}

/** Releases the leases that a plan took. Used on close and when the client never sent initialized. */
function releasePlanLeases(plan: ChannelSourcePlan): void {
  for (const lease of plan.leases) releaseLease(lease.path, plan.owner);
}

/**
 * Runs the factory of each planned source and keeps the leases of singleton sources.
 * Call after the server is connected: events are sent as they come.
 * `allowedSenders` holds the OMC_CHANNEL_ALLOWED_SENDERS entries.
 */
export function startChannelSources(
  server: Server,
  plan: ChannelSourcePlan,
  options: { allowedSenders: ReadonlySet<string> },
): ChannelRuntime {
  const gate = new ChannelGate(options.allowedSenders);
  const controllers = new Map<string, AbortController>();
  const stores: PendingChannelStore[] = [];
  const running: Promise<void>[] = [];
  for (const source of plan.started) {
    const controller = new AbortController();
    controllers.set(source.name, controller);
    const store = source.durable
      ? new PendingChannelStore(source.stateDir?.() ?? join(plan.omcRoot, 'state', 'channel', source.name))
      : undefined;
    if (store) stores.push(store);
    const ctx: ChannelSourceContext = {
      omcRoot: plan.omcRoot,
      server,
      signal: controller.signal,
      emit: async (event) => {
        if (!gate.admit(source.name, source.trusted, event.sender)) {
          console.error(`[omc-channel] dropped an event from source ${source.name}: sender not allowed`);
          return false;
        }
        const meta = event.meta ?? {};
        // A reply through message_channel is allowed only to a chat that a source emitted in this session.
        if (meta.chat_id !== undefined) rememberEmittedChat(source.name, String(meta.chat_id));
        if (!store) {
          await sendChannelEvent(server, { source: source.name, content: event.content, meta });
          return true;
        }
        // The event is stored before it is sent, so a crash after the send does not lose it. The id starts with the source
        // name, so two sources that use the same id do not share an entry. A repeated id goes out again only when its earlier
        // send failed; a failed send rejects, so the caller can answer with a failure and the sender tries again.
        const eventId = `${source.name}:${event.eventId ?? randomUUID()}`;
        await store.deliver({ eventId, content: event.content, meta, reply: event.reply }, () =>
          sendChannelEvent(server, { source: source.name, content: event.content, meta: { ...meta, event_id: eventId } }),
        );
        return true;
      },
      admits: (sender) => gate.admit(source.name, source.trusted, sender),
      registerTool: (tool) => registerChannelTool(server, tool),
    };
    running.push(
      Promise.resolve()
        .then(async () => {
          // Unacknowledged events from earlier runs go out before this run's events.
          if (store) {
            for (const row of store.takeForRedelivery()) {
              try {
                // The redelivered event keeps its reply chat, so a reply to it is allowed as it was before the restart.
                if (row.meta.chat_id !== undefined) {
                  const chatId = String(row.meta.chat_id);
                  rememberEmittedChat(source.name, chatId);
                  if (row.reply !== undefined) {
                    // A reply that cannot be restored does not stop the redelivery: the event is still sent.
                    try {
                      source.restoreReply?.(chatId, row.reply);
                    } catch (error) {
                      console.error(`[omc-channel] restoring the reply of ${row.eventId} failed: ${error instanceof Error ? error.message : String(error)}`);
                    }
                  }
                }
                await store.deliver({ eventId: row.eventId, content: row.content, meta: row.meta, reply: row.reply }, () =>
                  sendChannelEvent(server, {
                    source: source.name,
                    content: row.content,
                    meta: { ...row.meta, event_id: row.eventId, redelivery: String(row.redeliveries) },
                  }),
                );
              } catch (error) {
                // The row stays pending, so the next send of its id or the next start sends it; the other rows and the source still run.
                console.error(`[omc-channel] redelivery of ${row.eventId} failed: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          await source.factory(ctx);
        })
        .catch((error: unknown) => {
          console.error(`[omc-channel] source ${source.name} failed: ${error instanceof Error ? error.message : String(error)}`);
        }),
    );
  }
  if (stores.length > 0) registerChannelTool(server, channelAckTool(stores));

  const refreshTimers = plan.leases.map((lease) => {
    const timer = setInterval(() => {
      try {
        if (refreshLease(lease.path, plan.owner)) return;
      } catch (error) {
        if (!isRefusedRename(error)) throw error;
        // The lease file was not renamed, so it still holds the last refresh: the next tick tries again.
        console.error(
          `[omc-channel] could not refresh the lease of source ${lease.name}, retrying: ${(error as Error).message}`,
        );
        return;
      }
      console.error(`[omc-channel] lost the lease of source ${lease.name}; stopping it`);
      controllers.get(lease.name)?.abort();
    }, LEASE_REFRESH_MS);
    timer.unref();
    return timer;
  });

  return {
    dropped: () => gate.dropped,
    close: async () => {
      for (const timer of refreshTimers) clearInterval(timer);
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled(running);
      releasePlanLeases(plan);
    },
  };
}

/**
 * Registers the inbox source: the file queue that `omc watch comments --sink channel` writes. It starts unless OMC_CHANNEL_SOURCES
 * is set without it. It is delivered directly, not through emit, so the sender gate does not see its events. Call once per process.
 */
export function registerInboxSource(): void {
  registerChannelSource('inbox', (ctx) => pollChannelInbox(ctx.server, channelInboxDir(ctx.omcRoot), ctx.signal));
}

/**
 * Serves the channel until the process ends. The sources of `plan` start when the client sends notifications/initialized,
 * and stop, releasing their leases, when the server shuts down. Resolves with the shutdown reason.
 */
export function runChannelSources(options: {
  plan: ChannelSourcePlan;
  transport: RunChannelServerOptions['transport'];
  allowedSenders: ReadonlySet<string>;
  processRef?: RunChannelServerOptions['processRef'];
  /** Runs once on the new server, before it connects: the place to register extra tools. */
  configure?: (server: Server) => void;
}): Promise<string> {
  const server = createChannelServer(sourceInstructions(options.plan));
  options.configure?.(server);
  let runtime: ChannelRuntime | undefined;
  return runChannelServer({
    server,
    transport: options.transport,
    processRef: options.processRef,
    onInitialized: () => {
      runtime = startChannelSources(server, options.plan, { allowedSenders: options.allowedSenders });
    },
    // Without initialized no source started, but the plan still holds its leases: they are released here too.
    onShutdown: () => (runtime ? runtime.close() : releasePlanLeases(options.plan)),
  });
}
