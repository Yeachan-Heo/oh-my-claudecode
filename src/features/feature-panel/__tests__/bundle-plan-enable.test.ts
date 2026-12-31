import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getUserConfigPath } from '../../../utils/paths.js';
import { ADAPTERS } from '../adapters/index.js';
import { conflictsAfter } from '../bundle-plan-assembly.js';
import { bundleView } from '../bundle-plan-state.js';
import { planBundle } from '../bundle-plan.js';
import { applyChangesWith, loadPanelWith } from '../panel.js';
import type { BundleEntry, FeatureConflict } from '../types.js';
import {
  ALL_CAT, bundleOf, catalogOf, changeIds, CHAT, DELIVERY, depsWith, HELD_PROJECT, leftIds, POSITION,
  TEAM_WORKER_SAFETY, titleOf, useBundleSandbox, userEnv, viewOf, xdg,
} from './bundle-plan-fixture.js';

// Cases for the plans that turn a bundle on, their consent, warnings and options, run against the real registry.

useBundleSandbox();

describe('enable: parts and add-ons', () => {
  it('custom value: left, it holds a value the panel does not know', () => {
    const model = loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: 'maybe' }));
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.left).toEqual([{ id: 'content-rules', title: titleOf(model, 'content-rules'), role: 'addon', text: 'holds a value the panel does not know' }]);
    expect(plan.changes).toEqual([]);
  });

  it('on in another mode than the bundle uses: left, "on, <mode>; the bundle uses <mode>"', () => {
    const model = loadPanelWith(depsWith({}, { OMC_ROLE_BASH_GUARD: 'shadow' }));
    const plan = planBundle(model, POSITION({ feature: 'role-bash-guard', mode: 'deny', without: 'w' }), 'pos', 'on');
    expect(plan.left.map((item) => item.text)).toEqual(['on, shadow; the bundle uses deny']);
    expect(plan.changes).toEqual([]);
  });

  it('on: no row and no left line; nothing to do', () => {
    const model = loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: '1' }));
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.status).toBe('nothing');
    expect(plan.rows).toEqual([]);
    expect(plan.left).toEqual([]);
    expect(plan.byHand).toEqual([]);
  });

  it('left out with --without: left, "you left it out"', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on', { without: ['content-rules'] });
    expect(plan.left.map((item) => item.text)).toEqual(['you left it out']);
  });

  it('starts off and not taken with --with: left with its startsOff text; with --with it is changed', () => {
    const addon = { feature: 'content-rules', without: 'w', startsOff: 'Does nothing until you write rule files.' };
    const model = loadPanelWith(depsWith());
    const left = planBundle(model, POSITION(addon), 'pos', 'on');
    expect(left.left.map((item) => item.text)).toEqual(['Does nothing until you write rule files.']);
    expect(changeIds(planBundle(model, POSITION(addon), 'pos', 'on', { with: ['content-rules'] }))).toEqual(['content-rules']);
  });

  it('a switch the panel cannot change: byHand with its howTo', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'channel-inbox', without: 'w' }), 'pos', 'on');
    expect(plan.byHand).toEqual([{ id: 'channel-inbox', title: titleOf(model, 'channel-inbox'), howTo: viewOf(model, 'channel-inbox').howTo ?? '' }]);
    expect(plan.changes).toEqual([]);
  });

  it('held by another place: byHand with the held sentence', () => {
    const model = loadPanelWith(depsWith({}, {}, { OMC_CONTENT_RULES: '0' }));
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.byHand).toEqual([{ id: 'content-rules', title: titleOf(model, 'content-rules'), howTo: HELD_PROJECT }]);
  });

  it('held core feature: its options are not turned on with it', () => {
    const mail = catalogOf([bundleOf('mail', { core: [{ feature: 'email', options: [{ name: 'OMC_CHANNEL_MESSAGE_TOOL' }] }] })]);
    const model = loadPanelWith(depsWith({ OMC_EMAIL: '0' }));
    const plan = planBundle(model, mail, 'mail', 'on');
    expect(plan.byHand.map((item) => item.id)).toEqual(['email']);
    expect(changeIds(plan)).toEqual([]);
  });

  it('off by the user settings and not taken with --with: left, "off, set by you"', () => {
    const model = loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: '0' }));
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.left.map((item) => item.text)).toEqual(['off, set by you']);
  });

  it('a missing need: left, "left off: <text>"', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'tools-telegram', without: 'w' }), 'pos', 'on');
    const missing = viewOf(model, 'tools-telegram').gaps.filter((gap) => gap.kind === 'missing').map((gap) => gap.text);
    expect(missing.length).toBeGreaterThan(0);
    expect(plan.left.map((item) => item.text)).toEqual([`left off: ${missing.join(' ')}`]);
  });

  it('a switch need that stays unmet: left, "left off: turn on <titles> first"', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'notify-outbox', without: 'w' }), 'pos', 'on');
    // Five switches meet the need (anyOf of notify-outbox): the first three titles, then the count of the rest.
    const titles = ['webhook', 'relay', 'telegram'].map((id) => titleOf(model, id));
    expect(plan.left.map((item) => item.text)).toEqual([`left off: turn on ${titles.join(', ')} and 2 more first`]);
    expect(plan.changes).toEqual([]);
  });

  it('the rest: changed, with the mode of the bundle', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.changes).toEqual([{ target: { feature: 'content-rules' }, to: 'on', expected: viewOf(model, 'content-rules').revision }]);
    expect(plan.status).toBe('ready');
  });
});

