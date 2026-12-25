/**
 * telegram_send_file: send a file from the project to the configured Telegram chat as a document. Opt-in group
 * `telegram` (OMC_ENABLE_TOOLS). The chat and bot token come from the notification config, the same source as the
 * notifications. Files are refused when they lie outside the project, are secret or VCS state, or exceed the Bot API
 * limit. The result is framed as untrusted output.
 */

import { statSync } from 'fs';
import { basename, isAbsolute, join } from 'path';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { getNotificationConfig } from '../notifications/config.js';
import { loadSecretsHelper } from '../notifications/secrets-helper.js';
import { sendTelegramDocument } from '../notifications/dispatcher.js';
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

const telegramSendFileSchema = {
  path: z.string().min(1).describe('Project file: relative to the project root, or absolute inside it.'),
  caption: z.string().max(1024).optional().describe('Caption, up to 1024 chars.'),
};
const argsSchema = z.object(telegramSendFileSchema);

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
  try {
    const root = validateWorkingDirectory();
    const requested = isAbsolute(parsed.data.path) ? parsed.data.path : join(root, parsed.data.path);
    filePath = resolveToolFile(requested, { insideProject: true });
    const verdict = verifyPath(filePath, root);
    if ('refusal' in verdict) return reply(`File refused: ${verdict.refusal}.`, true);
    size = statSync(filePath).size;
  } catch (error) {
    return reply(`File refused: ${(error as Error).message}`, true);
  }

  const name = basename(filePath);
  const result = await sendTelegramDocument(telegram, {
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
      'Send a project file to Telegram as a document. Needs OMC_TELEGRAM_BOT_TOKEN and OMC_TELEGRAM_CHAT_ID or the notification config. Refused: files under .git, .omc, .claude, .env*, *.pem, id_rsa*, and files over 50 MiB. Other secret files are not refused.',
    annotations: { openWorldHint: true },
    schema: telegramSendFileSchema,
    handler,
  },
];
