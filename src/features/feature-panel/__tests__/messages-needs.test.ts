import { describe, expect, it } from 'vitest';
import type { ConfigJson } from '../config-store.js';
import { missingNeeds, type NeedContext } from '../needs.js';
import { REGISTRY } from '../registry.js';
import type { Need } from '../types.js';

function needsOf(id: string): Need[] {
  const feature = REGISTRY.features.find((candidate) => candidate.id === id);
  if (feature === undefined) throw new Error(`no feature ${id}`);
  return feature.needs;
}

function contextWith(env: Record<string, string>, config: Record<string, ConfigJson> = {}): NeedContext {
  return {
    envValue: (name) => env[name],
    processEnv: {},
    featureOn: () => false,
    config: (_file, path) =>
      path in config ? { ok: true, present: true, value: config[path] } : { ok: true, present: false },
  };
}

describe('email needs', () => {
  // The env needs of email, without the feature, command and program needs that the panel cannot check here.
  const envNeeds = needsOf('email').filter((need) => need.kind === 'env');
  const base = { OMC_EMAIL_ADDRESS: 'claude@example.test', OMC_CHANNEL_ALLOWED_SENDERS: 'owner@example.test' };

  it('asks for the message tool and the sender check when they are set to 0', () => {
    const env = { ...base, OMC_CHANNEL_MESSAGE_TOOL: '0', OMC_EMAIL_TRUST_FROM: '0' };
    expect(missingNeeds(envNeeds, contextWith(env))).toEqual([
      'Set OMC_CHANNEL_MESSAGE_TOOL=1.',
      'Set OMC_EMAIL_AUTHSERV_ID or OMC_EMAIL_TRUST_FROM=1.',
    ]);
  });

  it('counts the message tool at 1 and a non-empty sender check as met', () => {
    expect(missingNeeds(envNeeds, contextWith({ ...base, OMC_CHANNEL_MESSAGE_TOOL: '1', OMC_EMAIL_TRUST_FROM: '1' }))).toEqual([]);
    expect(
      missingNeeds(envNeeds, contextWith({ ...base, OMC_CHANNEL_MESSAGE_TOOL: '1', OMC_EMAIL_AUTHSERV_ID: 'mx.example.test' })),
    ).toEqual([]);
  });
});

describe('slack needs', () => {
  function slackAnyNeed(): Need {
    const need = needsOf('slack').find((candidate) => candidate.kind === 'any');
    if (need === undefined) throw new Error('the slack feature has no any need');
    return need;
  }

  it('counts a Slack webhook or bot set in the config file as met', () => {
    const need = slackAnyNeed();
    expect(missingNeeds([need], contextWith({}, { 'notifications.slack.webhookUrl': 'https://hooks.example.test/slack' }))).toEqual([]);
    expect(missingNeeds([need], contextWith({}, { 'notifications.slack-bot': { enabled: true, channelId: 'C1' } }))).toEqual([]);
  });

  it('still asks when neither the variables nor the config file set Slack', () => {
    expect(missingNeeds([slackAnyNeed()], contextWith({}))).toEqual([
      'Set OMC_SLACK_WEBHOOK_URL or OMC_SLACK_BOT_TOKEN. Or: Set notifications.slack.webhookUrl in the config file. Or: Set notifications.slack-bot in the config file.',
    ]);
  });
});
