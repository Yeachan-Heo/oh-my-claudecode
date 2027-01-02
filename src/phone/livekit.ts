/**
 * Self-hosted LiveKit for the phone: the LiveKit server, its SIP service and Redis, three Docker containers on the host
 * network, run by docker compose from the copy of scripts/phone/livekit/compose.yaml in the phone folder. Install writes
 * the filled config files next to that copy. The own key pair lives in keys.json in the LiveKit folder, apart from the
 * LiveKit Cloud keys in secrets.env, and the Redis password lives in redis.conf; all are made once and kept by a later
 * install. Nothing here changes the firewall: the rules Twilio needs are returned
 * as text for the operator to apply. The containers run as the account that owns the files (OMC_PHONE_UID and
 * OMC_PHONE_GID), so they can read the 0600 config files and write the Redis data folder.
 */
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { getPackageDir } from '../utils/package-dir.js';
import { type CommandResult, type RunCommand, runProgram } from './python-env.js';
import { phonePaths } from './paths.js';
import { readSecrets } from './secrets.js';

export const LIVEKIT_CONTAINERS = {
  livekit: 'omc-phone-livekit',
  sip: 'omc-phone-sip',
  redis: 'omc-phone-redis',
} as const;
export type LivekitService = keyof typeof LIVEKIT_CONTAINERS;

/** The symbols the templates in scripts/phone/livekit may use. Any other `{{...}}` in a template is an error. */
export const TEMPLATE_SYMBOLS = ['API_KEY', 'API_SECRET', 'REDIS_PASSWORD'] as const;
export type TemplateSymbol = (typeof TEMPLATE_SYMBOLS)[number];

/** A port a container binds on the host. Checked before an install or a start, unless its own container already runs. */
const PORT_CHECKS: ReadonlyArray<{ service: LivekitService; port: number; protocol: 'tcp' | 'udp' }> = [
  { service: 'sip', port: 5060, protocol: 'tcp' },
  { service: 'sip', port: 5060, protocol: 'udp' },
  { service: 'redis', port: 6379, protocol: 'tcp' },
  { service: 'livekit', port: 7880, protocol: 'tcp' },
  { service: 'livekit', port: 7881, protocol: 'tcp' },
];

/** SIP signalling addresses of Twilio, from https://www.twilio.com/docs/sip-trunking/ip-addresses. */
const TWILIO_SIP_ADDRESSES = [
  '54.172.60.0/30',
  '54.244.51.0/30',
  '54.171.127.192/30',
  '35.156.191.128/30',
  '54.65.63.192/30',
  '54.169.127.128/30',
  '54.252.254.64/30',
  '177.71.206.192/30',
] as const;
const SIP_PORT = 5060;

const COMPOSE_PROJECT = 'omc-phone';
const COMPOSE_FILE = 'compose.yaml';
const LIVEKIT_CONFIG = 'livekit.yaml';
const SIP_CONFIG = 'sip.yaml';
const REDIS_CONFIG = 'redis.conf';
/** The own key pair as JSON, mode 0600. It stays in this folder, apart from the LiveKit Cloud keys in secrets.env. */
const OWN_KEYS_FILE = 'keys.json';
/** Hosts of the own server on this computer. Only an address with one of them takes the own key pair. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** The Redis data folder in the LiveKit folder, mounted as /data. Mode 0700, owned by the account running the containers. */
const REDIS_DATA_DIR = 'redis-data';
/** Everything an install leaves in the LiveKit folder; all of them present means the install finished. */
const INSTALLED_FILES = [COMPOSE_FILE, LIVEKIT_CONFIG, SIP_CONFIG, REDIS_CONFIG, OWN_KEYS_FILE] as const;
/** Variables the docker and ufw commands get from the parent; the rest, such as the provider keys, stays out. */
const TOOL_VARIABLES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT'] as const;

export interface LivekitIo {
  readonly platform: NodeJS.Platform;
  readonly run: RunCommand;
  /** True when a program other than this one already uses the port on this host. */
  portBusy(port: number, protocol: 'tcp' | 'udp'): Promise<boolean>;
  /** Milliseconds to wait after compose up, before the containers are checked. Tests use 0. */
  readonly settleMs?: number;
  /** Folder with compose.yaml and the three .tpl files. Defaults to scripts/phone/livekit of this package. */
  readonly templateDir?: string;
}

export type LivekitResult = { ok: true } | { ok: false; message: string };
export type InstallResult = { ok: true; firewallRules: string } | { ok: false; message: string };
/** Whether the firewall lets port 5060 in from every address. `unknown` when the firewall cannot be read. */
export type SipExposure = 'open' | 'restricted' | 'unknown';