// Examples

describe('enable: a switch need that is not met', () => {
  it('an add-on whose feature is switched off: left off with the switch named first, also when taken with --with', () => {
    const cat = POSITION({ feature: 'pressure-output', without: 'w' });
    // The variable of the add-on is set, so the only unmet need is the switch of hud.
    const model = loadPanelWith(depsWith({ OMC_PRESSURE_WINDOW_TOKENS: '200000' }));
    const expected = [`left off: turn on ${titleOf(model, 'hud')} first`];
    const plain = planBundle(model, cat, 'pos', 'on');
    expect(plain.status).toBe('nothing');
    expect(plain.left.map((item) => item.text)).toEqual(expected);
    const taken = planBundle(model, cat, 'pos', 'on', { with: ['pressure-output'] });
    expect(taken.status).toBe('nothing');
    expect(taken.left.map((item) => item.text)).toEqual(expected);
    expect(taken.changes).toEqual([]);
  });
});

describe('enable examples', () => {
  it('any, Telegram picked with token and chat in the shell: four changes, seven left, and the write gives four entries', async () => {
    const d = depsWith({ OMC_TELEGRAM_BOT_TOKEN: 'token', OMC_TELEGRAM_CHAT_ID: 'chat' });
    const model = loadPanelWith(d);
    const plan = planBundle(model, CHAT, 'chat-notifications', 'on', { picks: ['telegram'] });
    expect(plan.status).toBe('ready');
    expect(changeIds(plan)).toEqual(['telegram', 'notify', 'notify-compaction', 'event-ledger']);
    expect(leftIds(plan)).toEqual(['notify-send', 'notify-last-reply', 'notify-outbox', 'presence-gate', 'tools-telegram', 'secrets-op', 'secrets-helper']);
    expect(plan.consent).toEqual([]);
    expect(plan.warnings).toEqual([]);
    expect(planBundle(model, CHAT, 'chat-notifications', 'on').status).toBe('needs-pick');

    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_NOTIFY_COMPACTION: '1', OMC_EVENT_LEDGER: '1' });
  });

  it('all, nothing left out: two changes, and the write sets both values', async () => {
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), ALL_CAT, 'all-parts', 'on');
    expect(changeIds(plan)).toEqual(['security-patterns', 'generated-file-guard']);
    expect(plan.left).toEqual([]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_SECURITY_PATTERNS: 'block', OMC_GENERATED_FILE_GUARD: '1' });
  });

  it('all, one part left out with --without: one change', () => {
    const plan = planBundle(loadPanelWith(depsWith()), ALL_CAT, 'all-parts', 'on', { without: ['generated-file-guard'] });
    expect(changeIds(plan)).toEqual(['security-patterns']);
    expect(plan.left.map((item) => item.text)).toEqual(['you left it out']);
  });

  it('all, a start-off part taken with --with: one more change', () => {
    const cat = POSITION({ feature: 'session-guard', without: 'w', startsOff: 'Acts only after you freeze a folder.' });
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'pos', 'on', { with: ['session-guard'] });
    expect(changeIds(plan)).toEqual(['session-guard']);
  });

  it('all, picks given: invalid, since this bundle has no routes', () => {
    const plan = planBundle(loadPanelWith(depsWith()), ALL_CAT, 'all-parts', 'on', { picks: ['security-patterns'] });
    expect(plan.status).toBe('invalid');
    expect(plan.problem).toBe('Use --with or --without; this bundle has no routes.');
  });

  it('one, team delivery: a pick adds the route and the add-on; two picks and a second route on are invalid', () => {
    const b = bundleOf('team-delivery', {
      choices: [{ id: 'd', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] }],
      addons: [{ feature: 'team-stack-base', without: 'Stacked branches are not created.' }],
    });
    const cat = catalogOf([b]);
    const model = loadPanelWith(depsWith());
    expect(changeIds(planBundle(model, cat, 'team-delivery', 'on', { picks: ['team-pr-flow'] }))).toEqual(['team-pr-flow', 'team-stack-base']);
    expect(planBundle(model, cat, 'team-delivery', 'on', { picks: ['team-pr-flow', 'teams-auto-merge'] }).problem).toBe('Pick one of these.');
    const withAuto = loadPanelWith(depsWith({}, { OMC_TEAMS_AUTO_MERGE: '1' }));
    expect(planBundle(withAuto, cat, 'team-delivery', 'on', { picks: ['team-pr-flow'] }).problem).toBe(
      `Turn off ${titleOf(withAuto, 'teams-auto-merge')} first; only one of these can be on.`,
    );
  });

  it('manual switch with an option, without --with: three changes, the option feature left with startsOff; with --with: four entries', async () => {
    const cat = catalogOf([TEAM_WORKER_SAFETY]);
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), cat, 'team-worker-safety', 'on');
    expect(changeIds(plan)).toEqual(['restricted-surface', 'worker-binary-attest', 'worker-descriptor-trust-check']);
    expect(plan.left.map((item) => item.id)).toEqual(['team-read-guard', 'team-container']);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_RESTRICTED_SURFACE: '1', OMC_WORKER_BINARY_ATTEST: '1', OMC_WORKER_DESCRIPTOR_TRUST_CHECK: '1' });

    const fresh = depsWith();
    const withGuard = planBundle(loadPanelWith(fresh), cat, 'team-worker-safety', 'on', { with: ['team-read-guard'] });
    // Data order of the parts: team-read-guard is the first part, so its option comes first.
    expect(changeIds(withGuard)).toEqual(['option:OMC_TEAM_WORKER_PERMISSIONS', 'restricted-surface', 'worker-binary-attest', 'worker-descriptor-trust-check']);
    expect(withGuard.byHand).toEqual([]);
    expect(withGuard.rows.find((row) => row.id === 'option:OMC_TEAM_WORKER_PERMISSIONS')?.mode).toBe('guarded');
    await applyChangesWith(fresh, withGuard.changes);
    expect(userEnv()).toEqual({
      OMC_TEAM_WORKER_PERMISSIONS: 'guarded',
      OMC_RESTRICTED_SURFACE: '1',
      OMC_WORKER_BINARY_ATTEST: '1',
      OMC_WORKER_DESCRIPTOR_TRUST_CHECK: '1',
    });
    const afterPlan = loadPanelWith(fresh);
    expect(bundleView(afterPlan, cat, 'team-worker-safety').counter).toEqual({ kind: 'parts', on: 4, total: 5 });
    expect(bundleView(afterPlan, cat, 'team-worker-safety').state).toBe('on');
    expect(planBundle(afterPlan, cat, 'team-worker-safety', 'on', { with: ['team-read-guard'] }).status).toBe('nothing');
  });

  it('session channel, routes by hand only: channel and watch change, three routes stay by hand, a second plan has nothing to do', async () => {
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
      addons: [{ feature: 'watch', without: 'Claude is not told about panes.' }],
    });
    const cat = catalogOf([b]);
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), cat, 'session-channel', 'on');
    expect(changeIds(plan)).toEqual(['channel', 'watch']);
    expect(plan.questions).toEqual([]);
    expect(plan.byHand.map((item) => item.id)).toEqual(['channel-inbox', 'channel-homeassistant', 'channel-msgraph']);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_CHANNEL: '1', OMC_WATCH: '1' });
    const second = planBundle(loadPanelWith(d), cat, 'session-channel', 'on');
    expect(second.status).toBe('nothing');
    expect(second.byHand.map((item) => item.id)).toEqual(['channel-inbox', 'channel-homeassistant', 'channel-msgraph']);
  });
});

