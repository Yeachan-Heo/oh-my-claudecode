import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNIT_MARKER } from '../../features/service/units.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { readPhoneConfig, writePhoneConfig } from '../config.js';
import type { IncomingCallDeps } from '../incoming-call.js';
import { callsConfigPath } from '../../voice/calls/config.js';
import { livekitDir, type LivekitIo } from '../livekit.js';
import type { MissedCallReceiverProcess, NumberSettings, TwilioNumbers } from '../missed-call.js';
import { phonePaths } from '../paths.js';
import { callActive, phoneUnitPath, stopVoice, systemctlUser } from '../process.js';
import { ensurePythonEnv, writeRuntimeFile, type CommandResult, type RunCommand } from '../python-env.js';
import { removePhone } from '../remove.js';
import { writeSecrets } from '../secrets.js';
import type { SessionDriver } from '../session-driver.js';
import type { SetupIo } from '../setup.js';

vi.mock('../process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../process.js')>()),
  callActive: vi.fn(() => false),
  stopVoice: vi.fn(async () => {}),
  systemctlUser: vi.fn(async () => {}),
}));

const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const OWNER = '+48500100200';
const TWILIO_NUMBER = '+48600300400';
const FOREIGN_NUMBER = '+48600300401';
const OUR_SID = `PN${'1'.repeat(32)}`;
const FOREIGN_SID = `PN${'2'.repeat(32)}`;
const TRUNK_ID = 'ST_testtrunk1';
const OLD_TRUNK_ID = 'ST_testtrunk2';
const RECEIVER_ADDRESS = 'https://phone.example.test';
const LIVEKIT_URL = 'wss://omc-test.livekit.cloud';
/** The voice settings of our number before the missed call: the copy restore puts back. */
const SAVED_URL = 'https://app.example.test/voice';
/** The voice settings of the foreign number. No run of remove may change it. */
const FOREIGN_URL = 'https://other.example.test/voice';
const ENV_TOKEN = 'twilio-test-token-env-0001';
const STORED_TOKEN = 'twilio-test-token-stored-0001';
const TYPED_TOKEN = 'twilio-test-token-typed-0001';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'OMC_TWILIO_AUTH_TOKEN'];
const LIVEKIT_FILES = ['compose.yaml', 'livekit.yaml', 'sip.yaml', 'redis.conf', 'keys.json'];
/** The own key pair an install writes to keys.json: a reader parses it, so the fixture is valid JSON with fake keys. */
const OWN_KEYS = JSON.stringify({ apiKey: 'own-api-key-test-0001', apiSecret: 'own-api-secret-test-0001' });

/** Shared by the fakes of one test: the order of the changes, and the token each Twilio step was given. */
let events: string[];
let tokens: string[];
let numbers: Map<string, NumberSettings>;
/** What each call of the incoming calls factory was given. */
let incomingCalls: Array<{ accountSid: string; authToken: string; python: string; dir: string }>;
let root: string;
let saved: Record<string, string | undefined>;
/** Makes the systemctl stop of the phone unit fail, as a stop that does not finish does. */
let serviceStopFails: boolean;

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Python of the fake install: finds python3 at 3.12 and makes the venv with its Python file, so the install counts as done. */
const fakePython: RunCommand = async (command, args) => {
  if (args[0] === '-c') return command === 'python3' ? ok('3.12\n') : { code: 127, stdout: '', stderr: '' };
  if (args[0] === '-m' && args[1] === 'venv') {
    mkdirSync(join(args[2], 'bin'), { recursive: true });
    writeFileSync(join(args[2], 'bin', 'python'), '');
  }
  return ok('');
};

/** Answers the questions in order, records what it printed and the trunk removals, and fails the trunk removal on request. */
class RemoveIo implements SetupIo {
  readonly printed: string[] = [];
  readonly asked: string[] = [];
  readonly removals: NodeJS.ProcessEnv[] = [];

  constructor(
    private readonly answers: string[],
    private readonly removalFails: boolean,
  ) {}

  ask = async (question: string): Promise<string> => {
    this.asked.push(question);
    const next = this.answers.shift();
    if (next === undefined) throw new Error(`unexpected question: ${question}`);
    return next;
  };

  print = (line: string): void => {
    this.printed.push(line);
  };

