import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { isToolGroupEnabled } from '../../../scripts/lib/tool-groups.mjs';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { readHiddenValue } from '../../secrets/prompt.js';

/** The secrets commands run only while the secrets group is enabled: OMC_ENABLE_TOOLS names it and OMC_DISABLE_TOOLS does not. */
export function assertSecretsEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isToolGroupEnabled('secrets', env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) {
    throw new Error('omc secret needs OMC_ENABLE_TOOLS=secrets (the secrets group is off by default)');
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** The value of a file, without the one line end that an editor adds. */
function valueFromFile(file: string): string {
  return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

function formatList(rows: store.SecretMetadata[]): string {
  if (rows.length === 0) return 'no secrets stored';
  return rows
    .map((row) => `${row.name}  ${row.kind}  ${row.allowedHosts.join(',') || '-'}  ${row.updatedAt}`)
    .join('\n');
}

/**
 * `omc secret`: store, list and delete secrets kept outside the conversation. A value is typed on a terminal without echo, or
 * read from --value-file; no command prints a value.
 */
export function secretCommand(): Command {
  const command = new Command('secret')
    .description('Secrets kept outside the conversation (needs OMC_ENABLE_TOOLS=secrets)');

  command
    .command('set <name>')
    .description('Store a secret: the value is typed on the terminal, or read from --value-file')
    .option('--kind <kind>', 'protected (reaches the outside only through the proxy) or env (readable by commands)', 'protected')
    .option('--host <host>', 'a host the value may be sent to, repeatable', collect, [] as string[])
    .option('--value-file <file>', 'read the value from this file instead of the terminal')
    .action(async (name: string, options: { kind: string; host: string[]; valueFile?: string }) => {
      assertSecretsEnabled();
      const value = options.valueFile !== undefined
        ? valueFromFile(options.valueFile)
        : await readHiddenValue(`Value for ${name} (hidden)`);
      const meta = store.setSecret(store.secretsDir(), { name, kind: options.kind, value, allowedHosts: options.host });
      console.log(`stored ${meta.name} (${meta.kind}), updated ${meta.updatedAt}`);
    });

  command
    .command('list')
    .description('List stored secrets: name, kind, hosts and update time (never the value)')
    .action(() => {
      assertSecretsEnabled();
      console.log(formatList(store.listSecrets(store.secretsDir())));
    });

  command
    .command('get <name>')
    .description('Print a secret for one nonce: the hook runs this inside a command, the model never does')
    .option('--nonce <nonce>', 'the one-use nonce that the hook issued for this secret')
    .action((name: string, options: { nonce?: string }) => {
      assertSecretsEnabled();
      if (!options.nonce) throw new Error('a nonce is required');
      process.stdout.write(store.redeemNonce(store.secretsDir(), name, options.nonce));
    });

  command
    .command('delete <name>')
    .description('Delete a stored secret')
    .action((name: string) => {
      assertSecretsEnabled();
      if (!store.deleteSecret(store.secretsDir(), name)) throw new Error(`no secret named ${name}`);
      console.log(`deleted ${name}`);
    });

  return command;
}
