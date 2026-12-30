/**
 * Joins a Teams or Zoom meeting as a guest in the browser. The flow types the guest name, turns the camera off, sets
 * the microphone as the mode asks and clicks join. A login, a verification code, a passcode, a CAPTCHA or an admission
 * by the organiser is not worked around: the flow returns it as a manual action for the person to take.
 *
 * The selectors are the controls of the pre-join pages as known when written. They are checked against the live pages
 * by an owner probe; a page that differs fails with the name of the missing control.
 */
import { type PageDriver, type Toggle } from './browser.js';
export type GuestProvider = 'teams' | 'zoom';
export type ManualAction = 'login-required' | 'verification-required' | 'admission-required' | 'passcode-required' | 'captcha-required';
export type JoinResult = {
    status: 'joined';
} | {
    status: 'manual';
    manualAction: ManualAction;
};
export interface GuestSelectors {
    name: string;
    camera: Toggle;
    mic: Toggle;
    join: string;
    passcode: string;
    login: string;
    captcha: string;
}
export declare const GUEST_SELECTORS: Record<GuestProvider, GuestSelectors>;
export interface GuestJoinOptions {
    url: string;
    /** The name the guest shows in the meeting. */
    name: string;
    mic: 'on' | 'off';
    /** How long the flow waits after the click for the join to settle. */
    confirmTimeoutMs?: number;
}
export declare function joinAsGuest(driver: PageDriver, provider: GuestProvider, options: GuestJoinOptions): Promise<JoinResult>;
