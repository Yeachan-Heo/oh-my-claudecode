/**
 * `omc ssh`: manages the host registry that the ssh_exec tool reads (src/lib/ssh-hosts.ts). This command is the only
 * writer of the registry. `add --trust-host` fetches a host key with ssh-keyscan, shows its fingerprint, and adds the
 * key to known_hosts only after a confirmation.
 */

import { Command } from 'commander';
import { spawn } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import { createInterface } from 'readline/promises';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import {
  loadSshHosts,
  projectSshHostsPath,
  readSshHostFileEntries,
  sshTargetArgs,
  userSshHostsPath,
  validateSshHostEntry,
  type SshHostEntry,
  type SshHostScope,
} from '../../lib/ssh-hosts.js';
import { quotePosix, runSsh, SSH_CONNECT_FAILED } from '../../tools/ssh/transport.js';
import { integerOption } from '../utils/integer-option.js';

export type ConfirmTrust = (question: string) => Promise<boolean>;

export interface SshCommandOptions {
  /** Asks the user to trust a host key. The default reads a yes or no answer from a terminal and says no otherwise. */
  confirm?: ConfirmTrust;
}

interface AddOptions {
  user?: string;
  port?: number;
  key?: string;
  root?: string;
  scope: string;
  trustHost?: boolean;
}

interface ScopeOptions {
  scope: string;
}

/** Preferred host key types, in order. The first one the host offers is trusted. */
const KEY_TYPE_PREFIXES = ['ssh-ed25519', 'ecdsa-sha2-', 'ssh-rsa'];
const COMMAND_TIMEOUT_MS = 30_000;

function parseScope(value: string | undefined): SshHostScope | undefined {
  return value === 'user' || value === 'project' ? value : undefined;
}

