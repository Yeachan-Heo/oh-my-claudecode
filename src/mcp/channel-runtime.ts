import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ChannelGate } from './channel-gate.js';
import { sendChannelEvent, registerChannelTool } from './channel-server.js';
import { getChannelSource, type ChannelSourceContext, type RegisteredChannelSource } from './channel-sources.js';

/** Which registered sources this process starts. Built before the server exists, so the instructions can name them. */
export interface ChannelSourcePlan {
  readonly omcRoot: string;
  readonly started: readonly RegisteredChannelSource[];
  readonly unknown: readonly string[];
}

export interface ChannelRuntime {
  /** Events the sender gate dropped since start. */
  dropped(): number;
  close(): void;
}

export function planChannelSources(names: readonly string[], options: { omcRoot: string }): ChannelSourcePlan {
  const started: RegisteredChannelSource[] = [];
  const unknown: string[] = [];
  for (const name of names) {
    const source = getChannelSource(name);
    if (source) started.push(source);
    else unknown.push(name);
  }
  return { omcRoot: options.omcRoot, started, unknown };
}

/**
 * Runs the factory of each planned source. Call after the server is connected: events are sent as they come.
 * `allowedSenders` holds the OMC_CHANNEL_ALLOWED_SENDERS entries.
 */
export function startChannelSources(
  server: Server,
  plan: ChannelSourcePlan,
  options: { allowedSenders: ReadonlySet<string> },
): ChannelRuntime {
  const gate = new ChannelGate(options.allowedSenders);
  const controllers: AbortController[] = [];
  for (const source of plan.started) {
    const controller = new AbortController();
    controllers.push(controller);
    const ctx: ChannelSourceContext = {
      omcRoot: plan.omcRoot,
      server,
      signal: controller.signal,
      emit: async (event) => {
        if (!gate.admit(source.name, source.trusted, event.sender)) {
          console.error(`[omc-channel] dropped an event from source ${source.name}: sender not allowed`);
          return false;
        }
        await sendChannelEvent(server, { content: event.content, meta: event.meta ?? {} });
        return true;
      },
      registerTool: (tool) => registerChannelTool(server, tool),
    };
    Promise.resolve()
      .then(() => source.factory(ctx))
      .catch((error: unknown) => {
        console.error(`[omc-channel] source ${source.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
  return {
    dropped: () => gate.dropped,
    close: () => {
      for (const controller of controllers) controller.abort();
    },
  };
}
