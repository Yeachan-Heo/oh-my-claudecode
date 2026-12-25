/**
 * The message_channel tool of the channel server. It is registered only when OMC_CHANNEL_MESSAGE_TOOL=1 (the server
 * process reads the switch). The actions are in notifications/channel-actions.ts.
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { defaultChannelHttp, type HttpClient } from '../notifications/channel-transports.js';
import { runChannelAction, type ChannelActionName, type ChannelActionRequest } from '../notifications/channel-actions.js';
import { getNotificationConfig } from '../notifications/config.js';
import type { NotificationConfig } from '../notifications/types.js';
import { registerChannelTool } from './channel-server.js';
import type { ChannelToolDefinition } from './channel-sources.js';

const ACTIONS: readonly ChannelActionName[] = ['send', 'react', 'upload-file', 'send-rich'];

export interface MessageChannelDeps {
  config: () => NotificationConfig | null;
  http: HttpClient;
}

export function messageChannelTool(deps: MessageChannelDeps): ChannelToolDefinition {
  return {
    name: 'message_channel',
    description:
      'Send, react to, or upload a file to a chat. channel is telegram, discord-bot, slack-bot, teams (send only, to the ' +
      'destination set in OMC_TEAMS_*), a chat adapter, or a source that emitted the chat. For a configured chat pass ' +
      'target (the chat id from the notification config). For a reply ' +
      'to a source chat pass chat_id (the id from the event meta). Tokens come from the notification config.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'send, react, upload-file, or send-rich (Telegram only)' },
        channel: { type: 'string', description: 'Platform or source name' },
        chat_id: { type: 'string', description: 'Chat id that a source emitted in this session (replies only)' },
        target: { type: 'string', description: 'Configured chat id: the Telegram chat id, or the Discord or Slack channel id' },
        message: { type: 'string', description: 'Text to send; caption for upload-file' },
        replyTo: { type: 'string', description: 'Message id to reply to' },
        messageId: { type: 'string', description: 'Message id to react to' },
        emoji: { type: 'string', description: 'Reaction emoji' },
        remove: { type: 'boolean', description: 'Remove the reaction instead of adding it' },
        media: { type: 'string', description: 'Project file to upload' },
        filename: { type: 'string', description: 'File name shown in the chat' },
        title: { type: 'string', description: 'Title of an uploaded file (Slack)' },
      },
      required: ['action', 'channel'],
    },
    handler: async (args) => runChannelAction(parseRequest(args), { config: deps.config(), http: deps.http }),
  };
}

/** Registers message_channel on a channel server when OMC_CHANNEL_MESSAGE_TOOL=1. The channel server entry calls this. */
export function registerMessageChannelTool(server: Server, env: NodeJS.ProcessEnv = process.env): void {
  if (env.OMC_CHANNEL_MESSAGE_TOOL !== '1') return;
  registerChannelTool(server, messageChannelTool({ config: () => getNotificationConfig(), http: defaultChannelHttp }));
}

function parseRequest(args: Record<string, unknown>): ChannelActionRequest {
  const action = args.action;
  if (typeof action !== 'string' || !ACTIONS.includes(action as ChannelActionName)) {
    throw new Error(`action must be one of ${ACTIONS.join(', ')}`);
  }
  if (typeof args.channel !== 'string' || args.channel.length === 0) throw new Error('channel is required');
  return {
    action: action as ChannelActionName,
    channel: args.channel,
    chat_id: text(args, 'chat_id'),
    target: text(args, 'target'),
    message: text(args, 'message'),
    replyTo: text(args, 'replyTo'),
    messageId: text(args, 'messageId'),
    emoji: text(args, 'emoji'),
    remove: flag(args, 'remove'),
    media: text(args, 'media'),
    filename: text(args, 'filename'),
    title: text(args, 'title'),
  };
}

/**
 * An optional argument as a string. Integers within the safe range are accepted, since models send ids as numbers;
 * a larger number is already rounded by JSON, so it is refused rather than sent as a different id.
 */
function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  throw new Error(`${key} must be a string`);
}

/** An optional flag. Only a real boolean counts: the string "true" is refused, not read as false. */
function flag(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  throw new Error(`${key} must be a boolean`);
}
