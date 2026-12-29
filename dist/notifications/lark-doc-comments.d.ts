/**
 * Comments of cloud documents as inbox events of kind "doc_comment". Every reply of a comment is one event, keyed by its
 * reply id, so a repeated read adds nothing. Only replies by an authorized open_id are taken. The event keeps the id of
 * its comment, which `docs reply` answers.
 */
import { type DocComment, type FeishuDomain } from "./feishu.js";
import { type CapturedLarkEvent, type LarkInboxItem } from "./lark-inbox.js";
/**
 * The inbox events of the authorized replies in a list of comments. `chatId` holds the document token; Lark reports
 * the comment create time in seconds, so it is stored in milliseconds like the message events.
 */
export declare function docCommentEvents(options: {
    route: string;
    fileToken: string;
    comments: DocComment[];
    authorizedOpenIds: string[];
}): CapturedLarkEvent[];
/** Reads the comments of one document and writes the new authorized replies to the inbox. Returns the count written. */
export declare function syncDocComments(options: {
    stateDir: string;
    route: string;
    domain: FeishuDomain;
    token: string;
    fileToken: string;
    fileType: string;
    authorizedOpenIds: string[];
}): Promise<number>;
/**
 * Adds a reply to a comment and reads the comment back. `verified` is true only when the reply id is found in the
 * comment's replies. A failed readback keeps the reply id and says why, so the caller never sends the reply again.
 */
export declare function replyDocCommentVerified(options: {
    domain: FeishuDomain;
    token: string;
    fileToken: string;
    fileType: string;
    commentId: string;
    text: string;
}): Promise<{
    replyId: string;
    verified: boolean;
    readbackError?: string;
}>;
/**
 * Whether a reply with this id is on the comment now. A failed read throws: the caller then sends nothing, so a reply
 * that may be there is never sent twice.
 */
export declare function docCommentReplyVisible(options: {
    domain: FeishuDomain;
    token: string;
    fileToken: string;
    fileType: string;
    commentId: string;
    replyId: string;
}): Promise<boolean>;
/**
 * Replies to the comment of a doc_comment item. The item moves captured -> processing -> replied and becomes acked once
 * the reply reads back. An item whose reply was sent but not verified stays replied, and a second reply to it is refused.
 */
export declare function replyDocItem(options: {
    stateDir: string;
    route: string;
    messageId: string;
    domain: FeishuDomain;
    token: string;
    fileType: string;
    text: string;
}): Promise<LarkInboxItem>;
