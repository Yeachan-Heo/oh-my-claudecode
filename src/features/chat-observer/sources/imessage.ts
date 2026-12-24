import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { ChatEvent, ChatEventKind, ChatSource } from '../types.js';
import { displayName } from '../render.js';
import { PhotonCloudError } from './imessage-cloud.js';

/**
 * Chat events from a Photon iMessage line over the Photon SDK's gRPC client. The SDK is not a dependency of OMC: it is
 * installed beside the observer's config and passed in as a factory parameter, so tests pass a fake. The event shapes
 * follow the claude-mem iMessage observer (src/integrations/imessage-observer/photon-source.ts, Apache-2.0).
 * The observer only reads; it never sends, reacts or changes a group.
 */

export interface PhotonAttachment {
  fileName?: string;
  mimeType?: string;
  isSticker?: boolean;
  isHidden?: boolean;
}

export interface PhotonEvent {
  type: string;
  chatGuid: string;
  isFromMe: boolean;
  occurredAt: Date;
  actor?: { address: string };
  message?: {
    guid: string;
    content: { text?: string; attachments?: PhotonAttachment[] };
    reaction?: unknown;
    isSystemMessage?: boolean;
    isServiceMessage?: boolean;
  };
  messageGuid?: string;
  content?: { text?: string };
  reaction?: { kind: string };
}

export interface PhotonChat {
  guid: string;
  displayName: string;
  isGroup: boolean;
  participants?: Array<{ address: string }>;
}

export type PhotonToken = string | (() => Promise<string>);

export interface PhotonLineConfig {
  address: string;
  token: PhotonToken;
  /** How the line is named in logs, for example its phone number. */
  label?: string;
}

export interface PhotonClient {
  messages: { subscribeEvents(): AsyncIterable<PhotonEvent> };
  chats: { get(guid: string): Promise<PhotonChat> };
  close(): Promise<void>;
}

export interface PhotonSdk {
  createGrpcClient(options: { address: string; token: PhotonToken; tls: boolean }): PhotonClient;
}

/** The SDK's entry point, from the install beside the config or from the module path. */
export async function loadPhotonSdk(installDir: string): Promise<PhotonSdk> {
  const local = join(installDir, 'node_modules', '@photon-ai', 'advanced-imessage', 'dist', 'grpc.js');
  if (existsSync(local)) return await import(pathToFileURL(local).href) as PhotonSdk;
  const bare = '@photon-ai/advanced-imessage/grpc';
  try {
    return await import(bare) as PhotonSdk;
  } catch {
    throw new Error(`The Photon iMessage SDK is not installed. Install @photon-ai/advanced-imessage into ${installDir}.`);
  }
}

const REACTION_WORDS: Record<string, string> = {
  love: 'loved',
  like: 'liked',
  dislike: 'disliked',
  laugh: 'laughed at',
  emphasize: 'emphasized',
  question: 'questioned',
};

const MAX_RECONNECT_MS = 60_000;
/** How many delivered events are remembered, so a second line of the same project does not deliver them again. */
const RECENT_EVENTS = 1000;

export function attachmentLabel(attachment: PhotonAttachment): string | null {
  if (attachment.isHidden) return null;
  if (attachment.isSticker) return 'sticker';
  const mime = attachment.mimeType ?? '';
  if (mime.startsWith('image/')) return 'photo';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'voice note';
  return attachment.fileName ? `file: ${attachment.fileName}` : 'file';
}

interface Base {
  chatId: string;
  chatName: string;
  author: string;
  ts: number;
  direct: boolean;
}

function mapEvent(raw: PhotonEvent, base: Base): ChatEvent | null {
  switch (raw.type) {
    case 'message.received': {
      const message = raw.message;
      // Tapbacks come as their own events, and system rows carry no speech.
      if (!message || message.reaction || message.isSystemMessage || message.isServiceMessage) return null;
      const labels = (message.content.attachments ?? []).map(attachmentLabel).filter((label): label is string => label !== null);
      const text = [message.content.text ?? '', ...labels.map(label => `[${label}]`)].filter(part => part.length > 0).join(' ');
      return text ? { ...base, id: message.guid, text, kind: 'message' } : null;
    }
    case 'message.edited':
      return raw.messageGuid ? changeOf(raw.messageGuid, base, 'edit', raw.content?.text ?? '') : null;
    case 'message.unsent':
      return raw.messageGuid ? changeOf(raw.messageGuid, base, 'unsend', '') : null;
    case 'message.reactionAdded':
    case 'message.reactionRemoved': {
      if (!raw.messageGuid || !raw.reaction) return null;
      const kind: ChatEventKind = raw.type === 'message.reactionAdded' ? 'reaction' : 'unreaction';
      const word = REACTION_WORDS[raw.reaction.kind] ?? `reacted ${raw.reaction.kind} to`;
      return changeOf(raw.messageGuid, base, kind, word);
    }
    default:
      return null;
  }
}

function changeOf(targetId: string, base: Base, kind: ChatEventKind, text: string): ChatEvent {
  return { ...base, id: `${targetId}:${kind}:${base.ts}:${base.author}`, targetId, text, kind };
}

