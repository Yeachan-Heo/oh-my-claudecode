import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { readCallsConfig } from '../../voice/calls/config.js';
import { PHONE_MODELS, phoneEnabled, publicAddressOf, readPhoneConfig, writePhoneConfig, type PhoneConfig } from '../config.js';
import { phonePaths } from '../paths.js';

const messageOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the action to throw');
};

describe('phone settings in calls.json', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-config-')));
    file = join(root, 'calls.json');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

  it('turns the phone on only with OMC_PHONE=1', () => {
    expect(phoneEnabled({ OMC_PHONE: '1' })).toBe(true);
    expect(phoneEnabled({ OMC_PHONE: 'true' })).toBe(false);
    expect(phoneEnabled({})).toBe(false);
  });

  it('defaults to the working phone settings, and reads the keys setup has not written as empty', () => {
    expect(readPhoneConfig(file)).toEqual({
      accountId: '',
      from: '',
      ownerNumber: '',
      fishVoiceId: '',
      language: '',
      livekitUrl: '',
      livekitSipUri: '',
      port: 8092,
      missedCallPort: 8093,
      model: 'agent',
      session: { model: 'sonnet', effort: 'medium' },
      directories: [],
      keywords: [],
      pronunciation: {},
      storeText: false,
      missedCall: false,
      incomingCall: false,
      callNote: false,
    });
  });

  it('accepts each call model, and reads the model settings as written', () => {
    for (const model of PHONE_MODELS) {
      writePhoneConfig({ model }, file);
      expect(readPhoneConfig(file).model).toBe(model);
    }
    writePhoneConfig({ openaiModel: 'gpt-test', openaiEffort: 'low', claudeModel: 'opus', claudeEffort: 'high' }, file);
    expect(readPhoneConfig(file)).toMatchObject({
      openaiModel: 'gpt-test',
      openaiEffort: 'low',
      claudeModel: 'opus',
      claudeEffort: 'high',
    });
  });

  it.each<[string, Partial<PhoneConfig>]>([
    ['accountId', { accountId: 'AC-test-0001' }],
    ['from', { from: '+48600300400' }],
    ['ownerNumber', { ownerNumber: '+48500100200' }],
    ['fishVoiceId', { fishVoiceId: 'voice-test-0001' }],
    ['language', { language: 'pl-PL' }],
    ['livekitUrl', { livekitUrl: 'wss://livekit.test.invalid' }],
    ['livekitSipUri', { livekitSipUri: 'sip:vjnxecm0tjk.sip.livekit.cloud' }],
    ['trunkId', { trunkId: 'ST_testtrunk1' }],
    ['port', { port: 8094 }],
    ['missedCallPort', { missedCallPort: 8095 }],
    ['publicBaseUrl', { publicBaseUrl: 'https://phone.example.test' }],
    ['model', { model: 'claude-p' }],
    ['openaiModel', { openaiModel: 'gpt-test' }],
    ['openaiEffort', { openaiEffort: 'low' }],
    ['claudeModel', { claudeModel: 'opus' }],
    ['claudeEffort', { claudeEffort: 'high' }],
    ['session', { session: { model: 'opus', effort: 'high' } }],
    ['keywords', { keywords: ['OMC', 'Claude'] }],
    ['pronunciation', { pronunciation: { OMC: 'omc' } }],
    ['storeText', { storeText: true }],
    ['ownerName', { ownerName: 'Anna Test' }],
    ['greeting', { greeting: 'Good day' }],
    ['addressForm', { addressForm: 'Ms' }],
    ['twilioEdge', { twilioEdge: 'frankfurt' }],
    ['destinationCountry', { destinationCountry: 'PL' }],
    ['missedCall', { missedCall: true }],
    ['incomingCall', { incomingCall: true }],
    ['callNote', { callNote: true }],
  ])('writes %s and reads it back', (_key, patch) => {
    writePhoneConfig(patch, file);
    expect(readPhoneConfig(file)).toMatchObject(patch);
  });

  it('writes the project directories and the journal as absolute paths, and reads them back', () => {
    const directories = [join(root, 'project-a'), join(root, 'project-b')];
    const journal = join(root, 'journal.txt');
    writePhoneConfig({ directories, journal }, file);
    expect(readPhoneConfig(file)).toMatchObject({ directories, journal });
  });

  it('writes callNote on and off without changing missedCall, and reads each state back', () => {
    writePhoneConfig({ callNote: true, missedCall: true }, file);
    expect(readPhoneConfig(file)).toMatchObject({ callNote: true, missedCall: true });
    writePhoneConfig({ callNote: false }, file);
    expect(readPhoneConfig(file)).toMatchObject({ callNote: false, missedCall: true });
  });

  it('lists the same call models as scripts/phone/models.py', () => {
    const source = readFileSync(new URL('../../../scripts/phone/models.py', import.meta.url), 'utf8');
    const allowed = /^ALLOWED = \(([^)]*)\)$/m.exec(source);
    expect(allowed).not.toBeNull();
    const listed = [...(allowed?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(listed).toEqual([...PHONE_MODELS]);
  });

  it('takes a key from the phone object over the top level, and reads the shared keys from the top level when the phone object lacks them', () => {
    write({
      accountId: 'AC-top',
      from: '+48600300400',
      ownerNumber: '+48500100200',
      fishVoiceId: 'voice-top',
      language: 'en-US',
      phone: { accountId: 'AC-phone', language: 'pl-PL' },
    });
    expect(readPhoneConfig(file)).toMatchObject({
      accountId: 'AC-phone',
      language: 'pl-PL',
      from: '+48600300400',
      ownerNumber: '+48500100200',
      fishVoiceId: 'voice-top',
    });
  });

  it('does not read the Twilio account from the top level of calls.json: phone.accountId is the only source', () => {
    write({ accountId: 'AC-top-only', phone: { port: 8092 } });
    expect(readPhoneConfig(file).accountId).toBe('');
  });

  it('needs no public address: a phone object without publicBaseUrl reads fine under a twilio calls file', () => {
    write({ provider: 'twilio', phone: { from: '+48600300400', ownerNumber: '+48500100200' } });
    expect(readPhoneConfig(file)).toMatchObject({ from: '+48600300400', ownerNumber: '+48500100200' });
  });

  it('a write changes only the phone object: every other key survives, unknown keys included, inside phone too', () => {
    const original = {
      provider: 'mock',
      defaultMode: 'fast',
      fastModel: 'sonnet',
      futureTopKey: { keep: [1, 2] },
      phone: { port: 8092, futureKey: 'kept', session: { model: 'sonnet', effort: 'medium', futureSession: true } },
    };
    write(original);
    writePhoneConfig({ port: 8094, missedCall: true }, file);
    const { phone: before, ...rest } = original;
    const { phone: now, ...restAfter } = read();
    expect(restAfter).toEqual(rest);
    expect(now).toEqual({ ...before, port: 8094, missedCall: true });
  });

  it('reads the voice calls the same before and after a write, for classic, realtime, fast and stream calls', () => {
    const modes: Record<string, unknown>[] = [
      {},
      { defaultMode: 'realtime' },
      { defaultMode: 'fast', fastModel: 'sonnet' },
      { defaultMode: 'stream', fishVoiceId: 'test-voice' },
    ];
    for (const mode of modes) {
      write(mode);
      const before = readCallsConfig(file);
      writePhoneConfig(
        { from: '+48600300400', ownerNumber: '+48500100200', port: 8094, missedCall: true, storeText: false, session: { model: 'opus', effort: 'high' } },
        file,
      );
      expect(readCallsConfig(file)).toEqual(before);
    }
  });

  it('refuses a wrong value by its key name, never by its value, and leaves the file as it was', () => {
    write({ provider: 'mock', phone: { port: 8092 } });
    const before = readFileSync(file, 'utf8');
    const message = messageOf(() => writePhoneConfig({ from: '0048600300400' }, file));
    expect(message).toBe('calls.json phone.from must be an E.164 number');
    expect(message).not.toContain('0048600300400');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('names the key of each wrong value it reads', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ownerNumber: '0500100200' }, /^calls\.json phone\.ownerNumber must be an E\.164 number$/],
      [{ model: 'gemini' }, /^calls\.json phone\.model must be one of openai, claude-api, claude-p, agent$/],
      [{ openaiModel: '' }, /^calls\.json phone\.openaiModel must be a non-empty string$/],
      [{ claudeEffort: '' }, /^calls\.json phone\.claudeEffort must be a non-empty string$/],
      [{ port: 70000 }, /^calls\.json phone\.port must be a port number$/],
      [{ missedCallPort: 70000 }, /^calls\.json phone\.missedCallPort must be a port number$/],
      [{ publicBaseUrl: 'http://phone.example.test' }, /^calls\.json phone\.publicBaseUrl must be an https address$/],
      [{ directories: ['relative/dir'] }, /^calls\.json phone\.directories must be a list of absolute paths$/],
      [{ session: { effort: '' } }, /^calls\.json phone\.session\.effort must be a non-empty string$/],
      [{ session: 'medium' }, /^calls\.json phone\.session must be an object$/],
      [{ livekitUrl: 'https://example.com' }, /^calls\.json phone\.livekitUrl must be a ws:\/\/ or wss:\/\/ address$/],
      [{ livekitSipUri: 'https://vjnxecm0tjk.sip.livekit.cloud' }, /^calls\.json phone\.livekitSipUri must be the SIP address of the LiveKit project, such as sip:vjnxecm0tjk\.sip\.livekit\.cloud$/],
      [{ language: 'polski' }, /^calls\.json phone\.language must be a language tag such as pl-PL$/],
      [{ destinationCountry: 'Poland' }, /^calls\.json phone\.destinationCountry must be a two-letter ISO country code$/],
      [{ storeText: 'yes' }, /^calls\.json phone\.storeText must be true or false$/],
      [{ callNote: 'yes' }, /^calls\.json phone\.callNote must be true or false$/],
      [{ keywords: [''] }, /^calls\.json phone\.keywords must be a list of non-empty strings$/],
      [{ pronunciation: { OMC: '' } }, /^calls\.json phone\.pronunciation must be an object of non-empty strings$/],
      [{ journal: 'dziennik.txt' }, /^calls\.json phone\.journal must be an absolute path$/],
    ];
    for (const [phone, expected] of cases) {
      write({ phone });
      expect(() => readPhoneConfig(file)).toThrow(expected);
    }
  });

  it('reads the LiveKit SIP address with its sip: prefix, whether or not the file has it', () => {
    write({ phone: { livekitSipUri: 'VJNXECM0TJK.sip.livekit.cloud' } });
    expect(readPhoneConfig(file).livekitSipUri).toBe('sip:vjnxecm0tjk.sip.livekit.cloud');
    write({ phone: { livekitSipUri: 'sip:vjnxecm0tjk.sip.livekit.cloud' } });
    expect(readPhoneConfig(file).livekitSipUri).toBe('sip:vjnxecm0tjk.sip.livekit.cloud');
  });

  it('refuses a calls.json that is not valid JSON, quoting none of it, and does not overwrite it', () => {
    // Made-up marker: the parser would quote the text next to the bad token.
    writeFileSync(file, '{"phone":Sekret-Zdanie}');
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json is not valid JSON$/);
    expect(() => writePhoneConfig({ port: 8093 }, file)).toThrow(/^calls\.json is not valid JSON$/);
    expect(readFileSync(file, 'utf8')).toBe('{"phone":Sekret-Zdanie}');
  });

  it('reads a phone object written before the missed call, with the new keys at their defaults', () => {
    write({ provider: 'twilio', phone: { port: 8092, from: '+48600300400', missedCall: false } });
    const config = readPhoneConfig(file);
    expect(config).toMatchObject({ port: 8092, missedCallPort: 8093, missedCall: false });
    expect(config.publicBaseUrl).toBeUndefined();
  });

  it('refuses a missed-call port equal to the voice port, by its key name, on read and on write', () => {
    write({ phone: { port: 8092, missedCallPort: 8092 } });
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json phone\.missedCallPort must differ from phone\.port$/);

    write({ phone: { port: 8094 } });
    const before = readFileSync(file, 'utf8');
    expect(messageOf(() => writePhoneConfig({ missedCallPort: 8094 }, file))).toBe(
      'calls.json phone.missedCallPort must differ from phone.port',
    );
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads and writes an old calls.json with voice port 8093 and no missed call, as before the missed-call port existed', () => {
    write({ provider: 'twilio', phone: { port: 8093, from: '+48600300400' } });
    expect(readPhoneConfig(file)).toMatchObject({ port: 8093, missedCall: false, from: '+48600300400' });
    writePhoneConfig({ trunkId: 'TK1' }, file);
    expect(read()).toEqual({ provider: 'twilio', phone: { port: 8093, from: '+48600300400', trunkId: 'TK1' } });
  });

  it('refuses the missed call on the default missed-call port when the voice port is 8093, by its key name, on read and on write', () => {
    write({ phone: { port: 8093, missedCall: true } });
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json phone\.missedCallPort must differ from phone\.port$/);

    write({ phone: { port: 8093 } });
    const before = readFileSync(file, 'utf8');
    expect(messageOf(() => writePhoneConfig({ missedCall: true }, file))).toBe(
      'calls.json phone.missedCallPort must differ from phone.port',
    );
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('names the key of a wrong public address, quotes none of it, and writes nothing', () => {
    write({ provider: 'mock', phone: { port: 8092 } });
    const before = readFileSync(file, 'utf8');
    const message = messageOf(() => writePhoneConfig({ publicBaseUrl: 'http://phone.example.test' }, file));
    expect(message).toBe('calls.json phone.publicBaseUrl must be an https address');
    expect(message).not.toContain('phone.example.test');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads the public address in its normal form, as the receiver and Twilio use it', () => {
    write({ phone: { publicBaseUrl: 'https://phone.example.test/omc/' } });
    expect(readPhoneConfig(file).publicBaseUrl).toBe('https://phone.example.test/omc');
  });

  it.each([
    ['https://phone.example.test', 'https://phone.example.test'],
    ['https://phone.example.test/', 'https://phone.example.test'],
    ['https://phone.example.test/omc/', 'https://phone.example.test/omc'],
    ['http://127.0.0.1:8093', 'http://127.0.0.1:8093'],
    ['http://localhost:8093/', 'http://localhost:8093'],
  ])('takes the address %s as %s', (value, address) => {
    expect(publicAddressOf(value)).toBe(address);
  });

  it.each([
    'http://phone.example.test',
    'http://10.0.0.5:8093',
    'ftp://phone.example.test',
    'https://phone.example.test/?token=1',
    'https://phone.example.test/#top',
    'https://owner:Sekret-Haslo@phone.example.test',
    'https://owner@phone.example.test',
    'phone.example.test',
    '',
  ])('refuses the address %j', (value) => {
    expect(publicAddressOf(value)).toBeNull();
  });

  it('refuses an address with a login or password, on read and on write, quoting neither', () => {
    const address = 'https://owner:Sekret-Haslo@phone.example.test';
    write({ phone: { port: 8092, publicBaseUrl: address } });
    let message = messageOf(() => readPhoneConfig(file));
    expect(message).toBe('calls.json phone.publicBaseUrl must be an https address');
    expect(message).not.toContain('Sekret-Haslo');
    expect(message).not.toContain('owner');

    write({ phone: { port: 8092 } });
    const before = readFileSync(file, 'utf8');
    message = messageOf(() => writePhoneConfig({ publicBaseUrl: address }, file));
    expect(message).toBe('calls.json phone.publicBaseUrl must be an https address');
    expect(message).not.toContain('Sekret-Haslo');
    expect(message).not.toContain('owner');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads a phone object written without incomingCall with the incoming calls off', () => {
    write({ provider: 'twilio', phone: { port: 8092, from: '+48600300400' } });
    expect(readPhoneConfig(file).incomingCall).toBe(false);
  });

  it('refuses incomingCall and missedCall both on, on read and on write, and leaves the file as it was', () => {
    write({ phone: { incomingCall: true, missedCall: true } });
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json phone\.incomingCall and phone\.missedCall cannot both be on$/);

    write({ phone: { incomingCall: true } });
    const before = readFileSync(file, 'utf8');
    expect(messageOf(() => writePhoneConfig({ missedCall: true }, file))).toBe(
      'calls.json phone.incomingCall and phone.missedCall cannot both be on',
    );
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('takes the session settings the phone object names, and fills in the one it lacks', () => {
    write({ phone: { session: { effort: 'high' } } });
    expect(readPhoneConfig(file).session).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('creates calls.json when it is absent, and removes a key the patch sets to undefined', () => {
    writePhoneConfig({ trunkId: 'TK1', port: 8093 }, file);
    expect(read()).toEqual({ phone: { trunkId: 'TK1', port: 8093 } });
    writePhoneConfig({ trunkId: undefined }, file);
    expect(readPhoneConfig(file).trunkId).toBeUndefined();
    expect(read()).toEqual({ phone: { port: 8093 } });
  });

  it('takes the owner number in the forms the voice process reads, and reads it back in E.164 form', () => {
    write({ phone: { ownerNumber: '+48 500-100-200' } });
    expect(readPhoneConfig(file).ownerNumber).toBe('+48500100200');
    write({ phone: { ownerNumber: '500100200' } });
    expect(readPhoneConfig(file).ownerNumber).toBe('+48500100200');
    write({ phone: { ownerNumber: '+1 (202) 555-0123' } });
    expect(readPhoneConfig(file).ownerNumber).toBe('+12025550123');
  });

  it('refuses an owner number that the voice process would refuse: a seven-digit one is refused on read and on write', () => {
    write({ phone: { ownerNumber: '+1234567' } });
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json phone\.ownerNumber must be an E\.164 number$/);

    write({ phone: { port: 8092 } });
    const before = readFileSync(file, 'utf8');
    const message = messageOf(() => writePhoneConfig({ ownerNumber: '+1234567' }, file));
    expect(message).toBe('calls.json phone.ownerNumber must be an E.164 number');
    expect(message).not.toContain('1234567');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('releases the lock it takes for a write, so the next command can take it', () => {
    writePhoneConfig({ port: 8093 }, file);
    expect(read()).toEqual({ phone: { port: 8093 } });
    expect(existsSync(lockPathFor(file))).toBe(false);
  });

  it('writes at once while this process already holds the lock, as setup does for its whole run', () => {
    const held = acquireFileLockSync(lockPathFor(file));
    if (held === null) throw new Error('the test could not take the lock');
    try {
      writePhoneConfig({ port: 8094, missedCall: true }, file);
    } finally {
      releaseFileLockSync(held);
    }
    expect(read()).toEqual({ phone: { port: 8094, missedCall: true } });
  });

  it('refuses while another live process holds the lock, and changes nothing', () => {
    write({ phone: { port: 8092 } });
    const before = readFileSync(file, 'utf8');
    const other: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      // The lock names another live pid, so it is not this process's lock and must not be taken over.
      writeFileSync(lockPathFor(file), JSON.stringify({ pid: other.pid, timestamp: Date.now() }));
      expect(messageOf(() => writePhoneConfig({ port: 8093 }, file))).toBe('calls.json is being written by another command.');
      expect(readFileSync(file, 'utf8')).toBe(before);
    } finally {
      other.kill('SIGKILL');
    }
  });

  it.skipIf(process.platform === 'win32')('writes through a symbolic link: the link stays, and its target gets the change', () => {
    const target = join(root, 'real-calls.json');
    writeFileSync(target, JSON.stringify({ provider: 'mock' }));
    symlinkSync(target, file);
    writePhoneConfig({ port: 8093 }, file);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ provider: 'mock', phone: { port: 8093 } });
  });
});

