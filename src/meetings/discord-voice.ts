/**
 * Discord voice channel for meetings. One gateway shard carries the bot's voice state and the /vc application command.
 * Each joined guild gets a voice connection whose adapter is fed from the VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE
 * dispatches. The speech of the followed users is decoded from Opus, written as one WAV file, recognised with the
 * speech-to-text of src/voice, and appended to the meeting transcript (transcript.ts) under the id discord-<channel id>.
 * In stt-tts mode the reply expected after a Discord message is rendered with the TTS of src/voice and played into the
 * voice connections.
 *
 * Off unless OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1. The Discord libraries and the speech modules load only after that
 * check, so with the switch unset nothing is imported. One shard serves bots in fewer than 2500 guilds.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type {
  DiscordGatewayAdapterCreator,
  DiscordGatewayAdapterLibraryMethods,
} from '@discordjs/voice';
import { appendUtterance } from './transcript.js';

/** GUILDS, bit 0: GUILD_CREATE arrives with it, and each guild gets the /vc command when it does. */
const GUILDS_INTENT = 1 << 0;
/** GUILD_VOICE_STATES, bit 7: the gateway sends VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE with it. */
const GUILD_VOICE_STATES_INTENT = 1 << 7;
const READY_TIMEOUT_MS = 30_000;
/** Silence that ends one utterance. */
const SILENCE_END_MS = 1_000;
/** Discord voice is 48 kHz stereo. */
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;

const INTERACTION_APPLICATION_COMMAND = 2;
const RESPONSE_CHANNEL_MESSAGE = 4;
/** Acknowledge now and edit the message later: a voice join can take longer than Discord's three-second window. */
const RESPONSE_DEFERRED_CHANNEL_MESSAGE = 5;
/** Message flag 64: only the user who ran the command sees the message. */
const FLAG_EPHEMERAL = 64;

/** The guild application command. Subcommands: join (the caller's voice channel), leave, status. */
export const VC_COMMAND = {
  name: 'vc',
  description: 'Meeting voice channel',
  type: 1,
  options: [
    { type: 1, name: 'join', description: 'Join the voice channel you are in' },
    { type: 1, name: 'leave', description: 'Leave the voice channel of this server' },
    { type: 1, name: 'status', description: 'Show the voice channel connection' },
  ],
} as const;

export type AdapterCreator = DiscordGatewayAdapterCreator;
type VoiceServerUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceServerUpdate']>[0];
type VoiceStateUpdate = Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0];

export interface GatewayEvent {
  t: string;
  d: unknown;
}

/** The gateway side: what the voice channel needs from a shard. The @discordjs/ws manager is wrapped to this. */
export interface GatewayShard {
  connect(): Promise<void>;
  send(shardId: number, payload: { op: number; d: unknown }): unknown;
  onDispatch(listener: (event: GatewayEvent) => void): void;
  destroy(): unknown;
}

/** The REST side: application commands and interaction answers. Paths start with "/" and are relative to the API root. */
export interface DiscordRest {
  put(path: `/${string}`, body: unknown): Promise<unknown>;
  post(path: `/${string}`, body: unknown): Promise<unknown>;
  patch(path: `/${string}`, body: unknown): Promise<unknown>;
}

export interface JoinOptions {
  guildId: string;
  channelId: string;
  adapterCreator: AdapterCreator;
  readyTimeoutMs: number;
}

/** One voice connection, narrowed to what the channel uses. */
export interface VoiceConn {
  onSpeakingStart(listener: (userId: string) => void): void;
  listen(userId: string, onPacket: (packet: Buffer) => void, onEnd: () => void): void;
  /** Plays one WAV file into the connection and resolves when playback has ended. */
  speak(wavPath: string): Promise<void>;
  destroy(): void;
}

/** The voice side: joins a channel and resolves once the connection is ready. */
export interface VoiceLib {
  join(options: JoinOptions): Promise<VoiceConn>;
}

