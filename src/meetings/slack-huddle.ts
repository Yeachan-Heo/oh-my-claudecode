/**
 * Joins a Slack huddle in the browser profile of a dedicated account. Slack has no bot API for huddles, so the web
 * client is the way in. A huddle is always joined with the microphone muted. A login the profile does not have, and an
 * admission the huddle is waiting for, are returned as codes for the person to act on.
 *
 * The selectors are the controls of the huddle pages as known when written; an owner probe checks them on the live
 * client, and a page that differs fails with the name of the missing control.
 */

import { awaitToggle, setToggle, type PageDriver, type Toggle } from './browser.js';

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
  if (await driver.exists(SLACK_HUDDLE_SELECTORS.login)) {
    return { status: 'manual', manualAction: 'slack-login-required' };
  }
  await setToggle(driver, 'microphone', SLACK_HUDDLE_SELECTORS.mic, false);
  if (!(await driver.exists(SLACK_HUDDLE_SELECTORS.join))) throw new Error('slack huddle join button not found');
  await driver.click(SLACK_HUDDLE_SELECTORS.join);
  if (ADMISSION_TEXT.test(await driver.text())) return { status: 'manual', manualAction: 'slack-admission-required' };
  // The microphone is read again after the join: a huddle that turns it on is refused, not reported as muted.
  if ((await awaitToggle(driver, SLACK_HUDDLE_SELECTORS.mic, false)) !== false) {
    throw new Error('microphone is not muted after joining the huddle');
  }
  return { status: 'joined', muted: true };
}
