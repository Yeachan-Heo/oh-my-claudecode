import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getNotificationConfig } from '../../../notifications/config.js';
import { bundleView } from '../bundle-plan-state.js';
import { planBundle } from '../bundle-plan.js';
import { applyChangesWith, loadBundlePanelWith, loadPanelWith } from '../panel.js';
import {
  ALL_PARTS, ANY_ROUTES, bundleOf, catalogOf, changeIds, CHAT, config, DELIVERY, depsWith, SESSION_NOTE, titleOf,
  useBundleSandbox, userEnv, viewOf, WRITE_CHECKS, writeOmcConfig,
} from './bundle-plan-fixture.js';

// Cases for the state of a bundle and what its view shows, run against the real registry.

useBundleSandbox();

// Place values (ok, hand, custom, off), seen through places, byHand and the state

describe('place value', () => {
  it('ok: an on core feature, an on route and an on part each count as a place that is on', () => {
    const core = bundleOf('core', { core: [{ feature: 'runtime-v2' }] });
    const route = bundleOf('route', { choices: [{ id: 'r', title: 'Route', pick: 'any', of: [{ feature: 'telegram' }] }] });
    const part = bundleOf('part', { choices: [{ id: 'p', title: 'Part', pick: 'all', of: [{ feature: 'restricted-surface' }] }] });
    const d = depsWith({}, { OMC_TELEGRAM: '1', OMC_RESTRICTED_SURFACE: '1' });
    const model = loadPanelWith(d);
    expect(bundleView(model, catalogOf([core, route, part]), 'core').places).toEqual({ on: 1, total: 1 });
    expect(bundleView(model, catalogOf([core, route, part]), 'route').places).toEqual({ on: 1, total: 1 });
    expect(bundleView(model, catalogOf([core, route, part]), 'part').places).toEqual({ on: 1, total: 1 });
  });

  it('hand: a core feature, a route and all parts that only the user switches by hand', () => {
    const core = bundleOf('core', { core: [{ feature: 'provider-workers' }] });
    const route = bundleOf('route', { choices: [{ id: 'r', title: 'Route', pick: 'any', of: [{ feature: 'provider-workers' }] }] });
    const part = bundleOf('part', {
      choices: [{ id: 'p', title: 'Part', pick: 'all', of: [{ feature: 'provider-workers' }, { feature: 'channel-inbox' }] }],
    });
    const model = loadPanelWith(depsWith());
    const cat = catalogOf([core, route, part]);
    expect(bundleView(model, cat, 'core').byHand).toBe(1);
    expect(bundleView(model, cat, 'route').byHand).toBe(1);
    expect(bundleView(model, cat, 'part').byHand).toBe(1);
  });

  it('custom: a value the panel does not know gives setup for a core feature, a route and a part', () => {
    const core = bundleOf('core', { core: [{ feature: 'telegram' }] });
    const route = bundleOf('route', { choices: [{ id: 'r', title: 'Route', pick: 'any', of: [{ feature: 'telegram' }] }] });
    const part = bundleOf('part', { choices: [{ id: 'p', title: 'Part', pick: 'all', of: [{ feature: 'telegram' }] }] });
    const model = loadPanelWith(depsWith({}, { OMC_TELEGRAM: 'maybe' }));
    const cat = catalogOf([core, route, part]);
    for (const id of ['core', 'route', 'part']) {
      expect(bundleView(model, cat, id).state).toBe('setup');
      expect(bundleView(model, cat, id).places.on).toBe(0);
    }
  });

  it('off: a place that is off, a depends feature included, is not on and not by hand', () => {
    const core = bundleOf('core', { core: [{ feature: 'notify' }] });
    const model = loadPanelWith(depsWith());
    const view = bundleView(model, catalogOf([core]), 'core');
    expect(view.state).toBe('off');
    expect(view.places).toEqual({ on: 0, total: 1 });
    expect(view.byHand).toBe(0);
  });
});

