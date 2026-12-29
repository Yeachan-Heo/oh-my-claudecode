/**
 * Actions of the message_channel tool. A configured chat (Telegram, Discord bot, Slack bot, or a chat adapter)
 * takes send, react and upload-file, addressed by `target`, which must be the chat the config names. A chat of a
 * source takes a reply, addressed by `chat_id`, only when the session emitted that chat id. A chat adapter takes send
 * only, when its OMC_<ID>=1 switch is set; the handoff gate does not apply to a send the model makes. Every call goes
 * through an HttpClient, so tests answer it at the HTTP level. Tokens come from the notification config, never from the
 * model.
 */
import type { HttpClient } from './channel-transports.js';
import type { NotificationConfig } from './types.js';
export type ChannelActionName = 'send' | 'react' | 'upload-file' | 'send-rich';
export interface ChannelActionRequest {
    action: ChannelActionName;
    channel: string;
    /** A chat of a source, named by the chat id that the source emitted in this session. */
    chat_id?: string;
    /** A configured chat: the Telegram chat id, or the Discord or Slack channel id. */
    target?: string;
    message?: string;
    replyTo?: string;
    messageId?: string;
    emoji?: string;
    remove?: boolean;
    /** Project file to upload. */
    media?: string;
    filename?: string;
    title?: string;
}
export interface ChannelActionDeps {
    config: NotificationConfig | null;
    http: HttpClient;
}
/** Sends `text` to a chat that the source emitted in this session. Returns a short result for the model. */
export type SourceReply = (chatId: string, text: string) => Promise<string>;
/** Registers the reply path of a source. A source without one refuses every reply. */
export declare function registerSourceReply(source: string, reply: SourceReply): void;
/** Records a chat id that a source emitted in this session. A reply is allowed only to a recorded chat. */
export declare function rememberEmittedChat(source: string, chatId: string): void;
/** Runs one action. Errors are thrown with a message that carries no token. */
export declare function runChannelAction(input: ChannelActionRequest, deps: ChannelActionDeps): Promise<string>;
/** Home Assistant has no chat: a reply is a persistent notification titled OMC. */
/** The Home Assistant channel is on with the tool group switch, or with the source named in the channel source list. */
export declare function homeassistantSwitchOn(env: NodeJS.ProcessEnv): boolean;
/**
 * A project file for an upload. It must lie inside the project, must not be a key or secret file, and must be a
 * regular file; with `limitBytes` it must not be larger. A refusal names the reason and reads nothing.
 */
export declare function projectFile(media: string | undefined, limitBytes?: number): {
    filePath: string;
    name: string;
    size: number;
};
