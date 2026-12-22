import { spawn } from 'node:child_process';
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

/** Runs the command with the given environment and resolves with its exit code. */
function runCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env, stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/**
 * The stored secrets, then the pending requests of the agent. A request's reason is the agent's text: its control characters print
 * as `?`, so the terminal takes no escape sequence from it.
 */
function formatList(rows: store.SecretMetadata[], requests: store.SecretRequest[]): string {
  const lines = rows.map((row) => `${row.name}  ${row.kind}  ${row.allowedHosts.join(',') || '-'}  ${row.updatedAt}`);
  for (const request of requests) {
    const reason = request.reason.replace(/\p{Cc}/gu, '?');
    lines.push(`pending  ${request.name}  ${request.allowedHosts.join(',') || '-'}  ${request.requestedAt}  ${reason}`);
  }
  return lines.length === 0 ? 'no secrets stored' : lines.join('\n');
}

/**
 * Runs one action of a secrets command. An expected failure (the group is off, a name is unknown, the terminal is not a terminal)
 * prints its message on stderr and sets exit code 1; no stack trace reaches the terminal or the tool output that holds the command.
 */
function reporting<Args extends unknown[]>(action: (...args: Args) => unknown): (...args: Args) => Promise<void> {
  return async (...args: Args) => {
    try {
      await action(...args);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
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
    .action(reporting(async (name: string, options: { kind: string; host: string[]; valueFile?: string }) => {
      assertSecretsEnabled();
      const value = options.valueFile !== undefined
        ? valueFromFile(options.valueFile)
        : await readHiddenValue(`Value for ${name} (hidden)`);
      const meta = store.setSecret(store.secretsDir(), { name, kind: options.kind, value, allowedHosts: options.host });
      console.log(`stored ${meta.name} (${meta.kind}), updated ${meta.updatedAt}`);
    }));

  command
    .command('list')
    .description('List stored secrets and pending requests from the agent: name, kind, hosts and time (never the value)')
    .action(reporting(() => {
      assertSecretsEnabled();
      console.log(formatList(store.listSecrets(store.secretsDir()), store.listRequests(store.secretsDir())));
    }));

  command
    .command('get <name>')
    .description('Print a secret for one nonce: the hook runs this inside a command, the model never does')
    .option('--nonce <nonce>', 'the one-use nonce that the hook issued for this secret')
    .action(reporting((name: string, options: { nonce?: string }) => {
      assertSecretsEnabled();
      if (!options.nonce) throw new Error('a nonce is required');
      process.stdout.write(store.redeemNonce(store.secretsDir(), name, options.nonce));
    }));

  command
    .command('delete <name>')
    .description('Delete a stored secret')
    .action(reporting((name: string) => {
      assertSecretsEnabled();
      if (!store.deleteSecret(store.secretsDir(), name)) throw new Error(`no secret named ${name}`);
      console.log(`deleted ${name}`);
    }));

  const proxy = command
    .command('proxy')
    .description('Run one command through the egress proxy for protected secrets: proxy --names NAME -- <command>')
    .option('--names <names>', 'comma-separated protected secrets that the command uses')
    .argument('[command...]', 'the command and its arguments, after --')
    .action(reporting(async (commandArgs: string[], options: { names?: string }) => {
      assertSecretsEnabled();
      const names = (options.names ?? '').split(',').map((name) => name.trim()).filter(Boolean);
      if (names.length === 0) throw new Error('omc secret proxy needs --names with the protected secrets the command uses');
      if (commandArgs.length === 0) throw new Error('omc secret proxy needs a command after --');
      // The proxy loads only here: the other commands do not start TLS and HTTP clients.
      const { startEgressProxy } = await import('../../../scripts/lib/secret-egress-proxy.mjs');
      const session = await startEgressProxy({ dir: store.secretsDir(), names });
      try {
        process.exitCode = await runCommand(commandArgs, { ...process.env, ...session.env });
      } finally {
        await session.close();
      }
    }));

  proxy
    .command('doctor')
    .description('Check openssl, the local CA certificate, the system CA bundle and parent proxy variables')
    .action(reporting(async () => {
      assertSecretsEnabled();
      const { diagnoseProxy } = await import('../../../scripts/lib/secret-egress-proxy.mjs');
      const report = diagnoseProxy(store.secretsDir());
      for (const [key, value] of Object.entries(report)) console.log(`${key}: ${value}`);
      if (Object.values(report).some((value) => /^(missing|set:)/.test(value))) process.exitCode = 1;
    }));

  return command;
}
