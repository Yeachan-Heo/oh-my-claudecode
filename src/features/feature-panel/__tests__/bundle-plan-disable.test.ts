import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getUserConfigPath } from '../../../utils/paths.js';
import { ADAPTERS } from '../adapters/index.js';
import { catalog } from '../catalog.js';
import { planBundle } from '../bundle-plan.js';
import { REGISTRY } from '../registry.js';
import { applyChangesWith, loadPanelWith } from '../panel.js';
import {
  ALL_CAT, AUTO_CHECK_CORE, AUTO_CHECK_REPOS, bundleOf, catalogOf, changeIds, CHAT, depsWith, DISCIPLINE_CORE,
  GIT_ADDON, HELD_PROJECT, home, HOME_ASSISTANT_CORE, HOME_ASSISTANT_HELD, HOME_ASSISTANT_TOOLS_HELD, POSITION,
  project, REPLY_CORE, TEAM_WORKER_SAFETY, titleOf, useBundleSandbox, userEnv, viewOf, writeOmcConfig, xdg,
} from './bundle-plan-fixture.js';

// Cases for the plans that turn a bundle off, run against the real registry.

useBundleSandbox();

// Disable

describe('disable rules', () => {
  const ADDON = (feature: string) => catalogOf([bundleOf('off', { addons: [{ feature, without: 'w' }] })]);

  it('off or depends: no row and no line; a value the user saved as off stays', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: '0' })), ADDON('content-rules'), 'off', 'off');
    expect(plan.status).toBe('nothing');
    expect(plan.rows).toEqual([]);
    expect(plan.left).toEqual([]);
  });

  it('custom value: left, it holds a value the panel does not know', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: 'maybe' })), ADDON('content-rules'), 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual(['holds a value the panel does not know']);
  });

  it('a manual feature with options: no row for the feature; an on option gets a line with the command that turns it off', () => {
    const cat = catalogOf([bundleOf('guard', { addons: [{ feature: 'team-read-guard', without: 'w', options: [{ name: 'OMC_TEAM_WORKER_PERMISSIONS', mode: 'guarded' }] }] })]);
    const model = loadPanelWith(depsWith({}, { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' }));
    const plan = planBundle(model, cat, 'guard', 'off');
    expect(plan.rows).toEqual([]);
    expect(plan.left.map((item) => item.text)).toEqual([
      'this option stays on; turn it off with: omc features unset team-read-guard OMC_TEAM_WORKER_PERMISSIONS',
    ]);
  });

  it('a switch the panel cannot change: byHand, "Undo by hand: <howTo>"', () => {
    const model = loadPanelWith(depsWith({}, { OMC_STATE_DIR: '1' }));
    const plan = planBundle(model, ADDON('state-dir'), 'off', 'off');
    expect(plan.byHand).toEqual([{ id: 'state-dir', title: titleOf(model, 'state-dir'), howTo: `Undo by hand: ${viewOf(model, 'state-dir').howTo ?? ''}` }]);
    expect(plan.rows).toEqual([]);
  });

  it('held by another place: byHand with the held sentence', () => {
    const model = loadPanelWith(depsWith({}, {}, { OMC_TELEGRAM: '1' }));
    const plan = planBundle(model, ADDON('telegram'), 'off', 'off');
    expect(plan.byHand).toEqual([{ id: 'telegram', title: titleOf(model, 'telegram'), howTo: HELD_PROJECT }]);
  });

  it('on by default and nothing saved: left, "on by default"', () => {
    const plan = planBundle(loadPanelWith(depsWith()), ADDON('runtime-v2'), 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual(['on by default']);
  });

  it('a feature that stays on needs it: left, "<title> uses it"', () => {
    const model = loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1', OMC_EVENT_WATCH: '1' }));
    const plan = planBundle(model, ADDON('telegram'), 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual([`${titleOf(model, 'event-watch')} uses it`]);
    expect(plan.rows).toEqual([]);
  });

  it('a possibility of a feature that stays on keeps it, even when another possibility also works', () => {
    const model = loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1', OMC_DISCORD: '1', OMC_EVENT_WATCH: '1' }));
    const plan = planBundle(model, ADDON('telegram'), 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual([`${titleOf(model, 'event-watch')} uses it`]);
  });

  it('another bundle with state on, partly or setup uses it: left, "<bundle title> uses it"', () => {
    const other = bundleOf('other', { title: 'Other bundle', core: [{ feature: 'runtime-v2' }], uses: [{ anyOf: ['telegram'] }] });
    const cat = catalogOf([bundleOf('off', { addons: [{ feature: 'telegram', without: 'w' }] }), other]);
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' })), cat, 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual(['Other bundle uses it']);
    const also = planBundle(loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' })), cat, 'off', 'off', { also: ['telegram'] });
    expect(also.rows.map((row) => row.id)).toEqual(['telegram']);
  });

  it('removes protection when off and the default is not on: left, "kept: turning it off removes protection"', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_CONTENT_RULES: '1' })), ADDON('content-rules'), 'off', 'off');
    expect(plan.left.map((item) => item.text)).toEqual(['kept: turning it off removes protection']);
  });

  it('default on or depends and reset possible: reset with the note; depends: "back to its default", on: "on, set by you -> on by default"', () => {
    const depends = planBundle(loadPanelWith(depsWith({}, { OMC_DISCIPLINE: '1' })), ADDON('discipline'), 'off', 'off');
    expect(depends.rows.map((row) => [row.id, row.to, row.note])).toEqual([['discipline', 'reset', 'back to its default']]);
    const on = planBundle(loadPanelWith(depsWith({}, { OMC_RUNTIME_V2: '1' })), ADDON('runtime-v2'), 'off', 'off');
    expect(on.rows.map((row) => [row.id, row.to, row.note])).toEqual([['runtime-v2', 'reset', 'on, set by you -> on by default']]);
  });

  it('off by default and reset possible: reset with no note', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1' })), ADDON('telegram'), 'off', 'off');
    expect(plan.rows.map((row) => [row.id, row.to, row.note])).toEqual([['telegram', 'reset', undefined]]);
  });

  it('reset not possible: off, "does not remember that you turned it off"', () => {
    const adapters = { ...ADAPTERS, hud: { read: () => ({ state: 'on' as const }), apply: async () => ({ ok: true, message: '' }) } };
    const plan = planBundle(loadPanelWith(depsWith({}, {}, undefined, adapters)), ADDON('hud'), 'off', 'off');
    expect(plan.rows.map((row) => [row.id, row.to, row.note])).toEqual([['hud', 'off', 'does not remember that you turned it off']]);
  });
});

