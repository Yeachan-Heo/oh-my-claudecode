/**
 * Joins a Slack huddle in the browser profile of a dedicated account. Slack has no bot API for huddles, so the web
 * client is the way in. A huddle is always joined with the microphone muted. A login the profile does not have, and an
 * admission the huddle is waiting for, are returned as codes for the person to act on.
 *
 * The selectors are the controls of the huddle pages as known when written; an owner probe checks them on the live
 * client, and a page that differs fails with the name of the missing control.
 */

import {
  JOIN_CONFIRM_TIMEOUT_MS,
  JOIN_SETTLE_POLLS,
  PAGE_READY_TIMEOUT_MS,
  POLL_MS,
  pollUntil,
  readToggle,
  setToggle,
  sleep,
  waitForControl,
  type PageDriver,
  type Toggle,
} from './browser.js';

export interface SlackHuddleSelectors {
  login: string;
  mic: Toggle;
  join: string;
}

export const SLACK_HUDDLE_SELECTORS: SlackHuddleSelectors = {
  login: 'input[name="email"], [data-qa="ssb_signin_form"]',
  mic: { selector: '[data-qa="huddle_mic_button"]', pressedWhenOn: false },
  join: '[data-qa="huddle_join_button"]',
};

const ADMISSION_TEXT = /ask to join|waiting to be admitted|let you in|waiting for .* to admit/i;

export type HuddleResult =
  | { status: 'joined'; muted: true }
  | { status: 'manual'; manualAction: 'slack-login-required' | 'slack-admission-required' };

export async function joinSlackHuddle(driver: PageDriver, url: string): Promise<HuddleResult> {
  await driver.goto(url);
  // The client draws the huddle page after it loads: wait for the login form or for the microphone control.
  await pollUntil(
    async () => (await driver.exists(SLACK_HUDDLE_SELECTORS.login)) || (await driver.exists(SLACK_HUDDLE_SELECTORS.mic.selector)),
    PAGE_READY_TIMEOUT_MS,
  );
  if (await driver.exists(SLACK_HUDDLE_SELECTORS.login)) {
    return { status: 'manual', manualAction: 'slack-login-required' };
  }
  await setToggle(driver, 'microphone', SLACK_HUDDLE_SELECTORS.mic, false);
  if (!(await waitForControl(driver, SLACK_HUDDLE_SELECTORS.join))) throw new Error('slack huddle join button not found');
  await driver.click(SLACK_HUDDLE_SELECTORS.join);
  return confirmHuddleJoin(driver);
}

/**
 * Polls after the click, as confirmJoin does for the guest flow. The huddle counts as joined once the join button has
 * stayed off the page for JOIN_SETTLE_POLLS polls with no admission text. The microphone is read on every poll of that
 * window: a huddle that turns it on is muted again, and a microphone that stays on is an error. So the result is never
 * muted: true while the microphone is on. The deadline applies while the join button is on the page, as in guest-join: a
 * settle window that began before the deadline is finished, because the button may leave late. Throws at the deadline
 * when the button is still on the page, or when no settle window has begun.
 */
async function confirmHuddleJoin(driver: PageDriver): Promise<HuddleResult> {
  const { mic, join } = SLACK_HUDDLE_SELECTORS;
  const deadline = Date.now() + JOIN_CONFIRM_TIMEOUT_MS;
  let gone = 0;
  for (;;) {
    if (ADMISSION_TEXT.test(await driver.text())) return { status: 'manual', manualAction: 'slack-admission-required' };
    // The microphone is read only while its control is on the page: a read of a control that is not drawn waits in the
    // browser driver. A microphone that is not readable yet is read again on the next poll. Only a poll that reads it
    // muted counts toward the settle window, so a null read is never taken for muted.
    const micOn = (await driver.exists(mic.selector)) ? await readToggle(driver, mic) : null;
    if (micOn) await setToggle(driver, 'microphone', mic, false);
    // A hidden button left in the page does not count as on the page.
    if (await driver.visible(join)) {
      gone = 0;
    } else {
      gone = micOn === false ? gone + 1 : 0;
      if (gone >= JOIN_SETTLE_POLLS) return { status: 'joined', muted: true };
    }
    if (Date.now() >= deadline && gone === 0) throw new Error('slack huddle join not confirmed before the deadline');
    await sleep(POLL_MS);
  }
}