describe('bundle state', () => {
  it('hand: every core and choice place is by hand', () => {
    const b = bundleOf('hand', { core: [{ feature: 'provider-workers' }] });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'hand').state).toBe('hand');
  });

  it('off: no core or choice place is on or custom', () => {
    const b = bundleOf('off', { core: [{ feature: 'telegram' }] });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'off').state).toBe('off');
  });

  it('partly: a place is off while another is on', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' })), CHAT, 'chat-notifications');
    expect(view.state).toBe('partly');
    expect(view.places).toEqual({ on: 1, total: 2 });
  });

  it('setup: two routes of one one-choice are on', () => {
    const b = bundleOf('pair', {
      choices: [{ id: 'd', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] }],
    });
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_TEAM_PR_FLOW: '1', OMC_TEAMS_AUTO_MERGE: '1' })), catalogOf([b]), 'pair');
    expect(view.state).toBe('setup');
    expect(view.notes).toContain('Only one of these can be on.');
  });

  it('on: every place is on and nothing is missing', () => {
    const b = bundleOf('on', { core: [{ feature: 'runtime-v2' }] });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'on').state).toBe('on');
  });
});

describe('bundle state examples', () => {
  it('chat notifications, nothing set: off, 0 of 2 places', () => {
    const view = bundleView(loadPanelWith(depsWith()), CHAT, 'chat-notifications');
    expect(view.state).toBe('off');
    expect(view.places).toEqual({ on: 0, total: 2 });
  });

  it('chat notifications, notify depends and Telegram on: partly, 1 of 2', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' })), CHAT, 'chat-notifications');
    expect(view.state).toBe('partly');
    expect(view.places).toEqual({ on: 1, total: 2 });
  });

  it('chat notifications, both on, no token: setup', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_NOTIFY: '1', OMC_TELEGRAM: '1' })), CHAT, 'chat-notifications');
    expect(view.state).toBe('setup');
  });

  it('chat notifications, both on, token set, add-ons off: on, 0 of 9 add-ons', () => {
    const shell = { OMC_TELEGRAM_BOT_TOKEN: 'token', OMC_TELEGRAM_CHAT_ID: 'chat' };
    const view = bundleView(loadPanelWith(depsWith(shell, { OMC_NOTIFY: '1', OMC_TELEGRAM: '1' })), CHAT, 'chat-notifications');
    expect(view.state).toBe('on');
    expect(view.counter).toEqual({ kind: 'add-ons', on: 0, total: 9 });
  });

  it('a core made only of features the user switches by hand: hand', () => {
    const b = bundleOf('manual', { core: [{ feature: 'provider-workers' }] });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'manual').state).toBe('hand');
  });

  it('session channel: channel on, three routes by hand: on, 1 by hand, not checked', () => {
    const b = bundleOf('session-channel', {
      core: [{ feature: 'channel' }],
      choices: [
        {
          id: 'sources',
          title: 'Sources',
          pick: 'any',
          of: [{ feature: 'channel-inbox' }, { feature: 'channel-homeassistant' }, { feature: 'channel-msgraph' }],
        },
      ],
    });
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_CHANNEL: '1' })), catalogOf([b]), 'session-channel');
    expect(view.state).toBe('on');
    expect(view.byHand).toBe(1);
  });

  it('write checks, all off: off, 0 of 4 parts', () => {
    const view = bundleView(loadPanelWith(depsWith()), catalogOf([WRITE_CHECKS]), 'write-checks');
    expect(view.state).toBe('off');
    expect(view.counter).toEqual({ kind: 'parts', on: 0, total: 4 });
  });

  it('write checks, only security-patterns on: on, 1 of 4 parts', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_SECURITY_PATTERNS: 'block' })), catalogOf([WRITE_CHECKS]), 'write-checks');
    expect(view.state).toBe('on');
    expect(view.counter).toEqual({ kind: 'parts', on: 1, total: 4 });
  });

  it('team delivery, both routes on: setup, with the one-only note', () => {
    const b = bundleOf('team-delivery', {
      choices: [{ id: 'delivery', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] }],
    });
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_TEAM_PR_FLOW: '1', OMC_TEAMS_AUTO_MERGE: '1' })), catalogOf([b]), 'team-delivery');
    expect(view.state).toBe('setup');
    expect(view.notes).toEqual(['Only one of these can be on.']);
  });
});

