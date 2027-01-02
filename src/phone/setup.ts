/**
 * `omc phone setup`: installs the phone on this machine and asks only for what it cannot find. A refusal comes before
 * the first change to disk and to a Twilio account, or the install is rolled back: a refused setup leaves the files and
 * the trunk as they were. The one exception is a trunk that may exist after its removal failed: then the phone files stay,
 * so omc phone remove can delete it, and a later setup refuses until that remove has run. Keys come from the environment
 * or are asked for hidden; no key or token is printed.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isAbsolute, dirname, sep } from 'node:path';
import { Writable } from 'node:stream';
import { checkTrust } from '../../scripts/lib/bg-session.mjs';
import { atomicWriteFileSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { callsConfigPath } from '../voice/calls/config.js';
import { callActive, startVoice, stopVoice, voiceRunning } from './process.js';
import {
  CALLS_LOCK_TIMEOUT_MS,
  ownerNumberOf,
  phoneEnabled,
  readPhoneConfig,
  writePhoneConfig,
  type PhoneConfig,
} from './config.js';
import { isLoopbackLivekitUrl, isOwnLivekitUrl, keysForLivekit, ownLivekitKeys } from './livekit.js';
import { phonePaths } from './paths.js';
import {
  ensurePythonEnv,
  findPython,
  runProgram,
  shellQuote,
  writeBridgeLauncher,
  writeRuntimeFile,
  type RunCommand,
} from './python-env.js';
import { INCOMING_PIN_NAME, INCOMING_PIN_RULE, readSecrets, secretForRun, writeSecrets } from './secrets.js';
import type { DriverContext, SessionDriver } from './session-driver.js';

/** The least Claude Code version that starts background sessions the phone can use. */
export const CLAUDE_MINIMUM = [2, 1, 345] as const;
/** Languages with a language pack in scripts/phone/lang. en-US is not checked on a real call yet. */
export const PHONE_LANGUAGES = ['pl-PL', 'en-US'] as const;
/** The trunks a failed removal can leave behind, by the names twilio_trunk.py gives them, for the operator to delete by hand. */
export const TRUNKS_BY_HAND =
  'the SIP trunk and the credential list named omc-phone in the Twilio console, and the outbound trunk named omc-phone-twilio in LiveKit';

const TWILIO_API = 'https://api.twilio.com/2010-04-01';
const SIP_PASSWORD = 'OMC_PHONE_SIP_PASSWORD';
const TWILIO_TOKEN = 'OMC_TWILIO_AUTH_TOKEN';
const ASK_ATTEMPTS = 3;
const SID = /^AC[0-9a-fA-F]{32}$/;
const HINT_LIMIT = 300;
const TRUNK_ID = /^[A-Za-z0-9_-]{3,64}$/;
/** An install from before the own keys moved to livekit/keys.json: its own pair is still in secrets.env. */
const OWN_KEYS_IN_SECRETS =
  'Your own LiveKit was installed by an earlier version, which kept its keys in secrets.env. Its keys are now in livekit/keys.json. Delete the LIVEKIT_API_KEY and LIVEKIT_API_SECRET lines from secrets.env if they are the old own keys, run omc phone livekit remove, then omc phone livekit install, then omc phone setup again.';
/** The venv imports the phone modules from the version directory and creates the trunk; the password comes from env. */
const TRUNK_SCRIPT = [
  'import asyncio, os, config, twilio_trunk',
  'cfg = config.load(os.environ)',
  'print(asyncio.run(twilio_trunk.ensure(cfg, os.environ["OMC_PHONE_SIP_PASSWORD"])))',
].join('\n');

