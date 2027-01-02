import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPhoneConfig, writePhoneConfig } from '../config.js';
import {
  disableIncomingCall,
  enableIncomingCall,
  incomingCallDeps,
  incomingCallPending,
  incomingTwilio,
  sipAddressOf,
  type IncomingCallDeps,
  type IncomingLiveKit,
  type IncomingNumber,
  type IncomingTwilio,
} from '../incoming-call.js';
import { livekitDir } from '../livekit.js';
import { phonePaths } from '../paths.js';
import { writeRuntimeFile } from '../python-env.js';
import { writeSecrets } from '../secrets.js';

// Made-up numbers, ids and tokens only.
const ACCOUNT = 'AC00000000000000000000000000000001';
const TOKEN = 'twilio-test-token-0001';
const FROM = '+48600300400';
const OWNER = '+48500100200';
const PIN = '123456';
const NUMBER_SID = 'PN00000000000000000000000000000001';
const OTHER_NUMBER_SID = 'PN00000000000000000000000000000009';
const OMC_TRUNK = 'TK00000000000000000000000000000001';
const OLD_TRUNK = 'TK00000000000000000000000000000002';
const OTHER_TRUNK = 'TK00000000000000000000000000000003';
const LIVEKIT = 'wss://proj-test.livekit.cloud';
const LIVEKIT_SIP_URI = 'sip:vjnxecm0tjk.sip.livekit.cloud';
const SIP = `${LIVEKIT_SIP_URI};transport=tcp`;
const TRUNKS = 'https://trunking.twilio.com/v1/Trunks';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'OMC_PHONE_INCOMING_PIN'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-incoming-call-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_PHONE_INCOMING_PIN = PIN;
  // The default model is the agent, which takes no incoming call; the tests use a direct model.
  writePhoneConfig({
    accountId: ACCOUNT,
    from: FROM,
    ownerNumber: OWNER,
    language: 'pl-PL',
    livekitUrl: LIVEKIT,
    livekitSipUri: LIVEKIT_SIP_URI,
    model: 'openai',
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

/**
 * Twilio and LiveKit in memory. Each step is logged under its name. `fail(step)` makes the next call of that step throw before
 * it changes anything, so a failure can be placed at any step, and twice when the undo must fail as well.
 */
class World {
  log: string[] = [];
  onTrunk: string;
  appManaged = false;
  numberMissing = false;
  phoneTrunkMissing = false;
  trunks = new Set([OMC_TRUNK, OLD_TRUNK, OTHER_TRUNK]);
  routes = new Set<string>();
  rule = false;
  ensured: string[][] = [];
  private failures = new Map<string, number>();

  constructor(onTrunk = '') {
    this.onTrunk = onTrunk;
  }

  fail(name: string): this {
    this.failures.set(name, (this.failures.get(name) ?? 0) + 1);
    return this;
  }

  step(name: string): void {
    this.log.push(name);
    const left = this.failures.get(name) ?? 0;
    if (left > 0) {
      this.failures.set(name, left - 1);
      throw new Error(`${name} failed`);
    }
  }

  twilio(): IncomingTwilio {
    return {
      number: async (number): Promise<IncomingNumber | null> => {
        this.step('number');
        if (this.numberMissing || number !== FROM) return null;
        return { sid: NUMBER_SID, trunkSid: this.onTrunk, appManaged: this.appManaged };
      },
      trunk: async (): Promise<string | null> => {
        this.step('trunk');
        return this.phoneTrunkMissing ? null : OMC_TRUNK;
      },
      trunkExists: async (trunkSid): Promise<boolean> => {
        this.step('trunkExists');
        return this.trunks.has(trunkSid);
      },
      attach: async (trunkSid, numberSid): Promise<void> => {
        this.step('attach');
        expect(numberSid).toBe(NUMBER_SID);
        this.onTrunk = trunkSid;
      },
      detach: async (trunkSid, numberSid): Promise<void> => {
        this.step('detach');
        expect(numberSid).toBe(NUMBER_SID);
        if (this.onTrunk === trunkSid) this.onTrunk = '';
      },
      route: async (trunkSid, sipUrl): Promise<void> => {
        this.step('route');
        this.routes.add(`${trunkSid} ${sipUrl}`);
      },
      unroute: async (trunkSid): Promise<void> => {
        this.step('unroute');
        for (const route of [...this.routes]) if (route.startsWith(`${trunkSid} `)) this.routes.delete(route);
      },
    };
  }

  livekit(): IncomingLiveKit {
    return {
      ensure: async (owner, number): Promise<void> => {
        this.step('ensure');
        this.ensured.push([owner, number]);
        this.rule = true;
      },
      remove: async (): Promise<void> => {
        this.step('remove');
        this.rule = false;
      },
    };
  }

  deps(): IncomingCallDeps {
    return { twilio: this.twilio(), livekit: this.livekit() };
  }
}

const copyFile = (): string => join(phonePaths().runDir, 'incoming-call-number.json');

function writeCopy(value: unknown): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(copyFile(), JSON.stringify(value));
}

/** A unit that omc wrote, which makes the phone service count as installed. */
function writeServiceUnit(): void {
  const unit = join(root, '.config', 'systemd', 'user', 'omc-phone.service');
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, '# Installed by omc service\n');
}