describe('BundleView fields', () => {
  it('places: counts the core, the choices and the uses', () => {
    const b = bundleOf('places', {
      core: [{ feature: 'runtime-v2' }],
      choices: [{ id: 'r', title: 'Route', pick: 'any', of: [{ feature: 'telegram' }] }],
      uses: [{ anyOf: ['provider-workers'] }],
    });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'places').places.total).toBe(3);
  });

  it('counter, add-ons: the add-ons that are on out of all of them', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_NOTIFY_COMPACTION: '1' })), CHAT, 'chat-notifications');
    expect(view.counter).toEqual({ kind: 'add-ons', on: 1, total: 9 });
  });

  it('counter, parts: the parts and the add-ons together when the bundle has an all choice', () => {
    const view = bundleView(loadPanelWith(depsWith({}, { OMC_GENERATED_FILE_GUARD: '1' })), catalogOf([WRITE_CHECKS]), 'write-checks');
    expect(view.counter).toEqual({ kind: 'parts', on: 1, total: 4 });
  });

  it('byHand: the places that the user switches by hand', () => {
    const b = bundleOf('by-hand', { core: [{ feature: 'provider-workers' }], choices: [{ id: 'c', title: 'C', pick: 'any', of: [{ feature: 'channel-inbox' }] }] });
    expect(bundleView(loadPanelWith(depsWith()), catalogOf([b]), 'by-hand').byHand).toBe(2);
  });

  it('notes: a mode other than the bundle uses reads "on, <mode>; the bundle uses on"', () => {
    const b = bundleOf('modes', { core: [{ feature: 'role-bash-guard' }] });
    const model = loadPanelWith(depsWith({}, { OMC_ROLE_BASH_GUARD: 'shadow' }));
    expect(bundleView(model, catalogOf([b]), 'modes').notes).toEqual([`${titleOf(model, 'role-bash-guard')}: on, shadow; the bundle uses on`]);
  });

  it('notes: an earlier value in a Claude Code session gives one session note', () => {
    const b = bundleOf('session', { core: [{ feature: 'telegram' }] });
    const model = loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' }));
    expect(bundleView(model, catalogOf([b]), 'session').notes).toEqual([SESSION_NOTE]);
  });
});

describe('uses', () => {
  const USES_ONE = bundleOf('uses-one', { uses: [{ anyOf: ['telegram'] }] });
  const USES_SEVERAL = bundleOf('uses-several', { uses: [{ anyOf: ['telegram', 'discord'] }] });

  it('one id: no question, the feature is turned on', () => {
    const plan = planBundle(loadPanelWith(depsWith()), catalogOf([USES_ONE]), 'uses-one', 'on');
    expect(plan.questions).toEqual([]);
    expect(changeIds(plan)).toEqual(['telegram']);
  });

  it('several ids: asks with id uses-1 and title Needs one of; a pick turns on that one', () => {
    const cat = catalogOf([USES_SEVERAL]);
    const asked = planBundle(loadPanelWith(depsWith()), cat, 'uses-several', 'on');
    expect(asked.status).toBe('needs-pick');
    expect(asked.changes).toEqual([]);
    expect(asked.questions.map((question) => [question.id, question.title, question.pick])).toEqual([['uses-1', 'Needs one of', 'any']]);
    expect(changeIds(planBundle(loadPanelWith(depsWith()), cat, 'uses-several', 'on', { picks: ['discord'] }))).toEqual(['discord']);
  });
});

