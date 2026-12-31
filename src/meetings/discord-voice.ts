/**
 * Discord voice channel for meetings. One gateway shard carries the bot's voice state and the /vc application command.
 * Each joined guild gets a voice connection whose adapter is fed from the VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE
 * dispatches. The speech of the followed users is decoded from Opus, written as one WAV file, recognised with the
 * speech-to-text of src/voice, and appended to the meeting transcript (transcript.ts) under the meeting id that /vc join and /vc status report.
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
import type { RESTOptions } from '@discordjs/rest';
import { appendUtterance, markEnded } from './transcript.js';
import { getSecurityConfig } from '../lib/security-config.js';
import { isLoopbackJevEndpoint } from '../../scripts/lib/jev-endpoint.mjs';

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
/** One utterance is cut and recognised when it reaches this length, so a long monologue neither grows without bound nor waits for a pause. */
const MAX_UTTERANCE_SECONDS = 60;
const MAX_UTTERANCE_BYTES = MAX_UTTERANCE_SECONDS * SAMPLE_RATE * CHANNELS * 2;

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
  /** Receives gateway errors, so an unhandled error event never escapes the shard. */
  onError(listener: (message: string) => void): void;
  destroy(): unknown;
}

/** The REST side: application commands and interaction answers. Paths start with "/" and are relative to the API root. */
export interface DiscordRest {
  put(path: `/${string}`, body: unknown): Promise<unknown>;
  /** Guild command registration: authorised with the bot token. */
  postAsBot(path: `/${string}`, body: unknown): Promise<unknown>;
  /** Interaction answers: authorised by the interaction token, so the bot token is not sent. */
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
  listen(userId: string, onPacket: (packet: Buffer) => void, onEnd: () => void, onError: (message: string) => void): void;
  destroy(): void;
}

/** The voice side: joins a channel and resolves once the connection is ready. */
export interface VoiceLib {
  join(options: JoinOptions): Promise<VoiceConn>;
}

/** Packets in, 48 kHz stereo PCM out. destroy frees the codec, which the library does not do by itself. */
export interface OpusDecoder {
  decode(packet: Buffer): Buffer;
  destroy(): void;
}

export interface DiscordLibs {
  createShard(token: string): GatewayShard;
  createRest(token: string): DiscordRest;
  voice: VoiceLib;
  /** One Opus decoder per utterance. */
  createDecoder(): OpusDecoder;
}

export interface DiscordVoiceDeps {
  loadLibs: () => Promise<DiscordLibs>;
  /** Recognises one WAV file and returns its text. */
  transcribe: (wavPath: string, lang: string) => Promise<string>;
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
}

export type JoinResult =
  | { status: 'joined'; guildId: string; channelId: string; meetingId: string }
  | { status: 'refused'; reason: 'gateway-not-ready' | 'channel-not-allowed' | 'join-failed' | 'cancelled' };

/** A joined channel: its connection, the meeting its lines go to, and the closer of its open utterances. */
interface VoiceConnectionEntry {
  channelId: string;
  meetingId: string;
  conn: VoiceConn;
  closeOpen: () => void;
}

export interface VoiceConnectionInfo {
  guildId: string;
  channelId: string;
}

export interface DiscordVoiceSession {
  joinChannel(guildId: string, channelId: string): Promise<JoinResult>;
  /** /vc leave: drops the guild's connection and cancels a join in flight. True when either was there. */
  leaveChannel(guildId: string): boolean;
  connections(): VoiceConnectionInfo[];
  /** The transcript id of the guild's current connection: one per join, so a stop does not end the transcript for good. */
  meetingId(guildId: string): string | null;
  stop(): void;
}

