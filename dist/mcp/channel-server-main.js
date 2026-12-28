import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getGitTopLevel, getOmcRoot } from '../lib/worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { messageChannelTool } from './channel-message-tool.js';
import { defaultChannelHttp } from '../notifications/channel-transports.js';
import { getNotificationConfig } from '../notifications/config.js';
import { parseAllowedSenders } from './channel-gate.js';
import { planChannelSourcesFromEnv, registerInboxSource, runChannelSources } from './channel-runtime.js';
import { registerChannelTool } from './channel-server.js';
import './sources/homeassistant.js';
// Registers the msgraph source; it starts only when OMC_CHANNEL_SOURCES names it.
import './sources/msgraph.js';
import { emailSourceEnabled, registerEmailSource } from './sources/email.js';
hardenWindowsExeSearch();
// The mailbox source is registered only with OMC_EMAIL=1; without the switch, `email` in OMC_CHANNEL_SOURCES is unknown.
if (emailSourceEnabled(process.env))
    registerEmailSource();
registerInboxSource();
async function main() {
    if (process.env.OMC_CHANNEL !== '1')
        console.error('[omc-channel] OMC_CHANNEL is not 1: the entries stay in the inbox in this session');
    const plan = planChannelSourcesFromEnv({ OMC_CHANNEL: process.env.OMC_CHANNEL, OMC_CHANNEL_SOURCES: process.env.OMC_CHANNEL_SOURCES }, { omcRoot: getOmcRoot(getGitTopLevel() ?? process.cwd()) });
    for (const name of plan.unknown) {
        console.error(`[omc-channel] unknown channel source: ${name}`);
    }
    await runChannelSources({
        plan,
        transport: new StdioServerTransport(),
        allowedSenders: parseAllowedSenders(process.env.OMC_CHANNEL_ALLOWED_SENDERS),
        configure: (server) => {
            if (process.env.OMC_CHANNEL_MESSAGE_TOOL === '1') {
                registerChannelTool(server, messageChannelTool({ config: () => getNotificationConfig(), http: defaultChannelHttp }));
            }
        },
    });
    process.exit(0);
}
main().catch((error) => {
    console.error(`[omc-channel] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