// Consent and warnings

describe('consent', () => {
  it('on: costs money and removes protection need their own consent; each is listed with its item', () => {
    const cat = POSITION({ feature: 'channel-github', without: 'w' }, { feature: 'channel', without: 'w' });
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'pos', 'on');
    expect(plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([
      ['costs-money', ['channel-github']],
      ['removes-protection', ['channel']],
    ]);
  });

  it('off with a feature that cannot be reset: consent for removes protection from its off effects', () => {
    const adapters = { ...ADAPTERS, 'guard-set': { read: () => ({ state: 'on' as const }), apply: async () => ({ ok: true, message: '' }) } };
    const cat = POSITION({ feature: 'guard-set', without: 'w' });
    const plan = planBundle(loadPanelWith(depsWith({}, {}, undefined, adapters)), cat, 'pos', 'off', { also: ['guard-set'] });
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['guard-set', 'off']]);
    expect(plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([['removes-protection', ['guard-set']]]);
  });

  it('reset: removes protection only when the default is not on; a default on reset asks for nothing', () => {
    const cat = POSITION({ feature: 'content-rules', without: 'w' }, { feature: 'runtime-v2', without: 'w' });
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: '1', OMC_RUNTIME_V2: '1' })), cat, 'pos', 'off', {
      also: ['content-rules', 'runtime-v2'],
    });
    expect(plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([['removes-protection', ['content-rules']]]);
  });

  it('a route picked in a question: its consent item says it is a route', () => {
    const cat = catalogOf([bundleOf('route', { choices: [{ id: 'pick', title: 'Pick a channel', pick: 'one', of: [{ feature: 'channel-github', without: 'w' }, { feature: 'channel', without: 'w' }] }] })]);
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'route', 'on', { picks: ['channel-github'] });
    expect(plan.consent).toEqual([expect.objectContaining({ kind: 'costs-money', items: [expect.objectContaining({ id: 'channel-github', role: 'route' })] })]);
  });

  it('a feature the bundle uses alone: its consent item says it is a uses', () => {
    const cat = catalogOf([bundleOf('uses-only', { uses: [{ anyOf: ['channel-github'] }] })]);
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'uses-only', 'on');
    expect(plan.consent).toEqual([expect.objectContaining({ kind: 'costs-money', items: [expect.objectContaining({ id: 'channel-github', role: 'uses' })] })]);
  });

  it('a part of a bundle turned on: its consent item says it is a part', () => {
    const cat = catalogOf([bundleOf('parts', { choices: [{ id: 'all-parts', title: 'Parts', pick: 'all', of: [{ feature: 'channel', without: 'w' }] }] })]);
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'parts', 'on');
    expect(plan.consent).toEqual([expect.objectContaining({ kind: 'removes-protection', items: [expect.objectContaining({ id: 'channel', role: 'part' })] })]);
  });

  it('an option that turns protection back on is changed and asks for no consent', () => {
    const cat = catalogOf([bundleOf('guard', { addons: [{ feature: 'team-read-guard', without: 'w', options: [{ name: 'OMC_TEAM_WORKER_PERMISSIONS', mode: 'guarded' }] }] })]);
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_TEAM_WORKER_PERMISSIONS: 'bypass' })), cat, 'guard', 'on');
    expect(changeIds(plan)).toContain('option:OMC_TEAM_WORKER_PERMISSIONS');
    expect(plan.consent.flatMap((group) => group.items.map((item) => item.id))).not.toContain('option:OMC_TEAM_WORKER_PERMISSIONS');
  });

  it('a feature turned on in a mode: its consent comes from the effects that are on, not from the off ones', () => {
    const cat = catalogOf([bundleOf('judge', { addons: [{ feature: 'role-bash-guard', mode: 'shadow', without: 'w' }] })]);
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'judge', 'on');
    expect(plan.consent).toEqual([
      expect.objectContaining({
        kind: 'removes-protection',
        items: [expect.objectContaining({ id: 'role-bash-guard', text: 'The verify profile (verifier, scientist) lets test runners and scripts run, so a file they write is not refused.' })],
      }),
    ]);
  });

  it('allow-bash: turning it on asks for consent; turning it off, a reset of a default that is on, asks for none', () => {
    mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
    const cat = catalogOf([bundleOf('bash', { addons: [{ feature: 'allow-bash', without: 'w' }] })]);
    writeFileSync(getUserConfigPath(), JSON.stringify({ permissions: { allowBash: false } }));
    const on = planBundle(loadPanelWith(depsWith()), cat, 'bash', 'on', { with: ['allow-bash'] });
    expect(on.consent).toEqual([expect.objectContaining({ kind: 'removes-protection', items: [expect.objectContaining({ id: 'allow-bash', role: 'addon' })] })]);
    writeFileSync(getUserConfigPath(), JSON.stringify({ permissions: { allowBash: true } }));
    const off = planBundle(loadPanelWith(depsWith()), cat, 'bash', 'off');
    expect(off.rows.map((row) => [row.id, row.to])).toEqual([['allow-bash', 'reset']]);
    expect(off.consent).toEqual([]);
  });

  it('reset of a feature whose default depends on the setup: removes protection, asked with its off effects', () => {
    const cat = catalogOf([bundleOf('judge', { addons: [{ feature: 'role-bash-guard', without: 'w' }] })]);
    // Turning it off removes protection, so the plan keeps it unless `also` names it: that is the consent asked here.
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_ROLE_BASH_GUARD: 'deny' })), cat, 'judge', 'off', { also: ['role-bash-guard'] });
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['role-bash-guard', 'reset']]);
    expect(plan.consent).toEqual([
      expect.objectContaining({
        kind: 'removes-protection',
        items: [expect.objectContaining({ id: 'role-bash-guard', text: 'Judging stops and no rows are logged, except for guarded read-only team workers, which stay judged. The default shadow mode refused nothing either.' })],
      }),
    ]);
  });
});

