import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DiscordGatewayAdapterLibraryMethods } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discordVoiceConfigFromEnv,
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
  mode: 'stt',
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
  /** The first four bytes of each WAV file the fake player was given. */
  spoken: string[] = [];

  speak(wavPath: string): Promise<void> {
    this.spoken.push(readFileSync(wavPath).subarray(0, 4).toString('ascii'));
    return Promise.resolve();
  }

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
  synthesized: string[];
  loads: number;
}

function libsFor(harness: Harness): DiscordLibs {
  return {
    createShard: () => harness.shard,
    createRest: () => harness.rest,
    voice: harness.voice,
    createDecoder: () => (packet: Buffer) => packet,
  };
}

function harness(): Harness {
  return { shard: new FakeShard(), voice: new FakeVoice(), rest: new FakeRest(), wavsSeen: [], synthesized: [], loads: 0 };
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
    synthesize: async (text: string, wavPath: string) => {
      h.synthesized.push(text);
      writeFileSync(wavPath, 'RIFF');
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
});

describe('Discord voice channel /vc command', () => {
  it('registers the guild command when the gateway reports a guild', async () => {
    const h = harness();
    await startWith(CONFIG, h);
    h.shard.emit('GUILD_CREATE', { id: GUILD });
    await vi.waitFor(() => expect(h.rest.calls).toHaveLength(1));
    expect(h.rest.calls[0]).toMatchObject({ method: 'PUT', path: `/applications/${APP}/guilds/${GUILD}/commands` });
    const body = h.rest.calls[0].body as Array<{ name: string; options: Array<{ name: string }> }>;
    expect(body[0].name).toBe('vc');
    expect(body[0].options.map((option) => option.name)).toEqual(['join', 'leave', 'status']);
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

describe('Discord voice channel spoken reply', () => {
  it('speaks the next outbound text once after an expected reply in stt-tts mode', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, mode: 'stt-tts' }, h);
    await session?.joinChannel(GUILD, CHANNEL);
    session?.expectSpokenReply();
    expect(await session?.speakNextReply('Build passed.')).toBe(true);
    expect(await session?.speakNextReply('Second message.')).toBe(false);
    expect(h.synthesized).toEqual(['Build passed.']);
    expect(h.voice.conns[0].spoken).toEqual(['RIFF']);
  });

  it('stays silent in stt mode', async () => {
    const h = harness();
    const session = await startWith(CONFIG, h);
    await session?.joinChannel(GUILD, CHANNEL);
    session?.expectSpokenReply();
    expect(await session?.speakNextReply('Build passed.')).toBe(false);
    expect(h.synthesized).toEqual([]);
    expect(h.voice.conns[0].spoken).toEqual([]);
  });

  it('speaks nothing without an expected reply', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, mode: 'stt-tts' }, h);
    await session?.joinChannel(GUILD, CHANNEL);
    expect(await session?.speakNextReply('Build passed.')).toBe(false);
    expect(h.synthesized).toEqual([]);
  });

  it('keeps the expected reply until a voice connection exists', async () => {
    const h = harness();
    const session = await startWith({ ...CONFIG, mode: 'stt-tts' }, h);
    session?.expectSpokenReply();
    expect(await session?.speakNextReply('Too early.')).toBe(false);
    await session?.joinChannel(GUILD, CHANNEL);
    expect(await session?.speakNextReply('Build passed.')).toBe(true);
    expect(h.synthesized).toEqual(['Build passed.']);
  });
});

describe('Discord voice channel configuration', () => {
  it('reads the channel settings from the environment and stays off by default', () => {
    expect(
      discordVoiceConfigFromEnv(
        { OMC_DISCORD_VOICE_CHANNELS: 'c1, c2', OMC_DISCORD_VOICE_FOLLOW: 'u1', OMC_DISCORD_VOICE_AUTOJOIN: '1', OMC_DISCORD_VOICE_MODE: 'stt-tts' },
        ['a1'],
        'tok',
      ),
    ).toEqual({ token: 'tok', autoJoin: true, followUsers: ['u1'], allowedChannels: ['c1', 'c2'], authorizedUserIds: ['a1'], mode: 'stt-tts' });
    expect(discordVoiceConfigFromEnv({}, [], 'tok')).toEqual({
      token: 'tok',
      autoJoin: false,
      followUsers: [],
      allowedChannels: [],
      authorizedUserIds: [],
      mode: 'stt',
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