  run: RunCommand = async (_command, args, options) => {
    if (args[0] === '-c' && args[1]?.includes('twilio_trunk.remove(cfg)')) {
      events.push('trunks');
      this.removals.push(options?.env ?? {});
      return this.removalFails ? { code: 1, stdout: '', stderr: 'LiveKit refused the request' } : ok('');
    }
    return { code: 1, stdout: '', stderr: 'unexpected command' };
  };

  fetch = async (): Promise<Response> => {
    throw new Error('remove makes no HTTP request of its own');
  };

  get text(): string {
    return this.printed.join('\n');
  }
}

/** Changes only the number whose sid is given, and records every change it is asked for. */
class FakeTwilio implements TwilioNumbers {
  constructor(
    private readonly updateFails: boolean,
  ) {}

  async find(number: string): Promise<NumberSettings> {
    const found = numbers.get(number);
    if (found === undefined) throw new Error('the number is not in this Twilio account');
    return { ...found };
  }

  async update(sid: string, voice: { url: string; method: string }): Promise<void> {
    events.push(`twilio ${sid}`);
    if (this.updateFails) throw new Error('twilio request failed with HTTP 500');
    const target = [...numbers.values()].find((entry) => entry.sid === sid);
    if (target === undefined) throw new Error('twilio request failed with HTTP 404');
    target.voiceUrl = voice.url;
    target.voiceMethod = voice.method;
  }
}

class FakeReceiver implements MissedCallReceiverProcess {
  constructor(private readonly stopFails: boolean) {}

  running(): boolean {
    return false;
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {
    events.push('receiver stop');
    if (this.stopFails) throw new Error('still running');
  }
}

/** Docker compose: only `down` is recorded, since that is the one removal runs. */
function livekitIo(downFails: boolean): LivekitIo {
  return {
    platform: 'linux',
    portBusy: async () => false,
    run: async (_command, args) => {
      if (!args.includes('down')) return ok('');
      events.push('livekit down');
      return downFails ? { code: 1, stdout: '', stderr: 'daemon gone' } : ok('');
    },
  };
}

function fakeDriver(): SessionDriver {
  return {
    prepare: async () => {},
    ensureWaiting: async () => ({ ok: true }),
    status: async () => 'absent',
    stop: async () => {},
  };
}

interface Faults {
  twilioUpdate?: boolean;
  receiverStop?: boolean;
  trunkRemoval?: boolean;
  livekitDown?: boolean;
  serviceStopFails?: boolean;
  incomingRuleRemoval?: boolean;
  incomingAttachFails?: boolean;
}

/** The LiveKit rule and the Twilio calls of the incoming calls, recorded in `events`. The owner's number sits on the phone trunk. */
function fakeIncomingCall(faults: Faults): IncomingCallDeps {
  const ruleRemovalFails = faults.incomingRuleRemoval === true;
  return {
    twilio: {
      number: async () => ({ sid: OUR_SID, trunkSid: TRUNK_ID, appManaged: false }),
      trunk: async () => TRUNK_ID,
      trunkExists: async () => true,
      attach: async (trunkSid, numberSid) => {
        events.push(`incoming attach ${trunkSid} ${numberSid}`);
        if (faults.incomingAttachFails === true) throw new Error('attach refused');
      },
      detach: async (trunkSid, numberSid) => {
        events.push(`incoming detach ${trunkSid} ${numberSid}`);
      },
      route: async () => {},
      unroute: async (trunkSid) => {
        events.push(`incoming unroute ${trunkSid}`);
      },
    },
    livekit: {
      ensure: async () => {},
      remove: async () => {
        events.push('incoming livekit remove');
        if (ruleRemovalFails) throw new Error('LiveKit refused the request');
      },
    },
  };
}

/** Runs the removal with fakes for Twilio, the receiver, the trunks, the incoming calls and LiveKit. */
async function removeNow(answers: string[] = [], faults: Faults = {}): Promise<{ code: number; io: RemoveIo }> {
  serviceStopFails = faults.serviceStopFails === true;
  const io = new RemoveIo(answers, faults.trunkRemoval === true);
  const code = await removePhone({
    io,
    driver: fakeDriver(),
    missedCall: (_config, authToken) => {
      tokens.push(authToken);
      return {
        twilio: new FakeTwilio(faults.twilioUpdate === true),
        receiver: new FakeReceiver(faults.receiverStop === true),
      };
    },
    incomingCall: (accountSid, authToken, python, dir) => {
      incomingCalls.push({ accountSid, authToken, python, dir });
      return fakeIncomingCall(faults);
    },
    livekit: livekitIo(faults.livekitDown === true),
  });
  return { code, io };
}

/** A finished phone: calls.json with the settings, and a finished install. The missed call, the incoming calls and the trunk are on when asked. */
async function installedPhone(options: { missedCall?: boolean; incomingCall?: boolean; trunk?: boolean } = {}): Promise<void> {
  writePhoneConfig({
    accountId: ACCOUNT_SID,
    from: TWILIO_NUMBER,
    ownerNumber: OWNER,
    missedCall: options.missedCall === true,
    publicBaseUrl: options.missedCall === true ? RECEIVER_ADDRESS : undefined,
    incomingCall: options.incomingCall === true,
    livekitUrl: options.incomingCall === true ? LIVEKIT_URL : undefined,
    trunkId: options.trunk === true ? TRUNK_ID : undefined,
  });
  await ensurePythonEnv(getRuntimePackageVersion(), fakePython);
}

/** The copy of our number's voice settings, as enable writes it before it changes the number. */
function savedNumberCopy(): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(phonePaths().runDir, 'missed-call-number.json'),
    JSON.stringify({ sid: OUR_SID, voiceUrl: SAVED_URL, voiceMethod: 'POST' }),
  );
}