describe('enableIncomingCall', () => {
  it('creates the rule, routes the number to the phone trunk, moves it, and only then writes the setting', async () => {
    const world = new World(OLD_TRUNK);

    expect(await enableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['number', 'trunk', 'ensure', 'route', 'detach', 'attach']);
    expect(world.ensured).toEqual([[OWNER, FROM]]);
    expect(world.rule).toBe(true);
    expect(world.onTrunk).toBe(OMC_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('routes to the SIP address of the project given in phone.livekitSipUri, not to a name made from the URL', async () => {
    const world = new World(OLD_TRUNK);

    await enableIncomingCall(world.deps());

    expect([...world.routes]).toEqual([`${OMC_TRUNK} ${SIP}`]);
    expect([...world.routes].join(' ')).not.toContain('proj-test.sip.livekit.cloud');
  });

  it('saves the trunk the number was on before it moved', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());

    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
  });

  it('saves an empty trunk when the number was on none', async () => {
    await enableIncomingCall(new World('').deps());

    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: '' });
  });

  it('refuses a second run while the incoming calls are on, and changes nothing', async () => {
    await enableIncomingCall(new World().deps());
    const again = new World(OMC_TRUNK);

    const result = await enableIncomingCall(again.deps());

    expect(result).toMatchObject({ ok: false, reason: 'already_on' });
    expect(again.log).toEqual([]);
  });

  it('refuses while the missed call is on, and changes nothing', async () => {
    writePhoneConfig({ missedCall: true });
    const world = new World();

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'missed_call' });
    expect(world.log).toEqual([]);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('refuses the agent model, and changes nothing', async () => {
    writePhoneConfig({ model: 'agent' });
    const world = new World();

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'agent_model' });
    expect(world.log).toEqual([]);
  });

  it('refuses a number that a Twilio application answers', async () => {
    const world = new World();
    world.appManaged = true;

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'app_managed' });
    expect(world.log).toEqual(['number']);
  });

  it('refuses a number the account does not have, before LiveKit is touched', async () => {
    writePhoneConfig({ from: '+48711111111' });
    const world = new World();

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'number' });
    expect(world.log).toEqual(['number']);
  });

  it('refuses a LiveKit address that is not LiveKit Cloud', async () => {
    writePhoneConfig({ livekitUrl: 'wss://sip.example.org' });
    const world = new World();

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'livekit_address' });
    expect(world.log).toEqual([]);
  });

  it('refuses a LiveKit Cloud project without phone.livekitSipUri, says where to get it, and changes nothing', async () => {
    writePhoneConfig({ livekitSipUri: undefined });
    const world = new World();

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'livekit_sip' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.hint).toContain('phone.livekitSipUri');
      expect(result.hint).toContain('Project settings');
      expect(result.hint).toContain('lk project list --json');
    }
    expect(world.log).toEqual([]);
  });

  it('refuses without the owner number, before anything changes', async () => {
    writePhoneConfig({ ownerNumber: undefined });
    const world = new World();

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'not_set' });
    expect(world.log).toEqual([]);
  });

  it('refuses without the PIN, before anything changes, and names the variable but no value', async () => {
    delete process.env.OMC_PHONE_INCOMING_PIN;
    const world = new World();

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'pin' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.hint).toContain('OMC_PHONE_INCOMING_PIN');
    expect(world.log).toEqual([]);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it.each(['12345', '1234567890123', '12345a', '123 456'])('refuses a PIN of the wrong form (%s), and never prints it', async (pin) => {
    process.env.OMC_PHONE_INCOMING_PIN = pin;
    const world = new World();

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'pin' });
    expect(JSON.stringify(result)).not.toContain(pin);
    expect(world.log).toEqual([]);
  });

  it.runIf(process.platform === 'linux')(
    'refuses with the phone service installed while the PIN is only in the environment, and names secrets.env but no value',
    async () => {
      writeServiceUnit();
      const world = new World();

      const result = await enableIncomingCall(world.deps());

      expect(result).toMatchObject({ ok: false, reason: 'pin' });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.hint).toContain('secrets.env');
        expect(result.hint).not.toContain(PIN);
      }
      expect(JSON.stringify(result)).not.toContain(PIN);
      expect(world.log).toEqual([]);
      expect(incomingCallPending()).toBe(false);
      expect(readPhoneConfig().incomingCall).toBe(false);
    },
  );

  it.runIf(process.platform === 'linux')('takes the PIN from secrets.env when the phone service is installed', async () => {
    writeServiceUnit();
    delete process.env.OMC_PHONE_INCOMING_PIN;
    writeSecrets({ OMC_PHONE_INCOMING_PIN: PIN });

    expect(await enableIncomingCall(new World(OLD_TRUNK).deps())).toEqual({ ok: true, hint: '' });
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('takes the PIN from secrets.env when the environment has none', async () => {
    delete process.env.OMC_PHONE_INCOMING_PIN;
    mkdirSync(dirname(phonePaths().secretsFile), { recursive: true, mode: 0o700 });
    writeFileSync(phonePaths().secretsFile, `OMC_PHONE_INCOMING_PIN=${PIN}\n`, { mode: 0o600 });

    expect(await enableIncomingCall(new World(OLD_TRUNK).deps())).toEqual({ ok: true, hint: '' });
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('undoes the steps when LiveKit refuses the rule, and keeps the number on its trunk', async () => {
    const world = new World(OLD_TRUNK).fail('ensure');

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'livekit' });
    expect(world.log).toEqual(['number', 'trunk', 'ensure', 'remove', 'number', 'trunk', 'trunkExists', 'unroute']);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(world.rule).toBe(false);
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
  });

  it('a LiveKit step that fails and cannot be undone drops the copy this run saved, and says the rule may remain', async () => {
    const world = new World(OLD_TRUNK).fail('ensure').fail('remove');

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'livekit' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.hint).toContain('omc-phone-incoming');
      expect(result.hint).toContain('omc phone incoming-call off');
    }
    expect(world.log).toEqual(['number', 'trunk', 'ensure', 'remove']);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
    expect(incomingCallPending()).toBe(false);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('a kept copy stays when the LiveKit step and its undo fail, since an earlier run may have moved the number', async () => {
    const first = new World(OLD_TRUNK).fail('attach').fail('remove');
    await enableIncomingCall(first.deps());

    const rerun = new World(OMC_TRUNK).fail('ensure').fail('remove');

    expect(await enableIncomingCall(rerun.deps())).toMatchObject({ ok: false, reason: 'restore' });
    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
  });

  it('undoes a failed attach: the rule goes, the number goes back to its trunk, and the copy goes', async () => {
    const world = new World(OLD_TRUNK).fail('attach');

    const result = await enableIncomingCall(world.deps());

    expect(result).toMatchObject({ ok: false, reason: 'twilio' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.hint).toContain('The steps already done were undone');
    expect(world.log).toEqual([
      'number',
      'trunk',
      'ensure',
      'route',
      'detach',
      'attach',
      'remove',
      'number',
      'trunk',
      'trunkExists',
      'attach',
      'unroute',
    ]);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(world.rule).toBe(false);
    expect(world.routes.size).toBe(0);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('when the undo fails too, keeps the copy, and off finishes the job', async () => {
    const failing = new World(OLD_TRUNK).fail('attach').fail('remove');

    const result = await enableIncomingCall(failing.deps());

    expect(result).toMatchObject({ ok: false, reason: 'restore' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.hint).toContain('omc phone incoming-call off');
    expect(failing.onTrunk).toBe('');
    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
    expect(readPhoneConfig().incomingCall).toBe(false);

    const off = new World('');
    off.rule = true;
    expect(await disableIncomingCall(off.deps())).toEqual({ ok: true, hint: '' });
    expect(off.log).toEqual(['remove', 'number', 'trunk', 'trunkExists', 'attach', 'unroute']);
    expect(off.onTrunk).toBe(OLD_TRUNK);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
  });

  it('keeps the copy of a rerun: a run that stopped after the copy saves no trunk of its own', async () => {
    const first = new World(OLD_TRUNK).fail('attach').fail('remove');
    await enableIncomingCall(first.deps());

    const rerun = new World(OMC_TRUNK);
    expect(await enableIncomingCall(rerun.deps())).toEqual({ ok: true, hint: '' });

    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
    expect(rerun.onTrunk).toBe(OMC_TRUNK);
  });

  it('a copy of another number is replaced, not used', async () => {
    writeCopy({ sid: OTHER_NUMBER_SID, trunkSid: OTHER_TRUNK });

    expect(await enableIncomingCall(new World(OLD_TRUNK).deps())).toEqual({ ok: true, hint: '' });

    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
  });

  it('refuses an unreadable saved copy before anything changes', async () => {
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyFile(), '{"sid": 5}');
    const world = new World(OLD_TRUNK);

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'twilio' });
    expect(world.log).toEqual(['number', 'trunk']);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });
});

describe('disableIncomingCall', () => {
  it('removes the rule first, then puts the number back on its old trunk, and clears the setting', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const world = new World(OMC_TRUNK);
    world.rule = true;
    world.routes.add(`${OMC_TRUNK} ${SIP}`);

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'trunkExists', 'detach', 'attach', 'unroute']);
    expect(world.rule).toBe(false);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(world.routes.size).toBe(0);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('takes the number off the phone trunk when it was on none', async () => {
    await enableIncomingCall(new World('').deps());
    const world = new World(OMC_TRUNK);

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.onTrunk).toBe('');
  });

  it('leaves a number on another trunk alone when no copy was saved', async () => {
    const world = new World(OTHER_TRUNK);

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'unroute']);
    expect(world.onTrunk).toBe(OTHER_TRUNK);
  });

  it('keeps the setting and the copy when the restore fails, and the next run finishes it', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const failing = new World(OMC_TRUNK).fail('attach');

    expect(await disableIncomingCall(failing.deps())).toMatchObject({ ok: false, reason: 'restore' });
    expect(readPhoneConfig().incomingCall).toBe(true);
    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });

    const rerun = new World('');
    expect(await disableIncomingCall(rerun.deps())).toEqual({ ok: true, hint: '' });
    expect(rerun.onTrunk).toBe(OLD_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('keeps the setting on when LiveKit refuses the removal, and changes no number', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const world = new World(OMC_TRUNK).fail('remove');

    expect(await disableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'livekit' });
    expect(world.log).toEqual(['remove']);
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('refuses an unreadable saved copy before the rule is removed', async () => {
    writePhoneConfig({ incomingCall: true });
    writeCopy({ sid: 5 });
    const world = new World(OMC_TRUNK);
    world.rule = true;

    expect(await disableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'restore' });
    expect(world.log).toEqual([]);
    expect(world.rule).toBe(true);
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('does not block on a saved trunk that is gone from Twilio: the number stays off it and the hint says so', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const world = new World(OMC_TRUNK);
    world.rule = true;
    world.trunks.delete(OLD_TRUNK);

    const result = await disableIncomingCall(world.deps());

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.hint).toContain('no longer in Twilio');
    expect(world.log).toEqual(['remove', 'number', 'trunk', 'trunkExists', 'detach', 'unroute']);
    expect(world.onTrunk).toBe('');
    expect(world.routes.size).toBe(0);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('does not block on a number that has left the account', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const world = new World(OMC_TRUNK);
    world.rule = true;
    world.numberMissing = true;

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'unroute']);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('does not block on a phone trunk that has left the account: the number still goes back to its saved trunk', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    const world = new World('');
    world.rule = true;
    world.phoneTrunkMissing = true;

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'trunkExists', 'attach']);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('applies the copy only to the number it was saved for', async () => {
    await enableIncomingCall(new World(OLD_TRUNK).deps());
    writeCopy({ sid: OTHER_NUMBER_SID, trunkSid: OLD_TRUNK });
    const world = new World(OMC_TRUNK);
    world.rule = true;

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'detach', 'unroute']);
    expect(world.onTrunk).toBe('');
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
  });
});

