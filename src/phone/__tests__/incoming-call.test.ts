import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPhoneConfig, writePhoneConfig } from '../config.js';
import {
  disableIncomingCall,
  enableIncomingCall,
  incomingTwilio,
  sipAddressOf,
  type IncomingCallDeps,
  type IncomingLiveKit,
  type IncomingNumber,
  type IncomingTwilio,
} from '../incoming-call.js';
import { phonePaths } from '../paths.js';

// Made-up numbers, ids and tokens only.
const ACCOUNT = 'AC00000000000000000000000000000001';
const TOKEN = 'twilio-test-token-0001';
const FROM = '+48600300400';
const OWNER = '+48500100200';
const NUMBER_SID = 'PN00000000000000000000000000000001';
const OMC_TRUNK = 'TK00000000000000000000000000000001';
const OLD_TRUNK = 'TK00000000000000000000000000000002';
const OTHER_TRUNK = 'TK00000000000000000000000000000003';
const LIVEKIT = 'wss://proj-test.livekit.cloud';
const SIP = 'sip:proj-test.sip.livekit.cloud;transport=tcp';
const TRUNKS = 'https://trunking.twilio.com/v1/Trunks';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR'] as const;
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
  // The default model is the agent, which takes no incoming call; the tests use a direct model.
  writePhoneConfig({
    accountId: ACCOUNT,
    from: FROM,
    ownerNumber: OWNER,
    language: 'pl-PL',
    livekitUrl: LIVEKIT,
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
 * Twilio and LiveKit in memory. Each step is logged under its name, and a step named in failOn throws before it changes
 * anything, so an interruption can be placed at any step.
 */
class World {
  log: string[] = [];
  onTrunk: string;
  appManaged = false;
  routes = new Set<string>();
  rule = false;
  ensured: string[][] = [];
  failOn = '';

  constructor(onTrunk = '') {
    this.onTrunk = onTrunk;
  }

  step(name: string): void {
    this.log.push(name);
    if (this.failOn === name) throw new Error(`${name} failed`);
  }

  twilio(): IncomingTwilio {
    return {
      number: async (number): Promise<IncomingNumber> => {
        this.step('number');
        if (number !== FROM) throw new Error('the number is not in this Twilio account');
        return { sid: NUMBER_SID, trunkSid: this.onTrunk, appManaged: this.appManaged };
      },
      trunk: async (): Promise<string> => {
        this.step('trunk');
        return OMC_TRUNK;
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
      unroute: async (trunkSid, sipUrl): Promise<void> => {
        this.step('unroute');
        this.routes.delete(`${trunkSid} ${sipUrl}`);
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

describe('enableIncomingCall', () => {
  it('creates the rule, routes the number to the phone trunk, moves it, and only then writes the setting', async () => {
    const world = new World(OLD_TRUNK);

    expect(await enableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['number', 'trunk', 'ensure', 'route', 'detach', 'attach']);
    expect(world.ensured).toEqual([[OWNER, FROM]]);
    expect(world.rule).toBe(true);
    expect(world.routes.has(`${OMC_TRUNK} ${SIP}`)).toBe(true);
    expect(world.onTrunk).toBe(OMC_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(true);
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

  it('refuses without the owner number, before anything changes', async () => {
    writePhoneConfig({ ownerNumber: '' });
    const world = new World();

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'not_set' });
    expect(world.log).toEqual([]);
  });

  it('keeps the number and the setting as they were when LiveKit refuses', async () => {
    const world = new World(OLD_TRUNK);
    world.failOn = 'ensure';

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'livekit' });
    expect(world.log).toEqual(['number', 'trunk', 'ensure']);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(() => readFileSync(copyFile(), 'utf8')).toThrow();
  });

  it('a run stopped in the middle is finished by the next run, and the trunk saved first is kept', async () => {
    const world = new World(OLD_TRUNK);
    world.failOn = 'attach';

    expect(await enableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'twilio' });
    expect(world.onTrunk).toBe('');
    expect(readPhoneConfig().incomingCall).toBe(false);

    const rerun = new World('');
    expect(await enableIncomingCall(rerun.deps())).toEqual({ ok: true, hint: '' });

    expect(rerun.log).toEqual(['number', 'trunk', 'ensure', 'route', 'attach']);
    expect(rerun.onTrunk).toBe(OMC_TRUNK);
    expect(JSON.parse(readFileSync(copyFile(), 'utf8'))).toEqual({ sid: NUMBER_SID, trunkSid: OLD_TRUNK });
    expect(readPhoneConfig().incomingCall).toBe(true);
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

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.log).toEqual(['remove', 'number', 'trunk', 'detach', 'attach', 'unroute']);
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
    const failing = new World(OMC_TRUNK);
    failing.failOn = 'attach';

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
    const world = new World(OMC_TRUNK);
    world.failOn = 'remove';

    expect(await disableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'livekit' });
    expect(world.log).toEqual(['remove']);
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('refuses an unreadable saved copy before the rule is removed', async () => {
    writePhoneConfig({ incomingCall: true });
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyFile(), '{"sid": 5}');
    const world = new World(OMC_TRUNK);
    world.rule = true;

    expect(await disableIncomingCall(world.deps())).toMatchObject({ ok: false, reason: 'restore' });
    expect(world.log).toEqual([]);
    expect(world.rule).toBe(true);
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('finishes an interrupted enable: the rule goes, the number goes back to the trunk it had', async () => {
    const interrupted = new World(OLD_TRUNK);
    interrupted.failOn = 'attach';
    await enableIncomingCall(interrupted.deps());
    const world = new World('');
    world.rule = true;

    expect(await disableIncomingCall(world.deps())).toEqual({ ok: true, hint: '' });

    expect(world.rule).toBe(false);
    expect(world.onTrunk).toBe(OLD_TRUNK);
    expect(readPhoneConfig().incomingCall).toBe(false);
  });
});

describe('sipAddressOf', () => {
  it('maps a LiveKit Cloud address to its SIP address over TCP', () => {
    expect(sipAddressOf(LIVEKIT)).toBe(SIP);
  });

  it.each(['wss://sip.example.org', 'wss://.livekit.cloud', 'not an address', ''])('refuses %s', (url) => {
    expect(sipAddressOf(url)).toBeNull();
  });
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

  it('refuses a page link that leaves Twilio, before sending the token to it', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({
      body: { trunks: [], meta: { next_page_url: 'https://example.com/v1/Trunks' } },
    }));

    await expect(incomingTwilio(ACCOUNT, TOKEN, fetchFn).trunk()).rejects.toThrow(/outside Twilio/);
    expect(calls).toHaveLength(1);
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

  it('adds nothing when the origination URL is already there', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ body: { origination_urls: [{ sid: 'OU1', sip_url: SIP }] } }));

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).route(OMC_TRUNK, SIP);

    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('removes only the origination URL that names the phone address', async () => {
    const { fetchFn, calls } = fakeFetch((_url, method) =>
      method === 'GET'
        ? { body: { origination_urls: [{ sid: 'OU1', sip_url: SIP }, { sid: 'OU2', sip_url: 'sip:other.example.org' }] } }
        : { status: 204 },
    );

    await incomingTwilio(ACCOUNT, TOKEN, fetchFn).unroute(OMC_TRUNK, SIP);

    const deletes = calls.filter((call) => call.method === 'DELETE');
    expect(deletes.map((call) => call.url)).toEqual([`${TRUNKS}/${OMC_TRUNK}/OriginationUrls/OU1`]);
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