export interface LivekitStatus {
  installed: boolean;
  running: Record<LivekitService, boolean>;
  sip5060: SipExposure;
  warnings: string[];
}

/** How long a start waits before the containers are checked: a container that fails at once, or restarts, shows by then. */
const CONTAINER_SETTLE_MS = 5_000;

export function defaultLivekitIo(): LivekitIo {
  return { platform: process.platform, run: runProgram, portBusy: portInUse, settleMs: CONTAINER_SETTLE_MS };
}

/** The folder of the self-hosted LiveKit files inside the phone folder. */
export function livekitDir(): string {
  return join(phonePaths().root, 'livekit');
}

/** The own key pair of the LiveKit server, from the LiveKit folder. Undefined before the first install. */
export interface OwnLivekitKeys {
  apiKey: string;
  apiSecret: string;
}

/** Said instead of a keys file's content when the file is not JSON: the parser's own message can quote the file. */
const OWN_KEYS_UNREADABLE =
  'The own LiveKit keys file is not valid JSON. Run omc phone livekit remove, then omc phone livekit install, then omc phone setup again.';

export function ownLivekitKeys(): OwnLivekitKeys | undefined {
  const file = join(livekitDir(), OWN_KEYS_FILE);
  if (!existsSync(file)) return undefined;
  let parsed: Partial<OwnLivekitKeys> | null;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<OwnLivekitKeys> | null;
  } catch {
    throw new Error(OWN_KEYS_UNREADABLE);
  }
  if (parsed === null || typeof parsed.apiKey !== 'string' || typeof parsed.apiSecret !== 'string') return undefined;
  return { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret };
}

/** Whether a LiveKit address points at this computer. */
export function isLoopbackLivekitUrl(livekitUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(livekitUrl).hostname);
  } catch {
    return false;
  }
}

/** Whether a LiveKit address is the own server on this computer: a loopback address once the LiveKit folder exists. Before the install it is an ordinary address. */
export function isOwnLivekitUrl(livekitUrl: string): boolean {
  return isLoopbackLivekitUrl(livekitUrl) && existsSync(livekitDir());
}

/** The own key pair for this LiveKit address, when the address is the own server on this computer. Any other address gets none. */
export function ownLivekitKeysFor(livekitUrl: string): OwnLivekitKeys | undefined {
  return isOwnLivekitUrl(livekitUrl) ? ownLivekitKeys() : undefined;
}

/**
 * The keys for a LiveKit address. The own server gets its own key pair from keys.json and never the LiveKit Cloud pair in
 * secrets.env; without that file it gets no LiveKit key. Any other address, and a loopback address before the own server is
 * installed, gets the keys unchanged.
 */
export function keysForLivekit(livekitUrl: string, keys: Record<string, string>): Record<string, string> {
  if (!isOwnLivekitUrl(livekitUrl)) return keys;
  const own = ownLivekitKeys();
  const result = { ...keys };
  delete result.LIVEKIT_API_KEY;
  delete result.LIVEKIT_API_SECRET;
  if (own !== undefined) {
    result.LIVEKIT_API_KEY = own.apiKey;
    result.LIVEKIT_API_SECRET = own.apiSecret;
  }
  return result;
}

/** The text that tells the operator which firewall rules Twilio needs. Nothing is applied. */
export function twilioFirewallRules(): string {
  const ufwRules = TWILIO_SIP_ADDRESSES.flatMap((address) =>
    (['tcp', 'udp'] as const).map((protocol) => `  ufw allow from ${address} to any port ${SIP_PORT} proto ${protocol}`),
  );
  return [
    `Allow SIP signalling from Twilio to port ${SIP_PORT} (tcp and udp) before the first start.`,
    'OMC does not change the firewall. Apply these rules yourself. Twilio addresses:',
    ...TWILIO_SIP_ADDRESSES.map((address) => `  ${address}`),
    'Example with ufw, run as root:',
    ...ufwRules,
  ].join('\n');
}

/** Fills a template. Only the three symbols are allowed; any other `{{...}}` makes the template invalid. */
export function renderTemplate(text: string, values: Record<TemplateSymbol, string>): string {
  const out = text.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) => {
    if (!(TEMPLATE_SYMBOLS as readonly string[]).includes(name)) {
      throw new Error(`unknown template symbol: ${name}`);
    }
    return values[name as TemplateSymbol];
  });
  if (out.includes('{{')) throw new Error('template has an unclosed symbol');
  return out;
}