describe('disable examples', () => {
  it('lists an option that several members share once among what stays', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_REPLY_ROUTES: '1' })), CHAT, 'chat-control', 'off');
    expect(plan.left.filter((item) => item.id === 'option:OMC_REPLY_ROUTES')).toHaveLength(1);
  });

  it('any state: three resets, and notify is written off, since the config file could still send after a reset', async () => {
    const d = depsWith({}, { OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_NOTIFY_COMPACTION: '1', OMC_EVENT_LEDGER: '1' });
    const plan = planBundle(loadPanelWith(d), CHAT, 'chat-notifications', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([
      ['telegram', 'reset'],
      ['notify', 'off'],
      ['notify-compaction', 'reset'],
      ['event-ledger', 'reset'],
    ]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY: '0' });
  });

  it('with event-watch on: Telegram stays with "<title> uses it", the other three go', () => {
    const model = loadPanelWith(depsWith({}, { OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_NOTIFY_COMPACTION: '1', OMC_EVENT_LEDGER: '1', OMC_EVENT_WATCH: '1' }));
    const plan = planBundle(model, CHAT, 'chat-notifications', 'off');
    expect(plan.rows.map((row) => row.id)).toEqual(['notify', 'notify-compaction', 'event-ledger']);
    expect(plan.left.map((item) => item.text)).toContain(`${titleOf(model, 'event-watch')} uses it`);
  });

  it('a value saved by hand as 0 stays: no row for it, and the write keeps 0', async () => {
    const d = depsWith({}, { OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_NOTIFY_COMPACTION: '0', OMC_EVENT_LEDGER: '1' });
    const plan = planBundle(loadPanelWith(d), CHAT, 'chat-notifications', 'off');
    expect(plan.rows.map((row) => row.id)).not.toContain('notify-compaction');
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY_COMPACTION: '0', OMC_NOTIFY: '0' });
  });

  it('a value saved by hand as 0 survives enable, disable and enable again', async () => {
    const d = depsWith({ OMC_TELEGRAM_BOT_TOKEN: 'token', OMC_TELEGRAM_CHAT_ID: 'chat' }, { OMC_NOTIFY_COMPACTION: '0' });
    const enable = planBundle(loadPanelWith(d), CHAT, 'chat-notifications', 'on', { picks: ['telegram'] });
    expect(enable.status).toBe('ready');
    expect(changeIds(enable)).not.toContain('notify-compaction');
    expect(enable.left).toContainEqual(expect.objectContaining({ id: 'notify-compaction', text: 'off, set by you' }));
    await applyChangesWith(d, enable.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY_COMPACTION: '0', OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_EVENT_LEDGER: '1' });

    const disable = planBundle(loadPanelWith(d), CHAT, 'chat-notifications', 'off');
    expect(disable.rows.map((row) => row.id)).not.toContain('notify-compaction');
    await applyChangesWith(d, disable.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY_COMPACTION: '0', OMC_NOTIFY: '0' });

    const again = planBundle(loadPanelWith(d), CHAT, 'chat-notifications', 'on', { picks: ['telegram'] });
    expect(changeIds(again)).not.toContain('notify-compaction');
    await applyChangesWith(d, again.changes);
    expect(userEnv()).toEqual({ OMC_NOTIFY_COMPACTION: '0', OMC_TELEGRAM: '1', OMC_NOTIFY: '1', OMC_EVENT_LEDGER: '1' });
  });

  const CHECKS_ON = { OMC_SECURITY_PATTERNS: 'block', OMC_GENERATED_FILE_GUARD: '1' };

  it('all: both parts stay because turning them off removes protection; nothing to do', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, CHECKS_ON)), ALL_CAT, 'all-parts', 'off');
    expect(plan.status).toBe('nothing');
    expect(plan.left.map((item) => item.text)).toEqual([
      'kept: turning it off removes protection',
      'kept: turning it off removes protection',
    ]);
  });

  it('all with also for both: two resets, and the consent lists both', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, CHECKS_ON)), ALL_CAT, 'all-parts', 'off', { also: ['security-patterns', 'generated-file-guard'] });
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([
      ['security-patterns', 'reset'],
      ['generated-file-guard', 'reset'],
    ]);
    expect(plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([
      ['removes-protection', ['security-patterns', 'generated-file-guard']],
    ]);
  });

  it('team worker safety on: two resets; restricted surface and the guard option stay, each with its reason', () => {
    const cat = catalogOf([TEAM_WORKER_SAFETY]);
    const plan = planBundle(
      loadPanelWith(
        depsWith({}, { OMC_RESTRICTED_SURFACE: '1', OMC_WORKER_BINARY_ATTEST: '1', OMC_WORKER_DESCRIPTOR_TRUST_CHECK: '1', OMC_TEAM_WORKER_PERMISSIONS: 'guarded' }),
      ),
      cat,
      'team-worker-safety',
      'off',
    );
    expect(plan.rows.map((row) => row.id)).toEqual(['worker-binary-attest', 'worker-descriptor-trust-check']);
    // The order of the left lines is not significant: they are compared as a set.
    expect(plan.left.map((item) => [item.id, item.text]).sort()).toEqual(
      [
        ['restricted-surface', 'kept: turning it off removes protection'],
        ['option:OMC_TEAM_WORKER_PERMISSIONS', 'this option stays on; turn it off with: omc features unset team-read-guard OMC_TEAM_WORKER_PERMISSIONS'],
      ].sort(),
    );
  });

  it('permissions allowBash false in the user config: no change', () => {
    mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
    writeFileSync(getUserConfigPath(), JSON.stringify({ permissions: { allowBash: false } }));
    const cat = catalogOf([bundleOf('bash', { addons: [{ feature: 'allow-bash', without: 'w' }] })]);
    const plan = planBundle(loadPanelWith(depsWith()), cat, 'bash', 'off');
    expect(plan.status).toBe('nothing');
    expect(plan.rows).toEqual([]);
  });
});

