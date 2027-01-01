import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DiscordGatewayAdapterLibraryMethods } from '@discordjs/voice';
import type { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discordVoiceConfigFromEnv,
  loadDiscordLibs,
  productionDeps,
  startDiscordVoice,
  type DiscordLibs,
  type DiscordRest,
  type DiscordVoiceConfig,
  type DiscordVoiceSession,
  type GatewayEvent,
  type GatewayShard,
  type JoinOptions,
  type OpusDecoder,
  type RestTransport,
  type VoiceConn,
  type VoiceLib,
} from '../discord-voice.js';
import { isEnded, readUtterances } from '../transcript.js';

/** Receive streams made by the mocked voice library below, so a test can emit on them. */
const receiveStreams = vi.hoisted(() => [] as EventEmitter[]);
/** Speaking emitters of the mocked connections, one per joinVoiceChannel call. */
const speakingEmitters = vi.hoisted(() => [] as EventEmitter[]);

// Only productionDeps() reaches the real voice library; its receive stream is a bare EventEmitter.
const voiceLib = vi.hoisted(() => async () => {
  const { EventEmitter: Emitter } = await import('events');
  return {
    VoiceConnectionStatus: { Ready: 'ready' },
    EndBehaviorType: { AfterSilence: 1 },
    joinVoiceChannel: () => {
      const speaking = new Emitter();
      speakingEmitters.push(speaking);
      return {
        receiver: {
          speaking,
          subscribe: () => {
            const stream = new Emitter();
            receiveStreams.push(stream);
            return stream;
          },
        },
        destroy: () => undefined,
      };
    },
    entersState: async () => undefined,
  };
});
vi.mock('@discordjs/voice', async () => voiceLib());

/** The production @discordjs/ws manager: records its options and lets a test emit its events. */
const wsManager = vi.hoisted(() => ({
  options: undefined as undefined | Record<string, unknown>,
  listeners: new Map<string, Array<(...args: unknown[]) => void>>(),
  reset(): void {
    this.options = undefined;
    this.listeners.clear();
  },
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  },
}));
vi.mock('@discordjs/ws', () => ({
  WebSocketShardEvents: { Dispatch: 'dispatch', Error: 'error', SocketError: 'socketError' },
  WebSocketManager: class {
    constructor(options: Record<string, unknown>) {
      wsManager.options = options;
    }
    on(event: string, listener: (...args: unknown[]) => void): this {
      const listeners = wsManager.listeners.get(event) ?? [];
      listeners.push(listener);
      wsManager.listeners.set(event, listeners);
      return this;
    }
    connect(): Promise<void> {
      return Promise.resolve();
    }
    send(): Promise<void> {
      return Promise.resolve();
    }
    destroy(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

/** Opus decoders the production adapter has freed. */
const opusFreed = vi.hoisted(() => ({ count: 0 }));
vi.mock('opusscript', () => {
  class FakeOpus {
    static Application = { AUDIO: 2 };
    decode(): Buffer {
      return Buffer.alloc(0);
    }
    delete(): void {
      opusFreed.count += 1;
    }
  }
  return { default: FakeOpus };
});
const transcribeWav = vi.hoisted(() => vi.fn(async (_path: string, _options: { lang: string }) => ({ text: 'hola' })));
vi.mock('../../voice/stt.js', () => ({ transcribe: transcribeWav }));

/** The disableExternalLLM flag the production speech path reads; the rest of the security config is the real one. */
const security = vi.hoisted(() => ({ disableExternalLLM: false }));
vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, getSecurityConfig: () => ({ ...actual.getSecurityConfig(), disableExternalLLM: security.disableExternalLLM }) };
});

const BOT = 'bot-1';
const APP = 'app-1';
const GUILD = 'g1';
const CHANNEL = 'c1';
const ALICE = 'u-alice';
const BOB = 'u-bob';
const CAROL = 'u-carol';

const CONFIG: DiscordVoiceConfig = {
  token: 'test-token',
  autoJoin: false,
  followUsers: [ALICE],
  allowedChannels: [CHANNEL],
  authorizedUserIds: [ALICE],
};

class FakeShard implements GatewayShard {
  sent: Array<{ shardId: number; payload: { op: number; d: unknown } }> = [];
  destroyed = false;
  connectError: Error | null = null;
  destroyError: Error | null = null;
  private listeners: Array<(event: GatewayEvent) => void> = [];
  private errorListeners: Array<(message: string) => void> = [];

  connect(): Promise<void> {
    return this.connectError ? Promise.reject(this.connectError) : Promise.resolve();
  }

  /** Set to make every send reject, as the gateway does while it reconnects. */
  sendError: Error | null = null;

  send(shardId: number, payload: { op: number; d: unknown }): Promise<void> {
    this.sent.push({ shardId, payload });
    return this.sendError ? Promise.reject(this.sendError) : Promise.resolve();
  }

  onDispatch(listener: (event: GatewayEvent) => void): void {
    this.listeners.push(listener);
  }

  onError(listener: (message: string) => void): void {
    this.errorListeners.push(listener);
  }

  destroy(): unknown {
    this.destroyed = true;
    return this.destroyError ? Promise.reject(this.destroyError) : undefined;
  }

  emit(t: string, d: unknown): void {
    for (const listener of this.listeners) listener({ t, d });
  }

  emitError(message: string): void {
    for (const listener of this.errorListeners) listener(message);
  }
}

class FakeConn implements VoiceConn {
  speakingStart: ((userId: string) => void) | null = null;
  listeners = new Map<string, { onPacket: (packet: Buffer) => void; onEnd: () => void }>();
  listened: string[] = [];
  destroyed = false;
  onSpeakingStart(listener: (userId: string) => void): void {
    this.speakingStart = listener;
  }

  listen(userId: string, onPacket: (packet: Buffer) => void, onEnd: () => void): void {
    this.listened.push(userId);
    this.listeners.set(userId, { onPacket, onEnd });
  }

  destroy(): void {
    this.destroyed = true;
  }
}

// Stands in for @discordjs/voice: it calls the adapter creator the way the library does, then sends the op 4 join.
class FakeVoice implements VoiceLib {
  joins: Array<{ guildId: string; channelId: string }> = [];
  conns: FakeConn[] = [];
  serverUpdates: unknown[] = [];
  stateUpdates: unknown[] = [];
  /** Set to hold every join until the test releases it, as the library does until the connection is ready. */
  gate: Promise<void> | null = null;
  private readonly methods: DiscordGatewayAdapterLibraryMethods = {
    destroy: () => undefined,
    onVoiceServerUpdate: (data) => {
      this.serverUpdates.push(data);
    },
    onVoiceStateUpdate: (data) => {
      this.stateUpdates.push(data);
    },
  };

  async join(options: JoinOptions): Promise<VoiceConn> {
    this.joins.push({ guildId: options.guildId, channelId: options.channelId });
    const adapter = options.adapterCreator(this.methods);
    adapter.sendPayload({
      op: 4,
      d: { guild_id: options.guildId, channel_id: options.channelId, self_mute: true, self_deaf: false },
    });
    if (this.gate) await this.gate;
    const conn = new FakeConn();
    this.conns.push(conn);
    return conn;
  }
}

// Stands in for the Discord REST client: records every request and answers with nothing.
class FakeRest implements DiscordRest {
  /** `bot` is true for a request authorised with the bot token, false for an interaction answer, undefined otherwise. */
  calls: Array<{ method: string; path: string; body: unknown; bot?: boolean }> = [];

  put(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'PUT', path, body });
    return Promise.resolve(undefined);
  }

  postAsBot(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'POST', path, body, bot: true });
    return Promise.resolve(undefined);
  }

  post(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'POST', path, body, bot: false });
    return Promise.resolve(undefined);
  }

  patch(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'PATCH', path, body });
    return Promise.resolve(undefined);
  }
}

