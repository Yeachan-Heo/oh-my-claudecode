/**
 * telegram_send_file: send a file from the project to the configured Telegram chat. By default it goes as a document;
 * `kind` asks for a photo, a video or a voice note, and the bytes must match that kind. Opt-in group `telegram`
 * (OMC_ENABLE_TOOLS). The chat and bot token come from the notification config, the same source as the
 * notifications. Files are refused when they lie outside the project, are secret or VCS state, or exceed the Bot API
 * limit. The result is framed as untrusted output.
 */

import { statSync } from 'fs';
import { basename, isAbsolute, join } from 'path';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { getNotificationConfig } from '../notifications/config.js';
<<<<<<< HEAD
import { loadSecretsHelper } from '../notifications/secrets-helper.js';
import { sendTelegramDocument } from '../notifications/dispatcher.js';
=======
import { sendTelegramFile, type TelegramUploadKind } from '../notifications/dispatcher.js';
import { readMediaKind } from '../notifications/media-classify.js';
>>>>>>> 6d7d1cf81f21c57a28be62b422bbf38e7b905676
import { redactTokens } from '../notifications/redact.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { verifyPath } from '../../scripts/provider/lib/advisor-input.cjs';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';

const TOOL_NAME = 'telegram_send_file';
const FRAME_META = { tool: TOOL_NAME, source: 'telegram' };
// The whole framed result, frame included, stays within this many bytes.
const RESULT_CAP_BYTES = 300;
const FRAME_OVERHEAD = Buffer.byteLength(frameUntrusted('', FRAME_META), 'utf8');

const kindSchema = z.enum(['file', 'auto', 'image', 'video', 'voice']);
type KindChoice = z.infer<typeof kindSchema>;

const telegramSendFileSchema = {
<<<<<<< HEAD
  path: z.string().min(1).describe('Project file: relative to the project root, or absolute inside it.'),
  caption: z.string().max(1024).optional().describe('Caption, up to 1024 chars.'),
=======
  path: z.string().min(1).describe('Project file, relative or absolute.'),
  caption: z.string().max(1024).optional().describe('Caption, max 1024 chars.'),
  kind: kindSchema
    .optional()
    .describe(
      'file (default), auto (photo for PNG/JPEG, else document), image, video (MP4), voice (Ogg). Bytes must match.',
    ),
>>>>>>> 6d7d1cf81f21c57a28be62b422bbf38e7b905676
};
const argsSchema = z.object(telegramSendFileSchema);

/** The Telegram upload for a choice, from the bytes of the file. A refusal names what the bytes are not. */
function uploadKindFor(choice: KindChoice, filePath: string): { upload: TelegramUploadKind } | { refusal: string } {
  if (choice === 'file') return { upload: 'document' };
  const kind = readMediaKind(filePath);
  const isImage = kind === 'png' || kind === 'jpeg';
  if (choice === 'auto') return { upload: isImage ? 'photo' : 'document' };
  if (choice === 'image') return isImage ? { upload: 'photo' } : { refusal: 'kind image needs a PNG or JPEG file' };
  if (choice === 'video') return kind === 'mp4' ? { upload: 'video' } : { refusal: 'kind video needs an MP4 file' };
  return kind === 'ogg' ? { upload: 'voice' } : { refusal: 'kind voice needs an Ogg file' };
}

function reply(text: string, isError: boolean) {
  const bounded = capToolText(redactTokens(text, { keyShapes: true }), RESULT_CAP_BYTES - FRAME_OVERHEAD);
  return {
    content: [{ type: 'text' as const, text: frameUntrusted(bounded, FRAME_META) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handler(args: unknown) {
  const parsed = argsSchema.safeParse(args);
  if (!parsed.success) {
    return reply('Invalid arguments: path is required; caption is at most 1024 characters.', true);
  }

  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    return reply('Not sent: this session is off-record.', true);
  }

  // The helper runs on the first use of this tool, so a server without the telegram group never runs it. The server is
  // long-lived: the helper gets its configured timeout, not the 1 s hook budget. The first call decides.
  loadSecretsHelper(Number.POSITIVE_INFINITY);
  const telegram = getNotificationConfig()?.telegram;
  if (!telegram?.enabled) {
    return reply(
      'Telegram is not configured: set OMC_TELEGRAM_BOT_TOKEN and OMC_TELEGRAM_CHAT_ID, or enable the telegram block in the notification config.',
      true,
    );
  }

  let filePath: string;
  let size: number;
  let upload: TelegramUploadKind;
  try {
    const root = validateWorkingDirectory();
    const requested = isAbsolute(parsed.data.path) ? parsed.data.path : join(root, parsed.data.path);
    filePath = resolveToolFile(requested, { insideProject: true });
    const verdict = verifyPath(filePath, root);
    if ('refusal' in verdict) return reply(`File refused: ${verdict.refusal}.`, true);
    size = statSync(filePath).size;
    const chosen = uploadKindFor(parsed.data.kind ?? 'file', filePath);
    if ('refusal' in chosen) return reply(`File refused: ${chosen.refusal}.`, true);
    upload = chosen.upload;
  } catch (error) {
    return reply(`File refused: ${(error as Error).message}`, true);
  }

  const name = basename(filePath);
  const result = await sendTelegramFile(telegram, {
    kind: upload,
    filePath,
    fileName: name,
    caption: parsed.data.caption,
  });
  if (!result.success) return reply(`Telegram upload failed: ${result.error ?? 'unknown error'}`, true);
  return reply(`Sent ${name} (${size} bytes) to Telegram, message_id ${result.messageId ?? 'unknown'}.`, false);
}

export const telegramTools: ToolDef[] = [
  {
    name: TOOL_NAME,
    description:
      'Send a project file to Telegram. Needs OMC_TELEGRAM_BOT_TOKEN and OMC_TELEGRAM_CHAT_ID. Refuses .env*, *.pem, id_rsa*, .git, .omc, .claude and files over 50 MiB; other secret files are not refused.',
    annotations: { openWorldHint: true },
    schema: telegramSendFileSchema,
    handler,
  },
];
