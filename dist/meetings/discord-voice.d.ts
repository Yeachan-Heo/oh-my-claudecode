/**
 * Discord voice channel for meetings. One gateway shard carries the bot's voice state and the /vc application command.
 * Each joined guild gets a voice connection whose adapter is fed from the VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE
 * dispatches. The speech of the followed users is decoded from Opus, written as one WAV file, recognised with the
 * speech-to-text of src/voice, and appended to the meeting transcript (transcript.ts) under the meeting id that /vc join and /vc status report.
 *
 * Off unless OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1. The Discord libraries and the speech modules load only after that
 * check, so with the switch unset nothing is imported. One shard serves bots in fewer than 2500 guilds.
 */
import type { DiscordGatewayAdapterCreator } from '@discordjs/voice';
import type { RESTOptions } from '@discordjs/rest';
/** The guild application command. Subcommands: join (the caller's voice channel), leave, status. */
export declare const VC_COMMAND: {
    readonly name: "vc";
    readonly description: "Meeting voice channel";
    readonly type: 1;
    readonly options: readonly [{
        readonly type: 1;
        readonly name: "join";
        readonly description: "Join the voice channel you are in";
    }, {
        readonly type: 1;
        readonly name: "leave";
        readonly description: "Leave the voice channel of this server";
    }, {
        readonly type: 1;
        readonly name: "status";
        readonly description: "Show the voice channel connection";
    }];
};
export type AdapterCreator = DiscordGatewayAdapterCreator;
export interface GatewayEvent {
    t: string;
    d: unknown;
}
/** The gateway side: what the voice channel needs from a shard. The @discordjs/ws manager is wrapped to this. */
export interface GatewayShard {
    connect(): Promise<void>;
    send(shardId: number, payload: {
        op: number;
        d: unknown;
    }): unknown;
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
export type JoinResult = {
    status: 'joined';
    guildId: string;
    channelId: string;
    meetingId: string;
} | {
    status: 'refused';
    reason: 'gateway-not-ready' | 'channel-not-allowed' | 'join-failed' | 'cancelled';
};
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
export declare function discordVoiceEnabled(): boolean;
export declare function meetingIdFor(channelId: string): string;
/**
 * The channel settings from OMC_DISCORD_VOICE_* and the authorized users of the notification config.
 * Unset values are off: no autoJoin, no followed users and no allowed channels.
 */
export declare function discordVoiceConfigFromEnv(env: NodeJS.ProcessEnv, authorizedUserIds: string[], token: string): DiscordVoiceConfig;
/**
 * Opens the gateway shard and returns the session. Returns null, and loads nothing, when the switch is off.
 * Join requests are refused until the shard has sent READY, because the bot's own user id and the application id
 * come from READY.
 */
export declare function startDiscordVoice(config: DiscordVoiceConfig, deps?: DiscordVoiceDeps): Promise<DiscordVoiceSession | null>;
/** The Discord libraries, the Opus decoder and the speech-to-text of src/voice, loaded on first use. */
export declare function productionDeps(): DiscordVoiceDeps;
/** Transport of the REST client. Tests pass a fake; production leaves the library default in place. */
export type RestTransport = NonNullable<Partial<RESTOptions>['makeRequest']>;
export declare function loadDiscordLibs(makeRequest?: RestTransport): Promise<DiscordLibs>;