describe('a core member and a use that the user set off', () => {
  it('a core member the user turned off is turned on by the bundle, and its row says so', () => {
    const cat = catalogOf([bundleOf('core-off', { core: [{ feature: 'budget-enforce' }] })]);
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_BUDGET_ENFORCE: 'off' })), cat, 'core-off', 'on');
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'budget-enforce', to: 'on', note: 'off, set by you; the bundle turns it on' }));
  });

  it('an add-on the user turned off, that the bundle takes with `with`, is turned on, and its row says so', () => {
    const cat = POSITION({ feature: 'budget-enforce', without: 'w' });
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_BUDGET_ENFORCE: 'off' })), cat, 'pos', 'on', { with: ['budget-enforce'] });
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'budget-enforce', to: 'on', note: 'off, set by you; the bundle turns it on' }));
  });

  it('a use the user turned off is turned on by the bundle, and its row says so', () => {
    const cat = catalogOf([bundleOf('uses-off', { uses: [{ anyOf: ['budget-enforce'] }] })]);
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_BUDGET_ENFORCE: 'off' })), cat, 'uses-off', 'on');
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'budget-enforce', to: 'on', note: 'off, set by you; the bundle turns it on' }));
  });
});

describe('a core member and an option the user set', () => {
  it('a core member on in another mode than the bundle uses is left as it is, and the row says so', () => {
    const cat = catalogOf([bundleOf('core-mode', { core: [{ feature: 'budget-enforce', mode: 'hard' }] })]);
    const plan = planBundle(loadPanelWith(depsWith({ OMC_BUDGET_ENFORCE: 'shadow' })), cat, 'core-mode', 'on');
    expect(plan.rows.map((row) => row.id)).not.toContain('budget-enforce');
    expect(plan.left).toContainEqual(expect.objectContaining({ id: 'budget-enforce', text: 'on, shadow; the bundle uses hard' }));
  });

  it('the Home Assistant tool group names the variable to turn off, and not this bundle', () => {
    const model = loadPanelWith(depsWith({}, { OMC_ENABLE_TOOLS: 'homeassistant', OMC_HOMEASSISTANT: '1' }));
    expect(viewOf(model, 'tools-homeassistant').note).toContain(HOME_ASSISTANT_TOOLS_HELD);
    expect(viewOf(model, 'tools-homeassistant').note).not.toContain('this bundle');
  });

  it('an option the user turned off is turned on by the bundle, and its row says it was set off by the user', () => {
    const cat = catalogOf([bundleOf('guard', { addons: [{ feature: 'team-read-guard', without: 'w', options: [{ name: 'OMC_TEAM_WORKER_PERMISSIONS', mode: 'guarded' }] }] })]);
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_TEAM_WORKER_PERMISSIONS: 'bypass' })), cat, 'guard', 'on');
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'option:OMC_TEAM_WORKER_PERMISSIONS', note: 'off, set by you; the bundle turns it on' }));
  });
});