describe('a need whose `when` reads the value the plan sets', () => {
  const LIMIT_MISSING = 'Set OMC_RUN_BUDGET_USD or OMC_RUN_BUDGET_TOKENS.';

  it('spending-limits without any limit: the plan lists the missing limit for budget-enforce, before the write', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, {})), CHAT, 'spending-limits', 'on');
    expect(plan.rows.find((row) => row.id === 'budget-enforce')?.missing.join(' ')).toContain(LIMIT_MISSING);
  });

  it('spending-limits with a limit in the shell: the plan lists no missing limit', () => {
    const plan = planBundle(loadPanelWith(depsWith({ OMC_RUN_BUDGET_USD: '5' }, {})), CHAT, 'spending-limits', 'on');
    expect(plan.rows.find((row) => row.id === 'budget-enforce')?.missing.join(' ')).not.toContain(LIMIT_MISSING);
  });

  it('off in settings.json: the plan of spending-limits still lists the missing limit, and the view of budget-enforce stays silent', () => {
    const d = depsWith({}, { OMC_BUDGET_ENFORCE: 'off' });
    const plan = planBundle(loadPanelWith(d), CHAT, 'spending-limits', 'on');
    expect(plan.rows.find((row) => row.id === 'budget-enforce')?.missing.join(' ')).toContain(LIMIT_MISSING);
    expect(viewOf(loadPanelWith(d), 'budget-enforce').missing.join(' ')).not.toContain(LIMIT_MISSING);
  });

  it('shadow in settings.json: the view of budget-enforce stays silent about the limit', () => {
    const d = depsWith({}, { OMC_BUDGET_ENFORCE: 'shadow' });
    expect(viewOf(loadPanelWith(d), 'budget-enforce').missing.join(' ')).not.toContain(LIMIT_MISSING);
  });

  it('gapsAfter with a waiting change gives the gap the plan gives, so a screen that applies waiting changes sees the same', () => {
    const model = loadPanelWith(depsWith({}, {}));
    const waiting = [{ id: 'budget-enforce', to: 'on' as const, mode: 'hard' }];
    expect(model.gapsAfter?.('budget-enforce', waiting).map((gap) => gap.text).join(' ')).toContain(LIMIT_MISSING);
    expect(model.gapsAfter?.('budget-enforce', []).map((gap) => gap.text).join(' ')).not.toContain(LIMIT_MISSING);
  });

  it('a bundle that sets a `when` on another mode (active): the plan lists the token limit it needs, and not once it is set', () => {
    const cat = catalogOf([bundleOf('active-budget', { core: [{ feature: 'budget-enforce', mode: 'active' }] })]);
    const missing = planBundle(loadPanelWith(depsWith({}, {})), cat, 'active-budget', 'on').rows.find((row) => row.id === 'budget-enforce')?.missing;
    expect(missing).toEqual(['Set OMC_RUN_BUDGET_TOKENS.']);
    const set = planBundle(loadPanelWith(depsWith({ OMC_RUN_BUDGET_TOKENS: '100' }, {})), cat, 'active-budget', 'on').rows.find((row) => row.id === 'budget-enforce')?.missing;
    expect(set).toEqual([]);
  });
});

