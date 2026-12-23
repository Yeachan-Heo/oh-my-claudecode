import { describe, expect, it } from 'vitest';
import { GUEST_SELECTORS, joinAsGuest } from '../guest-join.js';
import { FakeElement, FakePage, runFlow, useFakeClock } from './fake-page.js';

useFakeClock();

const TEAMS = GUEST_SELECTORS.teams;
const ZOOM = GUEST_SELECTORS.zoom;
const LOBBY = 'Someone in the meeting should let you in soon.';

/** A pre-join form: name field, camera on, microphone on, join button. */
function teamsForm(extra: Record<string, FakeElement> = {}): Record<string, FakeElement> {
  return {
    [TEAMS.name]: { value: '' },
    [TEAMS.camera.selector]: { pressed: true },
    [TEAMS.mic.selector]: { pressed: false },
    [TEAMS.join]: {},
    ...extra,
  };
}

/** Clicking join takes the button off the page, as the client does when it starts the join. */
function leaveOnJoin(page: FakePage): void {
  delete page.elements[TEAMS.join];
}

describe('joinAsGuest (Teams)', () => {
  it('fills the name, turns the camera off, sets the microphone and clicks join', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            p.bodyText = 'Meeting';
            delete p.elements[TEAMS.join];
          },
        },
      }),
      'Join now',
    );
    const result = await runFlow(
      joinAsGuest(page, 'teams', {
        url: 'https://teams.example/l/meet/1',
        name: 'Notatnik OMC',
        mic: 'off',
      }),
    );

    expect(result).toEqual({ status: 'joined' });
    expect(page.visited).toEqual(['https://teams.example/l/meet/1']);
    expect(page.elements[TEAMS.name].value).toBe('Notatnik OMC');
    expect(page.elements[TEAMS.camera.selector].pressed).toBe(false);
    // Microphone off: the mute button is pressed.
    expect(page.elements[TEAMS.mic.selector].pressed).toBe(true);
    expect(page.clicks).toEqual([TEAMS.camera.selector, TEAMS.mic.selector, TEAMS.join]);
  });

  it('sets the microphone on when the mode asks for it', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.mic.selector]: { pressed: true },
        [TEAMS.join]: {
          onClick: leaveOnJoin,
        },
      }),
    );
    await runFlow(joinAsGuest(page, 'teams', { url: 'https://teams.example/x', name: 'Bot', mic: 'on' }));
    expect(page.elements[TEAMS.mic.selector].pressed).toBe(false);
  });

  it('waits for the form the client draws after the page loads, then fills it and joins', async () => {
    const page = new FakePage({}, 'Join now');
    // The old flow read the page 5 times before it looked for the name field: the form comes well after that.
    page.later(20, (p) => {
      Object.assign(p.elements, teamsForm({ [TEAMS.join]: { onClick: leaveOnJoin } }));
    });
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({ status: 'joined' });
    expect(page.elements[TEAMS.name].value).toBe('Bot');
  });

  it('waits for the join button the client draws after the form', async () => {
    const page = new FakePage({
      [TEAMS.name]: { value: '' },
      [TEAMS.camera.selector]: { pressed: true },
      [TEAMS.mic.selector]: { pressed: false },
    });
    // The flow reads the page 13 times before its join check (name 1, blocking state 2-5, name 6, camera 7-9, microphone
    // 10-12, join 13). A button drawn at read 13 or later is only found by waiting, so the button comes at read 20.
    page.later(20, (p) => {
      p.elements[TEAMS.join] = { onClick: leaveOnJoin };
    });
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({ status: 'joined' });
    expect(page.clicks).toContain(TEAMS.join);
  });

  it('returns passcode-required without typing a name or clicking join', async () => {
    const page = new FakePage({
      [TEAMS.passcode]: { value: '' },
      [TEAMS.name]: { value: '' },
      [TEAMS.join]: {},
    });
    const result = await runFlow(joinAsGuest(page, 'teams', { url: 'https://teams.example/x', name: 'Bot', mic: 'off' }));
    expect(result).toEqual({ status: 'manual', manualAction: 'passcode-required' });
    expect(page.elements[TEAMS.name].value).toBe('');
    expect(page.clicks).toEqual([]);
  });

  it('returns login-required, verification-required and captcha-required without touching the form', async () => {
    const login = new FakePage({ [TEAMS.login]: {}, [TEAMS.join]: {} });
    expect(await runFlow(joinAsGuest(login, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'login-required',
    });

    const verify = new FakePage(teamsForm(), 'Enter the verification code we sent you');
    expect(await runFlow(joinAsGuest(verify, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'verification-required',
    });

    const captcha = new FakePage({ [TEAMS.captcha]: {}, [TEAMS.join]: {} }, 'Verify you are human');
    expect(await runFlow(joinAsGuest(captcha, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'captcha-required',
    });
    expect(captcha.clicks).toEqual([]);
  });

  it('returns passcode-required for a passcode field the page shows only after the join click', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            delete p.elements[TEAMS.join];
            p.elements[TEAMS.passcode] = { value: '' };
          },
        },
      }),
      'Join now',
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'passcode-required',
    });
  });

  it('returns captcha-required for a CAPTCHA text the page shows only after the join click', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            delete p.elements[TEAMS.join];
            p.bodyText = 'Verify you are human to continue';
          },
        },
      }),
      'Join now',
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'captcha-required',
    });
  });

  it('returns admission-required when the organiser has to let the guest in', async () => {
    const page = new FakePage(
      teamsForm({ [TEAMS.join]: { onClick: (p) => (p.bodyText = 'Someone in the meeting should let you in soon.') } }),
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'admission-required',
    });
  });

  it('returns admission-required for the wait-for-the-host screen shown after the join click', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            delete p.elements[TEAMS.join];
            p.bodyText = 'Please wait for the host to start this meeting';
          },
        },
      }),
      'Join now',
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'admission-required',
    });
  });

  it('fails when the join form is not on the page', async () => {
    const page = new FakePage({}, 'Something else');
    await expect(runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).rejects.toThrow(/join form/);
  });

  it('reads the page again after the click, so a lobby that shows a moment later is reported', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            delete p.elements[TEAMS.join];
            p.later(3, (q) => {
              q.bodyText = LOBBY;
            });
          },
        },
      }),
      'Join now',
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'admission-required',
    });
  });

  it('does not report joined while a transitional page shows, and reports the lobby that appears later', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            delete p.elements[TEAMS.join];
            p.bodyText = 'Connecting...';
            // The lobby comes after about five polls, before the six-second settle window closes.
            p.later(30, (q) => {
              q.bodyText = LOBBY;
            });
          },
        },
      }),
      'Join now',
    );
    expect(await runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'admission-required',
    });
  });

  it('throws when the join button stays after the click and no admission shows', async () => {
    const page = new FakePage(teamsForm(), 'Join now');
    await expect(
      runFlow(joinAsGuest(page, 'teams', { url: 'u', name: 'Bot', mic: 'off', confirmTimeoutMs: 0 })),
    ).rejects.toThrow(/not confirmed/);
  });
});

