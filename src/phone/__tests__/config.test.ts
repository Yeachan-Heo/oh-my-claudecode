import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { readCallsConfig } from '../../voice/calls/config.js';
import { phoneEnabled, readPhoneConfig, writePhoneConfig } from '../config.js';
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
      port: 8092,
      model: 'agent',
      session: { model: 'sonnet', effort: 'medium' },
      directories: [],
      keywords: [],
      pronunciation: {},
      storeText: false,
      missedCall: false,
    });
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
    writePhoneConfig({ port: 8093, missedCall: true }, file);
    const { phone: before, ...rest } = original;
    const { phone: now, ...restAfter } = read();
    expect(restAfter).toEqual(rest);
    expect(now).toEqual({ ...before, port: 8093, missedCall: true });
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
        { from: '+48600300400', ownerNumber: '+48500100200', port: 8093, missedCall: true, storeText: false, session: { model: 'opus', effort: 'high' } },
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
      [{ model: 'openai' }, /^calls\.json phone\.model must be one of agent$/],
      [{ port: 70000 }, /^calls\.json phone\.port must be a port number$/],
      [{ directories: ['relative/dir'] }, /^calls\.json phone\.directories must be a list of absolute paths$/],
      [{ session: { effort: '' } }, /^calls\.json phone\.session\.effort must be a non-empty string$/],
      [{ session: 'medium' }, /^calls\.json phone\.session must be an object$/],
      [{ livekitUrl: 'https://example.com' }, /^calls\.json phone\.livekitUrl must be a ws:\/\/ or wss:\/\/ address$/],
      [{ language: 'polski' }, /^calls\.json phone\.language must be a language tag such as pl-PL$/],
      [{ destinationCountry: 'Poland' }, /^calls\.json phone\.destinationCountry must be a two-letter ISO country code$/],
      [{ storeText: 'yes' }, /^calls\.json phone\.storeText must be true or false$/],
      [{ keywords: [''] }, /^calls\.json phone\.keywords must be a list of non-empty strings$/],
      [{ pronunciation: { OMC: '' } }, /^calls\.json phone\.pronunciation must be an object of non-empty strings$/],
      [{ journal: 'dziennik.txt' }, /^calls\.json phone\.journal must be an absolute path$/],
    ];
    for (const [phone, expected] of cases) {
      write({ phone });
      expect(() => readPhoneConfig(file)).toThrow(expected);
    }
  });

  it('refuses a calls.json that is not valid JSON, quoting none of it, and does not overwrite it', () => {
    // Made-up marker: the parser would quote the text next to the bad token.
    writeFileSync(file, '{"phone":Sekret-Zdanie}');
    expect(() => readPhoneConfig(file)).toThrow(/^calls\.json is not valid JSON$/);
    expect(() => writePhoneConfig({ port: 8093 }, file)).toThrow(/^calls\.json is not valid JSON$/);
    expect(readFileSync(file, 'utf8')).toBe('{"phone":Sekret-Zdanie}');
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
      writePhoneConfig({ port: 8093, missedCall: true }, file);
    } finally {
      releaseFileLockSync(held);
    }
    expect(read()).toEqual({ phone: { port: 8093, missedCall: true } });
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