/** Deletes the LiveKit and Twilio trunks named by the phone, through the venv that holds the phone code. */
const TRUNK_REMOVE_SCRIPT = [
  'import asyncio, os, config, twilio_trunk',
  'cfg = config.load(os.environ)',
  'asyncio.run(twilio_trunk.remove(cfg))',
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

/**
 * Undo records for the paths setup may change. A path that did not exist is removed; a file that existed gets its bytes back.
 * A symbolic link is recorded by the file it names, so the rollback writes that file and the link stays.
 */
class Undo {
  private readonly steps: Array<{ path: string; undo: () => void }> = [];
  private retained: string | undefined;

  keep(link: string): void {
    const path = userFileWriteTarget(link);
    if (!existsSync(path)) {
      this.steps.push({ path, undo: () => rmSync(path, { recursive: true, force: true }) });
      return;
    }
    if (statSync(path).isDirectory()) return;
    const before = readFileSync(path);
    this.steps.push({ path, undo: () => atomicWriteFileSync(path, before) });
  }

  /** Leaves every path under the folder as it is at the rollback: a trunk may exist that only the files there name. */
  retain(folder: string): void {
    this.retained = userFileWriteTarget(folder);
  }

  rollback(): void {
    const retained = this.retained;
    for (const step of this.steps.reverse()) {
      if (retained !== undefined && (step.path === retained || step.path.startsWith(retained + sep))) continue;
      try {
        step.undo();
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
  return askStream(process.stdin, process.stdout, question, options);
}

/**
 * Asks one question on the given streams; a secret answer is not echoed. Ctrl+C, or the end of the input, closes the line
 * with no answer, and the question rejects: setup then stops with a refusal, exits 1 and rolls back.
 */
export function askStream(
  input: NodeJS.ReadableStream,
  out: NodeJS.WritableStream,
  question: string,
  options: AskOptions = {},
): Promise<string> {
  const secret = options.secret === true;
  const choices = options.choices ? ` [${options.choices.join('/')}]` : '';
  out.write(`${question}${choices}: `);
  let muted = secret;
  const echo = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) out.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input, output: echo, terminal: true });
  return new Promise((resolve, reject) => {
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => reject(new Error('Setup was stopped at a question.')));
    rl.question('', (answer) => {
      muted = false;
      if (secret) out.write('\n');
      // Resolved before the line closes, so the close above does not reject a question that was answered.
      resolve(answer);
      rl.close();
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
  if (trunkLeftOver()) {
    refuse('A trunk from an earlier setup was not removed, and the phone files are kept for it. Run omc phone remove, then setup again.');
  }
  const python = await findPython(io.run);
  if (!python.ok) refuse(python.hint);
  await checkClaude(io);
}

/**
 * True when an earlier first install kept its phone files after the trunk removal failed: runtime.json is there, and
 * calls.json names no trunk. The trunk of that install may still exist, and a new setup would create a second one; omc
 * phone remove finds it through runtime.json and deletes it.
 */
function trunkLeftOver(): boolean {
  return readPhoneConfig().trunkId === undefined && existsSync(phonePaths().runtimeFile);
}

async function checkClaude(io: SetupIo): Promise<void> {
  const result = await io.run('claude', ['--version']);
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout);
  if (result.code !== 0 || found === null) refuse('Claude Code was not found. Install it, log in, and run setup again.');
  if (compareVersions(found.slice(1, 4).map(Number), CLAUDE_MINIMUM) < 0) {
    refuse(`Claude Code ${CLAUDE_MINIMUM.join('.')} or newer is needed. Update Claude Code and run setup again.`);
  }
}

/** Compares a version's numbers with a minimum, part by part: below 0, equal 0, above 0. */
export function compareVersions(found: number[], minimum: readonly number[]): number {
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

/** The Twilio numbers of the account that can take voice calls, from every page of the list. */
async function voiceNumbers(io: SetupIo, sid: string, token: string): Promise<string[]> {
  const voice: string[] = [];
  for (let page = 0; ; page++) {
    const listed = (await twilioGet(io, sid, token, `/IncomingPhoneNumbers.json?PageSize=100&Page=${page}`)) as {
      incoming_phone_numbers?: Array<{ phone_number?: unknown; capabilities?: { voice?: unknown } }>;
      next_page_uri?: unknown;
    };
    for (const item of listed.incoming_phone_numbers ?? []) {
      if (item.capabilities?.voice === true && typeof item.phone_number === 'string') voice.push(item.phone_number);
    }
    if (typeof listed.next_page_uri !== 'string' || listed.next_page_uri === '') return voice;
  }
}

/** Asks for the owner's number. It is stored in E.164 form, the form the voice process compares numbers in. */
async function askOwnerNumber(io: SetupIo): Promise<string> {
  const answer = await askUntil(io, 'Your own phone number, the one the phone calls (for example +48 500 100 200)', (value) =>
    ownerNumberOf(value) === null ? 'Use the international form: + and digits, for example +48 500 100 200.' : null,
  );
  return ownerNumberOf(answer) ?? refuse('Your own phone number has no form the phone reads. Run setup again.');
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
  // Checked before any question: writeSecrets would refuse the same PIN only after the questions and the installs.
  const storedPin = stored[INCOMING_PIN_NAME] || undefined;
  if (storedPin !== undefined && !INCOMING_PIN_RULE.test(storedPin)) {
    refuse(`${INCOMING_PIN_NAME} in secrets.env must be 6 to 12 digits with no spaces. Correct it there, then run setup again. Its value is not printed.`);
  }
  const fromEnvironment: string[] = [];
  const fromEnv = (name: string): string | undefined => {
    const value = process.env[name]?.trim();
    if (value) fromEnvironment.push(name);
    return value || undefined;
  };

  const accountId = current.accountId || (await askUntil(io, 'Twilio Account SID (starts with AC)', (value) => (SID.test(value) ? null : 'The Account SID starts with AC and has 32 hex digits.')));
  // A token from the environment or secrets.env is not asked again; setup writes the stored token back unchanged.
  const storedToken = stored[TWILIO_TOKEN] || undefined;
  const tokenSecret = await secretForRun(io, TWILIO_TOKEN, TWILIO_TOKEN, 'Twilio Auth Token');
  if (tokenSecret.source === 'environment') fromEnvironment.push(TWILIO_TOKEN);
  const token = tokenSecret.value;
  if (token === '') refuse('The Twilio Auth Token is needed.');
  const account = (await twilioGet(io, accountId, token, '.json')) as { type?: unknown };

  const livekitUrlFromEnv = fromEnv('LIVEKIT_URL');
  if (livekitUrlFromEnv !== undefined && websocketProblem(livekitUrlFromEnv) !== null) refuse('LIVEKIT_URL must start with wss:// (or ws://).');
  const livekitUrl = livekitUrlFromEnv ?? (current.livekitUrl || (await askUntil(io, 'LiveKit server address (wss://...)', websocketProblem)));

  const secrets: Record<string, string> = {
    ...(await livekitPairOf(io, fromEnvironment, livekitUrl, current.livekitUrl, stored)),
    OPENAI_API_KEY: await secretValue(io, fromEnvironment, 'OPENAI_API_KEY', 'OpenAI API key', 'OPENAI_API_KEY'),
    FISH_API_KEY: await secretValue(io, fromEnvironment, 'FISH_API_KEY', 'Fish Audio API key', 'OMC_FISH_API_KEY'),
    [SIP_PASSWORD]: stored[SIP_PASSWORD] || newSipPassword(),
  };
  // Only the claude-api model asks for the Anthropic key. Another model keeps a key already stored and takes none from the environment.
  if (current.model === 'claude-api') {
    secrets.ANTHROPIC_API_KEY = await secretValue(io, fromEnvironment, 'ANTHROPIC_API_KEY', 'Anthropic API key', 'ANTHROPIC_API_KEY');
  } else if (stored.ANTHROPIC_API_KEY) {
    secrets.ANTHROPIC_API_KEY = stored.ANTHROPIC_API_KEY;
  }
  // writeSecrets replaces the whole file, so the token and the incoming PIN already there are kept. This run's token is not written.
  if (storedToken !== undefined) secrets[TWILIO_TOKEN] = storedToken;
  if (storedPin !== undefined) secrets[INCOMING_PIN_NAME] = storedPin;

  let from = current.from;
  if (from === '') {
    const voice = await voiceNumbers(io, accountId, token);
    if (voice.length === 0) refuse('The Twilio account has no number with voice. Buy one in the Twilio console and run setup again.');
    from = voice.length === 1 ? voice[0] : await askUntil(io, 'Twilio number to call from', (value) => (voice.includes(value) ? null : 'Pick one of the numbers listed.'), { choices: voice });
  }

  const ownerNumber = current.ownerNumber || (await askOwnerNumber(io));
  const language = current.language || (await askUntil(io, 'Language of the spoken answers', (value) => ((PHONE_LANGUAGES as readonly string[]).includes(value) ? null : `Pick one of: ${PHONE_LANGUAGES.join(', ')}.`), { choices: PHONE_LANGUAGES }));
  const fishVoiceId = current.fishVoiceId || (await askUntil(io, 'Fish Audio voice id', (value) => (/^\S+$/.test(value) ? null : 'The voice id is one word without spaces.')));
  const directories = current.directories.length > 0 ? current.directories : splitList(await askUntil(io, 'Project folders the session may read and change, separated by commas (absolute paths)', directoriesProblem));

  let storeText = current.storeText;
  if (!storeTextAnswered()) {
    io.print('If yes, call text is saved to calls/turns.jsonl, mode 0600, removed by omc phone remove. Whatever you answer, the words also stay in the Claude Code session transcript, which omc phone remove does not delete.');
    const answer = await askUntil(io, 'Save the text of calls? (default: no)', (value) => (value === '' || value === 'yes' || value === 'no' ? null : 'Answer yes or no, or press Enter for no.'), { choices: ['yes', 'no'] });
    storeText = answer === 'yes';
  }

  return {
    patch: { accountId, from, ownerNumber, fishVoiceId, language, livekitUrl, directories, storeText },
    secrets,
    twilioToken: token,
    fromEnvironment,
    trialAccount: account.type === 'Trial',
  };
}

/**
 * A key for this run: from the environment, else secrets.env, else typed in hidden. An empty answer is a refusal. A key
 * taken from the environment is named in fromEnvironment, for the summary.
 */
async function secretValue(
  io: SetupIo,
  fromEnvironment: string[],
  name: string,
  label: string,
  envName: string,
): Promise<string> {
  const secret = await secretForRun(io, name, envName, label);
  if (secret.source === 'environment') fromEnvironment.push(envName);
  if (secret.value === '') refuse(`${label} is needed.`);
  return secret.value;
}

/**
 * A LiveKit key for this run, from the environment, else typed in hidden. An empty answer takes the key in kept when there is one,
 * and is a refusal otherwise. kept is the key stored in secrets.env: its value is never printed.
 */
async function askedLivekitKey(io: SetupIo, fromEnvironment: string[], name: string, label: string, kept?: string): Promise<string> {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) {
    fromEnvironment.push(name);
    return fromEnv;
  }
  const keep = kept?.trim() ?? '';
  if (keep !== '') io.print(`${label}: press Enter to keep the one stored in secrets.env. Its value is not shown.`);
  const value = (await io.ask(label, { secret: true })).trim();
  if (value !== '') return value;
  if (keep !== '') return keep;
  refuse(`${label} is needed.`);
}

/**
 * The LiveKit pair of this run, for secrets.env. The own server takes its pair from livekit/keys.json, so nothing is asked and a
 * Cloud pair already stored stays as it is. Only a move of the address is asked for: onto a loopback address, since a pair stored
 * for a loopback server may be its own, and off a loopback server, where Enter keeps the pair stored in secrets.env. Any other
 * case, including a setup that keeps the same address, takes the pair as secretValue does.
 */
async function livekitPairOf(
  io: SetupIo,
  fromEnvironment: string[],
  livekitUrl: string,
  previousUrl: string,
  stored: Record<string, string>,
): Promise<Record<string, string>> {
  if (!isOwnLivekitUrl(livekitUrl)) {
    const moved = previousUrl !== '' && previousUrl !== livekitUrl;
    if (moved && isLoopbackLivekitUrl(livekitUrl)) {
      return {
        LIVEKIT_API_KEY: await askedLivekitKey(io, fromEnvironment, 'LIVEKIT_API_KEY', 'LiveKit API key'),
        LIVEKIT_API_SECRET: await askedLivekitKey(io, fromEnvironment, 'LIVEKIT_API_SECRET', 'LiveKit API secret'),
      };
    }
    if (moved && isLoopbackLivekitUrl(previousUrl)) {
      return {
        LIVEKIT_API_KEY: await askedLivekitKey(io, fromEnvironment, 'LIVEKIT_API_KEY', 'LiveKit API key', stored.LIVEKIT_API_KEY),
        LIVEKIT_API_SECRET: await askedLivekitKey(io, fromEnvironment, 'LIVEKIT_API_SECRET', 'LiveKit API secret', stored.LIVEKIT_API_SECRET),
      };
    }
    return {
      LIVEKIT_API_KEY: await secretValue(io, fromEnvironment, 'LIVEKIT_API_KEY', 'LiveKit API key', 'LIVEKIT_API_KEY'),
      LIVEKIT_API_SECRET: await secretValue(io, fromEnvironment, 'LIVEKIT_API_SECRET', 'LiveKit API secret', 'LIVEKIT_API_SECRET'),
    };
  }
  if (ownLivekitKeys() === undefined) refuse(OWN_KEYS_IN_SECRETS);
  const kept: Record<string, string> = {};
  for (const name of ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
    const value = stored[name];
    if (value) kept[name] = value;
  }
  return kept;
}

/**
 * Changes the machine: the session folder (trust first, so a refusal here costs nothing), the venv, the launcher, the
 * settings and keys, the session, then the trunk, and last the trunk id in the files. Every step registers its undo
 * before it writes.
 */
async function install(io: SetupIo, driver: SessionDriver, answers: Answers, undo: Undo): Promise<PhoneConfig> {
  // A first install owns every trunk it makes; a later run reuses the trunks of the phone and must not remove them.
  const fresh = readPhoneConfig().trunkId === undefined;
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
  const trunkId = await createTrunk(io, python, versionDir, answers, fresh, undo);
  try {
    writePhoneConfig({ trunkId });
    const config = readPhoneConfig();
    writeRuntimeFile(config);
    return config;
  } catch (error) {
    refuse(await trunkRefusal(io, python, versionDir, answers, fresh, `Saving the trunk id failed (${errorName(error)}).`, undo));
  }
}

/** Asks once to trust the folder. Untrusted after that is a refusal; unknown only gets a note, since the call says it too. */
async function checkSessionTrust(io: SetupIo, sessionDir: string): Promise<void> {
  let verdict = checkTrust(sessionDir, process.env);
  if (verdict.verdict === 'untrusted') {
    io.print('The session folder is not trusted yet. Run this, accept the trust question, quit Claude Code, and come back:');
    io.print(`  cd ${shellQuote(sessionDir)} && claude`);
    await io.ask('Press Enter when done');
    verdict = checkTrust(sessionDir, process.env);
    if (verdict.verdict === 'untrusted') refuse('The session folder is still not trusted. Accept the trust question and run setup again.');
  }
  if (verdict.verdict === 'unknown') {
    io.print(`Trust of the session folder could not be checked (${verdict.reason ?? 'unknown'}). A call says so if the session is not trusted.`);
  }
}

/** Creates the Twilio trunk through twilio_trunk.ensure, in the venv. The password and the token travel in the env. */
async function createTrunk(io: SetupIo, python: string, dir: string, answers: Answers, fresh: boolean, undo: Undo): Promise<string> {
  const result = await io.run(python, ['-c', TRUNK_SCRIPT], { cwd: dir, env: trunkEnvironment(answers.twilioToken, livekitSecretsOf(answers)) });
  if (result.code !== 0) {
    const detail = lastLine(result.stderr, secretValues(answers)) || `exit ${result.code}`;
    refuse(await trunkRefusal(io, python, dir, answers, fresh, failedTrunkMessage(detail), undo));
  }
  const trunkId = result.stdout.trim().split('\n').pop()?.trim() ?? '';
  if (!TRUNK_ID.test(trunkId)) {
    refuse(await trunkRefusal(io, python, dir, answers, fresh, 'Creating the Twilio trunk printed no trunk id.', undo));
  }
  return trunkId;
}

/** The line for the operator when the trunk step failed. An HTTP 403 gets the two settings Twilio checks. */
function failedTrunkMessage(detail: string): string {
  if (/\bHTTP 403\b/.test(detail)) {
    return 'Twilio refused the trunk (HTTP 403). Check that the destination country is on in Geo permissions and that the trial account may call it.';
  }
  return `Creating the Twilio trunk failed (${detail}).`;
}

/**
 * The refusal for a failed trunk step. A first install removes the trunks it made, so the refusal leaves nothing in Twilio
 * or LiveKit. When that removal fails, the trunk may still exist and only the phone files name it: the rollback keeps them,
 * and the operator is told that omc phone remove deletes it. A later run keeps its trunks: the phone uses them.
 */
async function trunkRefusal(
  io: SetupIo,
  python: string,
  dir: string,
  answers: Answers,
  fresh: boolean,
  cause: string,
  undo: Undo,
): Promise<string> {
  if (!fresh) return `${cause} Run setup again.`;
  const failure = await deleteTrunks(io, python, dir, answers.twilioToken, livekitSecretsOf(answers));
  if (failure === null) return `${cause} The trunks this run made were removed. Run setup again.`;
  undo.retain(phonePaths().root);
  return `${cause} ${failure} The phone files are kept, so omc phone remove deletes the trunks; run it, then setup again. If it cannot, it asks whether to delete the files and names the trunks to delete by hand: ${TRUNKS_BY_HAND}.`;
}

/** Every value that must not reach output: the secrets of this run and the LiveKit keys the Python steps get. */
function secretValues(answers: Answers): string[] {
  return [answers.twilioToken, ...Object.values(answers.secrets), ...Object.values(livekitSecretsOf(answers))];
}

/** The secrets of the Python steps that reach LiveKit: the LiveKit keys of this run's address, the other keys as they are, never the incoming PIN. */
function livekitSecretsOf(answers: Answers): Record<string, string> {
  // A copy: keysForLivekit may return its argument, and answers.secrets is written to secrets.env as it is.
  const secrets = keysForLivekit(answers.patch.livekitUrl ?? '', { ...answers.secrets });
  delete secrets[INCOMING_PIN_NAME];
  return secrets;
}

/** The environment of the Python steps that talk to Twilio and LiveKit: the runtime file, the token and the keys. */
function trunkEnvironment(token: string, secrets: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OMC_PHONE_RUNTIME: phonePaths().runtimeFile,
    ...secrets,
    OMC_TWILIO_AUTH_TOKEN: token,
  };
}

/**
 * Deletes the Twilio and LiveKit trunks the phone names, by name, through python. Returns what went wrong, or null when the
 * trunks are gone. Nothing printed here carries a secret.
 */
export async function deleteTrunks(
  io: SetupIo,
  python: string,
  dir: string,
  token: string,
  secrets: Record<string, string>,
): Promise<string | null> {
  const result = await io.run(python, ['-c', TRUNK_REMOVE_SCRIPT], { cwd: dir, env: trunkEnvironment(token, secrets) });
  if (result.code === 0) return null;
  const detail = lastLine(result.stderr, [token, ...Object.values(secrets)]) || `exit ${result.code}`;
  return `Removing the trunks failed (${detail}).`;
}

/** The last line of a program's error output, with every secret value replaced in case one reached the error. */
function lastLine(text: string, secrets: readonly string[]): string {
  let line = text.trim().split('\n').pop() ?? '';
  for (const value of secrets) {
    if (value.length > 0) line = line.split(value).join('[redacted]');
  }
  return line.slice(0, HINT_LIMIT);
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
 * Holds the lock the feature panel takes on calls.json for the whole of the steps that write it, the rollback included, so
 * no write of the panel lands between a change and its undo. The lock is on the file the link names when calls.json is a
 * link, as writePhoneConfig takes it. A run that cannot take the lock changes nothing.
 */
async function withCallsLock<T>(undo: Undo, steps: () => Promise<T>): Promise<T> {
  // The lock creates the folder of calls.json: the undo record removes it again when the run is refused.
  undo.keep(dirname(callsConfigPath()));
  const lock = acquireFileLockSync(lockPathFor(userFileWriteTarget(callsConfigPath())), { timeoutMs: CALLS_LOCK_TIMEOUT_MS });
  if (lock === null) {
    undo.rollback();
    refuse('calls.json is being written by another command. Run setup again.');
  }
  try {
    return await steps();
  } finally {
    releaseFileLockSync(lock);
  }
}

/**
 * Runs setup. Returns 0 when the phone is installed and 1 when setup refused or failed. A refusal prints its reason, and
 * the changes made so far are rolled back.
 */
export async function runSetup(io: SetupIo, driver: SessionDriver): Promise<number> {
  const undo = new Undo();
  try {
    await preflight(io);
    const { answers, config } = await withCallsLock(undo, async () => {
      try {
        const answers = await collect(io);
        return { answers, config: await install(io, driver, answers, undo) };
      } catch (error) {
        undo.rollback();
        throw error;
      }
    });
    await restartVoice(io);
    printSummary(io, answers, config);
    return 0;
  } catch (error) {
    io.print(error instanceof Error ? error.message : 'Setup stopped.');
    return 1;
  }
}