/** The copy of the incoming calls: the trunk the owner's number was on before the incoming calls moved it. */
function savedIncomingCopy(trunkSid: string): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(phonePaths().runDir, 'incoming-call-number.json'), JSON.stringify({ sid: OUR_SID, trunkSid }));
}

/** Our own LiveKit, as an install leaves it: the five files, so the containers count as installed. */
function ownLivekitInstalled(): void {
  mkdirSync(livekitDir(), { recursive: true });
  for (const name of LIVEKIT_FILES) writeFileSync(join(livekitDir(), name), name === 'keys.json' ? OWN_KEYS : '');
}

/** The unit of the service as `omc phone service install` writes it: the OMC marker on its first line. */
function installedServiceUnit(): void {
  mkdirSync(dirname(phoneUnitPath()), { recursive: true });
  writeFileSync(phoneUnitPath(), `# ${UNIT_MARKER}\n[Unit]\nDescription=OMC phone (voice supervisor)\n`);
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phone-remove-')));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, {
    OMC_HOME: root,
    HOME: root,
    USERPROFILE: root,
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    OMC_TWILIO_AUTH_TOKEN: ENV_TOKEN,
  });
  events = [];
  tokens = [];
  incomingCalls = [];
  numbers = new Map<string, NumberSettings>([
    [TWILIO_NUMBER, { sid: OUR_SID, voiceUrl: `${RECEIVER_ADDRESS}/voice/twilio`, voiceMethod: 'POST', trunkSid: '', appManaged: false }],
    [FOREIGN_NUMBER, { sid: FOREIGN_SID, voiceUrl: FOREIGN_URL, voiceMethod: 'POST', trunkSid: '', appManaged: false }],
  ]);
  vi.mocked(callActive).mockReturnValue(false);
  serviceStopFails = false;
  vi.mocked(systemctlUser).mockImplementation(async (args) => {
    events.push(`service ${args.join(' ')}`);
    if (args[0] === 'stop' && serviceStopFails) throw new Error('systemctl --user stop failed');
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('omc phone remove with the missed call on', () => {
  it('gives the number its saved voice settings back before it deletes the files', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: SAVED_URL, voiceMethod: 'POST' });
    expect(events).toEqual([`twilio ${OUR_SID}`, 'receiver stop']);
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(io.text).toContain('the missed call is off');
  });

  it('keeps the phone folder and the saved settings when Twilio refuses the restore, and says what to do', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code, io } = await removeNow([], { twilioUpdate: true });

    expect(code).toBe(1);
    expect(io.text).toContain('The Twilio number was not restored');
    expect(io.text).toContain('run omc phone remove again');
    expect(io.text).toContain('missed-call-number.json');
    expect(io.text).not.toContain(ENV_TOKEN);
    expect(existsSync(join(phonePaths().runDir, 'missed-call-number.json'))).toBe(true);
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readPhoneConfig().missedCall).toBe(true);
    expect(events).not.toContain('receiver stop');
  });

  it('keeps the phone folder when the receiver does not stop, and the number already has its settings back', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code, io } = await removeNow([], { receiverStop: true });

    expect(code).toBe(1);
    expect(io.text).toContain('Run omc phone remove again to stop the receiver.');
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: SAVED_URL });
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readPhoneConfig().missedCall).toBe(true);
  });

  it('with no saved copy, leaves the number alone, says so, and still deletes the files', async () => {
    await installedPhone({ missedCall: true });

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual(['receiver stop']);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: `${RECEIVER_ADDRESS}/voice/twilio` });
    expect(io.text).toContain('No saved settings of the number were found');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('changes only the saved number, and leaves the foreign number of the account as it was', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: SAVED_URL });
    expect(numbers.get(FOREIGN_NUMBER)).toMatchObject({ sid: FOREIGN_SID, voiceUrl: FOREIGN_URL, voiceMethod: 'POST' });
    expect(events.some((event) => event.includes(FOREIGN_SID))).toBe(false);
  });

  it('refuses with no token answer, and keeps the phone folder and the saved settings', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code, io } = await removeNow(['']);

    expect(code).toBe(1);
    expect(io.text).toContain('The Twilio Auth Token is needed to give the number its saved settings back.');
    expect(events).toEqual([]);
    expect(existsSync(join(phonePaths().runDir, 'missed-call-number.json'))).toBe(true);
    expect(existsSync(phonePaths().root)).toBe(true);
  });
});