describe('phone paths', () => {
  let state: string;
  const saved = { OMC_HOME: process.env.OMC_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'omc-phone-paths-'));
    process.env.OMC_HOME = state;
    delete process.env.XDG_RUNTIME_DIR;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(state, { recursive: true, force: true });
  });

  it('keeps the phone state under the OMC state directory, with the files of the table', () => {
    const root = join(state, 'state', 'phone');
    expect(phonePaths()).toEqual({
      root,
      versionsDir: join(root, 'versions'),
      bridgeLauncher: join(root, 'bin', 'omc-phone-bridge'),
      sessionDir: join(root, 'session'),
      runtimeFile: join(root, 'runtime.json'),
      secretsFile: join(root, 'secrets.env'),
      turnsFile: join(root, 'calls', 'turns.jsonl'),
      runDir: join(root, 'run'),
      pidFile: join(root, 'run', 'voice.pid'),
      callLockFile: join(root, 'run', 'call.lock'),
      hourlyCountFile: join(root, 'run', 'hourly-calls.json'),
      bridgeDir: join(root, 'run', 'bridge'),
    });
  });

  it('gives a version directory only when a version is passed, and refuses a version that is not a plain name', () => {
    expect(phonePaths().versionDir).toBeUndefined();
    expect(phonePaths('5.31.1').versionDir).toBe(join(state, 'state', 'phone', 'versions', '5.31.1'));
    expect(() => phonePaths('../escape')).toThrow(RangeError);
  });

  it('keeps the bridge in run/bridge in every case: XDG_RUNTIME_DIR unset, absolute or relative', () => {
    const bridge = join(state, 'state', 'phone', 'run', 'bridge');
    expect(phonePaths().bridgeDir).toBe(bridge);
    process.env.XDG_RUNTIME_DIR = join(state, 'xdg');
    expect(phonePaths().bridgeDir).toBe(bridge);
    process.env.XDG_RUNTIME_DIR = 'relative/runtime';
    expect(phonePaths().bridgeDir).toBe(bridge);
  });
});
