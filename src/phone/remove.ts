/**
 * `omc phone remove`: stops and removes the phone service when omc wrote its unit, ends the call and the session, gives the
 * Twilio number its saved voice settings back when the missed call is on or a copy of the number is kept, turns the incoming calls off when they are on or a copy
 * of the number is kept,
 * deletes the Twilio and LiveKit trunks, removes your own LiveKit when it is installed, then deletes the files of the phone.
 * The steps run in that order, and a failed step stops the rest. The settings stay in place, so a second remove can
 * finish the job, and the message names the step that failed. The one exception is an install that never finished: it has
 * no trunk id, so when its trunks cannot be removed the files go only after the operator agrees, and the message names the
 * trunks to delete by hand.
 * The phone object of calls.json goes with the files; every other key of calls.json stays. The trunks are deleted only
 * when setup may have made one, and with the account of the phone. Of the Twilio numbers, only the phone's own number
 * (phone.from) is changed: the missed call gives it its saved voice settings back, and the incoming calls take it off the phone
 * trunk and put it on the trunk its copy names.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { atomicWriteJsonSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../lib/file-lock.js';
import { callsConfigPath } from '../voice/calls/config.js';
import { CALLS_LOCK_TIMEOUT_MS, readPhoneConfig, type PhoneConfig } from './config.js';
import { keysForLivekit, livekitDir, removeLivekit, type LivekitIo } from './livekit.js';
import { disableMissedCall, missedCallDeps, missedCallPending, type MissedCallDeps } from './missed-call.js';
import { phonePaths } from './paths.js';
import {
  callActive,
  callDriverContext,
  PHONE_UNIT_NAME,
  phoneUnitInstalled,
  stopVoice,
  venvPythonOf,
  voiceVersionDir,
} from './process.js';
import { readSecrets, secretForRun } from './secrets.js';
import type { SessionDriver } from './session-driver.js';
import { disableIncomingCall, incomingCallDeps, incomingCallPending, type IncomingCallDeps } from './incoming-call.js';
import { disablePhoneService } from './service.js';
import { deleteTrunks, TRUNKS_BY_HAND, type SetupIo } from './setup.js';

/** The Twilio calls and the receiver of the missed call, for the Twilio Auth Token of this run. */
type MissedCallFactory = (config: PhoneConfig, authToken: string) => Pick<MissedCallDeps, 'twilio' | 'receiver'>;

/** The Twilio calls and the LiveKit rule of the incoming calls, for the Twilio Auth Token of this run and the installed phone. */
type IncomingCallFactory = (accountSid: string, authToken: string, python: string, dir: string) => IncomingCallDeps;

export interface RemoveOptions {
  /** Prompts, commands and output; the terminal in the command, fakes in tests. */
  io: SetupIo;
  /** Ends the session of the phone. */
  driver: SessionDriver;
  /** The Twilio calls and the receiver of the missed call. The real ones by default; tests pass fakes. */
  missedCall?: MissedCallFactory;
  /** The Twilio calls and the LiveKit rule of the incoming calls. The real ones by default; tests pass fakes. */
  incomingCall?: IncomingCallFactory;
  /** The commands of your own LiveKit. The real ones by default; tests pass fakes. */
  livekit?: LivekitIo;
}

