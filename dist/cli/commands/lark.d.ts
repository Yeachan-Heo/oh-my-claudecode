/**
 * omc lark: the owner's Lark provider (OMC_FEISHU_PROVIDER=1). The inbox commands read and answer events the daemon
 * captured; the credentials are the assistant app of OMC_FEISHU_APP_ID and OMC_FEISHU_APP_SECRET.
 */
export declare class LarkCliError extends Error {
    constructor(message: string);
}
/** omc lark inbox list --route <name>: the items of one route, oldest first, as JSON. */
export declare function larkInboxListCommand(route: string): Promise<number>;
/** omc lark inbox reply --route <name> --message <id> --text <text>: reply to a captured or processing item and verify it. */
export declare function larkInboxReplyCommand(options: {
    route: string;
    message: string;
    text: string;
}): Promise<number>;
/** omc lark inbox ack --route <name> --message <id>: acknowledge a replied item once its reply reads back. */
export declare function larkInboxAckCommand(options: {
    route: string;
    message: string;
}): Promise<number>;
/**
 * omc lark inbox catch-up --chat <id> --start <time> [--execute]: one page of the chat into the inbox of the route
 * <appId>-<chat>, the route the daemon writes for that chat. Pages are read on until one holds an authorized message.
 */
export declare function larkInboxCatchUpCommand(options: {
    chat: string;
    start: string;
    execute?: boolean;
}): Promise<number>;
/** omc lark docs sync --route <name> --file-token <token>: the new replies of one document by authorized open_ids. */
export declare function larkDocsSyncCommand(options: {
    route: string;
    fileToken: string;
    fileType?: string;
}): Promise<number>;
/**
 * omc lark docs reply --route <name> --message <id> --text <text>: reply to the comment of a doc_comment item. The item
 * is acked once the reply reads back; its comment id is the one `inbox list` shows.
 */
export declare function larkDocsReplyCommand(options: {
    route: string;
    message: string;
    fileType?: string;
    text: string;
}): Promise<number>;
/**
 * omc lark kanban sync --team <name> --app-token <token> --table-id <id>: the team tasks into a Base table. A missing team
 * is an error; so is any record that was not written, and then the first message is on stderr with exit code 1.
 */
export declare function larkKanbanSyncCommand(options: {
    team: string;
    appToken: string;
    tableId: string;
}): Promise<number>;
