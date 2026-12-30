import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNotificationConfig } from '../../../notifications/config.js';
import { getUserConfigPath } from '../../../utils/paths.js';
import { ADAPTERS } from '../adapters/index.js';
import { conflictsAfter } from '../bundle-plan-assembly.js';
import { bundleView } from '../bundle-plan-state.js';
import { planBundle } from '../bundle-plan.js';
import { catalog as repoCatalog } from '../catalog.js';
import { applyChangesWith, defaultDeps, loadBundlePanelWith, loadPanelWith, type PanelDeps } from '../panel.js';
import type { AdapterName, BundleEntry, Catalog, FeatureAdapter, FeatureConflict, PanelModel } from '../types.js';
import type { BundlePlan } from '../bundle-plan.js';

// Cases for the bundle state and for the enable and disable plans, run against the real registry.

const SESSION_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';
const HELD_PROJECT = '.claude/settings.json sets it; change it there.';

let root: string;
let config: string;
let project: string;
let home: string;
let bin: string;
let xdg: string;
let savedConfig: string | undefined;
let savedXdg: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-bundle-plan-'));
  config = join(root, 'claude');
  project = join(root, 'project');
  home = join(root, 'home');
  bin = join(root, 'bin');
  xdg = join(root, 'xdg');
  for (const dir of [config, project, home, bin, xdg]) mkdirSync(dir, { recursive: true });
  // Fake programs on PATH, so that `program` needs are met and the plans do not depend on the machine.
  for (const name of ['claude', 'tmux', 'git', 'gh']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.XDG_CONFIG_HOME = xdg;
});

afterEach(() => {
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(root, { recursive: true, force: true });
});

/** The deps of a panel read: the shell values, the user settings and the project settings of this sandbox. */
function depsWith(
  shell: Record<string, string> = {},
  user: Record<string, string> = {},
  projectEnv?: Record<string, string>,
  adapters: Record<AdapterName, FeatureAdapter> = ADAPTERS,
): PanelDeps {
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: user }));
  if (projectEnv !== undefined) {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: projectEnv }));
  }
  return { ...defaultDeps(), env: { PATH: bin, ...shell }, cwd: project, home, adapters };
}

function userEnv(): Record<string, string> {
  return JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8')).env;
}

function titleOf(model: PanelModel, id: string): string {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view.title;
}

function viewOf(model: PanelModel, id: string) {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view;
}

const EMPTY_GUIDES = { bundles: {}, features: {}, options: {} };

function bundleOf(id: string, over: Partial<BundleEntry> = {}): BundleEntry {
  return { id, group: 'messages', title: id, summary: 'x', core: [], choices: [], addons: [], uses: [], skills: [], ...over };
}

function catalogOf(bundles: BundleEntry[], conflicts: FeatureConflict[] = []): Catalog {
  return { bundles, standalone: [], conflicts, guides: EMPTY_GUIDES };
}

function leftIds(plan: BundlePlan): string[] {
  return plan.left.map((item) => item.id);
}

function changeIds(plan: BundlePlan): string[] {
  return plan.changes.map((change) => ('feature' in change.target ? change.target.feature : `option:${change.target.option}`));
}

const CHAT = repoCatalog;

// The same composition as the team-worker-safety entry of the bundle data: four parts, one add-on, runtime-v2 only in uses.
const TEAM_WORKER_SAFETY = bundleOf('team-worker-safety', {
  choices: [
    {
      id: 'safety',
      title: 'Worker safety',
      pick: 'all',
      of: [
        {
          feature: 'team-read-guard',
          options: [{ name: 'OMC_TEAM_WORKER_PERMISSIONS', mode: 'guarded' }],
          startsOff: 'Workers that write are also refused calls your rules do not allow, instead of asking you.',
          without: 'Claude read-only workers can edit files and run any shell command.',
        },
        { feature: 'restricted-surface', without: 'Guarded read-only workers keep their MCP servers.' },
        { feature: 'worker-binary-attest', without: 'A worker program that fails the file check can still start.' },
        { feature: 'worker-descriptor-trust-check', without: 'A saved launch may run a program from a temp folder.' },
      ],
    },
  ],
  addons: [
    {
      feature: 'team-container',
      mode: 'docker',
      without: 'Workers run directly on this machine.',
      startsOff: 'Needs Docker or Podman and a worker image.',
    },
  ],
  uses: [{ anyOf: ['runtime-v2'] }],
});

