import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DiscordGatewayAdapterLibraryMethods } from '@discordjs/voice';
import type { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discordVoiceConfigFromEnv,
  productionDeps,
  startDiscordVoice,
  type DiscordLibs,
  type DiscordRest,
  type DiscordVoiceConfig,
  type GatewayEvent,
  type GatewayShard,
  type JoinOptions,
  type VoiceConn,
  type VoiceLib,
} from '../discord-voice.js';
import { readUtterances } from '../transcript.js';

/** Receive streams made by the mocked voice library below, so a test can emit on them. */
const receiveStreams = vi.hoisted(() => [] as EventEmitter[]);

// Only productionDeps() reaches the real voice library; its receive stream is a bare EventEmitter.
vi.mock('@discordjs/voice', async () => {
  const { EventEmitter: Emitter } = await import('events');
  return {
    VoiceConnectionStatus: { Ready: 'ready' },
    EndBehaviorType: { AfterSilence: 1 },
    joinVoiceChannel: () => ({
      receiver: {
        speaking: new Emitter(),
        subscribe: () => {
          const stream = new Emitter();
          receiveStreams.push(stream);
          return stream;
        },
      },
      destroy: () => undefined,
    }),
    entersState: async () => undefined,
  };
});

const BOT = 'bot-1';
const APP = 'app-1';
const GUILD = 'g1';
const CHANNEL = 'c1';
const ALICE = 'u-alice';
const BOB = 'u-bob';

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
  private listeners: Array<(event: GatewayEvent) => void> = [];

  connect(): Promise<void> {
    return Promise.resolve();
  }

  send(shardId: number, payload: { op: number; d: unknown }): void {
    this.sent.push({ shardId, payload });
  }

  onDispatch(listener: (event: GatewayEvent) => void): void {
    this.listeners.push(listener);
  }

  destroy(): void {
    this.destroyed = true;
  }

  emit(t: string, d: unknown): void {
    for (const listener of this.listeners) listener({ t, d });
  }
}

class FakeConn implements VoiceConn {
  speakingStart: ((userId: string) => void) | null = null;
  listeners = new Map<string, { onPacket: (packet: Buffer) => void; onEnd: () => void }>();
  destroyed = false;
  onSpeakingStart(listener: (userId: string) => void): void {
    this.speakingStart = listener;
  }

  listen(userId: string, onPacket: (packet: Buffer) => void, onEnd: () => void): void {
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
    const conn = new FakeConn();
    this.conns.push(conn);
    return conn;
  }
}

// Stands in for the Discord REST client: records every request and answers with nothing.
class FakeRest implements DiscordRest {
  calls: Array<{ method: string; path: string; body: unknown }> = [];

  put(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'PUT', path, body });
    return Promise.resolve(undefined);
  }

  post(path: string, body: unknown): Promise<unknown> {
    this.calls.push({ method: 'POST', path, body });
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
const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, OMC_MEETINGS: process.env.OMC_MEETINGS, OMC_DISCORD_VOICE: process.env.OMC_DISCORD_VOICE };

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
});

afterEach(() => {
  restoreEnv('CLAUDE_CONFIG_DIR');
  restoreEnv('OMC_MEETINGS');
  restoreEnv('OMC_DISCORD_VOICE');
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  shard: FakeShard;
  voice: FakeVoice;
  rest: FakeRest;
  wavsSeen: string[];
  loads: number;
}

function libsFor(harness: Harness): DiscordLibs {
  return {
    createShard: () => harness.shard,
    createRest: () => harness.rest,
    voice: harness.voice,
    createDecoder: () => (packet: Buffer) => {
      // A packet starting with 0xff is one the decoder rejects.
      if (packet[0] === 0xff) throw new Error('corrupt Opus packet');
      return packet;
    },
  };
}

function harness(): Harness {
  return { shard: new FakeShard(), voice: new FakeVoice(), rest: new FakeRest(), wavsSeen: [], loads: 0 };
}

async function startWith(config: DiscordVoiceConfig, h: Harness, ready = true) {
  const session = await startDiscordVoice(config, {
    loadLibs: async () => {
      h.loads += 1;
      return libsFor(h);
    },
    transcribe: async (wavPath: string) => {
      h.wavsSeen.push(readFileSync(wavPath).subarray(0, 4).toString('ascii'));
      return 'hello';
    },
    log: () => undefined,
  });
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
    expect(await session?.joinChannel(GUILD, CHANNEL)).toEqual({ status: 'joined', guildId: GUILD, channelId: CHANNEL });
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
    expect(await session?.joinChannel(GUILD, 'c2')).toEqual({ status: 'joined', guildId: GUILD, channelId: 'c2' });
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
    expect(first).toEqual({ status: 'joined', guildId: GUILD, channelId: CHANNEL });
    expect(second).toEqual({ status: 'joined', guildId: GUILD, channelId: CHANNEL });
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
    expect(h.rest.calls[0]).toMatchObject({ method: 'POST', path: `/applications/${APP}/guilds/${GUILD}/commands` });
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
    await startWith(CONFIG, h);
    h.shard.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, channel_id: CHANNEL, user_id: ALICE, session_id: 's1' });
    interaction(h, ALICE, 'join');
    await vi.waitFor(() => expect(h.rest.calls.some((call) => call.method === 'PATCH')).toBe(true));
    expect(h.voice.joins).toEqual([{ guildId: GUILD, channelId: CHANNEL }]);
    expect(callbacks(h)[0].body).toEqual({ type: 5, data: { flags: 64 } });
    expect(h.rest.calls.find((call) => call.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/webhooks/${APP}/tok1/messages/@original`,
      body: { content: 'Joined voice channel c1.' },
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
    await vi.waitFor(() => expect(readUtterances('discord-c1')).toHaveLength(1));
    expect(readUtterances('discord-c1')[0]).toMatchObject({ speaker: ALICE, text: 'hello' });
    expect(h.wavsSeen).toEqual(['RIFF']);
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
    await vi.waitFor(() => expect(readUtterances('discord-c1')).toHaveLength(1));
    expect(readUtterances('discord-c1')[0]).toMatchObject({ speaker: ALICE, text: 'hello' });
  });

  it('does not listen to a speaker outside followUsers and writes no line', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    const conn = h.voice.conns[0];
    conn.speakingStart?.(BOB);
    expect(conn.listeners.has(BOB)).toBe(false);
    expect(readUtterances('discord-c1')).toEqual([]);
    expect(h.wavsSeen).toEqual([]);
  });
});

describe('Discord voice channel receive errors', () => {
  it('ends the receive stream once when it fails, and logs the error instead of crashing', async () => {
    receiveStreams.length = 0;
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const libs = await productionDeps().loadLibs();
      const conn = await libs.voice.join({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: () => ({ sendPayload: () => true, destroy: () => undefined }),
        readyTimeoutMs: 1_000,
      });
      const onEnd = vi.fn();
      conn.listen(ALICE, () => undefined, onEnd);
      const stream = receiveStreams[0];
      expect(stream).toBeDefined();
      stream?.emit('error', new Error('receive failed'));
      stream?.emit('end');
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(expect.stringContaining('receive failed'));
    } finally {
      write.mockRestore();
    }
  });
});