/** Whether a ufw port field (`5060`, `5000:6000/udp`, `5060,5061/tcp`) covers the port. Null when the field is no port list, such as an application profile. */
function portFieldCovers(field: string, port: number): boolean | null {
  if (field === 'Anywhere') return true;
  const ports = field.replace(/\/(tcp|udp)$/, '');
  if (!/^\d+(:\d+)?(,\d+(:\d+)?)*$/.test(ports)) return null;
  return ports.split(',').some((part) => {
    const [low = Number.NaN, high = low] = part.split(':').map(Number);
    return low <= port && port <= high;
  });
}

/**
 * Reads ufw's verbose status. Only an active firewall whose answer is known counts; everything else is unknown. A rule that
 * allows from anywhere counts by its port field: a single port, a range or a list. An application profile cannot be read here.
 */
export function sipExposureFromUfw(output: string): SipExposure {
  if (!/^Status: active$/m.test(output)) return 'unknown';
  const incoming = /^Default: (\w+) \(incoming\)/m.exec(output)?.[1];
  let unreadable = false;
  for (const line of output.split('\n')) {
    const rule = /^(\S+)(?: \(v6\))?\s+ALLOW(?: IN)?\s+Anywhere/.exec(line);
    if (rule === null) continue;
    const covers = portFieldCovers(rule[1] ?? '', SIP_PORT);
    if (covers === true) return 'open';
    if (covers === null) unreadable = true;
  }
  if (incoming === 'allow') return 'open';
  if (unreadable) return 'unknown';
  if (incoming === 'deny' || incoming === 'reject') return 'restricted';
  return 'unknown';
}

/** Makes the config files and the container images ready. Starts nothing. Refuses before any change when a port is busy. */
export async function installLivekit(io: LivekitIo = defaultLivekitIo()): Promise<InstallResult> {
  const refusal = await preflight(io);
  if (refusal !== null) return { ok: false, message: refusal };

  let plan: InstallPlan;
  try {
    plan = planInstall(io);
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }

  const busy = await busyPorts(io);
  if (busy.length > 0) {
    return { ok: false, message: `Port ${busy.join(', ')} is in use, so LiveKit was not installed. Nothing was changed.` };
  }

  writeInstall(plan);
  const pull = await compose(io, ['pull']);
  if (pull.code !== 0) return { ok: false, message: failure('Image download failed', pull, plan.secretValues) };
  return { ok: true, firewallRules: twilioFirewallRules() };
}

/** Starts the three containers. Refused when LiveKit is not installed or a port another program uses is busy. */
export async function startLivekit(io: LivekitIo = defaultLivekitIo()): Promise<LivekitResult> {
  const refusal = await preflight(io);
  if (refusal !== null) return { ok: false, message: refusal };
  if (!installed()) return { ok: false, message: NOT_INSTALLED };
  const busy = await busyPorts(io);
  if (busy.length > 0) return { ok: false, message: `Port ${busy.join(', ')} is in use, so LiveKit was not started.` };
  const up = await compose(io, ['up', '--detach']);
  if (up.code !== 0) return { ok: false, message: failure('LiveKit did not start', up, secretValuesOnDisk()) };
  await new Promise<void>((resolve) => setTimeout(resolve, io.settleMs ?? 0));
  const running = await runningServices(io);
  const stopped = (Object.keys(running) as LivekitService[]).filter((service) => !running[service]);
  if (stopped.length > 0) {
    const names = stopped.map((service) => LIVEKIT_CONTAINERS[service]).join(', ');
    return { ok: false, message: `LiveKit did not start: ${names} not running. See docker logs for the reason.` };
  }
  return { ok: true };
}

/** Stops the containers and keeps them and their files, so a start brings them back. */
export async function stopLivekit(io: LivekitIo = defaultLivekitIo()): Promise<LivekitResult> {
  const refusal = await preflight(io);
  if (refusal !== null) return { ok: false, message: refusal };
  if (!installed()) return { ok: false, message: NOT_INSTALLED };
  const stop = await compose(io, ['stop']);
  if (stop.code !== 0) return { ok: false, message: failure('LiveKit did not stop', stop, secretValuesOnDisk()) };
  return { ok: true };
}

/**
 * Removes the containers, their network and their anonymous volumes, then the LiveKit folder with the config files, the
 * own keys and the Redis data. When the containers cannot be removed, the files stay so the next remove can try again.
 * The LiveKit Cloud keys in secrets.env are not touched here.
 */