describe('picking routes', () => {
  it('one: nothing is asked when a route is on; another route is invalid; nothing on and no picks asks; one pick turns it on; two are invalid', () => {
    const cat = catalogOf([DELIVERY]);
    const onModel = loadPanelWith(depsWith({}, { OMC_TEAM_PR_FLOW: '1' }));
    expect(planBundle(onModel, cat, 'delivery', 'on').status).toBe('nothing');
    expect(planBundle(onModel, cat, 'delivery', 'on').questions).toEqual([]);
    const other = planBundle(onModel, cat, 'delivery', 'on', { picks: ['teams-auto-merge'] });
    expect(other.status).toBe('invalid');
    expect(other.problem).toBe(`Turn off ${titleOf(onModel, 'team-pr-flow')} first; only one of these can be on.`);

    const offModel = loadPanelWith(depsWith());
    const asked = planBundle(offModel, cat, 'delivery', 'on');
    expect(asked.status).toBe('needs-pick');
    expect(asked.changes).toEqual([]);
    expect(asked.questions.map((question) => question.id)).toEqual(['d']);
    expect(planBundle(offModel, cat, 'delivery', 'on', { picks: ['team-pr-flow'] }).status).toBe('ready');
    const two = planBundle(offModel, cat, 'delivery', 'on', { picks: ['team-pr-flow', 'teams-auto-merge'] });
    expect(two.status).toBe('invalid');
    expect(two.problem).toBe('Pick one of these.');
  });

  it('any: a route that is on does not ask, and a pick adds to it; nothing on and no picks asks; picks turn all of them on', () => {
    const cat = catalogOf([ANY_ROUTES]);
    const onModel = loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' }));
    const added = planBundle(onModel, cat, 'any-routes', 'on', { picks: ['discord'] });
    expect(added.status).toBe('ready');
    expect(changeIds(added)).toEqual(['discord']);

    const offModel = loadPanelWith(depsWith());
    expect(planBundle(offModel, cat, 'any-routes', 'on').status).toBe('needs-pick');
    const both = planBundle(offModel, cat, 'any-routes', 'on', { picks: ['telegram', 'discord'] });
    expect(both.status).toBe('ready');
    expect(changeIds(both)).toEqual(['telegram', 'discord']);
  });

  it('all: nothing is asked; parts are switched on by the rules; a pick is invalid, since there are no routes', () => {
    const cat = catalogOf([ALL_PARTS]);
    const model = loadPanelWith(depsWith({}, { OMC_SECURITY_PATTERNS: 'block' }));
    const plan = planBundle(model, cat, 'all-parts', 'on');
    expect(plan.questions).toEqual([]);
    expect(changeIds(plan)).toEqual(['generated-file-guard']);
    const picked = planBundle(loadPanelWith(depsWith()), cat, 'all-parts', 'on', { picks: ['security-patterns'] });
    expect(picked.status).toBe('invalid');
    expect(picked.problem).toBe('Use --with or --without; this bundle has no routes.');
  });
});

