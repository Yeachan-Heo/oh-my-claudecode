/**
 * One message or change in a chat, as a source reports it. Every source (iMessage through Photon, Slack channels,
 * a replay file) turns its own events into this shape, so the windows and the notes do not depend on the transport.
 */
export type ChatEventKind = 'message' | 'edit' | 'unsend' | 'reaction' | 'unreaction';
export interface ChatEvent {
    /** Stable id of the chat inside its source: an iMessage chat GUID or a Slack channel id. */
    chatId: string;
    /** Display name of the chat. Empty when the source cannot name it, and such a chat is not written. */
    chatName: string;
    /** Slack thread root timestamp; windows are kept apart per thread. Absent for top-level messages. */
    thread?: string;
    /** Sender address, "me" for the observer's own account, or a Slack user id. */
    author: string;
    /** Event time in epoch milliseconds. */
    ts: number;
    /** Message text, the reaction word for a reaction, or the new text for an edit. */
    text: string;
    kind: ChatEventKind;
    /** Id of this message, or of this event for changes that do not name a message. */
    id: string;
    /** For edit, unsend, reaction and unreaction: the id of the message they change. */
    targetId?: string;
    /** True for a one-to-one chat; those are skipped unless the observer is asked for them. */
    direct: boolean;
    /**
     * Set by a source on an event of a history read that comes after the live run started: the channel's history was not
     * read yet when the run went live. The observer hands its window over as a history read.
     */
    history?: boolean;
}
/**
 * A source of chat events. `start` resolves when the source has stopped, and `stop` ends it. A source with a history to
 * read calls `onCaughtUp` once that history is delivered; the events after it are live.
 */
export interface ChatSource {
    readonly id: string;
    start(onEvent: (event: ChatEvent) => void, onCaughtUp?: () => void): Promise<void>;
    stop(): Promise<void>;
}