describe('conflict warnings', () => {
  const PAIR: FeatureConflict[] = [{ a: 'discipline', b: 'finalize', text: 'Only one of them blocks a stop; after a discipline block, finalize lets the turn pass.' }];
  const CONFLICT_CAT = (...addons: BundleEntry['addons']) => catalogOf([bundleOf('pair', { addons })], PAIR);

  it('discipline on and finalize turned on: a warning with the titles, and the write still goes through', async () => {
    const d = depsWith({}, { OMC_DISCIPLINE: '1' });
    const model = loadPanelWith(d);
    const plan = planBundle(model, CONFLICT_CAT({ feature: 'finalize', without: 'w' }), 'pair', 'on');
    expect(plan.warnings).toEqual([
      {
        a: 'discipline',
        b: 'finalize',
        titles: [titleOf(model, 'discipline'), titleOf(model, 'finalize')],
        text: `${titleOf(model, 'discipline')} and ${titleOf(model, 'finalize')}: ${PAIR[0].text}`,
      },
    ]);
    const result = await applyChangesWith(d, plan.changes);
    expect(result.map((item) => item.status)).toEqual(['changed']);
  });

  it('both off, both turned on: a warning', () => {
    const plan = planBundle(loadPanelWith(depsWith()), CONFLICT_CAT({ feature: 'discipline', without: 'w' }, { feature: 'finalize', without: 'w' }), 'pair', 'on');
    expect(plan.warnings.length).toBe(1);
  });

  it('both on and another feature turned on: no warning', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_DISCIPLINE: '1', OMC_FINALIZE: '1' })), CONFLICT_CAT({ feature: 'content-rules', without: 'w' }), 'pair', 'on');
    expect(changeIds(plan)).toEqual(['content-rules']);
    expect(plan.warnings).toEqual([]);
  });

  it('both on and finalize turned off: no warning', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_DISCIPLINE: '1', OMC_FINALIZE: '1' })), CONFLICT_CAT({ feature: 'finalize', without: 'w' }), 'pair', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['finalize', 'reset']]);
    expect(plan.warnings).toEqual([]);
  });

  it('a depends feature counts as off: finalize turned on with discipline on its default does not warn', () => {
    const plan = planBundle(loadPanelWith(depsWith()), CONFLICT_CAT({ feature: 'finalize', without: 'w' }), 'pair', 'on');
    expect(changeIds(plan)).toEqual(['finalize']);
    expect(plan.warnings).toEqual([]);
    expect(conflictsAfter(loadPanelWith(depsWith()), CONFLICT_CAT(), plan.changes)).toEqual([]);
  });
});

