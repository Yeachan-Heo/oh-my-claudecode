import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ImessageSource, type PhotonEvent, type PhotonSdk } from '../sources/imessage.js';
import { PhotonCloudError, SHARED_LINE_MESSAGE, dedicatedLines } from '../sources/imessage-cloud.js';
import { runImessageSetup } from '../sources/imessage-setup.js';
import type { ChatEvent } from '../types.js';

const T0 = Date.parse('2026-12-18T10:00:00Z');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'imessage-observer-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Chats = Record<string, { isGroup: boolean; displayName: string }>;

function received(chatGuid: string, guid: string, text: string, address = '+15551230001'): PhotonEvent {
  return {
    type: 'message.received',
    chatGuid,
    isFromMe: false,
    occurredAt: new Date(T0),
    actor: { address },
    message: { guid, content: { text } },
  };
}

// A live stream: it yields its events, then stays open until the client is closed, as a real subscription does.
function liveStream(items: PhotonEvent[], closed: Promise<void>): AsyncIterable<PhotonEvent> {
  return (async function* () {
    for (const item of items) yield item;
    await closed;
  })();
}

// A subscription that drops as soon as it is read.
function failingStream(): AsyncIterable<PhotonEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<PhotonEvent>> => {
        throw new Error('socket hang up');
      },
    }),
  };
}

function fakeSdk(events: PhotonEvent[], chats: Chats, failFirstSubscription = false): { sdk: PhotonSdk; subscriptions: () => number } {
  let subscriptions = 0;
  const sdk: PhotonSdk = {
    createGrpcClient() {
      let release: () => void = () => {};
      const closed = new Promise<void>(resolve => {
        release = resolve;
      });
      return {
        messages: {
          subscribeEvents() {
            subscriptions += 1;
            return failFirstSubscription && subscriptions === 1 ? failingStream() : liveStream(events, closed);
          },
        },
        chats: {
          async get(guid: string) {
            const chat = chats[guid]!;
            return { guid, displayName: chat.displayName, isGroup: chat.isGroup, participants: [] };
          },
        },
        async close() {
          release();
        },
      };
    },
  };
  return { sdk, subscriptions: () => subscriptions };
}

// Starts the source, waits until it has delivered `count` events (or a short while), then stops it.
async function collect(source: ImessageSource, count: number): Promise<ChatEvent[]> {
  const got: ChatEvent[] = [];
  const running = source.start(event => {
    got.push(event);
  });
  for (let i = 0; i < 200 && got.length < count; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 30));
  await source.stop();
  await running;
  return got;
}

const groups: Chats = {
  'iMessage;+;group-1': { isGroup: true, displayName: 'Weekend crew' },
  'iMessage;-;alex@example.com': { isGroup: false, displayName: '' },
};

describe('Photon source', () => {
  it('delivers the group messages and skips the one-to-one chat', async () => {
    const { sdk } = fakeSdk([
      received('iMessage;+;group-1', 'g1', 'Lunch on Saturday?'),
      received('iMessage;+;group-1', 'g2', 'Yes, 13:00'),
      received('iMessage;-;alex@example.com', 'd1', 'Private'),
    ], groups);
    const source = new ImessageSource({ sdk, lines: [{ address: 'line1.imsg.photon.codes:443', token: 'tok' }], includeDirect: false, log: () => {}, retryMs: 1 });
    const got = await collect(source, 2);
    expect(got.map(event => event.id)).toEqual(['g1', 'g2']);
    expect(got.every(event => event.direct === false && event.chatName === 'Weekend crew')).toBe(true);
  });

  it('names a one-to-one chat after its other party, so includeDirect keeps it', async () => {
    const { sdk } = fakeSdk([received('iMessage;-;alex@example.com', 'd1', 'Lunch?')], groups);
    const source = new ImessageSource({ sdk, lines: [{ address: 'line1.imsg.photon.codes:443', token: 'tok' }], includeDirect: true, log: () => {}, retryMs: 1 });
    const [got] = await collect(source, 1);
    expect(got!.chatName).toBe('Direct chat with Phone ending 0001');
  });

  it('delivers the one-to-one chat too with includeDirect', async () => {
    const { sdk } = fakeSdk([
      received('iMessage;+;group-1', 'g1', 'Lunch?'),
      received('iMessage;+;group-1', 'g2', 'Yes'),
      received('iMessage;-;alex@example.com', 'd1', 'Private'),
    ], groups);
    const source = new ImessageSource({ sdk, lines: [{ address: 'line1.imsg.photon.codes:443', token: 'tok' }], includeDirect: true, log: () => {}, retryMs: 1 });
    expect(await collect(source, 3)).toHaveLength(3);
  });

  it('maps edits, unsends and tapbacks onto the event kinds the window needs', async () => {
    const edited: PhotonEvent = { type: 'message.edited', chatGuid: 'iMessage;+;group-1', isFromMe: false, occurredAt: new Date(T0), messageGuid: 'g1', content: { text: 'Lunch at 13:00' } };
    const unsent: PhotonEvent = { type: 'message.unsent', chatGuid: 'iMessage;+;group-1', isFromMe: false, occurredAt: new Date(T0), messageGuid: 'g2' };
    const added: PhotonEvent = { type: 'message.reactionAdded', chatGuid: 'iMessage;+;group-1', isFromMe: false, occurredAt: new Date(T0), messageGuid: 'g1', reaction: { kind: 'love' }, actor: { address: '+15551230002' } };
    const removed: PhotonEvent = { type: 'message.reactionRemoved', chatGuid: 'iMessage;+;group-1', isFromMe: false, occurredAt: new Date(T0), messageGuid: 'g1', reaction: { kind: 'love' }, actor: { address: '+15551230002' } };
    const { sdk } = fakeSdk([edited, unsent, added, removed], groups);
    const source = new ImessageSource({ sdk, lines: [{ address: 'line1.imsg.photon.codes:443', token: 'tok' }], includeDirect: false, log: () => {}, retryMs: 1 });
    const got = await collect(source, 4);
    expect(got.map(event => [event.kind, event.targetId])).toEqual([
      ['edit', 'g1'],
      ['unsend', 'g2'],
      ['reaction', 'g1'],
      ['unreaction', 'g1'],
    ]);
    expect(got[0]!.text).toBe('Lunch at 13:00');
  });

  it('reconnects after a dropped stream and keeps delivering', async () => {
    const { sdk, subscriptions } = fakeSdk([received('iMessage;+;group-1', 'g1', 'Back again')], groups, true);
    const logs: string[] = [];
    const source = new ImessageSource({ sdk, lines: [{ address: 'line1.imsg.photon.codes:443', token: 'tok' }], includeDirect: false, log: message => logs.push(message), retryMs: 1 });
    const got = await collect(source, 1);
    expect(got.map(event => event.id)).toEqual(['g1']);
    expect(subscriptions()).toBe(2);
    expect(logs.some(message => message.includes('reconnecting'))).toBe(true);
  });
});

