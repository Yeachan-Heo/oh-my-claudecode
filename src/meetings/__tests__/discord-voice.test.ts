import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DiscordGatewayAdapterLibraryMethods } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startDiscordVoice,
  type AdapterCreator,
  type DiscordLibs,
  type DiscordVoiceConfig,
  type GatewayEvent,
  type GatewayShard,
  type JoinOptions,
  type VoiceConn,
  type VoiceLib,
} from '../discord-voice.js';
import { readUtterances } from '../transcript.js';

const BOT = 'bot-1';
const GUILD = 'g1';
const CHANNEL = 'c1';
const ALICE = 'u-alice';
const BOB = 'u-bob';

const CONFIG: DiscordVoiceConfig = {
  token: 'test-token',
  autoJoin: false,
  followUsers: [ALICE],
  allowedChannels: [CHANNEL],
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
  wavsSeen: string[];
  loads: number;
}

function libsFor(harness: Harness): DiscordLibs {
  return {
    createShard: () => harness.shard,
    voice: harness.voice,
    createDecoder: () => (packet: Buffer) => packet,
  };
}

function harness(): Harness {
  return { shard: new FakeShard(), voice: new FakeVoice(), wavsSeen: [], loads: 0 };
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
  if (ready) h.shard.emit('READY', { user: { id: BOT } });
  return session;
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
