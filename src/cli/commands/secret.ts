import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { Command } from 'commander';
import { isToolGroupEnabled } from '../../../scripts/lib/tool-groups.mjs';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { readHiddenValue } from '../../secrets/prompt.js';
import { opRead } from '../../secrets/onepassword.js';
import { recordAudit } from '../../../scripts/lib/secret-audit.mjs';

/** The longest a command waits for `op read` when the hook's nonce is redeemed. */
const OP_READ_DEADLINE_MS = 15_000;
import { quoteForCmd } from '../tmux-utils.js';

/** The secrets commands run only while the secrets group is enabled: OMC_ENABLE_TOOLS names it and OMC_DISABLE_TOOLS does not. */
export function assertSecretsEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isToolGroupEnabled('secrets', env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) {
    throw new Error('omc secret needs OMC_ENABLE_TOOLS=secrets (the secrets group is off by default)');
  }
}

/**
 * `op` and `approve` change the policy of an item, so a process without a terminal (a plain, non-interactive Bash call) is refused.
 * This blocks plain calls only: a process under a pseudo-terminal passes it, so the model's instructions, not this check, keep it off.
 */
function assertTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('this command runs on a terminal: the person runs it, the model never does');
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * The value of a file, without the one line end that an editor adds and without the UTF-8 byte order mark that PowerShell writes.
 * UTF-16 text and any file with a NUL byte are refused: they are not the value the file holds once read as UTF-8.
 */
export function valueFromFile(file: string): string {
  const bytes = readFileSync(file);
  const utf16 = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
  if (utf16 || bytes.includes(0)) throw new Error(`${file} is not UTF-8 text: save the value as UTF-8 without a byte order mark`);
  return bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
}