describe('sipAddressOf', () => {
  it('maps the project SIP address in phone.livekitSipUri to its origination address over TCP', () => {
    expect(sipAddressOf(LIVEKIT, LIVEKIT_SIP_URI)).toBe(SIP);
  });

  it('does not derive the address from the LiveKit URL', () => {
    expect(sipAddressOf('wss://vjnxecm0tjk.livekit.cloud', LIVEKIT_SIP_URI)).toBe(SIP);
    expect(sipAddressOf(LIVEKIT, LIVEKIT_SIP_URI)).not.toContain('proj-test');
  });

  it('is null without a SIP address', () => {
    expect(sipAddressOf(LIVEKIT, '')).toBeNull();
  });

  it.each(['wss://sip.example.org', 'wss://.livekit.cloud', 'not an address', ''])('is null for %s', (url) => {
    expect(sipAddressOf(url, LIVEKIT_SIP_URI)).toBeNull();
  });
});

describe('phone.livekitSipUri', () => {
  it('is stored with the sip: prefix, with or without it in calls.json', () => {
    writePhoneConfig({ livekitSipUri: 'VJNXECM0TJK.sip.livekit.cloud' });

    expect(readPhoneConfig().livekitSipUri).toBe('sip:vjnxecm0tjk.sip.livekit.cloud');
  });

  it.each(['sip:example.org', 'https://vjnxecm0tjk.sip.livekit.cloud', 'vjnxecm0tjk.sip.livekit.cloud.example.org'])(
    'refuses %s, which is not the SIP address of a LiveKit project',
    (value) => {
      expect(() => writePhoneConfig({ livekitSipUri: value })).toThrow(/SIP address of the LiveKit project/);
    },
  );
});

