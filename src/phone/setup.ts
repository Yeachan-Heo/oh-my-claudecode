/**
 * `omc phone setup`: installs the phone on this machine and asks only for what it cannot find. A refusal comes before
 * the first change to disk and to a Twilio account, or the install is rolled back: a refused setup leaves the files and
 * the trunk as they were. Keys come from the environment or are asked for hidden; no key or token is printed.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isAbsolute, dirname } from 'node:path';
import { Writable } from 'node:stream';
import { checkTrust } from '../../scripts/lib/bg-session.mjs';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { callsConfigPath } from '../voice/calls/config.js';
import { callActive, startVoice, stopVoice, voiceRunning } from './process.js';
import { phoneEnabled, readPhoneConfig, writePhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import {
  ensurePythonEnv,
  findPython,
  writeBridgeLauncher,
  writeRuntimeFile,
  type CommandResult,
  type RunCommand,
} from './python-env.js';
import { readSecrets, writeSecrets } from './secrets.js';
import type { DriverContext, SessionDriver } from './session-driver.js';

/** The least Claude Code version that starts background sessions the phone can use. */
export const CLAUDE_MINIMUM = [2, 1, 345] as const;
/** Languages with a language pack in scripts/phone/lang. en-US is not checked on a real call yet. */
export const PHONE_LANGUAGES = ['pl-PL', 'en-US'] as const;

const TWILIO_API = 'https://api.twilio.com/2010-04-01';
const SIP_PASSWORD = 'OMC_PHONE_SIP_PASSWORD';
const ASK_ATTEMPTS = 3;
const SID = /^AC[0-9a-fA-F]{32}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const TRUNK_ID = /^[A-Za-z0-9_-]{3,64}$/;
/** The venv imports the phone modules from the version directory and creates the trunk; the password comes from env. */
const TRUNK_SCRIPT = [
  'import asyncio, os, config, twilio_trunk',
  'cfg = config.load(os.environ)',
  'print(asyncio.run(twilio_trunk.ensure(cfg, os.environ["OMC_PHONE_SIP_PASSWORD"])))',
].join('\n');

export interface AskOptions {
  /** Input is not echoed. */
  secret?: boolean;
  /** The only answers accepted; shown after the question. */
  choices?: readonly string[];
}

/** Everything setup talks to. The terminal version is terminalSetupIo(); tests pass fakes. */
export interface SetupIo {
  ask(question: string, options?: AskOptions): Promise<string>;
  print(line: string): void;
  run: RunCommand;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** A refusal: its message is printed as it is, and the changes made so far are rolled back. */
function refuse(message: string): never {
  throw new Error(message);
}

/** Undo records for the paths setup may change. A path that did not exist is removed; a file that existed gets its bytes back. */
class Undo {
  private readonly steps: Array<() => void> = [];

  keep(path: string): void {
    if (!existsSync(path)) {
      this.steps.push(() => rmSync(path, { recursive: true, force: true }));
      return;
    }
    if (statSync(path).isDirectory()) return;
    const before = readFileSync(path);
    this.steps.push(() => atomicWriteFileSync(path, before));
  }

