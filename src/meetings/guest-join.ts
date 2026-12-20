/**
 * Joins a Teams or Zoom meeting as a guest in the browser. The flow types the guest name, turns the camera off, sets
 * the microphone as the mode asks and clicks join. A login, a verification code, a passcode, a CAPTCHA or an admission
 * by the organiser is not worked around: the flow returns it as a manual action for the person to take.
 *
 * The selectors are the controls of the pre-join pages as known when written. They are checked against the live pages
 * by an owner probe; a page that differs fails with the name of the missing control.
 */

import { setToggle, type PageDriver, type Toggle } from './browser.js';

export type GuestProvider = 'teams' | 'zoom';

export type ManualAction =
  | 'login-required'
  | 'verification-required'
  | 'admission-required'
  | 'passcode-required'
  | 'captcha-required';

export type JoinResult = { status: 'joined' } | { status: 'manual'; manualAction: ManualAction };

export interface GuestSelectors {
  name: string;
  camera: Toggle;
  mic: Toggle;
  join: string;
  passcode: string;
  login: string;
  captcha: string;
}

export const GUEST_SELECTORS: Record<GuestProvider, GuestSelectors> = {
  teams: {
    name: '[data-tid="prejoin-display-name-input"]',
    camera: { selector: '[data-tid="toggle-video"]', pressedWhenOn: true },
    mic: { selector: '[data-tid="toggle-mute"]', pressedWhenOn: false },
    join: '[data-tid="prejoin-join-button"]',
    passcode: 'input[name="passcode"], [data-tid="passcode-input"]',
    login: 'input[type="email"]',
    captcha: 'iframe[title*="captcha" i], [id*="captcha" i]',
  },
  zoom: {
    name: '#input-for-name',
    camera: { selector: '#preview-video-control-button', pressedWhenOn: true },
    mic: { selector: '#preview-audio-control-button', pressedWhenOn: false },
    join: '#joinBtn',
    passcode: '#input-for-pwd',
    login: 'input[type="email"]',
    captcha: '[id*="captcha" i]',
  },
};

const CAPTCHA_TEXT = /captcha|verify you are human|not a robot/i;
const VERIFICATION_TEXT = /verification code|verify it'?s you/i;
const ADMISSION_TEXT = /let you in|waiting room|lobby|will admit|waiting for the host/i;

export interface GuestJoinOptions {
  url: string;
  /** The name the guest shows in the meeting. */
  name: string;
  mic: 'on' | 'off';
}

/** A state before the form that the person must handle, or null when the form can be filled. */
async function blockingState(driver: PageDriver, selectors: GuestSelectors): Promise<ManualAction | null> {
  if (await driver.exists(selectors.passcode)) return 'passcode-required';
  if (await driver.exists(selectors.login)) return 'login-required';
  if (await driver.exists(selectors.captcha)) return 'captcha-required';
  const text = await driver.text();
  if (CAPTCHA_TEXT.test(text)) return 'captcha-required';
  if (VERIFICATION_TEXT.test(text)) return 'verification-required';
  return null;
}

export async function joinAsGuest(driver: PageDriver, provider: GuestProvider, options: GuestJoinOptions): Promise<JoinResult> {
  const selectors = GUEST_SELECTORS[provider];
  await driver.goto(options.url);
  const blocked = await blockingState(driver, selectors);
  if (blocked) return { status: 'manual', manualAction: blocked };
  if (!(await driver.exists(selectors.name))) throw new Error(`${provider} join form not found: no name field`);
  await driver.fill(selectors.name, options.name);
  await setToggle(driver, 'camera', selectors.camera, false);
  await setToggle(driver, 'microphone', selectors.mic, options.mic === 'on');
  if (!(await driver.exists(selectors.join))) throw new Error(`${provider} join form not found: no join button`);
  await driver.click(selectors.join);
  if (ADMISSION_TEXT.test(await driver.text())) return { status: 'manual', manualAction: 'admission-required' };
  return { status: 'joined' };
}
