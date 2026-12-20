import { describe, expect, it } from 'vitest';
import { GUEST_SELECTORS, joinAsGuest } from '../guest-join.js';
import { FakePage } from './fake-page.js';

const TEAMS = GUEST_SELECTORS.teams;
const ZOOM = GUEST_SELECTORS.zoom;

/** A pre-join form: name field, camera on, microphone on, join button. */
function teamsForm(extra: Record<string, { pressed?: boolean; value?: string; onClick?: (p: FakePage) => void }> = {}) {
  return {
    [TEAMS.name]: { value: '' },
    [TEAMS.camera.selector]: { pressed: true },
    [TEAMS.mic.selector]: { pressed: false },
    [TEAMS.join]: {},
    ...extra,
  };
}

describe('joinAsGuest (Teams)', () => {
  it('fills the name, turns the camera off, sets the microphone and clicks join', async () => {
    const page = new FakePage(teamsForm({ [TEAMS.join]: { onClick: (p) => (p.bodyText = 'Meeting') } }), 'Join now');
    const result = await joinAsGuest(page, 'teams', {
      url: 'https://teams.example/l/meet/1',
      name: 'Notatnik OMC',
      mic: 'off',
    });

    expect(result).toEqual({ status: 'joined' });
    expect(page.visited).toEqual(['https://teams.example/l/meet/1']);
    expect(page.elements[TEAMS.name].value).toBe('Notatnik OMC');
    expect(page.elements[TEAMS.camera.selector].pressed).toBe(false);
    // Microphone off: the mute button is pressed.
    expect(page.elements[TEAMS.mic.selector].pressed).toBe(true);
    expect(page.clicks).toEqual([TEAMS.camera.selector, TEAMS.mic.selector, TEAMS.join]);
  });

  it('sets the microphone on when the mode asks for it', async () => {
    const page = new FakePage(teamsForm({ [TEAMS.mic.selector]: { pressed: true } }));
    await joinAsGuest(page, 'teams', { url: 'https://teams.example/x', name: 'Bot', mic: 'on' });
    expect(page.elements[TEAMS.mic.selector].pressed).toBe(false);
  });

  it('returns passcode-required without typing a name or clicking join', async () => {
    const page = new FakePage({
      [TEAMS.passcode]: { value: '' },
      [TEAMS.name]: { value: '' },
      [TEAMS.join]: {},
    });
    const result = await joinAsGuest(page, 'teams', { url: 'https://teams.example/x', name: 'Bot', mic: 'off' });
    expect(result).toEqual({ status: 'manual', manualAction: 'passcode-required' });
    expect(page.elements[TEAMS.name].value).toBe('');
    expect(page.clicks).toEqual([]);
  });

  it('returns login-required, verification-required and captcha-required without touching the form', async () => {
    const login = new FakePage({ [TEAMS.login]: {}, [TEAMS.join]: {} });
    expect(await joinAsGuest(login, 'teams', { url: 'u', name: 'Bot', mic: 'off' })).toEqual({
      status: 'manual',
      manualAction: 'login-required',
    });

    const verify = new FakePage(teamsForm(), 'Enter the verification code we sent you');
    expect(await joinAsGuest(verify, 'teams', { url: 'u', name: 'Bot', mic: 'off' })).toEqual({
      status: 'manual',
      manualAction: 'verification-required',
    });

    const captcha = new FakePage({ [TEAMS.captcha]: {}, [TEAMS.join]: {} }, 'Verify you are human');
    expect(await joinAsGuest(captcha, 'teams', { url: 'u', name: 'Bot', mic: 'off' })).toEqual({
      status: 'manual',
      manualAction: 'captcha-required',
    });
    expect(captcha.clicks).toEqual([]);
  });

  it('returns admission-required when the organiser has to let the guest in', async () => {
    const page = new FakePage(
      teamsForm({ [TEAMS.join]: { onClick: (p) => (p.bodyText = 'Someone in the meeting should let you in soon.') } }),
    );
    expect(await joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' })).toEqual({
      status: 'manual',
      manualAction: 'admission-required',
    });
  });

  it('fails when the join form is not on the page', async () => {
    const page = new FakePage({}, 'Something else');
    await expect(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' })).rejects.toThrow(/join form/);
  });
});

describe('joinAsGuest (Zoom)', () => {
  it('fills the name and clicks join on the Zoom form, and reports a passcode field', async () => {
    const page = new FakePage({
      [ZOOM.name]: { value: '' },
      [ZOOM.camera.selector]: { pressed: false },
      [ZOOM.mic.selector]: { pressed: true },
      [ZOOM.join]: {},
    });
    expect(await joinAsGuest(page, 'zoom', { url: 'https://zoom.example/wc/1/join', name: 'Bot', mic: 'off' })).toEqual({
      status: 'joined',
    });
    expect(page.elements[ZOOM.name].value).toBe('Bot');

    const passcode = new FakePage({ [ZOOM.passcode]: { value: '' }, [ZOOM.join]: {} });
    expect(await joinAsGuest(passcode, 'zoom', { url: 'u', name: 'Bot', mic: 'off' })).toEqual({
      status: 'manual',
      manualAction: 'passcode-required',
    });
    expect(passcode.clicks).toEqual([]);
  });
});
