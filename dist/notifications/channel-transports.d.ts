export interface HttpRequest {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
    url: string;
    headers: Record<string, string>;
    body?: string;
    /** Raw bytes of a file upload. Sent in place of body. */
    bytes?: Uint8Array;
}
export interface HttpResponse {
    status: number;
    body: string;
}
export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;
export type ChannelPlatform = 'telegram' | 'discord-bot' | 'slack-bot';
/** One chat that a stream writes to. Message ids are the platform's ids, as strings. */
export interface ChannelDestination {
    platform: ChannelPlatform;
    /** Longest message the platform takes, in characters; a text block is cut to it. */
    textLimit: number;
    /** `silent` asks for no notification on the chat's side; only Telegram takes the flag. */
    sendText(text: string, silent: boolean): Promise<string>;
    editText(messageId: string, text: string): Promise<void>;
    deleteText(messageId: string): Promise<void>;
    /** Typing indicator; absent where the platform has none. */
    typing?(): Promise<void>;
}
/** A chat API call that did not succeed. The message holds the platform's description, never a token. */
export declare class ChannelApiError extends Error {
}
/** Telegram over https with the dispatcher's options; everything else over fetch. */
export declare const defaultChannelHttp: HttpClient;
/** Slack text with the characters its mrkdwn parser reads as markup or as a mention escaped. */
export declare function slackEscape(text: string): string;
/** A Telegram destination for one chat. Drafts are sent silently and the chat is not pinged for each edit; text blocks ping. */
export declare function telegramDestination(config: {
    botToken: string;
    chatId: string;
}, http: HttpClient): ChannelDestination;
/** A Discord destination for one channel. Mentions in the text never ping. */
export declare function discordDestination(config: {
    botToken: string;
    channelId: string;
}, http: HttpClient): ChannelDestination;
/** A Slack destination for one channel. Slack has no typing action here, so none is sent. */
export declare function slackDestination(config: {
    botToken: string;
    channelId: string;
}, http: HttpClient): ChannelDestination;