export async function removeLivekit(io: LivekitIo = defaultLivekitIo()): Promise<LivekitResult> {
  const dir = livekitDir();
  if (!existsSync(dir)) return { ok: true };
  // compose.yaml is the file the containers run from: when it is there, its containers come down before the files go.
  if (existsSync(join(dir, COMPOSE_FILE))) {
    const down = await compose(io, ['down', '--volumes', '--remove-orphans']);
    if (down.code !== 0) return { ok: false, message: failure('LiveKit containers were not removed', down, secretValuesOnDisk()) };
  }
  rmSync(dir, { recursive: true, force: true });
  return { ok: true };
}

/** What runs now, which ports the firewall leaves open, and the warnings that follow. Prints no keys. */
export async function livekitStatus(io: LivekitIo = defaultLivekitIo()): Promise<LivekitStatus> {
  const isInstalled = installed();
  const linux = io.platform === 'linux';
  const running = isInstalled && linux ? await runningServices(io) : noneRunning();
  const sip5060 = isInstalled ? await sipExposure(io) : 'unknown';
  const warnings: string[] = [];
  if (isInstalled && sip5060 === 'open') {
    warnings.push('Port 5060 is open to all addresses. Allow SIP only from the Twilio addresses.');
  }
  if (isInstalled && sip5060 === 'unknown') {
    warnings.push('Cannot tell whether the firewall lets port 5060 in from all addresses. Check the firewall by hand.');
  }
  return { installed: isInstalled, running, sip5060, warnings };
}

const NOT_INSTALLED = 'LiveKit is not installed. Run omc phone livekit install first.';
const UNSUPPORTED = (platform: NodeJS.Platform): string =>
  `Self-hosted LiveKit runs only on Linux with Docker Compose, not on ${platform}. Use LiveKit Cloud instead.`;
const NO_COMPOSE = 'Docker Compose is not available. Install Docker with the compose plugin, or use LiveKit Cloud.';

interface InstallPlan {
  /** Every value that must never reach output or arguments. */
  secretValues: string[];
  /** The own key pair, written to keys.json. */
  keys: OwnLivekitKeys;
  /** Contents of the four files, by name. */
  files: Record<string, string>;
}

function planInstall(io: LivekitIo): InstallPlan {
  const templates = io.templateDir ?? join(getPackageDir(), 'scripts', 'phone', 'livekit');
  const keys = ownLivekitKeys() ?? { apiKey: token('API', 8), apiSecret: token('S', 32) };
  const redisPassword = storedRedisPassword(join(livekitDir(), REDIS_CONFIG)) ?? token('R', 24);
  const values: Record<TemplateSymbol, string> = { API_KEY: keys.apiKey, API_SECRET: keys.apiSecret, REDIS_PASSWORD: redisPassword };
  const read = (name: string): string => readFileSync(join(templates, name), 'utf8');
  return {
    secretValues: [keys.apiKey, keys.apiSecret, redisPassword],
    keys,
    files: {
      [COMPOSE_FILE]: read(COMPOSE_FILE),
      [LIVEKIT_CONFIG]: renderTemplate(read(`${LIVEKIT_CONFIG}.tpl`), values),
      [SIP_CONFIG]: renderTemplate(read(`${SIP_CONFIG}.tpl`), values),
      [REDIS_CONFIG]: renderTemplate(read(`${REDIS_CONFIG}.tpl`), values),
    },
  };
}

function writeInstall(plan: InstallPlan): void {
  const dir = livekitDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dataDir = join(dir, REDIS_DATA_DIR);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  atomicWriteFileSync(join(dir, OWN_KEYS_FILE), JSON.stringify(plan.keys), undefined, undefined, true);
  for (const [name, content] of Object.entries(plan.files)) {
    atomicWriteFileSync(join(dir, name), content, undefined, undefined, true);
  }
}

/** A random value: a letter first, so YAML never reads it as a number or a boolean, then hex digits only. */
function token(prefix: string, bytes: number): string {
  return prefix + randomBytes(bytes).toString('hex');
}

/** The Redis password of an earlier install, read from its `requirepass` line. */
function storedRedisPassword(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  return /^requirepass "([^"\\]+)"$/m.exec(readFileSync(file, 'utf8'))?.[1];
}

function installed(): boolean {
  return INSTALLED_FILES.every((name) => existsSync(join(livekitDir(), name)));
}