/** A fake fetch that logs each call and answers from the handler. */
function fakeFetch(handler: (url: string, method: string) => { status?: number; body?: unknown }) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body instanceof URLSearchParams ? init.body.toString() : '';
    calls.push({ url, method, body });
    const reply = handler(url, method);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe('incomingTwilio', () => {
  it('reads the number with its trunk and its application, and names no token', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({
      body: { incoming_phone_numbers: [{ sid: NUMBER_SID, trunk_sid: OLD_TRUNK, voice_application_sid: null }] },
    }));

    const number = await incomingTwilio(ACCOUNT, TOKEN, fetchFn).number(FROM);

    expect(number).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK, appManaged: false });
    expect(calls[0].url).toContain(`PhoneNumber=${encodeURIComponent(FROM)}`);
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
  });

  it('reports a number the account does not have as null', async () => {
    const { fetchFn } = fakeFetch(() => ({ body: { incoming_phone_numbers: [] } }));

    expect(await incomingTwilio(ACCOUNT, TOKEN, fetchFn).number(FROM)).toBeNull();
  });

  it('reads the trunks over every page and takes the phone trunk by its name', async () => {
    const { fetchFn } = fakeFetch((url) =>
      url.includes('Page=1')
        ? { body: { trunks: [{ sid: OMC_TRUNK, friendly_name: 'omc-phone' }], meta: { next_page_url: null } } }
        : {
            body: {
              trunks: [{ sid: OTHER_TRUNK, friendly_name: 'omc-phone-other' }],
              meta: { next_page_url: `${TRUNKS}?Page=1` },
            },
          },
    );

    expect(await incomingTwilio(ACCOUNT, TOKEN, fetchFn).trunk()).toBe(OMC_TRUNK);
  });

  it('reports a missing phone trunk as null', async () => {
    const { fetchFn } = fakeFetch(() => ({ body: { trunks: [], meta: { next_page_url: null } } }));

    expect(await incomingTwilio(ACCOUNT, TOKEN, fetchFn).trunk()).toBeNull();
  });

  it('refuses a page link that leaves Twilio, before sending the token to it', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({
      body: { trunks: [], meta: { next_page_url: 'https://example.com/v1/Trunks' } },
    }));

    await expect(incomingTwilio(ACCOUNT, TOKEN, fetchFn).trunk()).rejects.toThrow(/outside Twilio/);
    expect(calls).toHaveLength(1);
  });

  it('tells a trunk that is gone (404) from a failed request', async () => {
    const gone = fakeFetch(() => ({ status: 404, body: {} }));
    const present = fakeFetch(() => ({ body: { sid: OLD_TRUNK } }));
    const broken = fakeFetch(() => ({ status: 500, body: {} }));

    expect(await incomingTwilio(ACCOUNT, TOKEN, gone.fetchFn).trunkExists(OLD_TRUNK)).toBe(false);
    expect(await incomingTwilio(ACCOUNT, TOKEN, present.fetchFn).trunkExists(OLD_TRUNK)).toBe(true);
    await expect(incomingTwilio(ACCOUNT, TOKEN, broken.fetchFn).trunkExists(OLD_TRUNK)).rejects.toThrow('HTTP 500');
  });

  it('adds the origination URL when it is missing', async () => {
    const { fetchFn, calls } = fakeFetch((_url, method) =>
      method === 'GET' ? { body: { origination_urls: [{ sid: 'OU1', sip_url: 'sip:other.example.org' }] } } : { status: 201, body: {} },
    );

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).route(OMC_TRUNK, SIP);

    const post = calls.find((call) => call.method === 'POST');
    expect(post?.url).toBe(`${TRUNKS}/${OMC_TRUNK}/OriginationUrls`);
    expect(new URLSearchParams(post?.body).get('SipUrl')).toBe(SIP);
  });

  it('replaces the origination URL this module added for another address, and keeps a user URL', async () => {
    const { fetchFn, calls } = fakeFetch((_url, method) =>
      method === 'GET'
        ? {
            body: {
              origination_urls: [
                { sid: 'OU1', sip_url: 'sip:old.sip.livekit.cloud;transport=tcp', friendly_name: 'omc-phone-incoming' },
                { sid: 'OU2', sip_url: 'sip:user.example.org', friendly_name: 'user' },
              ],
            },
          }
        : { status: 201, body: {} },
    );

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).route(OMC_TRUNK, SIP);

    const deletes = calls.filter((call) => call.method === 'DELETE');
    expect(deletes.map((call) => call.url)).toEqual([`${TRUNKS}/${OMC_TRUNK}/OriginationUrls/OU1`]);
    expect(calls.some((call) => call.method === 'POST' && new URLSearchParams(call.body).get('SipUrl') === SIP)).toBe(true);
  });

  it('adds nothing when the origination URL is already there', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ body: { origination_urls: [{ sid: 'OU1', sip_url: SIP }] } }));

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).route(OMC_TRUNK, SIP);

    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('removes only the origination URLs this module added, whatever address they name', async () => {
    const { fetchFn, calls } = fakeFetch((_url, method) =>
      method === 'GET'
        ? {
            body: {
              origination_urls: [
                { sid: 'OU1', sip_url: SIP, friendly_name: 'omc-phone-incoming' },
                { sid: 'OU2', sip_url: 'sip:old.sip.livekit.cloud;transport=tcp', friendly_name: 'omc-phone-incoming' },
                { sid: 'OU3', sip_url: SIP, friendly_name: 'user' },
              ],
            },
          }
        : { status: 204 },
    );

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).unroute(OMC_TRUNK);

    const deletes = calls.filter((call) => call.method === 'DELETE');
    expect(deletes.map((call) => call.url)).toEqual([
      `${TRUNKS}/${OMC_TRUNK}/OriginationUrls/OU1`,
      `${TRUNKS}/${OMC_TRUNK}/OriginationUrls/OU2`,
    ]);
  });

  it('attaches and detaches the number through the trunk phone number paths', async () => {
    const { fetchFn, calls } = fakeFetch((_url, method) => (method === 'DELETE' ? { status: 204 } : { body: {} }));
    const twilio = incomingTwilio(ACCOUNT, TOKEN, fetchFn);

    await twilio.attach(OMC_TRUNK, NUMBER_SID);
    await twilio.detach(OMC_TRUNK, NUMBER_SID);

    expect(calls[0].url).toBe(`${TRUNKS}/${OMC_TRUNK}/PhoneNumbers`);
    expect(new URLSearchParams(calls[0].body).get('PhoneNumberSid')).toBe(NUMBER_SID);
    expect(calls[1].url).toBe(`${TRUNKS}/${OMC_TRUNK}/PhoneNumbers/${NUMBER_SID}`);
    expect(calls[1].method).toBe('DELETE');
  });

  it('names the status of a refused request and not the token', async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 403, body: { message: TOKEN } }));

    const failure = await incomingTwilio(ACCOUNT, TOKEN, fetchFn).attach(OMC_TRUNK, NUMBER_SID).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('twilio request failed with HTTP 403');
  });
});

