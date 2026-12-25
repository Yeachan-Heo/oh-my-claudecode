import { describe, expect, it } from 'vitest';
import { SLACK_HUDDLE_SELECTORS, joinSlackHuddle } from '../slack-huddle.js';
import { FakePage, runFlow, useFakeClock } from './fake-page.js';

useFakeClock();

const SLACK = SLACK_HUDDLE_SELECTORS;
const HUDDLE = 'https://app.slack.example/huddle/1';

/** Clicking join takes the button off the page, as the client does when the huddle is joined. */
function leaveOnJoin(page: FakePage): void {
  delete page.elements[SLACK.join];
}

describe('joinSlackHuddle', () => {
  it('without a login in the dedicated profile returns slack-login-required and does not join', async () => {
    const page = new FakePage({ [SLACK.login]: {}, [SLACK.join]: {} });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({
      status: 'manual',
      manualAction: 'slack-login-required',
    });
    expect(page.clicks).toEqual([]);
  });

  it('after login mutes the microphone, joins, and reports muted once the join button has left the page', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: false },
      [SLACK.join]: { onClick: leaveOnJoin },
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({
      status: 'joined',
      muted: true,
    });
    expect(page.elements[SLACK.mic.selector].pressed).toBe(true);
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join]);
  });

  it('waits for the controls the client draws after the page loads', async () => {
    const page = new FakePage({ [SLACK.join]: { onClick: leaveOnJoin } });
    page.later(3, (p) => {
      p.elements[SLACK.mic.selector] = { pressed: false };
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({ status: 'joined', muted: true });
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join]);
  });

  it('returns slack-login-required for a login form the client draws after the page loads', async () => {
    const page = new FakePage({ [SLACK.join]: {} });
    page.later(10, (p) => {
      p.elements[SLACK.login] = {};
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({
      status: 'manual',
      manualAction: 'slack-login-required',
    });
    expect(page.clicks).toEqual([]);
  });

  it('keeps reading the microphone when it is not drawn right after the join, then joins muted', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: false },
      [SLACK.join]: {
        onClick: (p) => {
          leaveOnJoin(p);
          p.elements[SLACK.mic.selector].pressed = undefined;
          p.later(4, (q) => {
            q.elements[SLACK.mic.selector].pressed = true;
          });
        },
      },
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({ status: 'joined', muted: true });
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join]);
  });

  it('waits for the join button the client draws after the microphone control', async () => {
    const page = new FakePage({ [SLACK.mic.selector]: { pressed: false } });
    page.later(10, (p) => {
      p.elements[SLACK.join] = { onClick: leaveOnJoin };
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({ status: 'joined', muted: true });
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join]);
  });

  it('does not report joined while the join button stays on the page', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: {},
    });
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/not confirmed/);
  });

  it('returns slack-admission-required when the huddle waits for admission', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: { onClick: (p) => (p.bodyText = 'Waiting to be admitted: ask to join') },
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({
      status: 'manual',
      manualAction: 'slack-admission-required',
    });
  });

  it('returns slack-admission-required for an admission text that shows a moment after the join click', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: {
        onClick: (p) => {
          p.later(3, (q) => {
            q.bodyText = 'Waiting to be admitted: ask to join';
          });
        },
      },
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({
      status: 'manual',
      manualAction: 'slack-admission-required',
    });
  });

  it('mutes the microphone again when the huddle turns it on a moment after the join', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: false },
      [SLACK.join]: {
        onClick: (p) => {
          leaveOnJoin(p);
          p.later(4, (q) => {
            q.elements[SLACK.mic.selector].pressed = false;
          });
        },
      },
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({ status: 'joined', muted: true });
    expect(page.elements[SLACK.mic.selector].pressed).toBe(true);
    expect(page.clicks).toEqual([SLACK.mic.selector, SLACK.join, SLACK.mic.selector]);
  });

  it('refuses to report joined when the microphone turned on after the join does not mute', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true, stuck: true },
      [SLACK.join]: {
        onClick: (p) => {
          leaveOnJoin(p);
          p.later(4, (q) => {
            q.elements[SLACK.mic.selector].pressed = false;
          });
        },
      },
    });
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/microphone did not change/);
    expect(page.clicks).toEqual([SLACK.join, SLACK.mic.selector]);
  });

  it('refuses to join when the microphone does not mute before the join', async () => {
    const page = new FakePage({ [SLACK.mic.selector]: { pressed: false, stuck: true }, [SLACK.join]: {} });
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/microphone did not change/);
    expect(page.clicks).toEqual([SLACK.mic.selector]);
  });

  it('refuses to join when the microphone state is not readable', async () => {
    const page = new FakePage({ [SLACK.mic.selector]: {}, [SLACK.join]: {} });
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/microphone/);
    expect(page.clicks).not.toContain(SLACK.join);
  });

  it('joins when the join button leaves after the deadline, for a settle window that began before it', async () => {
    const page = new FakePage({ [SLACK.mic.selector]: { pressed: true }, [SLACK.join]: {} });
    // The button leaves at poll 34 (about 17 s). The 12-poll settle window then ends after the 20 s deadline.
    page.later(144, (p) => {
      delete p.elements[SLACK.join];
    });
    expect(await runFlow(joinSlackHuddle(page, HUDDLE))).toEqual({ status: 'joined', muted: true });
  });

  it('does not report joined while the microphone state stays unreadable after the join', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: {
        onClick: (p) => {
          leaveOnJoin(p);
          p.elements[SLACK.mic.selector].pressed = undefined;
        },
      },
    });
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/not confirmed/);
  });

  it('does not read a microphone control that is not on the page after the join', async () => {
    const page = new FakePage({
      [SLACK.mic.selector]: { pressed: true },
      [SLACK.join]: {
        onClick: (p) => {
          leaveOnJoin(p);
          delete p.elements[SLACK.mic.selector];
        },
      },
    });
    // The browser driver waits for an element that is not drawn, so a read of a missing control is an error here.
    const readPressed = page.pressed.bind(page);
    page.pressed = async (selector) => {
      if (!page.elements[selector]) throw new Error(`read of a missing control: ${selector}`);
      return readPressed(selector);
    };
    await expect(runFlow(joinSlackHuddle(page, HUDDLE))).rejects.toThrow(/not confirmed/);
  });
});
