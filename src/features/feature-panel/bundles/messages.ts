import type { BundleEntry, StandaloneEntry } from '../types.js';

export const bundles: readonly BundleEntry[] = [
  {
    id: 'chat-notifications',
    title: 'Chat notifications',
    summary: 'Get a chat message when a session starts, ends or goes idle. Needs setup; questions need one more setting.',
    group: 'messages',
    starter: 8,
    core: [
      {
        feature: 'notify',
        onBecause: 'Session notices, with terminal lines in tmux, go to the chat you pick.',
      },
    ],
    choices: [
      {
        id: 'chat-platform',
        title: 'Where the messages go',
        pick: 'any',
        of: [
          {
            feature: 'telegram',
          },
          {
            feature: 'discord',
          },
          {
            feature: 'slack',
          },
          {
            feature: 'webhook',
          },
          {
            feature: 'feishu',
          },
          {
            feature: 'relay',
          },
          {
            feature: 'ntfy',
          },
          {
            feature: 'irc',
          },
          {
            feature: 'mattermost',
          },
          {
            feature: 'matrix',
          },
          {
            feature: 'signal',
          },
          {
            feature: 'simplex',
          },
          {
            feature: 'sms',
          },
          {
            feature: 'line',
          },
          {
            feature: 'google-chat',
          },
          {
            feature: 'buzz',
          },
          {
            feature: 'dingtalk',
            startsOff: 'It sends nothing until Reply to notifications (reply-enabled) is on and you have written to the bot.',
          },
          {
            feature: 'wecom',
          },
          {
            feature: 'weixin',
          },
          {
            feature: 'nextcloud-talk',
          },
          {
            feature: 'synology-chat',
          },
          {
            feature: 'zalo-bot',
          },
          {
            feature: 'teams',
            startsOff: 'It sends nothing until Reply to notifications (reply-enabled) is on and you have written to the bot.',
          },
          {
            feature: 'clickclack',
          },
          {
            feature: 'twitch',
          },
          {
            feature: 'nostr',
          },
          {
            feature: 'qqbot',
          },
          {
            feature: 'whatsapp',
            startsOff: 'Pairing your account needs Reply to notifications (reply-enabled) to be on.',
          },
          {
            feature: 'whatsapp-cloud',
          },
          {
            feature: 'zalo-personal',
            startsOff: 'Pairing your account needs Reply to notifications (reply-enabled) to be on.',
          },
          {
            feature: 'tlon',
          },
        ],
      },
    ],
    addons: [
      {
        feature: 'notify-compaction',
        without: 'No message when Claude Code shortens a long conversation.',
        onBecause: 'It sends one more notice to the chat you already picked.',
      },
      {
        feature: 'event-ledger',
        without: 'A notice that is sent again can reach you twice.',
      },
      {
        feature: 'notify-send',
        without: 'Claude cannot send a chat message with omc notify send.',
        startsOff: 'Claude could send any file it can read to your chat.',
      },
      {
        feature: 'notify-last-reply',
        without: 'The idle notice does not include Claude\'s last answer.',
        startsOff: 'It sends the text of Claude\'s last answer to your chat.',
      },
      {
        feature: 'notify-outbox',
        without: 'A webhook delivery that fails is lost instead of sent again later.',
        startsOff: 'It helps only with Webhook notifications (webhook) or Relay connector (relay).',
      },
      {
        feature: 'presence-gate',
        without: 'Notices also arrive while you sit at the computer.',
        startsOff: 'It holds back notices, so choose first which ones to skip.',
      },
      {
        feature: 'tools-telegram',
        without: 'Claude cannot send project files to Telegram.',
        startsOff: 'It sends project files out and works only with Telegram set up.',
      },
      {
        feature: 'secrets-op',
        without: 'Chat tokens cannot be read from 1Password.',
        startsOff: 'It needs the 1Password program and references in the config file.',
      },
      {
        feature: 'secrets-helper',
        without: 'Chat tokens cannot come from a command of your own.',
        startsOff: 'It runs a command that you must first name in the config file.',
      },
    ],
    uses: [],
    skills: [
      'configure-notifications',
    ],
  },
];

export const standalone: readonly StandaloneEntry[] = [];