/** Lets queued work (joins, recognitions) run before a negative check. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

let root: string;
const saved = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  OMC_MEETINGS: process.env.OMC_MEETINGS,
  OMC_DISCORD_VOICE: process.env.OMC_DISCORD_VOICE,
  OMC_VOICE_LANG: process.env.OMC_VOICE_LANG,
  OMC_VOICE_STT_CMD: process.env.OMC_VOICE_STT_CMD,
  OMC_VOICE_STT_URL: process.env.OMC_VOICE_STT_URL,
};

function restoreEnv(name: keyof typeof saved): void {
  const value = saved[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-discord-voice-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_MEETINGS = '1';
  process.env.OMC_DISCORD_VOICE = '1';
  delete process.env.OMC_VOICE_LANG;
  delete process.env.OMC_VOICE_STT_CMD;
  delete process.env.OMC_VOICE_STT_URL;
  security.disableExternalLLM = false;
  transcribeWav.mockClear();
});

afterEach(() => {
  restoreEnv('CLAUDE_CONFIG_DIR');
  restoreEnv('OMC_MEETINGS');
  restoreEnv('OMC_DISCORD_VOICE');
  restoreEnv('OMC_VOICE_LANG');
  restoreEnv('OMC_VOICE_STT_CMD');
  restoreEnv('OMC_VOICE_STT_URL');
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  shard: FakeShard;
  voice: FakeVoice;
  rest: FakeRest;
  /** The WAV files the recognizer was given, and the language of each. */
  wavs: Buffer[];
  langs: string[];
  logs: string[];
  decoders: Array<{ destroyed: number }>;
  session: DiscordVoiceSession | null;
  loads: number;
}

function libsFor(harness: Harness): DiscordLibs {
  return {
    createShard: () => harness.shard,
    createRest: () => harness.rest,
    voice: harness.voice,
    createDecoder: (): OpusDecoder => {
      const state = { destroyed: 0 };
      harness.decoders.push(state);
      return {
        // A packet starting with 0xff is one the decoder rejects.
        decode: (packet: Buffer): Buffer => {
          if (packet[0] === 0xff) throw new Error('corrupt Opus packet');
          return packet;
        },
        destroy: (): void => {
          state.destroyed += 1;
        },
      };
    },
  };
}

function harness(): Harness {
  return {
    shard: new FakeShard(),
    voice: new FakeVoice(),
    rest: new FakeRest(),
    wavs: [],
    langs: [],
    logs: [],
    decoders: [],
    session: null,
    loads: 0,
  };
}