describe('a limit that OMC_SECURITY=strict forces, when the same plan turns security off', () => {
  const cat = catalogOf([bundleOf('guard', { core: [{ feature: 'security' }], addons: [{ feature: 'security-disable-auto-update', without: 'w' }] })]);
  const HELD = 'OMC_SECURITY=strict in settings.json forces this on; change OMC_SECURITY there.';

  it('without --also security: the limit is held by strict, so it is left to the user by hand', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_SECURITY: 'strict' })), cat, 'guard', 'off');
    expect(plan.byHand).toContainEqual(expect.objectContaining({ id: 'security-disable-auto-update', howTo: HELD }));
  });

  it('with --also security: the limit is still left by hand, and the sentence says to run the command again once security is saved', () => {
    const plan = planBundle(loadPanelWith(depsWith({}, { OMC_SECURITY: 'strict' })), cat, 'guard', 'off', { also: ['security'] });
    expect(plan.byHand).toContainEqual(
      expect.objectContaining({ id: 'security-disable-auto-update', howTo: `${HELD} Saving security off lifts this limit unless a config file keeps it on; run this command again to see what is left.` }),
    );
  });
});

describe('disable with a second source', () => {
  it('auto-check saved on, repos in the config file: the plan sets it off, not reset, and the write turns it off', async () => {
    writeOmcConfig(AUTO_CHECK_REPOS);
    const d = depsWith({}, { OMC_AUTO_CHECK: '1' });
    const plan = planBundle(loadPanelWith(d), catalogOf([AUTO_CHECK_CORE]), 'edit-checks', 'off');
    expect(plan.rows.map((row) => [row.id, row.from, row.to, row.note])).toEqual([
      ['auto-check', 'on', 'off', 'Reset would leave it on through another place, so it is set off.'],
    ]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_AUTO_CHECK: '0' });
    expect(viewOf(loadPanelWith(d), 'auto-check').state).toBe('off');
  });

  it('auto-check with the variable unset and repos in the config file: set off, and the write saves 0', async () => {
    writeOmcConfig(AUTO_CHECK_REPOS);
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), catalogOf([AUTO_CHECK_CORE]), 'edit-checks', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['auto-check', 'off']]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_AUTO_CHECK: '0' });
    expect(viewOf(loadPanelWith(d), 'auto-check').state).toBe('off');
  });

  it('discipline saved on, and the variable unset with the file enabled: both set off; the file itself stays', async () => {
    mkdirSync(join(home, '.omc'), { recursive: true });
    writeFileSync(join(home, '.omc', 'discipline.json'), JSON.stringify({ enabled: true, since: '2026-01-01T00:00:00Z' }));
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), catalogOf([DISCIPLINE_CORE]), 'verified-done', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['discipline', 'off']]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_DISCIPLINE: '0' });
    expect(viewOf(loadPanelWith(d), 'discipline').state).toBe('off');
    expect(readFileSync(join(home, '.omc', 'discipline.json'), 'utf8')).toContain('"enabled":true');
  });

  it('reply saved on, reply.enabled true in the config file: set off with false, and the switch reads off', async () => {
    writeOmcConfig({ notifications: { reply: { enabled: true } } });
    const d = depsWith({}, { OMC_REPLY_ENABLED: 'true' });
    const plan = planBundle(loadPanelWith(d), catalogOf([REPLY_CORE]), 'chat-control', 'off');
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['reply-enabled', 'off']]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_REPLY_ENABLED: 'false' });
    expect(viewOf(loadPanelWith(d), 'reply-enabled').state).toBe('off');
  });

  it('Home Assistant kept on by a list in the settings file: no change, and the note names the places to change by hand', () => {
    const d = depsWith({}, { OMC_HOMEASSISTANT: '1', OMC_CHANNEL_SOURCES: 'homeassistant' });
    const model = loadPanelWith(d);
    const plan = planBundle(model, catalogOf([HOME_ASSISTANT_CORE]), 'home-assistant', 'off');
    expect(plan.status).toBe('nothing');
    expect(plan.changes).toEqual([]);
    expect(plan.byHand).toEqual([{ id: 'homeassistant', title: titleOf(model, 'homeassistant'), howTo: `${HOME_ASSISTANT_HELD} Then turn off this bundle again.` }]);
    expect(viewOf(model, 'homeassistant').state).toBe('on');
  });

  it('the consent for removing protection is asked the same for off as for reset: kept without --also, asked with it', async () => {
    // A git repository, so that auto-checkpoint reads its default from the repository.
    execFileSync('git', ['init', '-q', project]);
    const d = depsWith();
    const kept = planBundle(loadPanelWith(d), catalogOf([GIT_ADDON]), 'git-check', 'off');
    expect(kept.status).toBe('nothing');
    expect(kept.left.map((item) => item.text)).toEqual(['kept: turning it off removes protection']);

    const plan = planBundle(loadPanelWith(d), catalogOf([GIT_ADDON]), 'git-check', 'off', { also: ['auto-checkpoint'] });
    expect(plan.rows.map((row) => [row.id, row.to])).toEqual([['auto-checkpoint', 'off']]);
    expect(plan.consent).toEqual([
      {
        kind: 'removes-protection',
        items: [{ id: 'auto-checkpoint', title: titleOf(loadPanelWith(d), 'auto-checkpoint'), role: 'addon', text: 'No restore point is saved before a turn, and preserve-dirty copies work only before destructive git commands.' }],
      },
    ]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_AUTO_CHECKPOINT: '0' });
    expect(viewOf(loadPanelWith(d), 'auto-checkpoint').state).toBe('off');
  });

  it('preserve-dirty is turned on by git-safety even with auto-checkpoint off', () => {
    const d = depsWith({ PATH: process.env.PATH ?? '' }, { OMC_AUTO_CHECKPOINT: '0' });
    expect(changeIds(planBundle(loadPanelWith(d), CHAT, 'git-safety', 'on'))).toContain('preserve-dirty');
  });

  it('a memory component that OMC_MEMORY=1 turns on is set off with 0, not reset, so it stays off in a new session', async () => {
    const d = depsWith({}, { OMC_MEMORY: '1' });
    const cat = catalogOf([bundleOf('memory-index-off', { addons: [{ feature: 'memory-index', without: 'w' }] })]);
    const plan = planBundle(loadPanelWith(d), cat, 'memory-index-off', 'off');
    expect(plan.rows.map((row) => [row.id, row.from, row.to])).toEqual([['memory-index', 'on', 'off']]);
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toEqual({ OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' });
    expect(viewOf(loadPanelWith(d), 'memory-index').state).toBe('off');
  });
});