// ---------------------------------------------------------------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------------------------------------------------------------
// Picking routes (`pick`)

const DELIVERY = bundleOf('delivery', {
  choices: [{ id: 'd', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] }],
});
const ANY_ROUTES = bundleOf('any-routes', {
  choices: [{ id: 'a', title: 'Platform', pick: 'any', of: [{ feature: 'telegram' }, { feature: 'discord' }] }],
});
const ALL_PARTS = bundleOf('all-parts', {
  choices: [{ id: 'p', title: 'Checks', pick: 'all', of: [{ feature: 'security-patterns' }, { feature: 'generated-file-guard' }] }],
});
const ALL_CAT = catalogOf([ALL_PARTS]);
const WRITE_CHECKS = bundleOf('write-checks', {
  choices: [{ id: 'checks', title: 'Edit checks', pick: 'all', of: [{ feature: 'security-patterns' }, { feature: 'generated-file-guard' }] }],
  addons: [
    { feature: 'content-rules', without: 'Your own text rules are not applied.', startsOff: 'Does nothing until you write rule files.' },
    { feature: 'session-guard', without: 'Writes cannot be frozen to one folder.', startsOff: 'Acts only after you freeze a folder.' },
  ],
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

// ---------------------------------------------------------------------------------------------------------------------------------
// Enable: what happens to a part or an add-on

const POSITION = (...addons: BundleEntry['addons']) => catalogOf([bundleOf('pos', { addons })]);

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
    const titles = ['webhook', 'relay'].map((id) => titleOf(model, id));
    expect(plan.left.map((item) => item.text)).toEqual([`left off: turn on ${titles[0]} or ${titles[1]} first`]);
    expect(plan.changes).toEqual([]);
  });

  it('the rest: changed, with the mode of the bundle', () => {
    const model = loadPanelWith(depsWith());
    const plan = planBundle(model, POSITION({ feature: 'content-rules', without: 'w' }), 'pos', 'on');
    expect(plan.changes).toEqual([{ target: { feature: 'content-rules' }, to: 'on', expected: viewOf(model, 'content-rules').revision }]);
    expect(plan.status).toBe('ready');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------------------------------------------------------------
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
      'Off stops session notices only: omc notify send, the Telegram file and channel tools, mail triggers and the reply and relay adapters still send, since they read the config file and not OMC_NOTIFY. An enabled stopHookCallbacks chat entry still sends a message at session end, whatever this switch says.',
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

// ---------------------------------------------------------------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------------------------------------------------------------
// Disable of a switch that another place keeps on

const AUTO_CHECK_CORE = bundleOf('edit-checks', { core: [{ feature: 'auto-check' }] });
const DISCIPLINE_CORE = bundleOf('verified-done', { core: [{ feature: 'discipline' }] });
const REPLY_CORE = bundleOf('chat-control', { core: [{ feature: 'reply-enabled' }] });
const HOME_ASSISTANT_CORE = bundleOf('home-assistant', { core: [{ feature: 'homeassistant' }] });
const GIT_ADDON = bundleOf('git-check', { addons: [{ feature: 'auto-checkpoint', without: 'Changes are not saved before a turn.' }] });

const AUTO_CHECK_REPOS = { autoCheck: { repos: { '/work/repo': { lint: { '.ts': { argv: ['true'] } } } } } };
const HOME_ASSISTANT_HELD =
  'Also on through another variable: the homeassistant item of OMC_ENABLE_TOOLS (the switch "Home Assistant in the tool list") or of OMC_CHANNEL_SOURCES. Remove it from both lists, then turn this off again; turning it off also sets OMC_HOMEASSISTANT to 0.';
const HOME_ASSISTANT_TOOLS_HELD =
  "Also on through another variable: OMC_HOMEASSISTANT=1. Set OMC_HOMEASSISTANT to 0 or remove it, then turn this off again. This feature's own switch is the homeassistant item in OMC_ENABLE_TOOLS.";

function writeOmcConfig(value: unknown): void {
  writeFileSync(join(config, '.omc-config.json'), JSON.stringify(value));
}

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
});