describe('incomingCallDeps LiveKit step', () => {
  /** A stand-in for the venv Python: it writes the LiveKit pair of its environment to a file and exits 0. */
  function pairRecorder(): { python: string; pair: () => string } {
    const out = join(root, 'livekit-pair.txt');
    const python = join(root, 'fake-python');
    writeFileSync(python, `#!/bin/sh\nprintf '%s %s\\n' "$LIVEKIT_API_KEY" "$LIVEKIT_API_SECRET" > '${out}'\n`, { mode: 0o700 });
    return { python, pair: () => readFileSync(out, 'utf8') };
  }

  it.skipIf(process.platform === 'win32')('gives the own server its own pair, never the Cloud pair', async () => {
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    const { python, pair } = pairRecorder();

    await incomingCallDeps(ACCOUNT, TOKEN, python, root).livekit.ensure(OWNER, FROM);

    expect(pair()).toBe('own-api-key-0001 own-api-secret-0001\n');
  });

  it.skipIf(process.platform === 'win32')('gives LiveKit Cloud the Cloud pair', async () => {
    writeSecrets({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' });
    const { python, pair } = pairRecorder();

    await incomingCallDeps(ACCOUNT, TOKEN, python, root).livekit.ensure(OWNER, FROM);

    expect(pair()).toBe('CloudKey0001 CloudSecret0001\n');
  });

  it.skipIf(process.platform === 'win32')('takes the pair for the address of runtime.json, not the one of calls.json', async () => {
    // calls.json names the own server, runtime.json names LiveKit Cloud: the Python step connects to Cloud, so Cloud's pair goes.
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writeSecrets({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' });
    writeRuntimeFile({ ...readPhoneConfig(), livekitUrl: LIVEKIT });
    const { python, pair } = pairRecorder();

    await incomingCallDeps(ACCOUNT, TOKEN, python, root).livekit.ensure(OWNER, FROM);

    expect(pair()).toBe('CloudKey0001 CloudSecret0001\n');
  });
});
