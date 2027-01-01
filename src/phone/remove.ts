/**
 * `omc phone remove`: ends the call and the session, deletes the Twilio and LiveKit trunks, then the files of the phone.
 * The steps run in that order, and a failed step stops the rest. The settings stay in place, so a second remove can
 * finish the job, and the message names the step that failed. The phone object of calls.json goes with the files; every
 * other key of calls.json stays. The trunks are deleted only when setup may have made one, and with the account of the phone.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { atomicWriteJsonSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../lib/file-lock.js';
import { callsConfigPath } from '../voice/calls/config.js';
import { CALLS_LOCK_TIMEOUT_MS, readPhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import { callActive, callDriverContext, stopVoice, venvPythonOf, voiceVersionDir } from './process.js';
import { readSecrets } from './secrets.js';
import type { SessionDriver } from './session-driver.js';
import { deleteTrunks, type SetupIo } from './setup.js';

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

  // Setup writes runtime.json before it creates the trunk, and names the trunk in calls.json only after that. A run that
  // stopped in between has a trunk that only the runtime file shows. The account of the phone is the one it was made in.
  const trunks = config.trunkId !== undefined || existsSync(phonePaths().runtimeFile);
  if (trunks) {
    const failure = await removeTrunks(io);
    if (failure !== null) return fail(io, failure);
  }

  try {
    deleteFiles();
  } catch (error) {
    return fail(io, `Deleting the files failed (${errorName(error)}). Run omc phone remove again.`);
  }
  io.print(
    trunks
      ? 'The phone is removed: the call and the session are ended, the trunks and the files are deleted.'
      : 'The phone is removed: the call and the session are ended, and the files are deleted.',
  );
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

  const failure = await deleteTrunks(io, venvPythonOf(dir), dir, token, readSecrets());
  return failure === null ? null : `${failure} The settings are kept; run omc phone remove again.`;
}

/** The folder of the version the phone uses now, or null when no install finished. */
function installedDirOrNull(): string | null {
  try {
    return voiceVersionDir();
  } catch {
    return null;
  }
}

/**
 * Deletes the state directory and the bridge inbox, then the phone object of calls.json. The lock the feature panel takes
 * on calls.json comes first: when it is refused, nothing is deleted and the next remove finds every file.
 */
function deleteFiles(): void {
  const paths = phonePaths();
  const deleteState = (): void => {
    rmSync(paths.bridgeDir, { recursive: true, force: true });
    rmSync(paths.root, { recursive: true, force: true });
  };
  // A link stays: the lock and the write go to the file the link names, as writePhoneConfig takes them.
  const file = userFileWriteTarget(callsConfigPath());
  if (!existsSync(file)) {
    deleteState();
    return;
  }
  withFileLockSync(
    lockPathFor(file),
    () => {
      deleteState();
      removePhoneObject(file);
    },
    { timeoutMs: CALLS_LOCK_TIMEOUT_MS },
  );
}

/** Removes the phone object of calls.json. Runs under the lock the feature panel takes, so a write of the panel is not lost. */
function removePhoneObject(file: string): void {
  const top = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (!('phone' in top)) return;
  delete top.phone;
  atomicWriteJsonSync(file, top);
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
