/**
 * `omc phone remove`: ends the call and the session, deletes the Twilio and LiveKit trunks, then the files of the phone.
 * The steps run in that order, and a failed step stops the rest. The settings stay in place, so a second remove can
 * finish the job, and the message names the step that failed. The phone object of calls.json goes with the files; every
 * other key of calls.json stays.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { callsConfigPath } from '../voice/calls/config.js';
import { readPhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import { callActive, callDriverContext, childBaseEnvironment, installedVersionDir, stopVoice, venvPythonOf } from './process.js';
import { readSecrets } from './secrets.js';
import type { SessionDriver } from './session-driver.js';
import type { SetupIo } from './setup.js';

/** Deletes the LiveKit and Twilio trunks named by the phone, through the venv that holds the phone code. */
const TRUNK_REMOVE_SCRIPT = [
  'import asyncio, os, config, twilio_trunk',
  'cfg = config.load(os.environ)',
  'asyncio.run(twilio_trunk.remove(cfg))',
].join('\n');

const HINT_LIMIT = 300;

export interface RemoveOptions {
  /** Prompts, commands and output; the terminal in the command, fakes in tests. */
  io: SetupIo;
  /** Ends the session of the phone. */
  driver: SessionDriver;
}

/** Runs the removal. Returns 0 when everything is removed and 1 when a step failed; a failed step keeps the settings. */
export async function removePhone({ io, driver }: RemoveOptions): Promise<number> {
  let config: PhoneConfig;
  try {
    config = readPhoneConfig();
  } catch (error) {
    return fail(io, `${messageOf(error)} Fix calls.json by hand, then run omc phone remove again.`);
  }

  if (callActive()) io.print('A call is in progress. Waiting for it to end.');
  try {
    await stopVoice();
  } catch {
    return fail(io, 'The voice process did not stop. The settings are kept; run omc phone remove again.');
  }

  try {
    await driver.stop(callDriverContext(config));
  } catch (error) {
    return fail(io, `The session did not stop (${errorName(error)}). The settings are kept; run omc phone remove again.`);
  }

  if (config.accountId !== '') {
    const failure = await removeTrunks(io);
    if (failure !== null) return fail(io, failure);
  }

  try {
    deleteFiles();
  } catch (error) {
    return fail(io, `Deleting the files failed (${errorName(error)}). Run omc phone remove again.`);
  }
  io.print('The phone is removed: the call and the session are ended, the trunks and the files are deleted.');
  return 0;
}

/** Deletes the trunks by name. Returns the message for the operator when that fails, or null when it succeeded. */
async function removeTrunks(io: SetupIo): Promise<string | null> {
  const dir = installedDirOrNull();
  if (dir === null) {
    return 'The phone Python environment is missing, so the trunks cannot be removed. Run omc phone setup, then omc phone remove again.';
  }
  const token = process.env.OMC_TWILIO_AUTH_TOKEN?.trim() || (await io.ask('Twilio Auth Token', { secret: true })).trim();
  if (token === '') return 'The Twilio Auth Token is needed to remove the trunks. The settings are kept.';

  const secrets = readSecrets();
  const result = await io.run(venvPythonOf(dir), ['-c', TRUNK_REMOVE_SCRIPT], {
    cwd: dir,
    env: {
      ...childBaseEnvironment(process.env),
      ...secrets,
      OMC_PHONE_RUNTIME: phonePaths().runtimeFile,
      OMC_TWILIO_AUTH_TOKEN: token,
    },
  });
  if (result.code === 0) return null;
  const detail = lastLine(result.stderr, [...Object.values(secrets), token]) || `exit ${result.code}`;
  return `Removing the trunks failed (${detail}). The settings are kept; run omc phone remove again.`;
}

/** The directory of the installed version, or null when setup has not built its venv. */
function installedDirOrNull(): string | null {
  try {
    return installedVersionDir();
  } catch {
    return null;
  }
}

/** Deletes the state directory and the bridge inbox, then the phone object of calls.json. */
function deleteFiles(): void {
  const paths = phonePaths();
  rmSync(paths.bridgeDir, { recursive: true, force: true });
  rmSync(paths.root, { recursive: true, force: true });
  removePhoneObject();
}

function removePhoneObject(): void {
  const file = callsConfigPath();
  if (!existsSync(file)) return;
  const top = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (!('phone' in top)) return;
  delete top.phone;
  atomicWriteJsonSync(file, top);
}

/** The last line of a program's error output, with every secret value replaced in case one reached the error. */
function lastLine(text: string, secrets: readonly string[]): string {
  let line = text.trim().split('\n').pop() ?? '';
  for (const value of secrets) {
    if (value.length > 0) line = line.split(value).join('[redacted]');
  }
  return line.slice(0, HINT_LIMIT);
}

function fail(io: SetupIo, message: string): number {
  io.print(message);
  return 1;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}
