import { Command } from 'commander';
import {
  createGraphClient,
  type GraphClient,
  isPublicHttpsUrl,
  readGraphCredentials,
  renewDueSubscriptions,
  SUBSCRIPTION_LIFETIME_MS,
} from '../../integrations/msgraph/client.js';
import { readReceiverConfig } from '../../mcp/sources/msgraph.js';

/**
 * `omc msgraph` command group: subscriptions for the msgraph channel source. Each command needs the app registration
 * values in the environment (MSGRAPH_TENANT_ID, MSGRAPH_CLIENT_ID, MSGRAPH_CLIENT_SECRET). `subscribe` also needs
 * OMC_MSGRAPH_CLIENT_STATE. OMC does not schedule `maintain`: run it from cron, a systemd timer or a loop.
 */
export function msgraphCommand(): Command {
  const msgraph = new Command('msgraph');
  msgraph.description('Microsoft Graph subscriptions for the msgraph channel source');

  msgraph
    .command('subscribe')
    .description('Create a subscription that posts notifications to a public https URL')
    .requiredOption('--resource <resource>', 'Graph resource to subscribe to')
    .requiredOption('--url <url>', 'public https URL that Graph posts notifications to')
    .action((options: { resource: string; url: string }) =>
      run(async () => {
        if (!isPublicHttpsUrl(options.url)) throw new Error('--url must be a public https URL');
        const clientState = process.env.OMC_MSGRAPH_CLIENT_STATE;
        if (!clientState) throw new Error('OMC_MSGRAPH_CLIENT_STATE is not set');
        const subscription = await graphClient().createSubscription({
          resource: options.resource,
          notificationUrl: options.url,
          clientState,
          expirationDateTime: new Date(Date.now() + SUBSCRIPTION_LIFETIME_MS).toISOString(),
        });
        print({
          id: subscription.id,
          resource: options.resource,
          notificationUrl: options.url,
          expirationDateTime: subscription.expirationDateTime,
        });
      }),
    );

  msgraph
    .command('list')
    .description('List the subscriptions of the app')
    .action(() =>
      run(async () => {
        const subscriptions = await graphClient().listSubscriptions();
        print(
          subscriptions.map((item) => ({
            id: item.id,
            resource: item.resource,
            notificationUrl: item.notificationUrl,
            expirationDateTime: item.expirationDateTime,
          })),
        );
      }),
    );

  msgraph
    .command('validate')
    .description('Check the settings without calling Graph')
    .action(() =>
      run(() => {
        readGraphCredentials(process.env);
        readReceiverConfig(process.env);
        print({ ok: true });
      }),
    );

  msgraph
    .command('token-health')
    .description('Get an app token and print when it expires')
    .action(() => run(async () => print(await graphClient().tokenHealth())));

  msgraph
    .command('maintain')
    .description('Renew the subscriptions that expire within 24 hours')
    .action(() =>
      run(async () => {
        const accepted = (process.env.OMC_MSGRAPH_ACCEPTED_RESOURCES ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        const result = await renewDueSubscriptions(graphClient(), Date.now(), accepted.length > 0 ? accepted : undefined);
        print({
          renewed: result.renewed.map((item) => ({ id: item.id, expirationDateTime: item.expirationDateTime })),
          failed: result.failed,
        });
        if (result.failed.length > 0) process.exitCode = 1;
      }),
    );

  return msgraph;
}

function graphClient(): GraphClient {
  return createGraphClient({ credentials: readGraphCredentials(process.env) });
}

async function run(action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