/** Reads the fields the recognizer depends on from a WAV file written by discord-voice.ts. */
function parseWav(file: Buffer) {
  return {
    riff: file.toString('ascii', 0, 4),
    wave: file.toString('ascii', 8, 12),
    channels: file.readUInt16LE(22),
    sampleRate: file.readUInt32LE(24),
    bitsPerSample: file.readUInt16LE(34),
    dataLength: file.readUInt32LE(40),
    data: file.subarray(44),
  };
}

/** The transcript lines of the harness's current connection. */
function linesOf(h: Harness) {
  return readUtterances(h.session?.meetingId(GUILD) ?? '');
}

/** One utterance of one packet from a speaker on the connection: start, packet, end. */
function speakOnce(conn: FakeConn, userId: string, packet: Buffer): void {
  conn.speakingStart?.(userId);
  conn.listeners.get(userId)?.onPacket(packet);
  conn.listeners.get(userId)?.onEnd();
}

async function startWith(config: DiscordVoiceConfig, h: Harness, ready = true) {
  const session = await startDiscordVoice(config, {
    loadLibs: async () => {
      h.loads += 1;
      return libsFor(h);
    },
    transcribe: async (wavPath: string, lang: string) => {
      h.wavs.push(readFileSync(wavPath));
      h.langs.push(lang);
      return 'hello';
    },
    log: (message: string) => {
      h.logs.push(message);
    },
  });
  h.session = session;
  if (ready) h.shard.emit('READY', { user: { id: BOT }, application: { id: APP } });
  return session;
}

function callbacks(h: Harness) {
  return h.rest.calls.filter((call) => call.path.startsWith('/interactions/'));
}

/** A /vc application command from a user, as the gateway sends INTERACTION_CREATE. */
function interaction(h: Harness, userId: string, sub: string, guildId: string | undefined = GUILD): void {
  h.shard.emit('INTERACTION_CREATE', {
    id: 'i1',
    token: 'tok1',
    type: 2,
    guild_id: guildId,
    member: { user: { id: userId } },
    data: { name: 'vc', options: [{ name: sub, type: 1 }] },
  });
}

describe('Discord voice channel switch', () => {
  it('imports nothing and starts nothing unless OMC_MEETINGS and OMC_DISCORD_VOICE are both 1', async () => {
    const h = harness();
    delete process.env.OMC_DISCORD_VOICE;
    expect(await startWith(CONFIG, h)).toBeNull();
    process.env.OMC_DISCORD_VOICE = '1';
    delete process.env.OMC_MEETINGS;
    expect(await startWith(CONFIG, h)).toBeNull();
    expect(h.loads).toBe(0);
  });
});

describe('Discord voice channel join', () => {
  it('sends the join through the shard and forwards the bot voice updates to the adapter', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    expect(await session?.joinChannel(GUILD, CHANNEL)).toMatchObject({ status: 'joined', guildId: GUILD, channelId: CHANNEL, meetingId: expect.stringMatching(/^discord-c1-/) });
    expect(h.shard.sent).toEqual([
      {
        shardId: 0,
        payload: { op: 4, d: { guild_id: GUILD, channel_id: CHANNEL, self_mute: true, self_deaf: false } },
      },
    ]);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: BOT, session_id: 's1' });
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's2' });
    h.shard.emit('VOICE_SERVER_UPDATE', { guild_id: GUILD, token: 't', endpoint: 'voice.example' });
    expect(h.voice.stateUpdates).toHaveLength(1);
    expect(h.voice.serverUpdates).toHaveLength(1);
  });

  it('refuses a channel outside allowedChannels', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    expect(await session?.joinChannel(GUILD, 'c9')).toEqual({ status: 'refused', reason: 'channel-not-allowed' });
    expect(h.voice.joins).toHaveLength(0);
  });

  it('refuses a join before the gateway has sent READY', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h, false);
    expect(await session?.joinChannel(GUILD, CHANNEL)).toEqual({ status: 'refused', reason: 'gateway-not-ready' });
    expect(h.voice.joins).toHaveLength(0);
  });

  it('leave marks the meeting ended, after the lines queued before it are written', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    session?.leaveChannel(GUILD);
    await vi.waitFor(() => expect(isEnded(id)).toBe(true));
  });

  it('leave destroys the connection and status drops it', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
    expect(session?.leaveChannel(GUILD)).toBe(true);
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(session?.connections()).toEqual([]);
  });

  it('autoJoin joins when a followed user enters an allowed channel', async () => {
    const h = harness();
    await startWith({ ...CONFIG, autoJoin: true }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]));
  });

  it('autoJoin does not move the bot when a followed user mutes while the bot is in another channel', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, autoJoin: true, allowedChannels: [CHANNEL, 'c2'] }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(1));
    expect(await session?.joinChannel(GUILD, 'c2')).toMatchObject({ status: 'joined', guildId: GUILD, channelId: 'c2', meetingId: expect.stringMatching(/^discord-c2-/) });
    // Alice mutes: still in c1, which is not the channel the bot holds.
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await settle();
    expect(h.voice.joins).toHaveLength(2);
    expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: 'c2' }]);
  });

  it('autoJoin rejoins after the bot was disconnected from the channel', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, autoJoin: true }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]));
    // A moderator disconnects the bot: the held connection goes, and /vc status would say so.
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: null, user_id: BOT, session_id: 's4' });
    expect(session?.connections()).toEqual([]);
    expect(h.voice.conns[0].destroyed).toBe(true);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: null, user_id: ALICE, session_id: 's3' });
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(2));
  });

  it('two joins for one guild at once leave one connection, and the first one is destroyed', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    const [first, second] = await Promise.all([session?.joinChannel(GUILD, CHANNEL), session?.joinChannel(GUILD, CHANNEL)]);
    expect(first).toMatchObject({ status: 'joined', guildId: GUILD, channelId: CHANNEL, meetingId: expect.stringMatching(/^discord-c1-/) });
    expect(second).toMatchObject({ status: 'joined', guildId: GUILD, channelId: CHANNEL, meetingId: expect.stringMatching(/^discord-c1-/) });
    expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(h.voice.conns[1].destroyed).toBe(false);
  });

  it('autoJoin does not rejoin when a followed user only mutes or turns the camera off in the channel', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, autoJoin: true, allowedChannels: [CHANNEL, 'c2'] }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]));
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: 'c2', user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(2));
    expect(h.voice.joins[1]).toEqual({ guildId: GUILD, channelId: 'c2' });
  });
});