/** The recognizer language: OMC_VOICE_LANG, English when unset. */
function voiceLanguage(): string {
  return process.env.OMC_VOICE_LANG?.trim() || 'en';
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
 * Unset values are off: no autoJoin, no followed users and no allowed channels.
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
  if (result.status === 'joined') return `Joined voice channel ${result.channelId}. Meeting id: ${result.meetingId}.`;
  switch (result.reason) {
    case 'gateway-not-ready':
      return 'The voice channel is not ready yet. Try again shortly.';
    case 'channel-not-allowed':
      return 'This voice channel is not allowed.';
    case 'join-failed':
      return 'Could not join the voice channel.';
    case 'cancelled':
      return 'The voice channel join was cancelled.';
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
  shard.onError((message) => deps.log(message));
  const rest = libs.createRest(config.token);
  const followed = new Set(config.followUsers);
  const allowed = new Set(config.allowedChannels);
  const authorized = new Set(config.authorizedUserIds);
  const adapters = new Map<string, DiscordGatewayAdapterLibraryMethods>();
  const connections = new Map<string, VoiceConnectionEntry>();
  /** guild id -> user id -> voice channel id, from VOICE_STATE_UPDATE. */
  const voiceStates = new Map<string, Map<string, string>>();
  /** guild id -> the join in flight for it: its channel, and the promise the next join for the guild waits on. */
  const pendingJoins = new Map<string, { channelId: string; epoch: number; done: Promise<void> }>();
  /** guild id -> how many times /vc leave or stop came for it. A join requested under an older count is cancelled. */
  const guildEpoch = new Map<string, number>();
  /** Recognitions run one at a time, in the order the utterances ended. */
  let recognitions: Promise<void> = Promise.resolve();
  /** Utterances queued for recognition or being recognised: the lines stop drops if it comes first. */
  let unsaved = 0;
  /** Meetings whose end is queued behind their recognitions. stop ends them at once. */
  const closingMeetings = new Set<string>();
  let botUserId: string | null = null;
  let applicationId: string | null = null;
  let connectionSeq = 0;

  function adapterFor(guildId: string): AdapterCreator {
    return (methods) => {
      adapters.set(guildId, methods);
      return {
        destroy: () => {
          adapters.delete(guildId);
        },
        sendPayload: (payload) => {
          // The shard send is async and rejects while the gateway reconnects; the rejection is logged, not left unhandled.
          void Promise.resolve(shard.send(0, payload)).catch((error: unknown) => {
            deps.log(`discord voice gateway send failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          return true;
        },
      };
    };
  }

  async function recognise(meetingId: string, speaker: string, pcm: Buffer, startedAt: Date): Promise<void> {
    if (pcm.length === 0) return;
    let dir: string | null = null;
    try {
      dir = mkdtempSync(join(tmpdir(), 'omc-discord-voice-'));
      const wavPath = join(dir, 'utterance.wav');
      writeFileSync(wavPath, wavFile(pcm));
      const text = (await deps.transcribe(wavPath, voiceLanguage())).trim();
      // The line is stamped with the time the speech started, not the time the recognizer answered.
      if (text) appendUtterance(meetingId, speaker, text, startedAt);
    } catch (error) {
      deps.log(`discord voice utterance not recognised: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (dir !== null) rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Runs one job after the jobs queued before it. A job that throws is logged, and the queue goes on. */
  function enqueue(job: () => void | Promise<void>): void {
    recognitions = recognitions.then(job).catch((error: unknown) => {
      deps.log(`discord voice queue job failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  function queueRecognition(meetingId: string, speaker: string, pcm: Buffer, startedAt: Date): void {
    unsaved += 1;
    enqueue(async () => {
      try {
        await recognise(meetingId, speaker, pcm, startedAt);
      } finally {
        unsaved -= 1;
      }
    });
  }

  /** Writes the end marker of a meeting. A failure is logged: the meeting then stays open, as before. */
  function endMeeting(meetingId: string): void {
    closingMeetings.delete(meetingId);
    try {
      markEnded(meetingId);
    } catch (error) {
      deps.log(`discord voice meeting ${meetingId} not marked ended: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Turns the followed users' speech on the connection into utterances. Returns the function that closes the open ones:
   * their recognitions are queued at once, so the caller can queue the meeting end after them.
   */
  function listenForSpeech(conn: VoiceConn, meetingId: string): () => void {
    const open = new Map<string, () => void>();
    conn.onSpeakingStart((userId) => {
      if (!followed.has(userId) || open.has(userId)) return;
      const decoder = libs.createDecoder();
      let pcm: Buffer[] = [];
      let bytes = 0;
      let startedAt = new Date();
      let closed = false;
      const cut = (): void => {
        queueRecognition(meetingId, userId, Buffer.concat(pcm), startedAt);
        pcm = [];
        bytes = 0;
        startedAt = new Date();
      };
      // Closes the utterance once, whichever comes first: silence, a failed stream or the connection being dropped.
      // A stream that ends later changes nothing.
      const close = (): void => {
        if (closed) return;
        closed = true;
        open.delete(userId);
        cut();
        decoder.destroy();
      };
      open.set(userId, close);
      conn.listen(
        userId,
        (packet) => {
          if (closed) return;
          try {
            const decoded = decoder.decode(packet);
            pcm.push(decoded);
            bytes += decoded.length;
            if (bytes >= MAX_UTTERANCE_BYTES) cut();
          } catch (error) {
            deps.log(`discord voice packet dropped: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        close,
        (message) => deps.log(`discord voice receive failed: ${message}`),
      );
    });
    return () => {
      for (const close of [...open.values()]) close();
    };
  }

  /** Joins are queued per guild: each one leaves the connection the guild still holds, so none is left running. */
  function joinChannel(guildId: string, channelId: string): Promise<JoinResult> {
    if (botUserId === null) return Promise.resolve<JoinResult>({ status: 'refused', reason: 'gateway-not-ready' });
    if (!allowed.has(channelId)) return Promise.resolve<JoinResult>({ status: 'refused', reason: 'channel-not-allowed' });
    const epoch = epochOf(guildId);
    const previous = pendingJoins.get(guildId)?.done ?? Promise.resolve();
    const result = previous.then(() => joinConnection(guildId, channelId, epoch));
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    pendingJoins.set(guildId, { channelId, epoch, done });
    void done.then(() => {
      if (pendingJoins.get(guildId)?.done === done) pendingJoins.delete(guildId);
    });
    return result;
  }

  function epochOf(guildId: string): number {
    return guildEpoch.get(guildId) ?? 0;
  }

  /** True when a join of this channel is in flight and no leave or stop has cancelled it since. */
  function joinPending(guildId: string, channelId: string): boolean {
    const pending = pendingJoins.get(guildId);
    return pending !== undefined && pending.channelId === channelId && pending.epoch === epochOf(guildId);
  }

  async function joinConnection(guildId: string, channelId: string, epoch: number): Promise<JoinResult> {
    // A join cancelled while it waited its turn never reaches the library: it would enter the channel for nothing.
    if (epochOf(guildId) !== epoch) return { status: 'refused', reason: 'cancelled' };
    dropConnection(guildId);
    try {
      const conn = await libs.voice.join({
        guildId,
        channelId,
        adapterCreator: adapterFor(guildId),
        readyTimeoutMs: READY_TIMEOUT_MS,
      });
      if (epochOf(guildId) !== epoch) {
        // /vc leave or stop came after this join was requested: the connection is dropped as soon as it is ready.
        adapters.delete(guildId);
        conn.destroy();
        return { status: 'refused', reason: 'cancelled' };
      }
      // One meeting per connection: a later join of the same channel starts a new transcript instead of appending to this one.
      connectionSeq += 1;
      const meetingId = `${meetingIdFor(channelId)}-${Date.now().toString(36)}-${connectionSeq.toString(36)}`;
      connections.set(guildId, { channelId, meetingId, conn, closeOpen: listenForSpeech(conn, meetingId) });
      deps.log(`discord voice joined channel ${channelId} in guild ${guildId}; meeting id ${meetingId}`);
      return { status: 'joined', guildId, channelId, meetingId };
    } catch (error) {
      adapters.delete(guildId);
      deps.log(`discord voice join failed in guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`);
      return { status: 'refused', reason: 'join-failed' };
    }
  }

  /**
   * Forgets the guild's connection and destroys it. Its open utterances are closed first, so their recognitions are
   * queued before the meeting ends. The end is queued after those recognitions, or written at once when `endNow`.
   * A connection the library already dropped throws; that is logged.
   */
  function destroyConnection(guildId: string, entry: VoiceConnectionEntry, endNow = false): void {
    connections.delete(guildId);
    adapters.delete(guildId);
    entry.closeOpen();
    try {
      entry.conn.destroy();
    } catch (error) {
      deps.log(`discord voice connection in guild ${guildId} was already gone: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The meeting ends after the recognitions queued so far have written their lines, so the last line is not refused.
    if (endNow) {
      endMeeting(entry.meetingId);
    } else {
      closingMeetings.add(entry.meetingId);
      enqueue(() => endMeeting(entry.meetingId));
    }
  }

  /** Drops the guild's connection, if it holds one. */
  function dropConnection(guildId: string): boolean {
    const entry = connections.get(guildId);
    if (!entry) return false;
    destroyConnection(guildId, entry);
    return true;
  }

  /** Invalidates the guild's joins in flight or queued: each drops its connection once ready. True when one was pending. */
  function cancelJoins(guildId: string): boolean {
    guildEpoch.set(guildId, epochOf(guildId) + 1);
    return pendingJoins.has(guildId);
  }

  function leaveChannel(guildId: string): boolean {
    const joining = cancelJoins(guildId);
    return dropConnection(guildId) || joining;
  }

  function rememberVoiceState(guildId: string, userId: string, channelId: string | null): void {
    const states = voiceStates.get(guildId) ?? new Map<string, string>();
    if (channelId) states.set(userId, channelId);
    else states.delete(userId);
    voiceStates.set(guildId, states);
  }

  /**
   * Creates or overwrites this one command by name. A bulk PUT would replace every command of the application in the
   * guild, so other commands registered there would be deleted at each start.
   */
  async function registerVcCommand(appId: string, guildId: string): Promise<void> {
    try {
      await rest.postAsBot(`/applications/${appId}/guilds/${guildId}/commands`, VC_COMMAND);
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
      return answer(entry ? `Connected to voice channel ${entry.channelId}. Meeting id: ${entry.meetingId}.` : 'Not in a voice channel.');
    }
    if (sub === 'leave') {
      const entry = connections.get(guildId);
      const joining = pendingJoins.get(guildId);
      leaveChannel(guildId);
      if (entry) return answer(`Left voice channel ${entry.channelId}.`);
      if (joining) return answer(`Cancelled the join of voice channel ${joining.channelId}.`);
      return answer('Not in a voice channel.');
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

  /** Joins the channel when a followed user has just entered an allowed channel that the bot is not in or joining. */
  function autoJoinIfEntered(guildId: string, userId: string, channelId: string | null, previous: string | undefined): void {
    if (
      config.autoJoin &&
      followed.has(userId) &&
      channelId &&
      channelId !== previous &&
      allowed.has(channelId) &&
      connections.get(guildId)?.channelId !== channelId &&
      !joinPending(guildId, channelId)
    ) {
      void joinChannel(guildId, channelId);
    }
  }

  shard.onDispatch((event) => {
    if (event.t === 'READY') {
      const ready = event.d as { user: { id: string }; application: { id: string } };
      botUserId = ready.user.id;
      applicationId = ready.application.id;
    } else if (event.t === 'GUILD_CREATE') {
      // The guild carries the voice states of its members already in a channel: remember them, as later updates do.
      const guild = event.d as { id: string; voice_states?: Array<{ user_id: string; channel_id: string | null }> };
      if (applicationId !== null) void registerVcCommand(applicationId, guild.id);
      for (const state of guild.voice_states ?? []) {
        const previous = voiceStates.get(guild.id)?.get(state.user_id);
        rememberVoiceState(guild.id, state.user_id, state.channel_id);
        autoJoinIfEntered(guild.id, state.user_id, state.channel_id, previous);
      }
    } else if (event.t === 'INTERACTION_CREATE') {
      handleInteraction(event.d as InteractionPayload).catch((error: unknown) => {
        deps.log(`discord voice command failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } else if (event.t === 'VOICE_SERVER_UPDATE') {
      const data = event.d as VoiceServerUpdate;
      adapters.get(data.guild_id)?.onVoiceServerUpdate(data);
    } else if (event.t === 'VOICE_STATE_UPDATE') {
      const data = event.d as VoiceStateUpdate;
      const previous = data.guild_id ? voiceStates.get(data.guild_id)?.get(data.user_id) : undefined;
      if (data.guild_id) rememberVoiceState(data.guild_id, data.user_id, data.channel_id);
      if (data.user_id === botUserId) {
        adapters.get(data.guild_id ?? '')?.onVoiceStateUpdate(data);
        // The bot was disconnected or moved by someone else: the connection held for the guild is no longer in that channel.
        const entry = data.guild_id ? connections.get(data.guild_id) : undefined;
        if (data.guild_id && entry && entry.channelId !== data.channel_id) destroyConnection(data.guild_id, entry);
      } else if (data.guild_id) {
        autoJoinIfEntered(data.guild_id, data.user_id, data.channel_id, previous);
      }
    }
  });

  try {
    await shard.connect();
  } catch (error) {
    try {
      await shard.destroy();
    } catch (destroyError) {
      deps.log(`discord voice gateway stop failed: ${destroyError instanceof Error ? destroyError.message : String(destroyError)}`);
    }
    throw error;
  }
  return {
    joinChannel,
    leaveChannel,
    meetingId: (guildId) => connections.get(guildId)?.meetingId ?? null,
    connections: () => [...connections].map(([guildId, entry]) => ({ guildId, channelId: entry.channelId })),
    // Shutdown does not wait: the meetings are marked ended at once, and the lines not yet recognised are dropped and counted in the log.
    stop: () => {
      try {
        for (const guildId of [...pendingJoins.keys()]) cancelJoins(guildId);
        for (const [guildId, entry] of [...connections]) destroyConnection(guildId, entry, true);
        for (const meetingId of [...closingMeetings]) endMeeting(meetingId);
        // Logged here, before the process exits: a recognition still running then never writes its line.
        if (unsaved > 0) deps.log(`discord voice stopped with ${unsaved} utterance(s) not yet written; they are dropped`);
      } finally {
        void Promise.resolve(shard.destroy()).catch((error: unknown) => {
          deps.log(`discord voice gateway stop failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    },
  };
}

/** The Discord libraries, the Opus decoder and the speech-to-text of src/voice, loaded on first use. */
export function productionDeps(): DiscordVoiceDeps {
  return {
    loadLibs: loadDiscordLibs,
    transcribe: async (wavPath, lang) => {
      // Same refusal as transcribeRecording in src/notifications/reply-listener.ts: a recording goes to a remote
      // recognizer only when external models are allowed. The error is logged per utterance by recognise; nothing retries it.
      const url = process.env.OMC_VOICE_STT_URL?.trim();
      if (!process.env.OMC_VOICE_STT_CMD?.trim() && url && !isLoopbackJevEndpoint(url) && getSecurityConfig().disableExternalLLM) {
        throw new Error('disableExternalLLM is set, so the recording is not sent to OMC_VOICE_STT_URL');
      }
      const { transcribe } = await import('../voice/stt.js');
      return (await transcribe(wavPath, { lang })).text;
    },
    log: (message) => {
      process.stderr.write(`${message}\n`);
    },
  };
}

/** Transport of the REST client. Tests pass a fake; production leaves the library default in place. */
export type RestTransport = NonNullable<Partial<RESTOptions>['makeRequest']>;

/**
 * The four packages of the Discord voice channel are not part of the default install, and @discordjs/voice needs Node
 * 22.12 or newer. A missing package fails with one message that names all four and the install command for them.
 */
async function importDiscordPackages() {
  try {
    return await Promise.all([
      import('@discordjs/ws'),
      import('@discordjs/rest'),
      import('@discordjs/voice'),
      import('opusscript'),
    ]);
  } catch (error) {
    throw new Error(
      `Discord voice channel needs @discordjs/voice 0.19 on Node 22.12 or newer, with @discordjs/ws, @discordjs/rest and opusscript; none of them is part of the default install. Install all four in the OMC package directory with "npm install @discordjs/voice@0.19.2 @discordjs/ws@2.0.4 @discordjs/rest@2.6.3 opusscript@0.1.1": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function loadDiscordLibs(makeRequest?: RestTransport): Promise<DiscordLibs> {
  // The key is left out when there is no transport: an undefined value would replace the library default.
  const restOptions = makeRequest ? { version: '10' as const, makeRequest } : { version: '10' as const };
  const [ws, rest, voice, opus] = await importDiscordPackages();
  return {
    createShard: (token) => {
      // One shard serves the documented single-shard scope, and every voice payload goes to shard 0.
      const manager = new ws.WebSocketManager({
        token,
        intents: GUILDS_INTENT | GUILD_VOICE_STATES_INTENT,
        rest: new rest.REST(restOptions).setToken(token),
        shardCount: 1,
        shardIds: [0],
      });
      const errorListeners: Array<(message: string) => void> = [];
      const reportError = (kind: string, error: unknown, shardId: number): void => {
        const message = `discord voice gateway ${kind} (shard ${shardId}): ${error instanceof Error ? error.message : String(error)}`;
        for (const listener of errorListeners) listener(message);
      };
      // AsyncEventEmitter rethrows an unhandled error event, so both gateway error events need a listener before connect.
      manager.on(ws.WebSocketShardEvents.Error, (error: Error, shardId: number) => reportError('error', error, shardId));
      manager.on(ws.WebSocketShardEvents.SocketError, (error: Error, shardId: number) => reportError('socket error', error, shardId));
      return {
        connect: () => manager.connect(),
        send: (shardId, payload) => manager.send(shardId, payload as Parameters<typeof manager.send>[1]),
        onDispatch: (listener) => {
          manager.on(ws.WebSocketShardEvents.Dispatch, (payload) => listener({ t: payload.t, d: payload.d }));
        },
        onError: (listener) => {
          errorListeners.push(listener);
        },
        destroy: () => manager.destroy(),
      };
    },
    createRest: (token) => {
      const client = new rest.REST(restOptions).setToken(token);
      return {
        put: (path, body) => client.put(path, { body }),
        // Interaction answers and their webhook edits are authorised by the interaction token.
        postAsBot: (path, body) => client.post(path, { body }),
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
          listen: (userId, onPacket, onEnd, onError) => {
            const stream = connection.receiver.subscribe(userId, {
              end: { behavior: voice.EndBehaviorType.AfterSilence, duration: SILENCE_END_MS },
            });
            // A failed stream ends the utterance like silence does; the guard keeps the end from running twice.
            let ended = false;
            const finish = (): void => {
              if (ended) return;
              ended = true;
              onEnd();
            };
            stream.on('data', (packet: Buffer) => onPacket(packet));
            stream.once('end', finish);
            stream.once('close', finish);
            stream.on('error', (error: Error) => {
              onError(error.message);
              finish();
            });
          },
          destroy: () => connection.destroy(),
        };
      },
    },
    createDecoder: () => {
      const OpusScript = opus.default;
      const decoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
      return { decode: (packet) => decoder.decode(packet), destroy: () => decoder.delete() };
    },
  };
}