/** A one-to-one chat has no name of its own: it is named after the other party, without the full number. */
function directName(chat: PhotonChat, raw: PhotonEvent): string {
  const peer = chat.participants?.[0]?.address ?? (raw.isFromMe ? '' : raw.actor?.address ?? '');
  return peer ? `Direct chat with ${displayName(peer, {})}` : 'Direct chat';
}

export interface ImessageSourceOptions {
  sdk: PhotonSdk;
  /** The lines to listen on, or a function that finds them again after a dropped stream. */
  lines: PhotonLineConfig[] | (() => Promise<PhotonLineConfig[]>);
  includeDirect: boolean;
  log: (message: string) => void;
  /** First wait before reconnecting after a dropped stream; it doubles up to one minute. */
  retryMs?: number;
}

export class ImessageSource implements ChatSource {
  readonly id = 'imessage';
  private clients: PhotonClient[] = [];
  private readonly chats = new Map<string, PhotonChat>();
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly recent = new Set<string>();

  constructor(private readonly options: ImessageSourceOptions) {}

  /** Listens until `stop()`. A dropped stream is reconnected; a fatal credential or line error is thrown. */
  async start(onEvent: (event: ChatEvent) => void): Promise<void> {
    let wait = this.options.retryMs ?? 1000;
    while (!this.stopped) {
      const startedAt = Date.now();
      try {
        await this.runOnce(onEvent);
        if (this.stopped) return;
        this.options.log('The Photon stream ended; reconnecting.');
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof PhotonCloudError && error.fatal) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        this.options.log(`The Photon stream dropped (${reason}); reconnecting in ${Math.round(wait / 1000)}s.`);
      } finally {
        await this.closeClients();
      }
      if (this.stopped) return;
      // A stream that ran for a minute was healthy: the next wait starts from the first value again.
      if (Date.now() - startedAt >= 60_000) wait = this.options.retryMs ?? 1000;
      try {
        await delay(wait, undefined, { signal: this.abort.signal });
      } catch {
        return;
      }
      wait = Math.min(wait * 2, MAX_RECONNECT_MS);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    await this.closeClients();
  }

  private async runOnce(onEvent: (event: ChatEvent) => void): Promise<void> {
    const configs = typeof this.options.lines === 'function' ? await this.options.lines() : this.options.lines;
    if (configs.length === 0) {
      throw new PhotonCloudError('No Photon iMessage line is set up. Run: omc observe setup imessage', undefined, true);
    }
    if (this.stopped) return;
    this.clients = configs.map(config => this.options.sdk.createGrpcClient({ address: config.address, token: config.token, tls: true }));
    this.options.log(`Listening for iMessage group chat messages on ${configs.map(config => config.label ?? config.address).join(', ')}.`);
    await Promise.all(this.clients.map(client => this.consume(client, onEvent)));
  }

  private async consume(client: PhotonClient, onEvent: (event: ChatEvent) => void): Promise<void> {
    for await (const raw of client.messages.subscribeEvents()) {
      // One malformed event is logged and skipped; it must not tear down the streams of the other lines.
      try {
        const event = await this.toChatEvent(client, raw);
        if (event && this.remember(event)) onEvent(event);
      } catch (error) {
        if (error instanceof PhotonCloudError) throw error;
        this.options.log(`Skipped an event that could not be read: ${error instanceof Error ? error.message : String(error)}.`);
      }
    }
    // A stream that ends by itself is a dropped one: throwing reconnects every line, not only this one.
    if (!this.stopped) throw new Error('the stream ended');
  }

  /** Two lines of one project can deliver the same event; only its first delivery is kept. */
  private remember(event: ChatEvent): boolean {
    const key = [event.chatId, event.kind, event.id, event.ts, event.author].join('|');
    if (this.recent.has(key)) return false;
    this.recent.add(key);
    if (this.recent.size > RECENT_EVENTS) {
      const [oldest] = this.recent;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    return true;
  }

  private async toChatEvent(client: PhotonClient, raw: PhotonEvent): Promise<ChatEvent | null> {
    const chat = await this.chatOf(client, raw.chatGuid);
    // A chat that cannot be read is dropped: whether it is a one-to-one chat is then unknown.
    if (!chat) return null;
    const direct = !chat.isGroup;
    if (direct && !this.options.includeDirect) return null;
    const base: Base = {
      chatId: raw.chatGuid,
      chatName: chat.displayName || (direct ? directName(chat, raw) : ''),
      author: raw.isFromMe ? 'me' : raw.actor?.address ?? '',
      ts: raw.occurredAt.getTime(),
      direct,
    };
    return mapEvent(raw, base);
  }

  private async chatOf(client: PhotonClient, guid: string): Promise<PhotonChat | null> {
    const known = this.chats.get(guid);
    if (known) return known;
    try {
      const chat = await client.chats.get(guid);
      // A group without a name is asked again on the next event: its name may be set later.
      if (chat.displayName || !chat.isGroup) this.chats.set(guid, chat);
      return chat;
    } catch (error) {
      // Not cached: the next event of this chat asks again.
      this.options.log(`Could not read a chat's details: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async closeClients(): Promise<void> {
    const clients = this.clients.splice(0);
    await Promise.allSettled(clients.map(client => client.close()));
  }
}