describe('Photon dedicated lines', () => {
  it('refuses a project whose line is shared, because a shared line cannot join group chats', async () => {
    const fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ succeed: true, data: { type: 'shared', token: 't', expiresIn: 3600 } }),
      text: async () => '',
    });
    await expect(dedicatedLines({ projectId: 'p', projectSecret: 's' }, { fetch })).rejects.toThrow(SHARED_LINE_MESSAGE);
  });

  it('returns each dedicated line with its address and a token', async () => {
    const fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ succeed: true, data: { type: 'dedicated', auth: { line1: 'tok-1' }, numbers: { line1: '+15551230000' }, expiresIn: 3600 } }),
      text: async () => '',
    });
    const [line] = await dedicatedLines({ projectId: 'p', projectSecret: 's' }, { fetch });
    expect(line!.address).toBe('line1.imsg.photon.codes:443');
    expect(line!.label).toBe('+15551230000');
    expect(await (line!.token as () => Promise<string>)()).toBe('tok-1');
  });

  it('refuses a rejected project pair as a fatal error', async () => {
    const fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
    const failure = await dedicatedLines({ projectId: 'p', projectSecret: 'wrong' }, { fetch }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PhotonCloudError);
    expect((failure as PhotonCloudError).fatal).toBe(true);
  });
});

describe('imessage setup', () => {
  const missingSdk = async (): Promise<PhotonSdk> => {
    throw new Error('not installed');
  };

  it('exits 1 and lists what is missing when neither the SDK nor the credentials are set', async () => {
    const configPath = join(dir, 'config.json');
    const errors: string[] = [];
    const result = await runImessageSetup({ env: {}, flags: {}, configPath, loadSdk: missingSdk, log: () => {}, error: message => errors.push(message) });
    expect(result.code).toBe(1);
    expect(result.missing).toHaveLength(2);
    expect(errors.join('\n')).toContain('PHOTON_IMESSAGE_TOKEN');
    expect(() => statSync(configPath)).toThrow();
  });

  it('saves the line address and token in a file only the owner can read', async () => {
    const configPath = join(dir, 'config.json');
    const { sdk } = fakeSdk([], groups);
    const result = await runImessageSetup({
      env: { PHOTON_IMESSAGE_ADDRESS: 'line1.imsg.photon.codes:443', PHOTON_IMESSAGE_TOKEN: 'tok-1' },
      flags: {},
      configPath,
      loadSdk: async () => sdk,
      log: () => {},
      error: () => {},
    });
    expect(result).toEqual({ code: 0, missing: [] });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ address: 'line1.imsg.photon.codes:443', token: 'tok-1' });
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it('keeps the saved setup when the project pair is refused', async () => {
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, '{"address":"old"}');
    const { sdk } = fakeSdk([], groups);
    const fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
    const result = await runImessageSetup({
      env: { PHOTON_PROJECT_SECRET: 'wrong' },
      flags: { projectId: 'p' },
      configPath,
      loadSdk: async () => sdk,
      fetch,
      log: () => {},
      error: () => {},
    });
    expect(result.code).toBe(1);
    expect(readFileSync(configPath, 'utf8')).toBe('{"address":"old"}');
  });
});
