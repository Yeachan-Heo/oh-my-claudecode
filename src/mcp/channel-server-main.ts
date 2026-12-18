import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelInboxDir } from '../features/ai-comments/channel-inbox.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { createChannelServer, deliverChannelInbox } from './channel-server.js';

const POLL_INTERVAL_MS = 1000;

hardenWindowsExeSearch();

async function main(): Promise<void> {
  const server = createChannelServer();
  const inbox = channelInboxDir(getOmcRoot(getGitTopLevel() ?? process.cwd()));
  const transport = new StdioServerTransport();

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    deliverChannelInbox(server, inbox)
      .catch((error: unknown) => {
        console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        running = false;
      });
  }, POLL_INTERVAL_MS);

  transport.onclose = () => {
    clearInterval(timer);
    process.exit(0);
  };
  await server.connect(transport);
}

main().catch((error: unknown) => {
  console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