describe('notify: OMC_NOTIFY decides the state, and the config file decides sending', () => {
  const KEY_MISSING = 'Set notifications.enabled to true in the config file.';
  const NOTES = catalogOf([bundleOf('notes', { core: [{ feature: 'notify' }] })]);
  const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keyMissing = (missing: string[]): boolean => missing.some((text) => text.startsWith('Set notifications.enabled'));
  // A need that names a key the file lacks: the section key, or a named profile key.
  const keyReported = (missing: string[]): boolean => missing.some((text) => text.startsWith('Set notifications.') || text.startsWith('Set notificationProfiles.'));

  it('file false and OMC_NOTIFY=1 in settings.json: on, and the need names the section key it lacks', () => {
    writeOmcConfig({ notifications: { enabled: false } });
    const model = loadPanelWith(depsWith({}, { OMC_NOTIFY: '1' }));
    expect(viewOf(model, 'notify').state).toBe('on');
    expect(viewOf(model, 'notify').missing).toContain(KEY_MISSING);
  });

  it('file false and OMC_NOTIFY=1 in the shell: on, and the need names the section key it lacks', () => {
    writeOmcConfig({ notifications: { enabled: false } });
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(view.missing).toContain(KEY_MISSING);
  });

  it('file true and OMC_NOTIFY=1: on, and the need asks for no key', () => {
    writeOmcConfig({ notifications: { enabled: true } });
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(keyMissing(view.missing)).toBe(false);
  });

  it('no notification keys and OMC_NOTIFY=1: on, and the need asks for no key', () => {
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(keyMissing(view.missing)).toBe(false);
  });

  it('every section and profile off, OMC_NOTIFY=1: on, and the need names the section key', () => {
    writeOmcConfig({ notifications: { enabled: false }, notificationProfiles: { desk: { enabled: false }, phone: { enabled: false } } });
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(view.missing).toContain(KEY_MISSING);
  });

  it('a file that is not JSON, with a comment, and OMC_NOTIFY=1: on, and the need says the file is not valid JSON', () => {
    writeFileSync(join(config, '.omc-config.json'), '{\n  // kept by hand\n  "notifications": { "enabled": true }\n}\n');
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(view.missing.some((text) => text.includes('not valid JSON'))).toBe(true);
  });

  it('an enabled profile that is not named meets nothing: the need names the section key and the profile as a way', () => {
    writeOmcConfig({ notifications: { enabled: false }, notificationProfiles: { work: { enabled: true } } });
    const view = viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '1' })), 'notify');
    expect(view.state).toBe('on');
    expect(view.missing).toContain('Set notifications.enabled to true in the config file, or name an enabled profile in OMC_NOTIFY_PROFILE: work.');
  });

  it('turning it on while the file holds a disabled section writes OMC_NOTIFY=1 from settings.json, and the bundle is not on', async () => {
    writeOmcConfig({ notifications: { enabled: false } });
    const d = depsWith({}, { OMC_NOTIFY: '0' });
    const plan = planBundle(loadPanelWith(d), NOTES, 'notes', 'on');
    expect(plan.rows.find((item) => item.id === 'notify')?.to).toBe('on');
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY: '1' });
    const after = loadPanelWith(d);
    expect(viewOf(after, 'notify').state).toBe('on');
    expect(viewOf(after, 'notify').missing).toContain(KEY_MISSING);
    expect(bundleView(after, NOTES, 'notes').state).not.toBe('on');
  });

  // Every layout of the notification keys, with OMC_NOTIFY unset, 0 and 1, and OMC_NOTIFY_PROFILE unset, an existing name or a name the
  // file lacks. The sender is the real getNotificationConfig, which reads the same name from the process environment, so the table sets both.
  // The need is reported exactly when a decider exists (the named profile when it exists, else the section) and the sender does not send.
  const SECTIONS: Array<[string, Record<string, unknown> | null | undefined]> = [
    ['none', undefined],
    ['null', null],
    ['without enabled', { telegram: {} }],
    ['enabled true', { enabled: true }],
    ['enabled false', { enabled: false }],
  ];
  const PROFILES: Array<[string, Record<string, unknown> | null | undefined]> = [
    ['none', undefined],
    ['all off', { desk: { enabled: false }, phone: { enabled: false } }],
    ['one on', { desk: { enabled: true }, phone: { enabled: false } }],
  ];
  const SELECTED: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ['existing', 'desk'],
    ['missing', 'ghost'],
  ];
  const LEGACY: Array<[string, Record<string, unknown> | undefined]> = [
    ['none', undefined],
    ['on', { telegram: { enabled: true, botToken: '1:abc', chatId: '1' } }],
  ];
  const ENVS: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ['0', '0'],
    ['1', '1'],
  ];

  for (const [sectionName, section] of SECTIONS) {
    for (const [profilesName, profiles] of PROFILES) {
      for (const [selectedName, selected] of SELECTED) {
        for (const [legacyName, legacy] of LEGACY) {
          for (const [envName, env] of ENVS) {
            it(`section ${sectionName}, profiles ${profilesName}, OMC_NOTIFY_PROFILE ${selectedName}, stopHookCallbacks ${legacyName}, OMC_NOTIFY ${envName}`, () => {
              const file: Record<string, unknown> = {};
              if (section !== undefined) file.notifications = section;
              if (profiles !== undefined) file.notificationProfiles = profiles;
              if (legacy !== undefined) file.stopHookCallbacks = legacy;
              writeOmcConfig(file);
              const savedProfile = process.env.OMC_NOTIFY_PROFILE;
              if (selected === undefined) delete process.env.OMC_NOTIFY_PROFILE;
              else process.env.OMC_NOTIFY_PROFILE = selected;
              try {
                const sender = getNotificationConfig(undefined, () => ({}), { quiet: true });
                const sends = sender !== null && sender.enabled === true;
                const profileExists = selected !== undefined && isRecord(profiles) && Boolean(profiles[selected]);
                const sectionExists = section !== undefined && section !== null;
                const decider = profileExists || sectionExists;
                const shell: Record<string, string> = {
                  ...(env === undefined ? {} : { OMC_NOTIFY: env }),
                  ...(selected === undefined ? {} : { OMC_NOTIFY_PROFILE: selected }),
                };
                const view = viewOf(loadPanelWith(depsWith(shell)), 'notify');

                // The state is the variable's: the panel never reads the file for it.
                expect(view.state).toBe(env === '0' ? 'off' : env === '1' ? 'on' : 'depends');
                // The need is reported exactly when its decider does not send.
                expect(keyReported(view.missing)).toBe(decider && !sends);
              } finally {
                if (savedProfile === undefined) delete process.env.OMC_NOTIFY_PROFILE;
                else process.env.OMC_NOTIFY_PROFILE = savedProfile;
              }
            });
          }
        }
      }
    }
  }
});