describe('project memory: what the set turns on and off with OMC_MEMORY=1', () => {
  it('a switch that OMC_MEMORY=1 turns on, and the plan leaves out, is set off with 0 and stays off once saved', async () => {
    const d = depsWith();
    const plan = planBundle(loadPanelWith(d), catalog, 'project-memory', 'on', { without: ['memory-index'] });
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'memory-index', from: 'off', to: 'off' }));
    expect(plan.left).toContainEqual(expect.objectContaining({ id: 'memory-index', text: 'you left it out' }));
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toMatchObject({ OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' });
    expect(viewOf(loadPanelWith(d), 'memory-index').state).toBe('off');
  });

  it('a switch that OMC_MEMORY=1 already turns on is set off when the plan leaves it out', async () => {
    const d = depsWith({}, { OMC_MEMORY: '1' });
    const plan = planBundle(loadPanelWith(d), catalog, 'project-memory', 'on', { without: ['memory-index'] });
    expect(plan.rows).toContainEqual(expect.objectContaining({ id: 'memory-index', from: 'on', to: 'off' }));
    await applyChangesWith(d, plan.changes);
    expect(userEnv()).toMatchObject({ OMC_MEMORY_INDEX: '0' });
    expect(viewOf(loadPanelWith(d), 'memory-index').state).toBe('off');
  });

  it('the plan that turns the set off takes back what the set turned on; off-record stays on unless the plan names it', async () => {
    const d = depsWith();
    await applyChangesWith(d, planBundle(loadPanelWith(d), catalog, 'project-memory', 'on').changes);
    const plan = planBundle(loadPanelWith(d), catalog, 'project-memory', 'off');
    expect(plan.left).toContainEqual(expect.objectContaining({ id: 'off-record', text: 'kept: turning it off removes protection' }));
    await applyChangesWith(d, plan.changes);
    const model = loadPanelWith(d);
    for (const id of ['memory', 'memory-recall', 'memory-index', 'recall-search', 'memory-history', 'memory-capture']) {
      expect([id, viewOf(model, id).state]).toEqual([id, 'off']);
    }
    expect(viewOf(model, 'off-record').state).toBe('on');
  });
});

describe('the embedding service variables', () => {
  it('each OMC_EMBED_* variable has one owner: the search index, which OMC_MEMORY=1 also turns on', () => {
    const owners = REGISTRY.settings
      .filter((setting) => setting.name.startsWith('OMC_EMBED_'))
      .map((setting) => [setting.name, setting.feature]);
    expect(owners).toEqual([
      ['OMC_EMBED_KEY_ENV', 'memory-index'],
      ['OMC_EMBED_MODEL', 'memory-index'],
      ['OMC_EMBED_URL', 'memory-index'],
    ]);
  });
});
