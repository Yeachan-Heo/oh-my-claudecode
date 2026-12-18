/**
 * Comments of cloud documents as inbox events of kind "doc_comment". Every reply of a comment is one event, keyed by its
 * reply id, so a repeated read adds nothing. Only replies by an authorized open_id are taken.
 */

import { listDocComments, replyDocComment, type DocComment, type DocCommentReply, type FeishuDomain } from "./feishu.js";
import { captureItem, type CapturedLarkEvent } from "./lark-inbox.js";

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
 * comment's replies.
 */
export async function replyDocCommentVerified(options: {
  domain: FeishuDomain;
  token: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  text: string;
}): Promise<{ replyId: string; verified: boolean }> {
  const replyId = await replyDocComment(options);
  if (replyId === undefined) throw new Error("Lark did not return the id of the comment reply");
  const comments = await listDocComments(options);
  const verified = comments.some(
    (comment) =>
      comment.comment_id === options.commentId &&
      (comment.reply_list?.replies ?? []).some((reply) => reply.reply_id === replyId),
  );
  return { replyId, verified };
}