describe('Discord voice channel /vc command', () => {
  it('remembers the voice states that GUILD_CREATE carries, so /vc join finds a member already in a channel', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    h.shard.emit('GUILD_CREATE', { id: GUILD, voice_states: [{ user_id: ALICE, channel_id: CHANNEL }] });
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]));
  });

  it('registers the guild command when the gateway reports a guild', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    h.shard.emit('GUILD_CREATE', { id: GUILD });
    await vi.waitFor(() => expect(h.rest.calls).toHaveLength(1));
    // One command by name (POST), not a bulk PUT that would replace the other commands of the application.
    expect(h.rest.calls[0]).toMatchObject({ method: 'POST', bot: true, path: `/applications/${APP}/guilds/${GUILD}/commands` });
    const body = h.rest.calls[0].body as { name: string; options: Array<{ name: string }> };
    expect(body.name).toBe('vc');
    expect(body.options.map((option) => option.name)).toEqual(['join', 'leave', 'status']);
  });

  it('answers /vc status with an ephemeral message', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    interaction(h, ALICE, 'status');
    await vi.waitFor(() => expect(callbacks(h)).toHaveLength(1));
    expect(callbacks(h)[0].body).toEqual({ type: 4, data: { content: 'Not in a voice channel.', flags: 64 } });
  });

  it('joins the voice channel of the invoking user and edits the deferred reply', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's1' });
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(h.rest.calls.some((call) => call.method === 'PATCH')).toBe(true));
    expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
    expect(callbacks(h)[0].body).toEqual({ type: 5, data: { flags: 64 } });
    expect(h.rest.calls.find((call) => call.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/webhooks/${APP}/tok1/messages/@original`,
      body: { content: `Joined voice channel c1. Meeting id: ${session?.meetingId(GUILD)}.` },
    });
  });

  it('shows the meeting id of the connection in /vc status, the same id the join reply gave', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's1' });
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(h.rest.calls.some((call) => call.method === 'PATCH')).toBe(true));
    const meetingId = session?.meetingId(GUILD);
    expect(meetingId).toMatch(/^discord-c1-[0-9a-z]+-[0-9a-z]+$/);
    expect(h.rest.calls.find((call) => call.method === 'PATCH')?.body).toEqual({
      content: `Joined voice channel c1. Meeting id: ${meetingId}.`,
    });
    // The interaction answers go out with the interaction token, never the bot token.
    expect(h.rest.calls.find((call) => call.path.startsWith('/interactions/'))).toMatchObject({ bot: false });
    interaction(h, ALICE, 'status');
    await vi.waitFor(() => expect(callbacks(h)).toHaveLength(2));
    expect(callbacks(h)[1].body).toEqual({
      type: 4,
      data: { content: `Connected to voice channel c1. Meeting id: ${meetingId}.`, flags: 64 },
    });
  });

  it('says so when the invoking user is in no voice channel', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(callbacks(h)).toHaveLength(1));
    expect(callbacks(h)[0].body).toEqual({ type: 4, data: { content: 'Join a voice channel first.', flags: 64 } });
    expect(h.voice.joins).toHaveLength(0);
  });

  it('refuses a join into a channel outside allowedChannels', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: 'c9', user_id: ALICE, session_id: 's1' });
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(h.rest.calls.some((call) => call.method === 'PATCH')).toBe(true));
    expect(h.rest.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ content: 'This voice channel is not allowed.' });
    expect(h.voice.joins).toHaveLength(0);
  });

  it('refuses a command from a user outside the notification allow-list', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    interaction(h, BOB, 'status');
    await vi.waitFor(() => expect(callbacks(h)).toHaveLength(1));
    expect(callbacks(h)[0].body).toEqual({
      type: 4,
      data: { content: 'You are not allowed to control the voice channel.', flags: 64 },
    });
  });

  it('/vc leave destroys this server connection', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    interaction(h, ALICE, 'leave');
    await vi.waitFor(() => expect(callbacks(h)).toHaveLength(1));
    expect(callbacks(h)[0].body).toEqual({ type: 4, data: { content: 'Left voice channel c1.', flags: 64 } });
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(session?.connections()).toEqual([]);
  });
});

describe('Discord voice channel replies', () => {
  it('keeps replies as text: the session exposes no speech method', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    expect(session).not.toHaveProperty('speakNextReply');
    expect(session).not.toHaveProperty('expectSpokenReply');
  });
});

describe('Discord voice channel configuration', () => {
  it('reads the channel settings from the environment and stays off by default', () => {
    expect(
      discordVoiceConfigFromEnv(
        { OMC_DISCORD_VOICE_CHANNELS: 'c1, c2', OMC_DISCORD_VOICE_FOLLOW: 'u1', OMC_DISCORD_VOICE_AUTOJOIN: '1' },
        ['a1'],
        'tok',
      ),
    ).toEqual({ token: 'tok', autoJoin: true, followUsers: ['u1'], allowedChannels: ['c1', 'c2'], authorizedUserIds: ['a1'] });
    expect(discordVoiceConfigFromEnv({}, [], 'tok')).toEqual({
      token: 'tok',
      autoJoin: false,
      followUsers: [],
      allowedChannels: [],
      authorizedUserIds: [],
    });
  });
});

describe('Discord voice channel speech', () => {
  it('turns a followed speaker into a transcript line', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    const listener = conn.listeners.get(ALICE);
    listener?.onPacket(Buffer.from([1, 2, 3, 4]));
    listener?.onEnd();
    await vi.waitFor(() => expect(linesOf(h)).toHaveLength(1));
    expect(linesOf(h)[0]).toMatchObject({ speaker: ALICE, text: 'hello' });
    expect(h.langs).toEqual(['en']);
    expect(parseWav(h.wavs[0])).toMatchObject({ riff: 'RIFF', wave: 'WAVE', channels: 2, sampleRate: 48_000, bitsPerSample: 16, dataLength: 4 });
    expect(parseWav(h.wavs[0]).data).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it('drops a packet the decoder rejects and still writes the utterance', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    const listener = conn.listeners.get(ALICE);
    expect(() => listener?.onPacket(Buffer.from([0xff]))).not.toThrow();
    listener?.onPacket(Buffer.from([1, 2, 3, 4]));
    listener?.onEnd();
    await vi.waitFor(() => expect(linesOf(h)).toHaveLength(1));
    expect(linesOf(h)[0]).toMatchObject({ speaker: ALICE, text: 'hello' });
  });

  it('does not listen to a speaker outside followUsers and writes no line', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(BOB);
    expect(conn.listeners.has(BOB)).toBe(false);
    expect(linesOf(h)).toEqual([]);
    expect(h.wavs).toEqual([]);
  });
});

describe('Discord voice channel utterances', () => {
  it('does not open a second listener while the speaker is still talking, and listens again after the end', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.speakingStart?.(ALICE);
    expect(conn.listened).toEqual([ALICE]);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1]));
    conn.listeners.get(ALICE)?.onEnd();
    conn.speakingStart?.(ALICE);
    expect(conn.listened).toEqual([ALICE, ALICE]);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([2]));
    conn.listeners.get(ALICE)?.onEnd();
    await vi.waitFor(() => expect(linesOf(h)).toHaveLength(2));
  });

  it('cuts an utterance at the length limit and keeps the rest as the next line', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    const listener = conn.listeners.get(ALICE);
    // 60 seconds of 48 kHz stereo 16-bit PCM: the size at which one utterance is cut.
    const limit = 60 * 48_000 * 2 * 2;
    listener?.onPacket(Buffer.alloc(limit));
    listener?.onPacket(Buffer.from([7, 8]));
    listener?.onEnd();
    await vi.waitFor(() => expect(linesOf(h)).toHaveLength(2));
    expect(parseWav(h.wavs[0]).dataLength).toBe(limit);
    expect(parseWav(h.wavs[1]).data).toEqual(Buffer.from([7, 8]));
  });

  it('stamps each line with the time its speech started, not the time the recognizer answered', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const started = new Date('2026-12-22T10:00:00.000Z');
      vi.setSystemTime(started);
      const conn = h.voice.conns[0];
      conn.speakingStart?.(ALICE);
      vi.setSystemTime(new Date('2026-12-22T10:00:05.000Z'));
      conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2, 3, 4]));
      conn.listeners.get(ALICE)?.onEnd();
      await vi.waitFor(() => expect(linesOf(h)).toHaveLength(1));
      expect(linesOf(h)[0].ts).toBe(started.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('recognises in OMC_VOICE_LANG', async () => {
    process.env.OMC_VOICE_LANG = ' pl ';
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    speakOnce(h.voice.conns[0], ALICE, Buffer.from([1, 2, 3, 4]));
    await vi.waitFor(() => expect(linesOf(h)).toHaveLength(1));
    expect(h.langs).toEqual(['pl']);
  });

  it('frees the decoder when the utterance ends', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    expect(h.decoders).toHaveLength(1);
    expect(h.decoders[0].destroyed).toBe(0);
    conn.listeners.get(ALICE)?.onEnd();
    expect(h.decoders[0].destroyed).toBe(1);
  });

  it('gives each connection its own transcript, so a join after leave keeps writing', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const first = session?.meetingId(GUILD) ?? '';
    speakOnce(h.voice.conns[0], ALICE, Buffer.from([1, 2, 3, 4]));
    await vi.waitFor(() => expect(readUtterances(first)).toHaveLength(1));
    session?.leaveChannel(GUILD);
    await session?.joinChannel(GUILD, CHANNEL);
    const second = session?.meetingId(GUILD) ?? '';
    expect(second).not.toBe(first);
    speakOnce(h.voice.conns[1], ALICE, Buffer.from([5, 6, 7, 8]));
    await vi.waitFor(() => expect(readUtterances(second)).toHaveLength(1));
    expect(readUtterances(first)).toHaveLength(1);
  });
});

describe('Discord voice channel auto join rules', () => {
  it('does not join for a user who is not followed', async () => {
    const h = harness();
    await startWith({ ...CONFIG, autoJoin: true }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: BOB, session_id: 's5' });
    await settle();
    expect(h.voice.joins).toEqual([]);
  });

  it('joins once when two followed users enter the channel together', async () => {
    const h = harness();
    await startWith({ ...CONFIG, autoJoin: true, followUsers: [ALICE, CAROL] }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: CAROL, session_id: 's6' });
    await settle();
    expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
  });
});

describe('Discord voice channel open utterances at a close', () => {
  it('writes a line still open at leave before the meeting is marked ended', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    session?.leaveChannel(GUILD);
    // The library ends the stream after the connection is destroyed: that late end must not queue a second recognition.
    conn.listeners.get(ALICE)?.onEnd();
    expect(h.decoders[0].destroyed).toBe(1);
    await vi.waitFor(() => expect(isEnded(id)).toBe(true));
    expect(readUtterances(id)).toEqual([expect.objectContaining({ speaker: ALICE, text: 'hello' })]);
    expect(h.wavs).toHaveLength(1);
  });

  it('writes a line still open when the bot is moved to another channel before the meeting is marked ended', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: 'c2', user_id: BOT, session_id: 's7' });
    conn.listeners.get(ALICE)?.onEnd();
    await vi.waitFor(() => expect(isEnded(id)).toBe(true));
    expect(readUtterances(id)).toHaveLength(1);
    expect(session?.connections()).toEqual([]);
  });

  it('writes a line still open at a new join to the meeting it belongs to, and the new meeting stays open', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const first = session?.meetingId(GUILD) ?? '';
    const old = h.voice.conns[0];
    old.speakingStart?.(ALICE);
    old.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    await session?.joinChannel(GUILD, CHANNEL);
    old.listeners.get(ALICE)?.onEnd();
    const second = session?.meetingId(GUILD) ?? '';
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(isEnded(first)).toBe(true));
    expect(readUtterances(first)).toHaveLength(1);
    expect(isEnded(second)).toBe(false);
    expect(readUtterances(second)).toEqual([]);
  });
});

describe('Discord voice channel recognition queue', () => {
  it('a recognition that cannot make its temporary directory is logged, and the queue still writes the next line and ends the meeting', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    const conn = h.voice.conns[0];
    const savedTmpdir = process.env.TMPDIR;
    // os.tmpdir() reads TMPDIR on each call; a directory that does not exist makes mkdtemp throw.
    process.env.TMPDIR = join(root, 'missing');
    try {
      speakOnce(conn, ALICE, Buffer.from([1, 2]));
      await vi.waitFor(() => expect(h.logs.some((line) => line.includes('not recognised'))).toBe(true));
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmpdir;
    }
    speakOnce(conn, ALICE, Buffer.from([3, 4]));
    session?.leaveChannel(GUILD);
    await vi.waitFor(() => expect(isEnded(id)).toBe(true));
    expect(readUtterances(id)).toHaveLength(1);
    expect(h.wavs).toHaveLength(1);
  });
});

describe('Discord voice channel stop', () => {
  it('marks the meeting ended before stop returns', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    session?.stop();
    expect(isEnded(id)).toBe(true);
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(h.shard.destroyed).toBe(true);
  });

  it('marks the meeting ended before stop returns when a line is still open, and logs the refused line', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    session?.stop();
    expect(isEnded(id)).toBe(true);
    await vi.waitFor(() => expect(h.logs.some((line) => line.includes('has ended'))).toBe(true));
  });

  it('stop ends a meeting whose end is still queued behind its open line, at once', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const id = session?.meetingId(GUILD) ?? '';
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    session?.leaveChannel(GUILD);
    session?.stop();
    expect(isEnded(id)).toBe(true);
    await vi.waitFor(() => expect(h.logs.some((line) => line.includes('has ended'))).toBe(true));
  });

  it('stop logs the lines it drops before it returns', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(ALICE);
    conn.listeners.get(ALICE)?.onPacket(Buffer.from([1, 2]));
    session?.stop();
    expect(h.logs).toContain('discord voice stopped with 1 utterance(s) not yet written; they are dropped');
    await vi.waitFor(() => expect(h.logs.some((line) => line.includes('has ended'))).toBe(true));
  });
});

describe('Discord voice channel join cancelled by leave', () => {
  it('/vc leave during a join cancels it: the connection is dropped once it is ready', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.voice.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await startWith(CONFIG, h);
    const pending = session?.joinChannel(GUILD, CHANNEL);
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(1));
    expect(session?.leaveChannel(GUILD)).toBe(true);
    release();
    await expect(pending).resolves.toEqual({ status: 'refused', reason: 'cancelled' });
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(session?.connections()).toEqual([]);
  });

  it('a join requested after the leave is not cancelled', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.voice.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await startWith(CONFIG, h);
    const first = session?.joinChannel(GUILD, CHANNEL);
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(1));
    session?.leaveChannel(GUILD);
    const second = session?.joinChannel(GUILD, CHANNEL);
    release();
    await expect(first).resolves.toEqual({ status: 'refused', reason: 'cancelled' });
    await expect(second).resolves.toMatchObject({ status: 'joined', guildId: GUILD, channelId: CHANNEL });
    expect(h.voice.conns[0].destroyed).toBe(true);
    expect(h.voice.conns[1].destroyed).toBe(false);
    expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
  });

  it('a join cancelled by leave while it waits its turn never enters the channel', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.voice.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await startWith(CONFIG, h);
    const first = session?.joinChannel(GUILD, CHANNEL);
    const second = session?.joinChannel(GUILD, CHANNEL);
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(1));
    session?.leaveChannel(GUILD);
    release();
    await expect(first).resolves.toEqual({ status: 'refused', reason: 'cancelled' });
    await expect(second).resolves.toEqual({ status: 'refused', reason: 'cancelled' });
    expect(h.voice.joins).toHaveLength(1);
    expect(session?.connections()).toEqual([]);
  });

  it('a followed user who re-enters while a cancelled join is still pending gets the bot back', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.voice.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = await startWith({ ...CONFIG, autoJoin: true }, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(1));
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: null, user_id: ALICE, session_id: 's3' });
    expect(session?.leaveChannel(GUILD)).toBe(true);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's3' });
    release();
    await vi.waitFor(() => expect(h.voice.joins).toHaveLength(2));
    await vi.waitFor(() => expect(session?.connections()).toEqual([{ guildId: GUILD, channelId: CHANNEL }]));
  });
});

describe('Discord voice channel gateway', () => {
  it('logs a rejected gateway send instead of leaving it unhandled', async () => {
    const h = harness();
    h.shard.sendError = new Error("WebSocketShard wasn't connected");
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    await vi.waitFor(() => expect(h.logs).toContain("discord voice gateway send failed: WebSocketShard wasn't connected"));
  });

  it('logs gateway errors through the session logger', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    h.shard.emitError('discord voice gateway error (shard 0): zlib failed');
    expect(h.logs).toContain('discord voice gateway error (shard 0): zlib failed');
    session?.stop();
  });

  it('destroys the shard when connecting fails', async () => {
    const h = harness();
    h.shard.connectError = new Error('gateway connect failed');
    await expect(startWith(CONFIG, h)).rejects.toThrow('gateway connect failed');
    expect(h.shard.destroyed).toBe(true);
  });

  it('logs a failed gateway destroy instead of leaving it unhandled', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    h.shard.destroyError = new Error('destroy failed');
    session?.stop();
    await vi.waitFor(() => expect(h.logs).toContain('discord voice gateway stop failed: destroy failed'));
  });
});

describe('Discord voice channel REST client', () => {
  it('sends the guild command with the bot token and the interaction answer without it', async () => {
    const requests: Array<{ url: string; authorization: string | undefined }> = [];
    // The transport is the fake; the REST client above it is the real @discordjs/rest.
    const transport: RestTransport = async (url, init) => {
      requests.push({ url, authorization: (init.headers as Record<string, string> | undefined)?.Authorization });
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }) as unknown as Awaited<ReturnType<RestTransport>>;
    };
    const client = (await loadDiscordLibs(transport)).createRest('test-token');
    await client.postAsBot(`/applications/${APP}/guilds/${GUILD}/commands`, { name: 'vc' });
    await client.post('/interactions/i1/tok1/callback', { type: 4 });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({
      url: expect.stringContaining(`/applications/${APP}/guilds/${GUILD}/commands`),
      authorization: 'Bot test-token',
    });
    expect(requests[1].authorization).toBeUndefined();
  });

  it('pins @discordjs/voice to a release with DAVE support, as a dev dependency', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.['@discordjs/voice']).toMatch(/^0\.19\./);
    expect(pkg.optionalDependencies?.['@discordjs/voice']).toBeUndefined();
  });
});

describe('Discord voice channel production adapters', () => {
  it('reports gateway error and socket error events and pins the manager to one shard', async () => {
    wsManager.reset();
    const shard = (await loadDiscordLibs()).createShard('test-token');
    const messages: string[] = [];
    shard.onError((message) => messages.push(message));
    wsManager.emit('error', new Error('zlib inflate failed'), 0);
    wsManager.emit('socketError', new Error('read ECONNRESET'), 0);
    expect(messages).toEqual([
      'discord voice gateway error (shard 0): zlib inflate failed',
      'discord voice gateway socket error (shard 0): read ECONNRESET',
    ]);
    expect(wsManager.options).toMatchObject({ shardCount: 1, shardIds: [0] });
  });

  it('frees the Opus decoder through the library when the utterance ends', async () => {
    opusFreed.count = 0;
    const decoder = (await loadDiscordLibs()).createDecoder();
    expect(opusFreed.count).toBe(0);
    decoder.destroy();
    expect(opusFreed.count).toBe(1);
  });

  it('passes the meeting language to the speech-to-text', async () => {
    expect(await productionDeps().transcribe('/tmp/utterance.wav', 'pl')).toBe('hola');
    expect(transcribeWav).toHaveBeenCalledWith('/tmp/utterance.wav', { lang: 'pl' });
  });

  it('refuses a remote speech endpoint while disableExternalLLM is set, and never calls the recognizer', async () => {
    security.disableExternalLLM = true;
    process.env.OMC_VOICE_STT_URL = 'https://stt.example.com/transcribe';
    await expect(productionDeps().transcribe('/tmp/utterance.wav', 'pl')).rejects.toThrow(
      'disableExternalLLM is set, so the recording is not sent to OMC_VOICE_STT_URL',
    );
    expect(transcribeWav).not.toHaveBeenCalled();
  });

  it('sends to a loopback speech endpoint while disableExternalLLM is set', async () => {
    security.disableExternalLLM = true;
    process.env.OMC_VOICE_STT_URL = 'http://127.0.0.1:8080/transcribe';
    expect(await productionDeps().transcribe('/tmp/utterance.wav', 'pl')).toBe('hola');
    expect(transcribeWav).toHaveBeenCalledTimes(1);
  });

  it('runs the local speech command while disableExternalLLM is set, even with a remote URL configured', async () => {
    security.disableExternalLLM = true;
    process.env.OMC_VOICE_STT_CMD = 'whisper {audio_path}';
    process.env.OMC_VOICE_STT_URL = 'https://stt.example.com/transcribe';
    expect(await productionDeps().transcribe('/tmp/utterance.wav', 'pl')).toBe('hola');
    expect(transcribeWav).toHaveBeenCalledTimes(1);
  });

  it('sends to a remote speech endpoint when disableExternalLLM is not set', async () => {
    process.env.OMC_VOICE_STT_URL = 'https://stt.example.com/transcribe';
    expect(await productionDeps().transcribe('/tmp/utterance.wav', 'pl')).toBe('hola');
    expect(transcribeWav).toHaveBeenCalledTimes(1);
  });
});

describe('Discord voice channel receive path', () => {
  it('forwards speech start, audio, end and close of the real receiver to the listener', async () => {
    receiveStreams.length = 0;
    speakingEmitters.length = 0;
    const libs = await productionDeps().loadLibs();
    const conn = await libs.voice.join({
      guildId: GUILD,
      channelId: CHANNEL,
      adapterCreator: () => ({ sendPayload: () => true, destroy: () => undefined }),
      readyTimeoutMs: 1_000,
    });
    const onStart = vi.fn();
    conn.onSpeakingStart(onStart);
    speakingEmitters[0]?.emit('start', ALICE);
    expect(onStart).toHaveBeenCalledWith(ALICE);
    const onPacket = vi.fn();
    const onEnd = vi.fn();
    conn.listen(ALICE, onPacket, onEnd, () => undefined);
    const stream = receiveStreams[0];
    const packet = Buffer.from([1, 2, 3, 4]);
    stream?.emit('data', packet);
    expect(onPacket).toHaveBeenCalledWith(packet);
    stream?.emit('end');
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('ends the utterance when the stream closes without an end event', async () => {
    receiveStreams.length = 0;
    speakingEmitters.length = 0;
    const libs = await productionDeps().loadLibs();
    const conn = await libs.voice.join({
      guildId: GUILD,
      channelId: CHANNEL,
      adapterCreator: () => ({ sendPayload: () => true, destroy: () => undefined }),
      readyTimeoutMs: 1_000,
    });
    const onEnd = vi.fn();
    conn.listen(ALICE, () => undefined, onEnd, () => undefined);
    receiveStreams[0]?.emit('close');
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

describe('Discord voice channel receive errors', () => {
  it('hands the receive error to the listener and ends the stream once', async () => {
    receiveStreams.length = 0;
    try {
      const libs = await productionDeps().loadLibs();
      const conn = await libs.voice.join({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: () => ({ sendPayload: () => true, destroy: () => undefined }),
        readyTimeoutMs: 1_000,
      });
      const onEnd = vi.fn();
      const onError = vi.fn();
      conn.listen(ALICE, () => undefined, onEnd, onError);
      const stream = receiveStreams[0];
      expect(stream).toBeDefined();
      stream?.emit('error', new Error('receive failed'));
      stream?.emit('end');
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('receive failed');
    } finally {
      receiveStreams.length = 0;
    }
  });
});