describe('omc phone remove with the incoming calls on', () => {
  it('turns them off before the trunks are deleted', async () => {
    await installedPhone({ incomingCall: true, trunk: true });

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([
      'incoming livekit remove',
      `incoming detach ${TRUNK_ID} ${OUR_SID}`,
      `incoming unroute ${TRUNK_ID}`,
      'trunks',
    ]);
    expect(incomingCalls.map((call) => [call.accountSid, call.authToken])).toEqual([[ACCOUNT_SID, ENV_TOKEN]]);
    expect(io.text).toContain('the incoming calls are off');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('refuses when LiveKit keeps the rule: the removal stops before the trunks, and the settings stay', async () => {
    await installedPhone({ incomingCall: true, trunk: true });

    const { code, io } = await removeNow([], { incomingRuleRemoval: true });

    expect(code).toBe(1);
    expect(io.text).toContain('The LiveKit rule was not removed');
    expect(io.text).toContain('run omc phone remove again');
    expect(events).toEqual(['incoming livekit remove']);
    expect(io.removals).toEqual([]);
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readPhoneConfig()).toMatchObject({ incomingCall: true, trunkId: TRUNK_ID });
  });

  it('a second remove after the refusal turns them off and removes the phone', async () => {
    await installedPhone({ incomingCall: true, trunk: true });
    expect((await removeNow([], { incomingRuleRemoval: true })).code).toBe(1);
    events = [];

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([
      'incoming livekit remove',
      `incoming detach ${TRUNK_ID} ${OUR_SID}`,
      `incoming unroute ${TRUNK_ID}`,
      'trunks',
    ]);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('refuses with no token answer, calls nothing, and keeps the settings', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    await installedPhone({ incomingCall: true, trunk: true });

    const { code, io } = await removeNow(['']);

    expect(code).toBe(1);
    expect(io.text).toContain('The Twilio Auth Token is needed to turn the incoming calls off.');
    expect(incomingCalls).toEqual([]);
    expect(events).toEqual([]);
    expect(readPhoneConfig()).toMatchObject({ incomingCall: true, trunkId: TRUNK_ID });
  });

  it('asks for the token once and gives the answer to the incoming calls and the trunks', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    await installedPhone({ incomingCall: true, trunk: true });

    const { code, io } = await removeNow([TYPED_TOKEN]);

    expect(code).toBe(0);
    expect(io.asked).toEqual(['Twilio Auth Token']);
    expect(incomingCalls.map((call) => call.authToken)).toEqual([TYPED_TOKEN]);
    expect(io.removals[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(TYPED_TOKEN);
    expect(io.text).not.toContain(TYPED_TOKEN);
  });

  it('with the incoming calls off, calls nothing for them and asks for no token', async () => {
    await installedPhone({ trunk: true });

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(incomingCalls).toEqual([]);
    expect(events).toEqual(['trunks']);
    expect(io.asked).toEqual([]);
  });

  it('turns them off after an enable that stopped short, when the setting is still off and the copy is kept', async () => {
    await installedPhone({ trunk: true });
    savedIncomingCopy(OLD_TRUNK_ID);

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(incomingCalls.map((call) => call.accountSid)).toEqual([ACCOUNT_SID]);
    expect(events).toEqual([
      'incoming livekit remove',
      `incoming detach ${TRUNK_ID} ${OUR_SID}`,
      `incoming attach ${OLD_TRUNK_ID} ${OUR_SID}`,
      `incoming unroute ${TRUNK_ID}`,
      'trunks',
    ]);
    expect(io.text).toContain('the incoming calls are off');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('keeps the copy and the files when the number cannot be restored, so a second remove finishes it', async () => {
    await installedPhone({ trunk: true });
    savedIncomingCopy(OLD_TRUNK_ID);

    const first = await removeNow([], { incomingAttachFails: true });

    expect(first.code).toBe(1);
    expect(first.io.text).toContain('The Twilio number was not restored');
    expect(first.io.text).toContain('The settings are kept; run omc phone remove again.');
    expect(events).not.toContain('trunks');
    expect(existsSync(join(phonePaths().runDir, 'incoming-call-number.json'))).toBe(true);
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readPhoneConfig().trunkId).toBe(TRUNK_ID);
    events = [];

    const second = await removeNow();

    expect(second.code).toBe(0);
    expect(events).toContain(`incoming attach ${OLD_TRUNK_ID} ${OUR_SID}`);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it.runIf(process.platform === 'linux')('after a removed service, a failed step says how to bring the service back', async () => {
    await installedPhone({ incomingCall: true, trunk: true });
    installedServiceUnit();

    const { code, io } = await removeNow([], { incomingRuleRemoval: true });

    expect(code).toBe(1);
    expect(io.text).toContain('The LiveKit rule was not removed');
    expect(io.text).toContain('The phone service is already removed: omc phone service install restores it.');
    expect(existsSync(phoneUnitPath())).toBe(false);
  });
});

/** Edits calls.json in place: its top level and its phone object, as a hand edit or an older install leaves them. */
function editCallsFile(edit: (top: { accountId?: string; phone: Record<string, unknown> }) => void): void {
  const file = callsConfigPath();
  const top = JSON.parse(readFileSync(file, 'utf8')) as { accountId?: string; phone: Record<string, unknown> };
  edit(top);
  writeFileSync(file, JSON.stringify(top));
}

describe('omc phone remove and the Twilio account of the phone', () => {
  const OTHER_ACCOUNT_SID = `AC${'b'.repeat(32)}`;

  it('keeps every link when calls.json names no account of the phone and the top level names another', async () => {
    await installedPhone({ trunk: true });
    editCallsFile((top) => {
      delete top.phone.accountId;
      top.accountId = OTHER_ACCOUNT_SID;
    });

    const { code, io } = await removeNow();

    expect(code).toBe(1);
    expect(io.text).toContain('does not name the Twilio account of the phone');
    expect(events).toEqual([]);
    expect(io.removals).toEqual([]);
    expect(incomingCalls).toEqual([]);
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readPhoneConfig().trunkId).toBe(TRUNK_ID);
  });

  it('refuses when the kept copy of the number has no account to act in, and keeps the copy', async () => {
    await installedPhone();
    savedNumberCopy();
    editCallsFile((top) => {
      delete top.phone.accountId;
    });

    const { code, io } = await removeNow();

    expect(code).toBe(1);
    expect(io.text).toContain('does not name the Twilio account of the phone');
    expect(events).toEqual([]);
    expect(existsSync(join(phonePaths().runDir, 'missed-call-number.json'))).toBe(true);
  });

  it('takes the account from the runtime file when calls.json names none, and never the top level', async () => {
    await installedPhone({ incomingCall: true, trunk: true });
    editCallsFile((top) => {
      delete top.phone.accountId;
      top.accountId = OTHER_ACCOUNT_SID;
    });
    writeRuntimeFile({ ...readPhoneConfig(), accountId: ACCOUNT_SID });

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(incomingCalls.map((call) => call.accountSid)).toEqual([ACCOUNT_SID]);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('refuses when the runtime file names another account than calls.json, and changes nothing', async () => {
    await installedPhone({ trunk: true });
    writeRuntimeFile({ ...readPhoneConfig(), accountId: OTHER_ACCOUNT_SID });

    const { code, io } = await removeNow();

    expect(code).toBe(1);
    expect(io.text).toContain('name different Twilio accounts');
    expect(events).toEqual([]);
    expect(io.removals).toEqual([]);
    expect(existsSync(phonePaths().root)).toBe(true);
  });

  it('uses the account of the phone, not the top level, for the incoming calls', async () => {
    await installedPhone({ incomingCall: true, trunk: true });
    editCallsFile((top) => {
      top.accountId = OTHER_ACCOUNT_SID;
    });

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(incomingCalls.map((call) => call.accountSid)).toEqual([ACCOUNT_SID]);
  });
});

describe('omc phone remove after an enable that could not finish', () => {
  it('gives the number its saved settings back when the copy is kept and the missed call is off', async () => {
    await installedPhone();
    savedNumberCopy();

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([`twilio ${OUR_SID}`, 'receiver stop']);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: SAVED_URL, voiceMethod: 'POST' });
    expect(existsSync(join(phonePaths().runDir, 'missed-call-number.json'))).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
  });
});

describe('omc phone remove with the LiveKit address of the runtime file', () => {
  it('takes the trunk keys of the own LiveKit from the runtime file when calls.json names no address', async () => {
    await installedPhone({ trunk: true });
    writeRuntimeFile({ ...readPhoneConfig(), livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'cloud-api-key-test-0001', LIVEKIT_API_SECRET: 'cloud-api-secret-test-0001' });
    ownLivekitInstalled();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(io.removals).toHaveLength(1);
    expect(io.removals[0]?.LIVEKIT_API_KEY).toBe('own-api-key-test-0001');
    expect(io.removals[0]?.LIVEKIT_API_SECRET).toBe('own-api-secret-test-0001');
  });

  it('takes the address of the runtime file over the one in calls.json, and the keys of that address', async () => {
    await installedPhone({ trunk: true });
    writePhoneConfig({ livekitUrl: LIVEKIT_URL });
    writeRuntimeFile({ ...readPhoneConfig(), livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'cloud-api-key-test-0001', LIVEKIT_API_SECRET: 'cloud-api-secret-test-0001' });
    ownLivekitInstalled();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(io.removals).toHaveLength(1);
    expect(io.removals[0]?.LIVEKIT_API_KEY).toBe('own-api-key-test-0001');
    expect(io.removals[0]?.LIVEKIT_API_SECRET).toBe('own-api-secret-test-0001');
  });
});

describe('omc phone remove with the incoming-call PIN state', () => {
  it('deletes incoming-pin.json, which sits beside runtime.json, with the phone folder', async () => {
    await installedPhone({ trunk: true });
    const pinState = join(dirname(phonePaths().runtimeFile), 'incoming-pin.json');
    writeFileSync(pinState, JSON.stringify({ failed: 3, lockedUntil: 1 }));

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(existsSync(pinState)).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
  });
});

describe('omc phone remove when the voice process does not stop', () => {
  it('names the error of the stop and keeps the settings', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();
    vi.mocked(stopVoice).mockRejectedValueOnce(new Error('systemd refused to stop the voice unit'));

    const { code, io } = await removeNow();

    expect(code).toBe(1);
    expect(io.text).toContain('The voice process did not stop (systemd refused to stop the voice unit).');
    expect(events).toEqual([]);
    expect(readPhoneConfig()).toMatchObject({ missedCall: true, trunkId: TRUNK_ID });
  });
});

describe('omc phone remove with your own LiveKit', () => {
  it('removes the containers after the trunks, then deletes the files', async () => {
    await installedPhone({ trunk: true });
    ownLivekitInstalled();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual(['trunks', 'livekit down']);
    expect(io.text).toContain('your own LiveKit is removed');
    expect(existsSync(livekitDir())).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('keeps the phone folder when the containers cannot be removed, and says so', async () => {
    await installedPhone({ trunk: true });
    ownLivekitInstalled();

    const { code, io } = await removeNow([], { livekitDown: true });

    expect(code).toBe(1);
    expect(io.text).toContain('LiveKit containers were not removed: daemon gone');
    expect(io.text).toContain('The settings are kept; run omc phone remove again.');
    expect(existsSync(join(livekitDir(), 'redis.conf'))).toBe(true);
    expect(existsSync(phonePaths().root)).toBe(true);
  });
});

describe('omc phone remove with both, with one, and with neither', () => {
  it('runs the number, the trunks, your own LiveKit and then the files, in that order', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();
    ownLivekitInstalled();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([`twilio ${OUR_SID}`, 'receiver stop', 'trunks', 'livekit down']);
    expect(io.text).toContain('The phone is removed: the call and the session are ended, the missed call is off');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('with neither on, calls neither the number nor LiveKit and deletes the files', async () => {
    await installedPhone();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([]);
    expect(io.text).toBe('The phone is removed: the call and the session are ended, the files are deleted.');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('a second remove after a full removal changes nothing and exits 0', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();
    ownLivekitInstalled();
    const first = await removeNow();
    expect(first.code).toBe(0);
    expect(events).toEqual([`twilio ${OUR_SID}`, 'receiver stop', 'trunks', 'livekit down']);
    events = [];

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([]);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: SAVED_URL });
  });
});

describe('the Twilio Auth Token of remove', () => {
  it('takes the environment token for every Twilio step, and asks for nothing', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(io.asked).toEqual([]);
    expect(tokens).toEqual([ENV_TOKEN]);
    expect(io.removals[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(ENV_TOKEN);
  });

  it('takes the token of secrets.env when the environment has none, and asks for nothing', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    await installedPhone({ missedCall: true, trunk: true });
    writeSecrets({ OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    savedNumberCopy();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(io.asked).toEqual([]);
    expect(tokens).toEqual([STORED_TOKEN]);
    expect(io.removals[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(STORED_TOKEN);
    expect(io.text).not.toContain(STORED_TOKEN);
  });

  it('asks once when neither the environment nor secrets.env has it, and does not print or keep the answer', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();

    const { code, io } = await removeNow([TYPED_TOKEN]);

    expect(code).toBe(0);
    expect(io.asked).toEqual(['Twilio Auth Token']);
    expect(tokens).toEqual([TYPED_TOKEN]);
    expect(io.removals[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(TYPED_TOKEN);
    expect(io.text).not.toContain(TYPED_TOKEN);
    expect(existsSync(phonePaths().root)).toBe(false);
  });
});

describe.runIf(process.platform === 'linux')('omc phone remove with the phone service', () => {
  it('stops and removes the service before it changes the number, the trunks or the files', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();
    ownLivekitInstalled();
    installedServiceUnit();

    const { code, io } = await removeNow();

    expect(code).toBe(0);
    expect(events).toEqual([
      'service disable omc-phone.service',
      'service stop omc-phone.service',
      'service daemon-reload',
      `twilio ${OUR_SID}`,
      'receiver stop',
      'trunks',
      'livekit down',
    ]);
    expect(existsSync(phoneUnitPath())).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(io.text).toContain('the service is removed');
  });

  it('runs no systemctl command when no service is installed', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(events.some((event) => event.startsWith('service '))).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('leaves a unit that omc did not write as it is, and still removes the phone', async () => {
    await installedPhone({ missedCall: true });
    savedNumberCopy();
    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), '[Unit]\nDescription=written by hand\n');

    const { code } = await removeNow();

    expect(code).toBe(0);
    expect(readFileSync(phoneUnitPath(), 'utf8')).toBe('[Unit]\nDescription=written by hand\n');
    expect(events.some((event) => event.startsWith('service '))).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('keeps the number, the trunks, the files and the saved settings when the service does not stop', async () => {
    await installedPhone({ missedCall: true, trunk: true });
    savedNumberCopy();
    installedServiceUnit();

    const { code, io } = await removeNow([], { serviceStopFails: true });

    expect(code).toBe(1);
    expect(io.text).toContain('The phone service did not stop');
    expect(io.text).toContain('Nothing is changed in Twilio or on disk.');
    expect(events).toEqual(['service disable omc-phone.service', 'service stop omc-phone.service']);
    expect(numbers.get(TWILIO_NUMBER)).toMatchObject({ voiceUrl: `${RECEIVER_ADDRESS}/voice/twilio` });
    expect(existsSync(join(phonePaths().runDir, 'missed-call-number.json'))).toBe(true);
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(existsSync(phoneUnitPath())).toBe(true);
    expect(readPhoneConfig()).toMatchObject({ missedCall: true, trunkId: TRUNK_ID });
  });
});
