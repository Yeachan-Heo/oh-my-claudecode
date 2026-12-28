import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { displayName } from '../render.js';
import { PhotonCloudError } from './imessage-cloud.js';
/** The SDK's entry point, from the install beside the config or from the module path. */
export async function loadPhotonSdk(installDir) {
    const local = join(installDir, 'node_modules', '@photon-ai', 'advanced-imessage', 'dist', 'grpc.js');
    if (existsSync(local))
        return await import(pathToFileURL(local).href);
    const bare = '@photon-ai/advanced-imessage/grpc';
    try {
        return await import(bare);
    }
    catch {
        throw new Error(`The Photon iMessage SDK is not installed. Install @photon-ai/advanced-imessage into ${installDir}.`);
    }
}
const REACTION_WORDS = {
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
export function attachmentLabel(attachment) {
    if (attachment.isHidden)
        return null;
    if (attachment.isSticker)
        return 'sticker';
    const mime = attachment.mimeType ?? '';
    if (mime.startsWith('image/'))
        return 'photo';
    if (mime.startsWith('video/'))
        return 'video';
    if (mime.startsWith('audio/'))
        return 'voice note';
    return attachment.fileName ? `file: ${attachment.fileName}` : 'file';
}
function mapEvent(raw, base) {
    switch (raw.type) {
        case 'message.received': {
            const message = raw.message;
            // Tapbacks come as their own events, and system rows carry no speech.
            if (!message || message.reaction || message.isSystemMessage || message.isServiceMessage)
                return null;
            const labels = (message.content.attachments ?? []).map(attachmentLabel).filter((label) => label !== null);
            const text = [message.content.text ?? '', ...labels.map(label => `[${label}]`)].filter(part => part.length > 0).join(' ');
            return text ? { ...base, id: message.guid, text, kind: 'message' } : null;
        }
        case 'message.edited':
            return raw.messageGuid ? changeOf(raw.messageGuid, base, 'edit', raw.content?.text ?? '') : null;
        case 'message.unsent':
            return raw.messageGuid ? changeOf(raw.messageGuid, base, 'unsend', '') : null;
        case 'message.reactionAdded':
        case 'message.reactionRemoved': {
            if (!raw.messageGuid || !raw.reaction)
                return null;
            const kind = raw.type === 'message.reactionAdded' ? 'reaction' : 'unreaction';
            const word = REACTION_WORDS[raw.reaction.kind] ?? `reacted ${raw.reaction.kind} to`;
            return changeOf(raw.messageGuid, base, kind, word);
        }
        default:
            return null;
    }
}
function changeOf(targetId, base, kind, text) {
    return { ...base, id: `${targetId}:${kind}:${base.ts}:${base.author}`, targetId, text, kind };
}
/** A one-to-one chat has no name of its own: it is named after the other party, without the full number. */
function directName(chat, raw) {
    const peer = chat.participants?.[0]?.address ?? (raw.isFromMe ? '' : raw.actor?.address ?? '');
    return peer ? `Direct chat with ${displayName(peer, {})}` : 'Direct chat';
}
export class ImessageSource {
    options;
    id = 'imessage';
    clients = [];
    chats = new Map();
    stopped = false;
    abort = new AbortController();
    recent = new Set();
    constructor(options) {
        this.options = options;
    }
    /** Listens until `stop()`. A dropped stream is reconnected; a fatal credential or line error is thrown. */
    async start(onEvent) {
        let wait = this.options.retryMs ?? 1000;
        while (!this.stopped) {
            const startedAt = Date.now();
            try {
                await this.runOnce(onEvent);
                if (this.stopped)
                    return;
                this.options.log('The Photon stream ended; reconnecting.');
            }
            catch (error) {
                if (this.stopped)
                    return;
                if (error instanceof PhotonCloudError && error.fatal)
                    throw error;
                const reason = error instanceof Error ? error.message : String(error);
                this.options.log(`The Photon stream dropped (${reason}); reconnecting in ${Math.round(wait / 1000)}s.`);
            }
            finally {
                await this.closeClients();
            }
            if (this.stopped)
                return;
            // A stream that ran for a minute was healthy: the next wait starts from the first value again.
            if (Date.now() - startedAt >= 60_000)
                wait = this.options.retryMs ?? 1000;
            try {
                await delay(wait, undefined, { signal: this.abort.signal });
            }
            catch {
                return;
            }
            wait = Math.min(wait * 2, MAX_RECONNECT_MS);
        }
    }
    async stop() {
        this.stopped = true;
        this.abort.abort();
        await this.closeClients();
    }
    async runOnce(onEvent) {
        const configs = typeof this.options.lines === 'function' ? await this.options.lines() : this.options.lines;
        if (configs.length === 0) {
            throw new PhotonCloudError('No Photon iMessage line is set up. Run: omc observe setup imessage', undefined, true);
        }
        if (this.stopped)
            return;
        this.clients = configs.map(config => this.options.sdk.createGrpcClient({ address: config.address, token: config.token, tls: true }));
        this.options.log(`Listening for iMessage group chat messages on ${configs.map(config => config.label ?? config.address).join(', ')}.`);
        await Promise.all(this.clients.map(client => this.consume(client, onEvent)));
    }
    async consume(client, onEvent) {
        for await (const raw of client.messages.subscribeEvents()) {
            // One malformed event is logged and skipped; it must not tear down the streams of the other lines.
            try {
                const event = await this.toChatEvent(client, raw);
                if (event && this.remember(event))
                    onEvent(event);
            }
            catch (error) {
                if (error instanceof PhotonCloudError)
                    throw error;
                this.options.log(`Skipped an event that could not be read: ${error instanceof Error ? error.message : String(error)}.`);
            }
        }
        // A stream that ends by itself is a dropped one: throwing reconnects every line, not only this one.
        if (!this.stopped)
            throw new Error('the stream ended');
    }
    /** Two lines of one project can deliver the same event; only its first delivery is kept. */
    remember(event) {
        const key = [event.chatId, event.kind, event.id, event.ts, event.author].join('|');
        if (this.recent.has(key))
            return false;
        this.recent.add(key);
        if (this.recent.size > RECENT_EVENTS) {
            const [oldest] = this.recent;
            if (oldest !== undefined)
                this.recent.delete(oldest);
        }
        return true;
    }
    async toChatEvent(client, raw) {
        const chat = await this.chatOf(client, raw.chatGuid);
        // A chat that cannot be read is dropped: whether it is a one-to-one chat is then unknown.
        if (!chat)
            return null;
        const direct = !chat.isGroup;
        if (direct && !this.options.includeDirect)
            return null;
        const base = {
            chatId: raw.chatGuid,
            chatName: chat.displayName || (direct ? directName(chat, raw) : ''),
            author: raw.isFromMe ? 'me' : raw.actor?.address ?? '',
            ts: raw.occurredAt.getTime(),
            direct,
        };
        return mapEvent(raw, base);
    }
    async chatOf(client, guid) {
        const known = this.chats.get(guid);
        if (known)
            return known;
        try {
            const chat = await client.chats.get(guid);
            // A group without a name is asked again on the next event: its name may be set later.
            if (chat.displayName || !chat.isGroup)
                this.chats.set(guid, chat);
            return chat;
        }
        catch (error) {
            // Not cached: the next event of this chat asks again.
            this.options.log(`Could not read a chat's details: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }
    async closeClients() {
        const clients = this.clients.splice(0);
        await Promise.allSettled(clients.map(client => client.close()));
    }
}