/** What `omc secret proxy` starts: the program and its arguments, or for a Windows shim the cmd.exe line that runs it. */
export interface CommandLaunch {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/** The names that a Windows PATH lookup takes: letters, digits, and . _ + - (g++ is one). */
export const WINDOWS_COMMAND_NAME = /^[A-Za-z0-9._+-]+$/;

/**
 * The launch of `omc secret proxy -- <command>`. A name with a path separator or a drive letter runs as given; a bare name is looked up
 * on PATH by `resolve`. On Windows npm installs commands such as npm, npx and wrangler as .cmd shims, which CreateProcess cannot start:
 * a .cmd or .bat runs through cmd.exe (from ComSpec, else SystemRoot) with every argument quoted for cmd. Elsewhere the command runs as given.
 */
export function commandLaunch(
  argv: string[],
  platform: NodeJS.Platform,
  resolve: (name: string) => string,
  env: NodeJS.ProcessEnv = process.env,
): CommandLaunch {
  const [name, ...args] = argv;
  if (name === undefined || name.trim() === '') throw new Error('omc secret proxy needs a command after --');
  if (platform !== 'win32') return { command: name, args };
  const program = /[\\/]|^[A-Za-z]:/.test(name) ? win32.normalize(name) : resolve(name);
  if (!/\.(cmd|bat)$/i.test(program)) return { command: program, args };
  return {
    command: env.ComSpec || win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/s', '/c', `"${[program, ...args].map(cmdArgument).join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * One word for the cmd.exe line. cmd.exe expands a % even inside quotes, so such an argument is refused. A quoted word keeps its
 * trailing backslashes doubled: the program reads a backslash before the closing quote as an escaped quote otherwise.
 */
function cmdArgument(arg: string): string {
  if (arg.includes('%')) {
    throw new Error('cmd.exe would expand the % of an argument of a .cmd or .bat command: pass the value through a file or an environment variable');
  }
  const quoted = quoteForCmd(arg);
  if (quoted === arg) return quoted;
  return quoteForCmd(arg.replace(/\\+$/, (slashes) => slashes + slashes));
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGHUP'];

/**
 * Runs the launch with the given environment and resolves with its exit code. A SIGTERM or SIGHUP to omc goes to the command too,
 * so stopping omc stops the command; the listeners are removed once the command has exited.
 */
export function runCommand(launch: CommandLaunch, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env,
      stdio: 'inherit',
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      // Last, so that no spread can override it.
      windowsHide: true,
    });
    const forward = (signal: NodeJS.Signals): void => {
      child.kill(signal);
    };
    const release = (): void => {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
    };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    child.on('error', (error) => {
      release();
      reject(error);
    });
    child.on('exit', (code, signal) => {
      release();
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}

/**
 * The stored secrets, then the pending requests of the agent. A request's reason is the agent's text: its control and format characters print
 * as `?`, so the terminal takes no escape sequence from it.
 */
function formatList(rows: store.SecretMetadata[], requests: store.SecretRequest[]): string {
  const lines = rows.map((row) => `${row.name}  ${row.kind}  ${row.allowedHosts.join(',') || '-'}  ${row.updatedAt}`);
  for (const request of requests) {
    const reason = request.reason.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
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
    .command('op <name>')
    .description('Store a 1Password item: the value stays in 1Password and is read with op read when a command runs')
    .requiredOption('--ref <ref>', 'the item reference, op://vault/item/field')
    .requiredOption('--policy <policy>', 'auto (substituted), approve (substituted under a grant) or deny (never substituted)')
    .option('--grant-ttl-hours <hours>', 'how long one approval lasts', '1')
    .option('--host <host>', 'a host the value may be sent to, repeatable', collect, [] as string[])
    .action(reporting((name: string, options: { ref: string; policy: string; grantTtlHours: string; host: string[] }) => {
      assertSecretsEnabled();
      assertTerminal();
      const meta = store.setOpItem(store.secretsDir(), {
        name,
        ref: options.ref,
        policy: options.policy,
        grantTtlHours: Number(options.grantTtlHours),
        allowedHosts: options.host,
      });
      console.log(`stored ${meta.name} (op, ${meta.policy}), updated ${meta.updatedAt}`);
    }));

  command
    .command('approve <name>')
    .description('Grant an approve item for its grant length: the person runs this, the model is told never to (a plain non-terminal call is refused)')
    .action(reporting((name: string) => {
      assertSecretsEnabled();
      assertTerminal();
      const meta = store.grantOp(store.secretsDir(), name);
      console.log(`granted ${meta.name} until ${meta.grantUntil}`);
    }));

  command
    .command('get <name>')
    .description('Print a secret for one nonce: the hook runs this inside a command, the model never does')
    .option('--nonce <nonce>', 'the one-use nonce that the hook issued for this secret')
    .action(reporting((name: string, options: { nonce?: string }) => {
      assertSecretsEnabled();
      if (!options.nonce) throw new Error('a nonce is required');
      const dir = store.secretsDir();
      const target = store.redeemNonceTarget(dir, name, options.nonce);
      if (target.source === 'env') {
        process.stdout.write(target.value);
        return;
      }
      const read = opRead(target.ref, { deadlineMs: OP_READ_DEADLINE_MS });
      // The read is audited before the value is printed: when the row cannot be written, no value leaves.
      recordAudit(dir, {
        name,
        decision: read.ok ? 'read' : 'read-failed',
        reason: read.ok ? 'read at execution' : read.status,
      });
      if (!read.ok) throw new Error(`1Password read failed for ${name}: ${read.status}`);
      process.stdout.write(read.value);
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
      // The launch is checked before the proxy starts, so a bad command name fails here and not after the proxy is listening.
      // A Windows command is looked up on PATH without the non-standard-location warning that would repeat on every run.
      const { resolveCliBinaryPath } = await import('../../team/model-contract.js');
      const launch = commandLaunch(commandArgs, process.platform, (name) =>
        resolveCliBinaryPath(name, { namePattern: WINDOWS_COMMAND_NAME, warnNonStandard: false }));
      // The proxy loads only here: the other commands do not start TLS and HTTP clients.
      const { startEgressProxy } = await import('../../../scripts/lib/secret-egress-proxy.mjs');
      const session = await startEgressProxy({ dir: store.secretsDir(), names });
      try {
        process.exitCode = await runCommand(launch, { ...process.env, ...session.env });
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
