import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { parseAllowedSenders } from './channel-gate.js';
import { planChannelSourcesFromEnv, runChannelSources } from './channel-runtime.js';
import { registerChannelSource } from './channel-sources.js';
import { pollChannelInbox } from './channel-server.js';

hardenWindowsExeSearch();

// The inbox is the file queue that `omc watch comments --sink channel` writes. It starts unless OMC_CHANNEL_SOURCES is set without it. It is delivered directly, not through emit, so the sender gate does not see its events.
registerChannelSource('inbox', (ctx) => pollChannelInbox(ctx.server, channelInboxDir(ctx.omcRoot), ctx.signal));

async function main(): Promise<void> {
  if (process.env.OMC_CHANNEL !== '1') console.error('[omc-channel] OMC_CHANNEL is not 1: the entries stay in the inbox in this session');
  const plan = planChannelSourcesFromEnv(
    { OMC_CHANNEL: process.env.OMC_CHANNEL, OMC_CHANNEL_SOURCES: process.env.OMC_CHANNEL_SOURCES },
    { omcRoot: getOmcRoot(getGitTopLevel() ?? process.cwd()) },
  );
  for (const name of plan.unknown) {
    console.error(`[omc-channel] unknown channel source: ${name}`);
  }

  await runChannelSources({
    plan,
    transport: new StdioServerTransport(),
    allowedSenders: parseAllowedSenders(process.env.OMC_CHANNEL_ALLOWED_SENDERS),
  });
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