  rollback(): void {
    for (const step of this.steps.reverse()) {
      try {
        step();
      } catch {
        // Best effort: the other paths are still put back, and the error text names no secret.
      }
    }
  }
}

/** The terminal: prompts on stdin, output on stdout, commands and HTTP as they are. */
export function terminalSetupIo(): SetupIo {
  return {
    ask: askTerminal,
    print: (line) => console.log(line),
    run: runProgram,
    fetch: (url, init) => fetch(url, init),
  };
}

function askTerminal(question: string, options: AskOptions = {}): Promise<string> {
  const secret = options.secret === true;
  const choices = options.choices ? ` [${options.choices.join('/')}]` : '';
  process.stdout.write(`${question}${choices}: `);
  let muted = secret;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question('', (answer) => {
      muted = false;
      if (secret) process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

function runProgram(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd, env: options.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function preflight(io: SetupIo): Promise<void> {
  if (!phoneEnabled()) refuse('The phone is off. Set OMC_PHONE=1 and run setup again.');
  if (process.platform === 'win32') refuse('Windows is not supported. The phone needs Linux, macOS or WSL2.');
  if (isExternalLLMDisabled()) {
    refuse('External models are disabled for OMC. The phone uses OpenAI and Fish Audio, so enable them and run setup again.');
  }
  if (callActive()) refuse('A call is in progress. Run setup after it ends.');
  const python = await findPython(io.run);
  if (!python.ok) refuse(python.hint);
  await checkClaude(io);
}

async function checkClaude(io: SetupIo): Promise<void> {
  const result = await io.run('claude', ['--version']);
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout);
  if (result.code !== 0 || found === null) refuse('Claude Code was not found. Install it, log in, and run setup again.');
  if (compareVersions(found.slice(1, 4).map(Number), CLAUDE_MINIMUM) < 0) {
    refuse(`Claude Code ${CLAUDE_MINIMUM.join('.')} or newer is needed. Update Claude Code and run setup again.`);
  }
}

function compareVersions(found: number[], minimum: readonly number[]): number {
  for (let i = 0; i < minimum.length; i++) {
    if (found[i] !== minimum[i]) return (found[i] ?? 0) - minimum[i];
  }
  return 0;
}

/** Asks until the answer passes check, three times at most. check returns the problem to show, or null when the answer is fine. */
async function askUntil(
  io: SetupIo,
  question: string,
  check: (answer: string) => string | null,
  options?: AskOptions,
): Promise<string> {
  for (let attempt = 1; attempt <= ASK_ATTEMPTS; attempt++) {
    const answer = (await io.ask(question, options)).trim();
    const problem = check(answer);
    if (problem === null) return answer;
    io.print(problem);
  }
  return refuse('Too many wrong answers. Run setup again.');
}

async function twilioGet(io: SetupIo, sid: string, token: string, path: string): Promise<unknown> {
  const credentials = Buffer.from(`${sid}:${token}`).toString('base64');
  const response = await io.fetch(`${TWILIO_API}/Accounts/${sid}${path}`, { headers: { authorization: `Basic ${credentials}` } });
  if (!response.ok) refuse(`Twilio refused the request (HTTP ${response.status}). Check the Account SID and the Auth Token.`);
  return response.json();
}

function websocketProblem(value: string): string | null {
  try {
    const protocol = new URL(value).protocol;
    if (protocol === 'ws:' || protocol === 'wss:') return null;
  } catch {
    // Not an address at all: the message below covers it.
  }
  return 'The LiveKit address starts with wss:// (or ws://).';
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

function directoriesProblem(value: string): string | null {
  const list = splitList(value);
  if (list.length === 0) return 'Give at least one folder.';
  const usable = list.every((path) => isAbsolute(path) && existsSync(path) && statSync(path).isDirectory());
  return usable ? null : 'Each folder must be an existing directory given by its absolute path.';
}

/** True once setup has asked about the text of calls: phone.storeText is in calls.json. */
function storeTextAnswered(): boolean {
  const file = callsConfigPath();
  if (!existsSync(file)) return false;
  const top = JSON.parse(readFileSync(file, 'utf8')) as { phone?: { storeText?: unknown } };
  return top.phone?.storeText !== undefined;
}

function newSipPassword(): string {
  // Twilio wants a lower-case letter, an upper-case letter and a digit in the password; the suffix guarantees them.
  return `${randomBytes(24).toString('base64url')}aA1`;
}

interface Answers {
  /** Values of calls.json: written with writePhoneConfig. */
  patch: Partial<PhoneConfig>;
  /** Full set of secrets.env. */
  secrets: Record<string, string>;
  /** Twilio Auth Token: used for the trunk of this run only, never stored. */
  twilioToken: string;
  /** Names of the keys and settings taken from the environment, for the summary. */
  fromEnvironment: string[];
  trialAccount: boolean;
}

/** Asks for what is missing. A value already stored is not asked again. Nothing is written here. */
async function collect(io: SetupIo): Promise<Answers> {
  const current = readPhoneConfig();
  const stored = readSecrets();
  const fromEnvironment: string[] = [];
  const fromEnv = (name: string): string | undefined => {
    const value = process.env[name]?.trim();
    if (value) fromEnvironment.push(name);
    return value || undefined;
  };

  const accountId = current.accountId || (await askUntil(io, 'Twilio Account SID (starts with AC)', (value) => (SID.test(value) ? null : 'The Account SID starts with AC and has 32 hex digits.')));
  const token = fromEnv('OMC_TWILIO_AUTH_TOKEN') ?? (await io.ask('Twilio Auth Token', { secret: true })).trim();
  if (token === '') refuse('The Twilio Auth Token is needed.');
  const account = (await twilioGet(io, accountId, token, '.json')) as { type?: unknown };

  const livekitUrlFromEnv = fromEnv('LIVEKIT_URL');
  if (livekitUrlFromEnv !== undefined && websocketProblem(livekitUrlFromEnv) !== null) refuse('LIVEKIT_URL must start with wss:// (or ws://).');
  const livekitUrl = livekitUrlFromEnv ?? (current.livekitUrl || (await askUntil(io, 'LiveKit server address (wss://...)', websocketProblem)));

  const secrets: Record<string, string> = {
    LIVEKIT_API_KEY: await secretValue(io, stored, fromEnvironment, 'LIVEKIT_API_KEY', 'LiveKit API key', 'LIVEKIT_API_KEY'),
    LIVEKIT_API_SECRET: await secretValue(io, stored, fromEnvironment, 'LIVEKIT_API_SECRET', 'LiveKit API secret', 'LIVEKIT_API_SECRET'),
    OPENAI_API_KEY: await secretValue(io, stored, fromEnvironment, 'OPENAI_API_KEY', 'OpenAI API key', 'OPENAI_API_KEY'),
    FISH_API_KEY: await secretValue(io, stored, fromEnvironment, 'FISH_API_KEY', 'Fish Audio API key', 'OMC_FISH_API_KEY'),
    [SIP_PASSWORD]: stored[SIP_PASSWORD] || newSipPassword(),
  };

  let from = current.from;
  if (from === '') {
    const listed = (await twilioGet(io, accountId, token, '/IncomingPhoneNumbers.json?PageSize=100')) as {
      incoming_phone_numbers?: Array<{ phone_number?: unknown; capabilities?: { voice?: unknown } }>;
    };
    const voice = (listed.incoming_phone_numbers ?? [])
      .filter((item) => item.capabilities?.voice === true && typeof item.phone_number === 'string')
      .map((item) => item.phone_number as string);
    if (voice.length === 0) refuse('The Twilio account has no number with voice. Buy one in the Twilio console and run setup again.');
    from = voice.length === 1 ? voice[0] : await askUntil(io, 'Twilio number to call from', (value) => (voice.includes(value) ? null : 'Pick one of the numbers listed.'), { choices: voice });
  }

  const ownerNumber = current.ownerNumber || (await askUntil(io, 'Your own phone number, the one the phone calls (E.164, e.g. +48...)', (value) => (E164.test(value) ? null : 'Use the international form: + and digits, for example +48...')));
  const language = current.language || (await askUntil(io, 'Language of the spoken answers', (value) => ((PHONE_LANGUAGES as readonly string[]).includes(value) ? null : `Pick one of: ${PHONE_LANGUAGES.join(', ')}.`), { choices: PHONE_LANGUAGES }));
  const fishVoiceId = current.fishVoiceId || (await askUntil(io, 'Fish Audio voice id', (value) => (/^\S+$/.test(value) ? null : 'The voice id is one word without spaces.')));
  const directories = current.directories.length > 0 ? current.directories : splitList(await askUntil(io, 'Project folders the session may read and change, separated by commas (absolute paths)', directoriesProblem));

  let storeText = current.storeText;
  if (!storeTextAnswered()) {
    io.print('Call text is saved on disk: calls/turns.jsonl, mode 0600, removed by omc phone remove.');
    storeText = (await askUntil(io, 'Save the text of calls? (yes/no)', (value) => (value === 'yes' || value === 'no' ? null : 'Answer yes or no.'), { choices: ['yes', 'no'] })) === 'yes';
  }

  return {
    patch: { accountId, from, ownerNumber, fishVoiceId, language, livekitUrl, directories, storeText },
    secrets,
    twilioToken: token,
    fromEnvironment,
    trialAccount: account.type === 'Trial',
  };
}

/** A key from the environment when it is set there, else the stored one, else typed in hidden. */
async function secretValue(
  io: SetupIo,
  stored: Record<string, string>,
  fromEnvironment: string[],
  name: string,
  label: string,
  envName: string,
): Promise<string> {
  const value = process.env[envName]?.trim();
  if (value) {
    fromEnvironment.push(envName);
    return value;
  }
  if (stored[name]) return stored[name];
  const typed = (await io.ask(label, { secret: true })).trim();
  if (typed === '') refuse(`${label} is needed.`);
  return typed;
}

/**
 * Changes the machine: the session folder (trust first, so a refusal here costs nothing), the venv, the launcher, the
 * settings and keys, the session, then the trunk, and last the trunk id in the files. Every step registers its undo
 * before it writes.
 */
async function install(io: SetupIo, driver: SessionDriver, answers: Answers, undo: Undo): Promise<PhoneConfig> {
  const version = getRuntimePackageVersion();
  const paths = phonePaths(version);
  const { versionDir } = paths;
  if (versionDir === undefined) throw new Error('phone version is missing');

  undo.keep(paths.root);
  undo.keep(paths.sessionDir);
  mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
  await checkSessionTrust(io, paths.sessionDir);

  undo.keep(versionDir);
  io.print('Installing the Python packages. This can take a few minutes.');
  const python = await ensurePythonEnv(version, io.run);
  undo.keep(dirname(paths.bridgeLauncher));
  undo.keep(paths.bridgeLauncher);
  writeBridgeLauncher();

  undo.keep(dirname(callsConfigPath()));
  undo.keep(callsConfigPath());
  undo.keep(paths.secretsFile);
  undo.keep(paths.runtimeFile);
  writeSecrets(answers.secrets);
  writePhoneConfig(answers.patch);
  writeRuntimeFile(readPhoneConfig());

  // Before the trunk: the driver does not need the trunk id, and a failure here leaves no trunk behind.
  await prepareSession(driver, readPhoneConfig(), paths);

  // The trunk is created after every step that can refuse. The files take its id last, so no rollback can put back
  // an old trunk id after LiveKit has been given a new trunk.
  const trunkId = await createTrunk(io, python, versionDir, paths.runtimeFile, answers);
  writePhoneConfig({ trunkId });
  const config = readPhoneConfig();
  writeRuntimeFile(config);
  return config;
}

/** Asks once to trust the folder. Untrusted after that is a refusal; unknown only gets a note, since the call says it too. */
async function checkSessionTrust(io: SetupIo, sessionDir: string): Promise<void> {
  let verdict = checkTrust(sessionDir, process.env);
  if (verdict.verdict === 'untrusted') {
    io.print('The session folder is not trusted yet. Run this, accept the trust question, quit Claude Code, and come back:');
    io.print(`  cd ${sessionDir} && claude`);
    await io.ask('Press Enter when done');
    verdict = checkTrust(sessionDir, process.env);
    if (verdict.verdict === 'untrusted') refuse('The session folder is still not trusted. Accept the trust question and run setup again.');
  }
  if (verdict.verdict === 'unknown') {
    io.print(`Trust of the session folder could not be checked (${verdict.reason ?? 'unknown'}). A call says so if the session is not trusted.`);
  }
}

/** Creates the Twilio trunk through twilio_trunk.ensure, in the venv. The password and the token travel in the env. */
async function createTrunk(io: SetupIo, python: string, dir: string, runtimeFile: string, answers: Answers): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OMC_PHONE_RUNTIME: runtimeFile,
    OMC_TWILIO_AUTH_TOKEN: answers.twilioToken,
    ...answers.secrets,
  };
  const result = await io.run(python, ['-c', TRUNK_SCRIPT], { cwd: dir, env });
  if (result.code !== 0) {
    refuse(
      result.stderr.includes('403')
        ? 'Twilio refused the trunk (HTTP 403). Check that the destination country is on in Geo permissions and that the trial account may call it. Then run setup again.'
        : `Creating the Twilio trunk failed (exit ${result.code}). Run setup again.`,
    );
  }
  const trunkId = result.stdout.trim().split('\n').pop()?.trim() ?? '';
  if (!TRUNK_ID.test(trunkId)) refuse('Creating the Twilio trunk printed no trunk id. Run setup again.');
  return trunkId;
}

/** Gives the session driver the final settings. A driver that fails here is a refusal, and the install is rolled back. */
async function prepareSession(driver: SessionDriver, config: PhoneConfig, paths: ReturnType<typeof phonePaths>): Promise<void> {
  const ctx: DriverContext = {
    sessionName: 'omc-phone',
    sessionDir: paths.sessionDir,
    bridgeDir: paths.bridgeDir,
    bridgeCommand: paths.bridgeLauncher,
    config,
    env: process.env,
    purpose: 'call',
  };
  try {
    await driver.prepare(ctx);
  } catch (error) {
    refuse(`Preparing the session failed (${errorName(error)}). Run setup again.`);
  }
}

/** A voice process that runs is started again on the version just installed; a call in progress was refused above. */
async function restartVoice(io: SetupIo): Promise<void> {
  if (!voiceRunning()) return;
  try {
    await stopVoice();
    await startVoice();
    io.print('The voice process was restarted on the new version.');
  } catch {
    io.print('The voice process did not restart. Run omc phone start.');
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

const COST_LINES = [
  'Cost per minute, USD, list prices from the web, not checked against a bill:',
  '  Twilio SIP, number from the EEA region: 0.0675',
  '  Twilio SIP, other numbers: 0.2162',
  '  gpt-live-transcribe: 0.017',
  '  Fish s3-pro: about 0.01',
  '  LiveKit Cloud, Build plan: 0 up to 1000 minutes a month, then a hard limit',
  '  Polish mobile number at Twilio: 4.00 a month',
  '  Model: subscription or tokens, price per minute unknown',
];

function printSummary(io: SetupIo, answers: Answers, config: PhoneConfig): void {
  if (answers.fromEnvironment.length > 0) io.print(`Taken from the environment: ${answers.fromEnvironment.join(', ')}.`);
  io.print('Keys are stored in secrets.env, mode 0600.');
  if (answers.trialAccount) io.print('This is a Twilio trial account: Twilio limits calls, for example to verified numbers.');
  if (config.language === 'en-US') io.print('English is not checked on a real call yet. Listen to the first call.');
  for (const line of COST_LINES) io.print(line);
  io.print('Setup is done. Next: omc phone start, then omc phone call.');
}

/**
 * Runs setup. Returns 0 when the phone is installed and 1 when setup refused or failed. A refusal prints its reason, and
 * the changes made so far are rolled back.
 */
export async function runSetup(io: SetupIo, driver: SessionDriver): Promise<number> {
  const undo = new Undo();
  try {
    await preflight(io);
    const answers = await collect(io);
    const config = await install(io, driver, answers, undo);
    await restartVoice(io);
    printSummary(io, answers, config);
    return 0;
  } catch (error) {
    undo.rollback();
    io.print(error instanceof Error ? error.message : 'Setup stopped.');
    return 1;
  }
}