/** Runs the removal. Returns 0 when everything is removed and 1 when a step failed; a failed step keeps the settings. */
export async function removePhone({
  io,
  driver,
  missedCall = missedCallDeps,
  incomingCall = incomingCallDeps,
  livekit,
}: RemoveOptions): Promise<number> {
  let config: PhoneConfig;
  try {
    config = readPhoneConfig();
  } catch (error) {
    return fail(io, `${messageOf(error)} Fix calls.json by hand, then run omc phone remove again.`);
  }

  // Setup writes the account of the phone to calls.json (phone.accountId) and to the runtime file before it creates the trunk.
  // A failed first install rolls calls.json back and keeps the runtime file, which then is the only record of the account.
  const runtimeAccountId = runtimeStringOf('accountId');
  if (config.accountId !== '' && runtimeAccountId !== undefined && runtimeAccountId !== config.accountId) {
    return fail(io, ACCOUNTS_DIFFER);
  }
  const accountId = config.accountId !== '' ? config.accountId : runtimeAccountId;
  const trunks = config.trunkId !== undefined || existsSync(phonePaths().runtimeFile);
  // A copy of the number is kept while the missed call or the incoming calls are on, and also when an enable was cut short before it
  // finished.
  const missedOn = config.missedCall || missedCallPending();
  const incomingOn = config.incomingCall || incomingCallPending();
  if (accountId === undefined && (trunks || missedOn || incomingOn)) return fail(io, ACCOUNT_UNKNOWN);
  // Every Twilio step below acts in the account of the phone, never in the top level of calls.json.
  config = { ...config, accountId: accountId ?? '' };

  if (callActive()) io.print('A call is in progress. Waiting for it to end.');
  // The service goes first; a failed stop ends remove before any change in Twilio or on disk.
  let serviceRemoved = false;
  if (phoneUnitInstalled()) {
    try {
      serviceRemoved = (await disablePhoneService()).removed;
    } catch (error) {
      return fail(
        io,
        `The phone service did not stop (${messageOf(error)}). Nothing is changed in Twilio or on disk. Run omc phone remove again after the service stops, or stop it with systemctl --user stop ${PHONE_UNIT_NAME}.`,
      );
    }
  }

  // Once the service is removed, a failure says how to bring it back.
  const stopped = (message: string): number =>
    fail(io, serviceRemoved ? `${message} The phone service is already removed: omc phone service install restores it.` : message);

  try {
    await stopVoice();
  } catch (error) {
    return stopped(`The voice process did not stop (${messageOf(error)}). The settings are kept; run omc phone remove again.`);
  }

  try {
    await driver.stop(callDriverContext(config));
  } catch (error) {
    return stopped(`The session did not stop (${errorName(error)}). The settings are kept; run omc phone remove again.`);
  }

  const token = tokenOnce(io);

  // The number gets its saved voice settings back first: the receiver it points to is stopped after that.
  if (missedOn) {
    const failure = await restoreNumber(io, config, token, missedCall);
    if (failure !== null) return stopped(failure);
  }

  // The incoming calls come off before the trunks go: the number leaves the phone trunk, and the LiveKit rule is removed by
  // the Python step of the installed phone.
  if (incomingOn) {
    const failure = await turnOffIncomingCall(io, config, token, incomingCall);
    if (failure !== null) return stopped(failure);
  }

  // Setup writes runtime.json before it creates the trunk, and names the trunk in calls.json only after that. A run that
  // stopped in between has a trunk that only the runtime file shows.
  // Setup refuses while the files of an unfinished install stay, and calls.json has no trunk id to retry with. So when
  // its trunks cannot be removed, its files go only after the operator agrees, and the operator deletes those trunks by hand.
  let trunksLeft = false;
  if (trunks) {
    const failure = await removeTrunks(io, config, token);
    if (failure !== null) {
      if (config.trunkId !== undefined || failure.answerNeeded) {
        return stopped(`${failure.message} The settings are kept; run omc phone remove again.`);
      }
      io.print(
        `${failure.message} Setup did not finish, so calls.json has no trunk id. Answer no to keep the files and run omc phone remove again. After yes, omc phone remove cannot find these trunks, so delete any that still exist by hand: ${TRUNKS_BY_HAND}.`,
      );
      if ((await io.ask('Delete the phone files anyway? (yes/no)')).trim() !== 'yes') {
        return stopped('The settings are kept; run omc phone remove again.');
      }
      trunksLeft = true;
    }
  }

  // The LiveKit trunk is deleted through your own LiveKit, so its containers go only after the trunks.
  const ownLivekit = existsSync(livekitDir());
  if (ownLivekit) {
    const result = await removeLivekit(livekit);
    if (!result.ok) return stopped(`${result.message} The settings are kept; run omc phone remove again.`);
  }

  try {
    deleteFiles();
  } catch (error) {
    return stopped(`Deleting the files failed (${errorName(error)}). Run omc phone remove again.`);
  }
  if (trunksLeft) {
    io.print('The phone files are deleted. Delete the trunks named above by hand if they still exist.');
    return 1;
  }
  const removed = ['the call and the session are ended'];
  if (serviceRemoved) removed.push('the service is removed');
  if (missedOn) removed.push('the missed call is off');
  if (incomingOn) removed.push('the incoming calls are off');
  if (trunks) removed.push('the trunks are deleted');
  if (ownLivekit) removed.push('your own LiveKit is removed');
  // The files close the list, which reads "a, b, and c". The first item is always present.
  removed.push('the files are deleted');
  const last = removed.pop();
  io.print(`The phone is removed: ${removed.join(', ')}, and ${last}.`);
  return 0;
}

const ACCOUNT_UNKNOWN =
  'calls.json does not name the Twilio account of the phone (phone.accountId), and the runtime file does not name one either. Nothing is changed; the settings are kept. Set phone.accountId to the account the phone was set up in, then run omc phone remove again.';

const ACCOUNTS_DIFFER =
  'calls.json phone.accountId and the runtime file name different Twilio accounts. Nothing is changed; the settings are kept. Check which account the phone was set up in, set phone.accountId to it, then run omc phone remove again.';

