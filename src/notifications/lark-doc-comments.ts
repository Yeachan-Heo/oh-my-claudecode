/**
 * Comments of cloud documents as inbox events of kind "doc_comment". Every reply of a comment is one event, keyed by its
 * reply id, so a repeated read adds nothing. Only replies by an authorized open_id are taken. The event keeps the id of
 * its comment, which `docs reply` answers.
 */

import { listDocComments, replyDocComment, type DocComment, type DocCommentReply, type FeishuDomain } from "./feishu.js";
import { advanceItem, captureItem, markProcessing, readItem, type CapturedLarkEvent, type LarkInboxItem } from "./lark-inbox.js";

function replyText(reply: DocCommentReply): string {
  return (reply.content?.elements ?? []).map((element) => element.text_run?.text ?? "").join("");
}

/**
 * The inbox events of the authorized replies in a list of comments. `chatId` holds the document token; Lark reports
 * the comment create time in seconds, so it is stored in milliseconds like the message events.
 */
export function docCommentEvents(options: {
  route: string;
  fileToken: string;
  comments: DocComment[];
  authorizedOpenIds: string[];
}): CapturedLarkEvent[] {
  const events: CapturedLarkEvent[] = [];
  for (const comment of options.comments) {
    for (const reply of comment.reply_list?.replies ?? []) {
      const senderId = reply.user_id;
      if (senderId === undefined || !options.authorizedOpenIds.includes(senderId)) continue;
      events.push({
        kind: "doc_comment",
        messageId: `doc-${reply.reply_id}`,
        route: options.route,
        chatId: options.fileToken,
        senderId,
        text: replyText(reply),
        createTimeMs: Number(reply.create_time ?? 0) * 1000,
        commentId: comment.comment_id,
      });
    }
  }
  return events;
}

/** Reads the comments of one document and writes the new authorized replies to the inbox. Returns the count written. */
export async function syncDocComments(options: {
  stateDir: string;
  route: string;
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
  authorizedOpenIds: string[];
}): Promise<number> {
  const comments = await listDocComments(options);
  let captured = 0;
  for (const event of docCommentEvents({ ...options, comments })) {
    if (captureItem(options.stateDir, event)) captured++;
  }
  return captured;
}

/**
 * Adds a reply to a comment and reads the comment back. `verified` is true only when the reply id is found in the
 * comment's replies. A failed readback keeps the reply id and says why, so the caller never sends the reply again.
 */
export async function replyDocCommentVerified(options: {
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  text: string;
}): Promise<{ replyId: string; verified: boolean; readbackError?: string }> {
  const replyId = await replyDocComment(options);
  if (replyId === undefined) throw new Error("Lark did not return the id of the comment reply");
  try {
    const comments = await listDocComments(options);
    const verified = comments.some(
      (comment) =>
        comment.comment_id === options.commentId &&
        (comment.reply_list?.replies ?? []).some((reply) => reply.reply_id === replyId),
    );
    return { replyId, verified };
  } catch (error) {
    return { replyId, verified: false, readbackError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Whether a reply with this id is on the comment now. A failed read throws: the caller then sends nothing, so a reply
 * that may be there is never sent twice.
 */
export async function docCommentReplyVisible(options: {
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  replyId: string;
}): Promise<boolean> {
  const comments = await listDocComments({ domain: options.domain, token: options.token, fileToken: options.fileToken, fileType: options.fileType });
  return comments.some(
    (comment) =>
      comment.comment_id === options.commentId && (comment.reply_list?.replies ?? []).some((reply) => reply.reply_id === options.replyId),
  );
}

/**
 * Replies to the comment of a doc_comment item. The item moves captured -> processing -> replied and becomes acked once
 * the reply reads back. An item whose reply was sent but not verified stays replied, and a second reply to it is refused.
 */
export async function replyDocItem(options: {
  stateDir: string;
  route: string;
  messageId: string;
  domain: FeishuDomain;
  token: string;
  fileType: string;
  text: string;
}): Promise<LarkInboxItem> {
  const { stateDir, route, messageId, domain, token, fileType, text } = options;
  const existing = readItem(stateDir, route, messageId);
  if (existing === null) throw new Error(`no inbox item ${messageId} on route ${route}`);
  if (existing.kind !== "doc_comment" || existing.commentId === undefined) {
    throw new Error(`inbox item ${messageId} is a ${existing.kind}; only doc_comment items get a comment reply`);
  }
  let item: LarkInboxItem;
  if (existing.state === "replied" && existing.replyMessageId !== undefined) {
    // The reply was sent but did not read back: it is looked for first, so a reply that is there is acked, not sent again
    const visible = await docCommentReplyVisible({
      domain,
      token,
      fileToken: existing.chatId,
      fileType,
      commentId: existing.commentId,
      replyId: existing.replyMessageId,
    });
    if (visible) return advanceItem(stateDir, route, messageId, "replied", "acked");
    // It is not there: the item goes back to processing and the reply is sent again
    item = advanceItem(stateDir, route, messageId, "replied", "processing");
  } else {
    item = existing.state === "captured" ? markProcessing(stateDir, route, messageId) : existing;
  }
  if (item.state !== "processing") throw new Error(`inbox item ${messageId} is ${item.state}; reply needs processing`);

  const result = await replyDocCommentVerified({
    domain,
    token,
    fileToken: item.chatId,
    fileType,
    commentId: existing.commentId,
    text,
  });
  advanceItem(stateDir, route, messageId, "processing", "replied", { replyMessageId: result.replyId });
  if (!result.verified) {
    const why = result.readbackError === undefined ? "" : `: ${result.readbackError}`;
    throw new Error(`the reply ${result.replyId} to comment ${existing.commentId} did not read back${why}; the item stays replied`);
  }
  return advanceItem(stateDir, route, messageId, "replied", "acked");
}