export interface DiscordLibs {
  createShard(token: string): GatewayShard;
  createRest(token: string): DiscordRest;
  voice: VoiceLib;
  /** One Opus decoder per utterance: packets in, 48 kHz stereo PCM out. */
  createDecoder(): (packet: Buffer) => Buffer;
}

export interface DiscordVoiceDeps {
  loadLibs: () => Promise<DiscordLibs>;
  /** Recognises one WAV file and returns its text. */
  transcribe: (wavPath: string) => Promise<string>;
  /** Renders the text to a WAV file with the TTS engine of src/voice. */
  synthesize: (text: string, wavPath: string) => Promise<void>;
  log: (message: string) => void;
}

export interface DiscordVoiceConfig {
  token: string;
  /** Join an allowed channel when a followed user enters it. */
  autoJoin: boolean;
  /** Discord user ids whose speech is transcribed. */
  followUsers: string[];
  /** Discord channel ids the bot may join. */
  allowedChannels: string[];
  /** Discord user ids that may run /vc: the allow-list of the notification config. */
  authorizedUserIds: string[];
  /** stt: transcript only. stt-tts: also speak the reply expected after a Discord message. */
  mode: 'stt' | 'stt-tts';
}

export type JoinResult =
  | { status: 'joined'; guildId: string; channelId: string }
  | { status: 'refused'; reason: 'gateway-not-ready' | 'channel-not-allowed' | 'join-failed' };

export interface VoiceConnectionInfo {
  guildId: string;
  channelId: string;
}

export interface DiscordVoiceSession {
  joinChannel(guildId: string, channelId: string): Promise<JoinResult>;
  leaveChannel(guildId: string): boolean;
  connections(): VoiceConnectionInfo[];
  /** Marks that a Discord message was injected into the session: its next notification is the reply to speak. */
  expectSpokenReply(): void;
  /** Speaks the text into the voice connections when a reply is expected and the mode is stt-tts. Returns true when spoken. */
  speakNextReply(text: string): Promise<boolean>;
  stop(): void;
}

export function discordVoiceEnabled(): boolean {
  return process.env.OMC_MEETINGS === '1' && process.env.OMC_DISCORD_VOICE === '1';
}

export function meetingIdFor(channelId: string): string {
  return `discord-${channelId}`;
}

function listFromEnv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * The channel settings from OMC_DISCORD_VOICE_* and the authorized users of the notification config.
 * Unset values are off: no autoJoin, no followed users, no allowed channels, mode stt.
 */
export function discordVoiceConfigFromEnv(
  env: NodeJS.ProcessEnv,
  authorizedUserIds: string[],
  token: string,
): DiscordVoiceConfig {
  return {
    token,
    autoJoin: env.OMC_DISCORD_VOICE_AUTOJOIN === '1',
    followUsers: listFromEnv(env.OMC_DISCORD_VOICE_FOLLOW),
    allowedChannels: listFromEnv(env.OMC_DISCORD_VOICE_CHANNELS),
    authorizedUserIds,
    mode: env.OMC_DISCORD_VOICE_MODE === 'stt-tts' ? 'stt-tts' : 'stt',
  };
}