function registryPathFor(scope: SshHostScope): string {
  return scope === 'user' ? userSshHostsPath() : projectSshHostsPath();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs a command and collects its output. `input` is written to its stdin. Never uses a shell. */
function runCapture(command: string, args: string[], input = ''): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // A command may exit without reading its input; its exit status decides the result, not the broken pipe.
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ ok: false, stdout, stderr: errorMessage(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/** The host key line that ssh-keyscan returns for the preferred key type. */
async function fetchHostKey(entry: SshHostEntry): Promise<string> {
  const args = ['-T', '10', '-t', 'ed25519,ecdsa,rsa'];
  if (entry.port !== undefined) args.push('-p', String(entry.port));
  args.push(entry.host);
  const result = await runCapture('ssh-keyscan', args);
  if (!result.ok) throw new Error(`ssh-keyscan failed: ${result.stderr.trim() || 'no output'}`);
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  for (const prefix of KEY_TYPE_PREFIXES) {
    const line = lines.find((candidate) => (candidate.split(/\s+/)[1] ?? '').startsWith(prefix));
    if (line !== undefined) return line;
  }
  throw new Error('ssh-keyscan returned no ed25519, ecdsa or rsa host key');
}

async function fingerprintOf(line: string): Promise<string> {
  const result = await runCapture('ssh-keygen', ['-lf', '-'], `${line}\n`);
  if (!result.ok) throw new Error(`ssh-keygen failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** Appends one known_hosts line. Returns false when the same line is already there. */
function addKnownHostLine(line: string): boolean {
  const dir = join(homedir(), '.ssh');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'known_hosts');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current.split('\n').includes(line)) return false;
  const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
  appendFileSync(path, `${separator}${line}\n`, { mode: 0o600 });
  return true;
}

/** Fetches the host key and shows its fingerprint. Returns the key line when `confirm` says yes, otherwise undefined. */
async function confirmHostKey(entry: SshHostEntry, confirm: ConfirmTrust): Promise<string | undefined> {
  const line = await fetchHostKey(entry);
  const fingerprint = await fingerprintOf(line);
  const approved = await confirm(`Host key for ${entry.host}:\n${fingerprint}\nAdd it to known_hosts? [y/N] `);
  return approved ? line : undefined;
}

async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** Runs a task and maps a thrown error to a message and exit code 1. Sets the exit code only when it is not 0. */
async function guard(task: () => Promise<number>): Promise<void> {
  let code: number;
  try {
    code = await task();
  } catch (error) {
    console.error(errorMessage(error));
    code = 1;
  }
  if (code !== 0) process.exitCode = code;
}

/**
 * The canonical form of a remote directory: the physical path that the host's shell reports after `cd`. With a confirmed
 * host key line, ssh checks the host against that line only, so the root is resolved before known_hosts is written.
 */
async function resolveRemoteRoot(
  entry: SshHostEntry,
  root: string,
  trustedLine: string | undefined,
): Promise<{ ok: true; root: string } | { ok: false; message: string }> {
  const dir = trustedLine === undefined ? undefined : mkdtempSync(join(tmpdir(), 'omc-ssh-root-'));
  try {
    const knownHostsFile = dir === undefined ? undefined : join(dir, 'known_hosts');
    if (dir !== undefined && trustedLine !== undefined) writeFileSync(join(dir, 'known_hosts'), `${trustedLine}\n`, { mode: 0o600 });
    const run = await runSsh([...sshTargetArgs(entry, knownHostsFile), `cd -- ${quotePosix(root)} && pwd -P`], COMMAND_TIMEOUT_MS);
    if (run.failure !== undefined || run.timedOut) {
      return { ok: false, message: `ssh did not answer for "${entry.name}"` };
    }
    if (run.exitCode === SSH_CONNECT_FAILED) {
      const reason = run.stderr.trim().split('\n').pop() ?? '';
      return { ok: false, message: `ssh could not connect to "${entry.name}" or verify its host key (exit code ${SSH_CONNECT_FAILED})${reason ? `: ${reason}` : ''}` };
    }
    const canonical = run.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (run.exitCode !== 0 || !canonical.startsWith('/')) {
      return { ok: false, message: `root "${root}" is not a directory on "${entry.name}" (exit code ${run.exitCode})` };
    }
    return { ok: true, root: canonical };
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

function describeEntry(host: SshHostEntry & { scope: SshHostScope }): string {
  const target = host.user !== undefined ? `${host.user}@${host.host}` : host.host;
  const port = host.port !== undefined ? `  port ${host.port}` : '';
  const key = host.key !== undefined ? `  key ${host.key}` : '';
  const root = host.root !== undefined ? `  root ${host.root}` : '';
  return `${host.name}  ${target}${port}${key}${root}  [${host.scope}]`;
}

export function sshCommand(options: SshCommandOptions = {}): Command {
  const confirm = options.confirm ?? askYesNo;
  const cmd = new Command('ssh');
  cmd.description('Manage the host registry used by the ssh_exec tool');

  cmd
    .command('add <name> <host>')
    .description('Register a host under a name')
    .option('--user <user>', 'remote user')
    .option('--port <n>', 'remote port', integerOption(1, 65535))
    .option('--key <path>', 'identity file, resolved to an absolute path')
    .option('--root <path>', 'absolute remote directory for the ssh file tools, resolved on the host and stored canonical')
    .option('--scope <scope>', 'user or project registry', 'user')
    .option('--trust-host', 'fetch the host key with ssh-keyscan, show its fingerprint, and add it to known_hosts after confirmation')
    .action(async (name: string, host: string, addOptions: AddOptions) => {
      await guard(() => addHost(name, host, addOptions, confirm));
    });

  cmd
    .command('list')
    .description('List registered hosts')
    .option('--scope <scope>', 'show only the user or project registry')
    .action(async (listOptions: { scope?: string }) => {
      await guard(async () => {
        const scope = listOptions.scope === undefined ? undefined : parseScope(listOptions.scope);
        if (listOptions.scope !== undefined && scope === undefined) {
          console.error('scope must be user or project');
          return 1;
        }
        const hosts = loadSshHosts().filter((host) => scope === undefined || host.scope === scope);
        if (hosts.length === 0) console.log('no hosts registered');
        for (const host of hosts) console.log(describeEntry(host));
        return 0;
      });
    });

  cmd
    .command('remove <name>')
    .description('Remove a registered host')
    .option('--scope <scope>', 'user or project registry', 'user')
    .action(async (name: string, removeOptions: ScopeOptions) => {
      await guard(async () => {
        const scope = parseScope(removeOptions.scope);
        if (scope === undefined) {
          console.error('scope must be user or project');
          return 1;
        }
        const path = registryPathFor(scope);
        const entries = readSshHostFileEntries(path);
        const index = entries.findIndex((entry) => isEntryNamed(entry, name));
        if (index === -1) {
          console.error(`no host named "${name}" in the ${scope} registry`);
          return 1;
        }
        entries.splice(index, 1);
        atomicWriteJsonSync(path, entries);
        console.log(`removed ${name} from the ${scope} registry`);
        return 0;
      });
    });

  return cmd;
}

function isEntryNamed(entry: unknown, name: string): boolean {
  return typeof entry === 'object' && entry !== null && (entry as { name?: unknown }).name === name;
}

async function addHost(name: string, host: string, options: AddOptions, confirm: ConfirmTrust): Promise<number> {
  const scope = parseScope(options.scope);
  if (scope === undefined) {
    console.error('scope must be user or project');
    return 1;
  }
  const candidate: Record<string, unknown> = { name, host };
  if (options.user !== undefined) candidate.user = options.user;
  if (options.port !== undefined) candidate.port = options.port;
  if (options.key !== undefined) candidate.key = resolve(options.key);
  if (options.root !== undefined) candidate.root = options.root;
  const check = validateSshHostEntry(candidate);
  if (!check.ok) {
    console.error(`host not added: ${check.reason}`);
    return 1;
  }

  const path = registryPathFor(scope);
  const nameTaken = (entries: unknown[]): boolean => entries.some((entry) => isEntryNamed(entry, name));
  const refuseTaken = (): number => {
    console.error(`"${name}" is already registered in the ${scope} registry; remove it first`);
    return 1;
  };
  if (nameTaken(readSshHostFileEntries(path))) return refuseTaken();

  // The key is confirmed before the host is contacted again or anything is written. The registry is read again after the
  // prompt, which can wait for a long time, so an entry added meanwhile is kept. known_hosts changes only after the
  // registry is written.
  let trustedLine: string | undefined;
  if (options.trustHost === true) {
    trustedLine = await confirmHostKey(check.entry, confirm);
    if (trustedLine === undefined) {
      console.error('host key not trusted; nothing was added');
      return 1;
    }
  }

  if (check.entry.root !== undefined) {
    const resolved = await resolveRemoteRoot(check.entry, check.entry.root, trustedLine);
    if (resolved.ok === false) {
      console.error(`host not added: ${resolved.message}`);
      return 1;
    }
    check.entry.root = resolved.root;
  }

  const entries = readSshHostFileEntries(path);
  if (nameTaken(entries)) return refuseTaken();
  entries.push(check.entry);
  atomicWriteJsonSync(path, entries);
  if (trustedLine !== undefined) addKnownHostLine(trustedLine);
  console.log(`added ${name} to the ${scope} registry`);
  return 0;
}