describe('notify and notifications.enabled in the config file', () => {
  const KEY_MISSING = 'Set notifications.enabled to true in the config file.';
  const READER_OFF = 'Without OMC_NOTIFY=0 the config file may still send notices, so it is set off.';
  const NOTES = catalogOf([bundleOf('notes', { addons: [{ feature: 'notify', without: 'w' }] })]);
  const keyMissing = (missing: string[]): boolean => missing.some((text) => text.startsWith('Set notifications.enabled'));

  it('a section on, OMC_NOTIFY unset: depends, with no note, and the need asks for nothing', () => {
    writeOmcConfig({ notifications: { enabled: true } });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(view.note).toBeUndefined();
    expect(keyMissing(view.missing)).toBe(false);
  });

  it('a section off, OMC_NOTIFY unset: depends, and the need asks for the section key', () => {
    writeOmcConfig({ notifications: { enabled: false } });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(view.missing).toContain(KEY_MISSING);
  });

  it('no notification keys: depends, and the environment alone meets the need', () => {
    writeOmcConfig({ notifyOther: true });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(keyMissing(view.missing)).toBe(false);
  });

  it('presence profiles set only in settings.json, one on: the need does not see them, so it names the section key, and disabling writes OMC_NOTIFY=0', async () => {
    writeOmcConfig({ notifications: { enabled: false }, notificationProfiles: { desk: { enabled: true }, phone: { enabled: false } } });
    const d = depsWith({}, { OMC_PRESENCE_PROFILE_ACTIVE: 'desk', OMC_PRESENCE_PROFILE_AWAY: 'phone' });
    expect(viewOf(loadPanelWith(d), 'notify').state).toBe('depends');
    expect(keyMissing(viewOf(loadPanelWith(d), 'notify').missing)).toBe(true);
    const cat = catalogOf([bundleOf('notes', { addons: [{ feature: 'notify', without: 'w' }] })]);
    const plan = planBundle(loadPanelWith(d), cat, 'notes', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['notify', 'off']]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv().OMC_NOTIFY).toBe('0');
  });

  it('null in the section and in the profiles: the panel loads, and the state is depends', () => {
    writeOmcConfig({ notifications: null, notificationProfiles: null });
    expect(viewOf(loadPanelWith(depsWith()), 'notify').state).toBe('depends');
    writeOmcConfig({ notifications: 'yes', notificationProfiles: ['desk'] });
    expect(viewOf(loadPanelWith(depsWith()), 'notify').state).toBe('depends');
  });

  it('a section without a boolean enabled: depends, and the need asks for the section key', () => {
    writeOmcConfig({ notifications: { telegram: {} } });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(view.missing).toContain(KEY_MISSING);
  });

  it('profiles that are all off and no section, none named: depends, and the environment alone meets the need', () => {
    writeOmcConfig({ notificationProfiles: { desk: { enabled: false }, phone: { enabled: false } } });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(keyMissing(view.missing)).toBe(false);
  });

  it('a section off with a legacy stopHookCallbacks entry on: depends, and the legacy block does not meet the need', () => {
    writeOmcConfig({ notifications: { enabled: false }, stopHookCallbacks: { telegram: { enabled: true, botToken: '1:abc', chatId: '1' } } });
    const view = viewOf(loadPanelWith(depsWith()), 'notify');
    expect(view.state).toBe('depends');
    expect(view.missing).toContain(KEY_MISSING);
  });

  it('OMC_NOTIFY=0 in the shell turns it off, with the file on or off', () => {
    writeOmcConfig({ notifications: { enabled: true } });
    expect(viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '0' })), 'notify').state).toBe('off');
    writeOmcConfig({ notifications: { enabled: false } });
    expect(viewOf(loadPanelWith(depsWith({ OMC_NOTIFY: '0' })), 'notify').state).toBe('off');
  });

  it('turning it off writes OMC_NOTIFY=0, which the switch reads, and the panel then shows it off', async () => {
    writeOmcConfig({ notifications: { enabled: true } });
    const cat = catalogOf([bundleOf('notes', { addons: [{ feature: 'notify', without: 'w' }] })]);
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), cat, 'notes', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['notify', 'off']]);
    expect(plan.rows[0].effects.map((effect) => effect.text)).toContain(
      'Off stops session notices, and the Telegram, Discord and Slack targets of an enabled stopHookCallbacks entry at session end; its file target still writes. omc notify send, the Telegram file and channel tools, mail triggers and the reply and relay adapters still send, since they read the config file and not OMC_NOTIFY.',
    );
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY: '0' });
    expect(viewOf(loadPanelWith(d), 'notify').state).toBe('off');
  });

  it('turning a bundle off while notify is depends writes OMC_NOTIFY=0, and the row says the config file may still send', async () => {
    writeOmcConfig({});
    const d = depsWith();
    expect(viewOf(loadPanelWith(d), 'notify').state).toBe('depends');
    const plan = planBundle(loadPanelWith(d), NOTES, 'notes', 'off');
    const row = plan.rows.find((item) => item.id === 'notify');
    expect(row?.to).toBe('off');
    expect(row?.note).toBe(READER_OFF);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY: '0' });
    expect(viewOf(loadPanelWith(d), 'notify').state).toBe('off');
  });

  it('event-ledger and presence-gate do not ask to turn notify on when OMC_NOTIFY=1 and the file holds the keys', () => {
    writeOmcConfig({ notifications: { enabled: false } });
    const model = loadPanelWith(depsWith({ OMC_NOTIFY: '1' }));
    expect(viewOf(model, 'notify').state).toBe('on');
    for (const id of ['event-ledger', 'presence-gate']) {
      expect(viewOf(model, id).missing.some((text) => text.startsWith('Turn on notify first'))).toBe(false);
    }
  });

  it('turning it on while the file holds an enabled section writes OMC_NOTIFY=1, and the view is on with no key asked', async () => {
    writeOmcConfig({ notifications: { enabled: true } });
    // Telegram is on, so the bundle's platform need is met and the plan writes the switch.
    const d = depsWith({}, { OMC_TELEGRAM: '1' });
    const plan = planBundle(loadPanelWith(d), NOTES, 'notes', 'on');
    expect(plan.rows.find((item) => item.id === 'notify')?.to).toBe('on');
    await applyChangesWith(d, plan.changes);
    expect(userEnv().OMC_NOTIFY).toBe('1');
    const view = viewOf(loadPanelWith(d), 'notify');
    expect(view.state).toBe('on');
    expect(keyMissing(view.missing)).toBe(false);
  });
});