// Invalid options, and the code of a plan

describe('plan options and code', () => {
  it('a part given as a route pick in a bundle with routes: invalid, and the message says to use --with or --without', () => {
    const mixed = bundleOf('mixed', {
      choices: [
        { id: 'd', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] },
        { id: 'c', title: 'Checks', pick: 'all', of: [{ feature: 'security-patterns' }] },
      ],
    });
    const plan = planBundle(loadPanelWith(depsWith()), catalogOf([mixed]), 'mixed', 'on', { picks: ['security-patterns'] });
    expect(plan.status).toBe('invalid');
    expect(plan.problem).toBe('security-patterns is a part or add-on, not a route: use --with or --without.');
  });

  it('an unknown bundle is invalid and names the list command', () => {
    const plan = planBundle(loadPanelWith(depsWith()), catalogOf([]), 'nope', 'on');
    expect(plan.status).toBe('invalid');
    expect(plan.problem).toBe('unknown bundle: nope; list them with: omc features bundle list');
  });

  it('a part given with --with that is a route is invalid; an unknown --also is invalid', () => {
    const cat = catalogOf([DELIVERY]);
    expect(planBundle(loadPanelWith(depsWith()), cat, 'delivery', 'on', { with: ['team-pr-flow'] }).problem).toBe(
      'team-pr-flow is not a part or add-on of this bundle.',
    );
    expect(planBundle(loadPanelWith(depsWith()), cat, 'delivery', 'off', { also: ['discord'] }).problem).toBe(
      'discord is not a feature of this bundle.',
    );
  });

  it('a route given with --without is invalid, for a route of a core as well', () => {
    const core = bundleOf('delivery-core', { core: [{ feature: 'team-pr-flow' }] });
    const message = 'team-pr-flow is not a part or add-on of this bundle.';
    expect(planBundle(loadPanelWith(depsWith()), catalogOf([DELIVERY]), 'delivery', 'on', { without: ['team-pr-flow'] }).problem).toBe(message);
    expect(planBundle(loadPanelWith(depsWith()), catalogOf([core]), 'delivery-core', 'on', { without: ['team-pr-flow'] }).problem).toBe(message);
  });

  it('the code is twelve hex characters, the same for the same plan, and different for another change', () => {
    const model = loadPanelWith(depsWith());
    const first = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    const again = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    const other = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on', { without: ['content-rules'] });
    expect(first.code).toMatch(/^[0-9a-f]{12}$/);
    expect(again.code).toBe(first.code);
    expect(other.code).not.toBe(first.code);
  });

  it('content-rules with the shell at 0 and the user file at an unknown value: left, the value is not known', () => {
    const model = loadPanelWith(depsWith({ OMC_CONTENT_RULES: '0' }, { OMC_CONTENT_RULES: 'maybe' }));
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.left.map((item) => item.text)).toEqual(['holds a value the panel does not know']);
  });

  it('notify with nothing set: the left line names three titles and the count of the rest', () => {
    const plan = planBundle(loadPanelWith(depsWith()), POSITION({ feature: 'notify', without: 'w' }), 'pos', 'on');
    expect(plan.left).toHaveLength(1);
    expect(plan.left[0]?.text).toMatch(/and \d+ more first$/);
  });

  it('event-ledger with notify off: left, "left off: turn on <notify title> first", and no change', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'event-ledger', without: 'w' }), 'pos', 'on');
    expect(plan.changes).toEqual([]);
    expect(plan.left.map((item) => item.text)).toEqual([`left off: turn on ${titleOf(model, 'notify')} first`]);
  });

  it('a list switch the bundle turns on: its row says a list does not remember who turned it off', () => {
    const plan = planBundle(loadPanelWith(depsWith()), POSITION({ feature: 'tools-jq', without: 'w' }), 'pos', 'on');
    expect(plan.rows.find((row) => row.id === 'tools-jq')?.note).toBe('a list does not remember who turned it off');
  });

  it('a feature in a mode, and a bundle that uses it: the row of the using bundle has the same mode', () => {
    const judge = bundleOf('judge', { addons: [{ feature: 'role-bash-guard', mode: 'shadow', without: 'w' }] });
    const uses = bundleOf('uses-guard', { uses: [{ anyOf: ['role-bash-guard'] }] });
    const plan = planBundle(loadPanelWith(depsWith()), catalogOf([judge, uses]), 'uses-guard', 'on');
    expect(plan.rows.find((row) => row.id === 'role-bash-guard')?.mode).toBe('shadow');
  });

  it('a route picked with no Telegram token: its row lists what is missing', () => {
    const plan = planBundle(loadPanelWith(depsWith()), CHAT, 'chat-notifications', 'on', { picks: ['telegram'] });
    expect(plan.rows.find((row) => row.id === 'telegram')?.missing.length).toBeGreaterThan(0);
  });

  it('an option of a part with the feature on in settings: the change is the option alone', () => {
    const plan = planBundle(
      loadPanelWith(depsWith({}, { OMC_EMAIL: '1', OMC_CHANNEL: '1' })),
      POSITION({ feature: 'email', without: 'w', options: [{ name: 'OMC_CHANNEL_MESSAGE_TOOL' }] }),
      'pos',
      'on',
    );
    expect(changeIds(plan)).toEqual(['option:OMC_CHANNEL_MESSAGE_TOOL']);
  });
});
