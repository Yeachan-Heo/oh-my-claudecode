import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { parseAllowedSenders } from './channel-gate.js';
import {
  type ChannelRuntime,
  planChannelSourcesFromEnv,
  sourceInstructions,
  startChannelSources,
} from './channel-runtime.js';
import { registerChannelSource } from './channel-sources.js';
import { createChannelServer, pollChannelInbox, runChannelServer } from './channel-server.js';

hardenWindowsExeSearch();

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
  let runtime: ChannelRuntime | undefined;
  await runChannelServer({
    server,
    transport: new StdioServerTransport(),
    // The sources start once the client has sent notifications/initialized: before that it does not listen for events.
    onInitialized: () => {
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