/** The keys of the last install, for redacting output. Empty when nothing is installed. */
function secretValuesOnDisk(): string[] {
  const stored = readSecrets();
  // An unreadable keys file gives no value to redact; ownLivekitKeys would throw its message here.
  let own: OwnLivekitKeys | undefined;
  try {
    own = ownLivekitKeys();
  } catch {
    own = undefined;
  }
  const redis = storedRedisPassword(join(livekitDir(), REDIS_CONFIG));
  return [stored.LIVEKIT_API_KEY, stored.LIVEKIT_API_SECRET, own?.apiKey, own?.apiSecret, redis].filter((value): value is string =>
    Boolean(value),
  );
}

/** The reason a command cannot run here, or null when it can. */
async function preflight(io: LivekitIo): Promise<string | null> {
  if (io.platform !== 'linux') return UNSUPPORTED(io.platform);
  const version = await tool(io, 'docker', ['compose', 'version']);
  return version.code === 0 ? null : NO_COMPOSE;
}

/** The checked ports that something other than a running LiveKit container uses. */
async function busyPorts(io: LivekitIo): Promise<string[]> {
  const running = await runningServices(io);
  const busy: string[] = [];
  for (const check of PORT_CHECKS) {
    if (running[check.service]) continue;
    if (await io.portBusy(check.port, check.protocol)) busy.push(`${check.port}/${check.protocol}`);
  }
  return busy;
}

async function runningServices(io: LivekitIo): Promise<Record<LivekitService, boolean>> {
  const running = noneRunning();
  for (const service of Object.keys(LIVEKIT_CONTAINERS) as LivekitService[]) {
    // A container that restarts in a loop reads as restarting, so it does not count as running.
    const result = await tool(io, 'docker', ['inspect', '--format', '{{.State.Status}}', LIVEKIT_CONTAINERS[service]]);
    running[service] = result.code === 0 && result.stdout.trim() === 'running';
  }
  return running;
}

function noneRunning(): Record<LivekitService, boolean> {
  return { livekit: false, sip: false, redis: false };
}

async function sipExposure(io: LivekitIo): Promise<SipExposure> {
  if (io.platform !== 'linux') return 'unknown';
  const ufw = await tool(io, 'ufw', ['status', 'verbose']);
  return ufw.code === 0 ? sipExposureFromUfw(ufw.stdout) : 'unknown';
}

/** Runs docker compose on the LiveKit files, with the project name fixed and the owner ids set. */
function compose(io: LivekitIo, args: string[]): Promise<CommandResult> {
  const dir = livekitDir();
  return tool(io, 'docker', ['compose', '--project-name', COMPOSE_PROJECT, '--file', join(dir, COMPOSE_FILE), ...args], {
    cwd: dir,
    env: ownerEnv(),
  });
}

/** The ids of the account that owns the LiveKit files. Empty where the platform has no ids, which preflight refuses first. */
function ownerEnv(): Record<string, string> {
  return { OMC_PHONE_UID: String(process.getuid?.() ?? ''), OMC_PHONE_GID: String(process.getgid?.() ?? '') };
}

/** Where a tool runs and the extra environment it gets; by default the parent's working directory and TOOL_VARIABLES only. */
interface ToolOptions {
  cwd?: string;
  env?: Record<string, string>;
}

function tool(io: LivekitIo, command: string, args: string[], options: ToolOptions = {}): Promise<CommandResult> {
  const env: NodeJS.ProcessEnv = { ...options.env };
  for (const name of TOOL_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return io.run(command, args, options.cwd === undefined ? { env } : { cwd: options.cwd, env });
}

/** The last line of a failed command's output, with every key and password removed. */
function failure(what: string, result: CommandResult, secrets: string[]): string {
  const output = redact(result.stderr.trim() || result.stdout.trim(), secrets);
  const lines = output.split('\n').filter((line) => line.trim() !== '');
  return `${what}: ${lines.at(-1) ?? 'no output'}`;
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const value of secrets) if (value !== '') out = out.split(value).join('[redacted]');
  return out;
}

/** Checks whether a TCP or UDP port on all addresses is taken by another program. */
function portInUse(port: number, protocol: 'tcp' | 'udp'): Promise<boolean> {
  return new Promise((resolve) => {
    if (protocol === 'tcp') {
      const server = createServer();
      server.once('error', () => resolve(true));
      server.listen(port, '0.0.0.0', () => server.close(() => resolve(false)));
      return;
    }
    const socket = createSocket('udp4');
    socket.once('error', () => {
      socket.close();
      resolve(true);
    });
    socket.bind(port, '0.0.0.0', () => socket.close(() => resolve(false)));
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}
