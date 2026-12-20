import { describe, expect, it } from 'vitest';
import { SLACK_HUDDLE_SELECTORS, joinSlackHuddle } from '../slack-huddle.js';
import { FakePage } from './fake-page.js';

const SLACK = SLACK_HUDDLE_SELECTORS;

describe('joinSlackHuddle', () => {
  it('without a login in the dedicated profile returns slack-login-required and does not join', async () => {
    const page = new FakePage({ [SLACK.login]: {}, [SLACK.join]: {} });
    expect(await joinSlackHuddle(page, 'https://app.slack.example/huddle/1')).toEqual({
      status: 'manual',
      manualAction: 'slack-login-required',
    });
    expect(page.clicks).toEqual([]);
  });

  it('after login joins with the microphone muted: mute first, then join', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: false },
      [SLACK.join]: {},
    });
    expect(await joinSlackHuddle(page, 'https://app.slack.example/huddle/1')).toEqual({
      status: 'joined',
      muted: true,
    });
    expect(page.elements[SLACK.mic.selector].pressed).toBe(true);
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join]);
  });

  it('returns slack-admission-required when the huddle waits for admission', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: { onClick: (p) => (p.bodyText = 'Waiting to be admitted: ask to join') },
    });
    expect(await joinSlackHuddle(page, 'https://app.slack.example/huddle/1')).toEqual({
      status: 'manual',
      manualAction: 'slack-admission-required',
    });
  });

  it('refuses to report the join as muted when the huddle turns the microphone on after the join', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: false },
      [SLACK.join]: { onClick: (p) => (p.elements[SLACK.mic.selector].pressed = false) },
    });
    await expect(joinSlackHuddle(page, 'https://app.slack.example/huddle/1')).rejects.toThrow(/not muted/);
  });

  it('refuses to join when the microphone stays on after the mute click', async () => {
    const page = new FakePage({ [SLACK.mic.selector]: {}, [SLACK.join]: {} });
    await expect(joinSlackHuddle(page, 'https://app.slack.example/huddle/1')).rejects.toThrow(/microphone/);
    expect(page.clicks).not.toContain(SLACK.join);
  });
});