describe('joinAsGuest reads of the page', () => {
  it('fails when a toggle shows no aria-pressed state, and does not click join', async () => {
    const page = new FakePage(teamsForm({ [TEAMS.camera.selector]: {} }), 'Join now');
    await expect(
      runFlow(joinAsGuest(page, 'teams', { url: 'https://teams.example/l/meet/1', name: 'Notatnik OMC', mic: 'off' })),
    ).rejects.toThrow(/camera state is not readable/);
    expect(page.clicks).not.toContain(TEAMS.join);
  });

  it('counts a join button that is still in the page but hidden as gone, so the join is confirmed', async () => {
    const page = new FakePage(
      teamsForm({
        [TEAMS.join]: {
          onClick: (p) => {
            p.bodyText = 'Meeting';
            p.elements[TEAMS.join].hidden = true;
          },
        },
      }),
      'Join now',
    );
    const result = await runFlow(
      joinAsGuest(page, 'teams', { url: 'https://teams.example/l/meet/1', name: 'Notatnik OMC', mic: 'off' }),
    );
    expect(result).toEqual({ status: 'joined' });
  });
});

describe('joinAsGuest (Zoom)', () => {
  it('fills the name and clicks join on the Zoom form, and reports a passcode field', async () => {
    const page = new FakePage({
      [ZOOM.name]: { value: '' },
      [ZOOM.camera.selector]: { pressed: false },
      [ZOOM.mic.selector]: { pressed: true },
      [ZOOM.join]: {
        onClick: (p) => {
          delete p.elements[ZOOM.join];
        },
      },
    });
    expect(await runFlow(joinAsGuest(page, 'zoom', { url: 'https://zoom.example/wc/1/join', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'joined',
    });
    expect(page.elements[ZOOM.name].value).toBe('Bot');

    const passcode = new FakePage({ [ZOOM.passcode]: { value: '' }, [ZOOM.join]: {} });
    expect(await runFlow(joinAsGuest(passcode, 'zoom', { url: 'u', name: 'Bot', mic: 'off' }))).toEqual({
      status: 'manual',
      manualAction: 'passcode-required',
    });
    expect(passcode.clicks).toEqual([]);
  });
});
