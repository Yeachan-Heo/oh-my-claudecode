/**
 * Joins a Slack huddle in the browser profile of a dedicated account. Slack has no bot API for huddles, so the web
 * client is the way in. A huddle is always joined with the microphone muted. A login the profile does not have, and an
 * admission the huddle is waiting for, are returned as codes for the person to act on.
 *
 * The selectors are the controls of the huddle pages as known when written; an owner probe checks them on the live
 * client, and a page that differs fails with the name of the missing control.
 */
import { type PageDriver, type Toggle } from './browser.js';
export interface SlackHuddleSelectors {
    login: string;
    mic: Toggle;
    join: string;
}
export declare const SLACK_HUDDLE_SELECTORS: SlackHuddleSelectors;
export type HuddleResult = {
    status: 'joined';
    muted: true;
} | {
    status: 'manual';
    manualAction: 'slack-login-required' | 'slack-admission-required';
};
export declare function joinSlackHuddle(driver: PageDriver, url: string): Promise<HuddleResult>;
