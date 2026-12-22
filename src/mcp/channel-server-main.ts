import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { createChannelServer, runChannelServer } from './channel-server.js';

hardenWindowsExeSearch();

async function main(): Promise<void> {
  const server = createChannelServer();
  const inbox = channelInboxDir(getOmcRoot(getGitTopLevel() ?? process.cwd()));
  const channelEnabled = process.env.OMC_CHANNEL === '1';
  if (!channelEnabled) console.error('[omc-channel] OMC_CHANNEL is not 1: the entries stay in the inbox in this session');
  await runChannelServer({ server, transport: new StdioServerTransport(), inboxDir: inbox, channelEnabled });
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