/** A 44-byte header and 16-bit PCM, so the recognizer gets a complete WAV file. */
function wavFile(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * CHANNELS * 2, 28);
  header.writeUInt16LE(CHANNELS * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** The interaction fields the /vc command reads. */
interface InteractionPayload {
  id: string;
  token: string;
  type: number;
  guild_id?: string;
  member?: { user: { id: string } };
  user?: { id: string };
  data?: { name?: string; options?: Array<{ name: string }> };
}

function joinText(result: JoinResult): string {
  if (result.status === 'joined') return `Joined voice channel ${result.channelId}.`;
  switch (result.reason) {
    case 'gateway-not-ready':
      return 'The voice channel is not ready yet. Try again shortly.';
    case 'channel-not-allowed':
      return 'This voice channel is not allowed.';
    case 'join-failed':
      return 'Could not join the voice channel.';
  }
}

/**
 * Opens the gateway shard and returns the session. Returns null, and loads nothing, when the switch is off.
 * Join requests are refused until the shard has sent READY, because the bot's own user id and the application id
 * come from READY.
 */
export async function startDiscordVoice(
  config: DiscordVoiceConfig,
  deps: DiscordVoiceDeps = productionDeps(),
): Promise<DiscordVoiceSession | null> {
  if (!discordVoiceEnabled()) return null;
  const libs = await deps.loadLibs();
  const shard = libs.createShard(config.token);
  const rest = libs.createRest(config.token);
  const followed = new Set(config.followUsers);
  const allowed = new Set(config.allowedChannels);
  const authorized = new Set(config.authorizedUserIds);
  const adapters = new Map<string, DiscordGatewayAdapterLibraryMethods>();
  const connections = new Map<string, { channelId: string; conn: VoiceConn }>();
  /** guild id -> user id -> voice channel id, from VOICE_STATE_UPDATE. */
  const voiceStates = new Map<string, Map<string, string>>();
  let botUserId: string | null = null;
  let applicationId: string | null = null;
  let spokenReplyExpected = false;

  function adapterFor(guildId: string): AdapterCreator {
    return (methods) => {
      adapters.set(guildId, methods);
      return {
        destroy: () => {
          adapters.delete(guildId);
        },
        sendPayload: (payload) => {
          shard.send(0, payload);
          return true;
        },
      };
    };
  }

  async function recognise(channelId: string, speaker: string, pcm: Buffer): Promise<void> {
    if (pcm.length === 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'omc-discord-voice-'));
    try {
      const wavPath = join(dir, 'utterance.wav');
      writeFileSync(wavPath, wavFile(pcm));
      const text = (await deps.transcribe(wavPath)).trim();
      if (text) appendUtterance(meetingIdFor(channelId), speaker, text);
    } catch (error) {
      deps.log(`discord voice utterance not recognised: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function listenForSpeech(conn: VoiceConn, channelId: string): void {
    const active = new Set<string>();
    conn.onSpeakingStart((userId) => {
      if (!followed.has(userId) || active.has(userId)) return;
      active.add(userId);
      const decode = libs.createDecoder();
      const pcm: Buffer[] = [];
      conn.listen(
        userId,
        (packet) => {
          pcm.push(decode(packet));
        },
        () => {
          active.delete(userId);
          void recognise(channelId, userId, Buffer.concat(pcm));
        },
      );
    });
  }

  async function joinChannel(guildId: string, channelId: string): Promise<JoinResult> {
    if (botUserId === null) return { status: 'refused', reason: 'gateway-not-ready' };
    if (!allowed.has(channelId)) return { status: 'refused', reason: 'channel-not-allowed' };
    leaveChannel(guildId);
    try {
      const conn = await libs.voice.join({
        guildId,
        channelId,
        adapterCreator: adapterFor(guildId),
        readyTimeoutMs: READY_TIMEOUT_MS,
      });
      connections.set(guildId, { channelId, conn });
      listenForSpeech(conn, channelId);
      return { status: 'joined', guildId, channelId };
    } catch (error) {
      adapters.delete(guildId);
      deps.log(`discord voice join failed in guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
      return { status: 'refused', reason: 'join-failed' };
    }
  }

  function leaveChannel(guildId: string): boolean {
    const entry = connections.get(guildId);
    if (!entry) return false;
    connections.delete(guildId);
    adapters.delete(guildId);
    entry.conn.destroy();
    return true;
  }

  async function speakInConnections(text: string): Promise<boolean> {
    if (config.mode !== 'stt-tts' || !spokenReplyExpected || text.trim() === '' || connections.size === 0) return false;
    // At most once: the expectation is spent before the engine runs, so a failed synthesis is not retried for the same reply.
    spokenReplyExpected = false;
    const dir = mkdtempSync(join(tmpdir(), 'omc-discord-tts-'));
    try {
      const wavPath = join(dir, 'reply.wav');
      await deps.synthesize(text, wavPath);
      await Promise.all([...connections.values()].map(({ conn }) => conn.speak(wavPath)));
      return true;
    } catch (error) {
      deps.log(`discord voice reply not spoken: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function rememberVoiceState(guildId: string, userId: string, channelId: string | null): void {
    const states = voiceStates.get(guildId) ?? new Map<string, string>();
    if (channelId) states.set(userId, channelId);
    else states.delete(userId);
    voiceStates.set(guildId, states);
  }

  async function registerVcCommand(appId: string, guildId: string): Promise<void> {
    try {
      await rest.put(`/applications/${appId}/guilds/${guildId}/commands`, [VC_COMMAND]);
    } catch (error) {
      deps.log(`discord voice command not registered in guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleInteraction(interaction: InteractionPayload): Promise<void> {
    if (applicationId === null) return;
    if (interaction.type !== INTERACTION_APPLICATION_COMMAND || interaction.data?.name !== VC_COMMAND.name) return;
    const callback = `/interactions/${interaction.id}/${interaction.token}/callback` as const;
    const answer = async (content: string): Promise<void> => {
      await rest.post(callback, { type: RESPONSE_CHANNEL_MESSAGE, data: { content, flags: FLAG_EPHEMERAL } });
    };
    const guildId = interaction.guild_id;
    const userId = interaction.member?.user.id ?? interaction.user?.id ?? '';
    if (!guildId) return answer('Use /vc in a server.');
    if (!authorized.has(userId)) return answer('You are not allowed to control the voice channel.');
    const sub = interaction.data?.options?.[0]?.name;
    if (sub === 'status') {
      const entry = connections.get(guildId);
      return answer(entry ? `Connected to voice channel ${entry.channelId}.` : 'Not in a voice channel.');
    }
    if (sub === 'leave') {
      const entry = connections.get(guildId);
      leaveChannel(guildId);
      return answer(entry ? `Left voice channel ${entry.channelId}.` : 'Not in a voice channel.');
    }
    if (sub === 'join') {
      const channelId = voiceStates.get(guildId)?.get(userId);
      if (!channelId) return answer('Join a voice channel first.');
      await rest.post(callback, { type: RESPONSE_DEFERRED_CHANNEL_MESSAGE, data: { flags: FLAG_EPHEMERAL } });
      const result = await joinChannel(guildId, channelId);
      await rest.patch(`/webhooks/${applicationId}/${interaction.token}/messages/@original`, { content: joinText(result) });
      return;
    }
    return answer('Unknown /vc subcommand.');
  }

  shard.onDispatch((event) => {
    if (event.t === 'READY') {
      const ready = event.d as { user: { id: string }; application: { id: string } };
      botUserId = ready.user.id;
      applicationId = ready.application.id;
    } else if (event.t === 'GUILD_CREATE') {
      const guild = event.d as { id: string };
      if (applicationId !== null) void registerVcCommand(applicationId, guild.id);
    } else if (event.t === 'INTERACTION_CREATE') {
      handleInteraction(event.d as InteractionPayload).catch((error: unknown) => {
        deps.log(`discord voice command failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } else if (event.t === 'VOICE_SERVER_UPDATE') {
      const data = event.d as VoiceServerUpdate;
      adapters.get(data.guild_id)?.onVoiceServerUpdate(data);
    } else if (event.t === 'VOICE_STATE_UPDATE') {
      const data = event.d as VoiceStateUpdate;
      if (data.guild_id) rememberVoiceState(data.guild_id, data.user_id, data.channel_id);
      if (data.user_id === botUserId) {
        adapters.get(data.guild_id ?? '')?.onVoiceStateUpdate(data);
      } else if (
        config.autoJoin &&
        followed.has(data.user_id) &&
        data.guild_id &&
        data.channel_id &&
        allowed.has(data.channel_id)
      ) {
        void joinChannel(data.guild_id, data.channel_id);
      }
    }
  });

  await shard.connect();
  return {
    joinChannel,
    leaveChannel,
    connections: () => [...connections].map(([guildId, entry]) => ({ guildId, channelId: entry.channelId })),
    expectSpokenReply: () => {
      spokenReplyExpected = true;
    },
    speakNextReply: speakInConnections,
    stop: () => {
      for (const guildId of [...connections.keys()]) leaveChannel(guildId);
      shard.destroy();
    },
  };
}

/** The Discord libraries, the Opus decoder, the speech-to-text and the TTS of src/voice, loaded on first use. */
export function productionDeps(): DiscordVoiceDeps {
  return {
    loadLibs: loadDiscordLibs,
    transcribe: async (wavPath) => {
      const { transcribe } = await import('../voice/stt.js');
      return (await transcribe(wavPath)).text;
    },
    synthesize: async (text, wavPath) => {
      const { synthesizeToFile } = await import('../voice/tts.js');
      await synthesizeToFile(text, wavPath);
    },
    log: (message) => {
      process.stderr.write(`${message}\n`);
    },
  };
}

async function loadDiscordLibs(): Promise<DiscordLibs> {
  const [ws, rest, voice, opus] = await Promise.all([
    import('@discordjs/ws'),
    import('@discordjs/rest'),
    import('@discordjs/voice'),
    import('opusscript'),
  ]);
  return {
    createShard: (token) => {
      const manager = new ws.WebSocketManager({
        token,
        intents: GUILDS_INTENT | GUILD_VOICE_STATES_INTENT,
        rest: new rest.REST({ version: '10' }).setToken(token),
      });
      return {
        connect: () => manager.connect(),
        send: (shardId, payload) => manager.send(shardId, payload as Parameters<typeof manager.send>[1]),
        onDispatch: (listener) => {
          manager.on(ws.WebSocketShardEvents.Dispatch, (payload) => listener({ t: payload.t, d: payload.d }));
        },
        destroy: () => manager.destroy(),
      };
    },
    createRest: (token) => {
      const client = new rest.REST({ version: '10' }).setToken(token);
      return {
        put: (path, body) => client.put(path, { body }),
        // Interaction answers and their webhook edits are authorised by the interaction token.
        post: (path, body) => client.post(path, { body, auth: false }),
        patch: (path, body) => client.patch(path, { body, auth: false }),
      };
    },
    voice: {
      join: async (options) => {
        const connection = voice.joinVoiceChannel({
          channelId: options.channelId,
          guildId: options.guildId,
          adapterCreator: options.adapterCreator,
          selfDeaf: false,
          selfMute: true,
        });
        try {
          await voice.entersState(connection, voice.VoiceConnectionStatus.Ready, options.readyTimeoutMs);
        } catch (error) {
          connection.destroy();
          throw error;
        }
        return {
          onSpeakingStart: (listener) => {
            connection.receiver.speaking.on('start', listener);
          },
          listen: (userId, onPacket, onEnd) => {
            const stream = connection.receiver.subscribe(userId, {
              end: { behavior: voice.EndBehaviorType.AfterSilence, duration: SILENCE_END_MS },
            });
            stream.on('data', (packet: Buffer) => onPacket(packet));
            stream.once('end', onEnd);
          },
          speak: (wavPath) =>
            new Promise<void>((resolve, reject) => {
              const player = voice.createAudioPlayer();
              const subscription = connection.subscribe(player);
              const finish = () => {
                subscription?.unsubscribe();
                player.stop();
              };
              player.once('error', (error) => {
                finish();
                reject(error);
              });
              player.once(voice.AudioPlayerStatus.Idle, () => {
                finish();
                resolve();
              });
              player.play(voice.createAudioResource(wavPath));
            }),
          destroy: () => connection.destroy(),
        };
      },
    },
    createDecoder: () => {
      const OpusScript = opus.default;
      const decoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
      return (packet) => decoder.decode(packet);
    },
  };
}
