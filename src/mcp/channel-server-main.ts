import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { createChannelServer, deliverChannelInbox, registerChannelTool } from './channel-server.js';
import { messageChannelTool } from './channel-message-tool.js';
import { defaultChannelHttp } from '../notifications/channel-transports.js';
import { getNotificationConfig } from '../notifications/config.js';
import {
  planChannelSources,
  sourceInstructions,
  startChannelSources,
  type ChannelRuntime,
} from './channel-runtime.js';
import { parseAllowedSenders } from './channel-gate.js';
import { parseChannelSourceList, registerChannelSource } from './channel-sources.js';
import { registerEmailSource } from './sources/email.js';

const POLL_INTERVAL_MS = 1000;

hardenWindowsExeSearch();

// The mailbox source is registered only with OMC_EMAIL=1; without the switch, `email` in OMC_CHANNEL_SOURCES is unknown.
if (process.env.OMC_EMAIL === '1') registerEmailSource();

// The inbox is the file queue that `omc watch comments --sink channel` writes. It runs only when listed in OMC_CHANNEL_SOURCES.
registerChannelSource('inbox', (ctx) => {
  const inbox = channelInboxDir(ctx.omcRoot);
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    deliverChannelInbox(ctx.server, inbox)
      .catch((error: unknown) => {
        console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        running = false;
      });
  }, POLL_INTERVAL_MS);
  ctx.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
});

async function main(): Promise<void> {
  const plan = planChannelSources(parseChannelSourceList(process.env.OMC_CHANNEL_SOURCES), {
    omcRoot: getOmcRoot(getGitTopLevel() ?? process.cwd()),
  });
  for (const name of plan.unknown) {
    console.error(`[omc-channel] unknown channel source: ${name}`);
  }

  const server = createChannelServer(sourceInstructions(plan));
  if (process.env.OMC_CHANNEL_MESSAGE_TOOL === '1') {
    registerChannelTool(server, messageChannelTool({ config: () => getNotificationConfig(), http: defaultChannelHttp }));
  }
  const transport = new StdioServerTransport();
  // The handler is set before connect, so the protocol chains it instead of replacing it.
  const started: { runtime?: ChannelRuntime } = {};
  transport.onclose = () => {
    started.runtime?.close();
    process.exit(0);
  };
  await server.connect(transport);
  started.runtime = startChannelSources(server, plan, {
    allowedSenders: parseAllowedSenders(process.env.OMC_CHANNEL_ALLOWED_SENDERS),
  });
}

main().catch((error: unknown) => {
  console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