/** A setting the runtime file names, or undefined when the file is missing, unreadable or names none. */
function runtimeStringOf(key: 'accountId' | 'livekitUrl'): string | undefined {
  const file = phonePaths().runtimeFile;
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record<'accountId' | 'livekitUrl', unknown>>;
    const value = parsed[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the trunks were not removed: the line for the operator, and whether an answer from the operator fixes it (then the
 * files are kept even for an unfinished install).
 */
interface TrunkFailure {
  message: string;
  answerNeeded: boolean;
}

/** Deletes the trunks by name. Returns what went wrong, or null when the trunks are gone. */
async function removeTrunks(io: SetupIo, config: PhoneConfig, token: () => Promise<string>): Promise<TrunkFailure | null> {
  const dir = installedDirOrNull();
  if (dir === null) {
    // Not named for an unfinished install: setup refuses while its files stay, so it cannot restore the environment.
    const restore = config.trunkId === undefined ? '' : ' Run omc phone setup to restore it.';
    return { message: `The phone Python environment is missing, so the trunks cannot be removed.${restore}`, answerNeeded: false };
  }
  const authToken = await token();
  if (authToken === '') return { message: 'The Twilio Auth Token is needed to remove the trunks.', answerNeeded: true };

  // The Python step connects to the address of runtime.json, so the keys are chosen for that address. calls.json is the fallback
  // when the runtime file names none.
  const livekitUrl = runtimeStringOf('livekitUrl') ?? config.livekitUrl;
  const failure = await deleteTrunks(io, venvPythonOf(dir), dir, authToken, keysForLivekit(livekitUrl, readSecrets()));
  return failure === null ? null : { message: failure, answerNeeded: false };
}

/**
 * The Twilio Auth Token of this run, taken as setup takes it: the environment, then secrets.env, then a hidden question.
 * The question is asked at most once, when the first step needs the token. The token is not stored.
 */
function tokenOnce(io: SetupIo): () => Promise<string> {
  let token: Promise<string> | undefined;
  return () => {
    if (token === undefined) token = tokenFromEnvironmentOrAsk(io);
    return token;
  };
}

async function tokenFromEnvironmentOrAsk(io: SetupIo): Promise<string> {
  return (await secretForRun(io, 'OMC_TWILIO_AUTH_TOKEN', 'OMC_TWILIO_AUTH_TOKEN', 'Twilio Auth Token')).value;
}

/**
 * Gives the number its saved voice settings back and stops the receiver. Returns what went wrong and what to do, or null when
 * the missed call is off now. When the number cannot be restored, the saved settings stay in the phone folder for the next try.
 */
async function restoreNumber(
  io: SetupIo,
  config: PhoneConfig,
  token: () => Promise<string>,
  missedCall: MissedCallFactory,
): Promise<string | null> {
  const authToken = await token();
  if (authToken === '') {
    return 'The Twilio Auth Token is needed to give the number its saved settings back. The settings are kept; run omc phone remove again.';
  }
  const outcome = await disableMissedCall(missedCall(config, authToken));
  if (outcome.ok) {
    if (outcome.hint !== '') io.print(outcome.hint);
    return null;
  }
  if (outcome.reason === 'restore') {
    return `${outcome.hint} The settings are kept. Fix the cause, for example a wrong token in OMC_TWILIO_AUTH_TOKEN, then run omc phone remove again. The saved settings of the number are in run/missed-call-number.json of the phone folder; if the number is no longer in the Twilio account, delete that file and run omc phone remove again.`;
  }
  return `${outcome.hint} The number has its saved settings again. Run omc phone remove again to stop the receiver.`;
}

/**
 * Removes the LiveKit rule of the owner's number and gives the number its trunk back. Returns what went wrong and what to do, or
 * null when the incoming calls are off now. A refusal keeps the settings, so the next remove tries again.
 */
async function turnOffIncomingCall(
  io: SetupIo,
  config: PhoneConfig,
  token: () => Promise<string>,
  incomingCall: IncomingCallFactory,
): Promise<string | null> {
  const dir = installedDirOrNull();
  if (dir === null) {
    return 'The phone Python environment is missing, so the incoming calls cannot be turned off. Run omc phone setup to restore it. The settings are kept; run omc phone remove again.';
  }
  const authToken = await token();
  if (authToken === '') {
    return 'The Twilio Auth Token is needed to turn the incoming calls off. The settings are kept; run omc phone remove again.';
  }
  const outcome = await disableIncomingCall(incomingCall(config.accountId, authToken, venvPythonOf(dir), dir));
  if (!outcome.ok) return `${outcome.hint} The settings are kept; run omc phone remove again.`;
  if (outcome.hint !== '') io.print(outcome.hint);
  return null;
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
