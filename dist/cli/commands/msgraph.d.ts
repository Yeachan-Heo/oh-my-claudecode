import { Command } from 'commander';
/**
 * `omc msgraph` command group: subscriptions for the msgraph channel source. Each command needs the app registration
 * values in the environment (MSGRAPH_TENANT_ID, MSGRAPH_CLIENT_ID, MSGRAPH_CLIENT_SECRET). `subscribe` also needs
 * OMC_MSGRAPH_CLIENT_STATE. OMC does not schedule `maintain`: run it from cron, a systemd timer or a loop.
 */
export declare function msgraphCommand(): Command;
