import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { messageChannelTool } from './channel-message-tool.js';
import { defaultChannelHttp } from '../notifications/channel-transports.js';
import { getNotificationConfig } from '../notifications/config.js';
import { parseAllowedSenders } from './channel-gate.js';
import {
  type ChannelRuntime,
  planChannelSourcesFromEnv,
  sourceInstructions,
  startChannelSources,
} from './channel-runtime.js';
import { registerChannelSource } from './channel-sources.js';
import { createChannelServer, pollChannelInbox, registerChannelTool, runChannelServer } from './channel-server.js';
import './sources/homeassistant.js';
// Registers the msgraph source; it starts only when OMC_CHANNEL_SOURCES names it.
import './sources/msgraph.js';
import { emailSourceEnabled, registerEmailSource } from './sources/email.js';

hardenWindowsExeSearch();

// The mailbox source is registered only with OMC_EMAIL=1; without the switch, `email` in OMC_CHANNEL_SOURCES is unknown.
if (emailSourceEnabled(process.env)) registerEmailSource();

// The inbox is the file queue that `omc watch comments --sink channel` writes. It starts unless OMC_CHANNEL_SOURCES is set without it. It is delivered directly, not through emit, so the sender gate does not see its events.
registerChannelSource('inbox', (ctx) => pollChannelInbox(ctx.server, channelInboxDir(ctx.omcRoot), ctx.signal));

async function main(): Promise<void> {
  const plan = planChannelSourcesFromEnv(
    { OMC_CHANNEL_SOURCES: process.env.OMC_CHANNEL_SOURCES },
    { omcRoot: getOmcRoot(getGitTopLevel() ?? process.cwd()) },
  );
  for (const name of plan.unknown) {
    console.error(`[omc-channel] unknown channel source: ${name}`);
  }

  const server = createChannelServer(sourceInstructions(plan));
  if (process.env.OMC_CHANNEL_MESSAGE_TOOL === '1') {
    registerChannelTool(server, messageChannelTool({ config: () => getNotificationConfig(), http: defaultChannelHttp }));
  }
  let runtime: ChannelRuntime | undefined;
  await runChannelServer({
    server,
    transport: new StdioServerTransport(),
    // The sources start once the server is connected: their events are sent as they come.
    onConnected: () => {
      runtime = startChannelSources(server, plan, {
        allowedSenders: parseAllowedSenders(process.env.OMC_CHANNEL_ALLOWED_SENDERS),
      });
    },
    onShutdown: () => runtime?.close(),
  });
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
