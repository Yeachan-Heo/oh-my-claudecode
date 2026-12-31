import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { ADAPTERS } from '../adapters/index.js';
import { catalog as repoCatalog } from '../catalog.js';
import { defaultDeps, type PanelDeps } from '../panel.js';
import type { AdapterName, BundleEntry, Catalog, FeatureAdapter, FeatureConflict, PanelModel } from '../types.js';
import type { BundlePlan } from '../bundle-plan.js';

// Sandbox and sample bundles for the bundle-plan tests.

export const SESSION_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';
export const HELD_PROJECT = '.claude/settings.json sets it; change it there.';

let root: string;
export let config: string;
export let project: string;
export let home: string;
let bin: string;
export let xdg: string;
let savedConfig: string | undefined;
let savedXdg: string | undefined;

/** Gives every test of the file its own config, project and home directories. */
export function useBundleSandbox(): void {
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
}

/** The deps of a panel read: the shell values, the user settings and the project settings of this sandbox. */
export function depsWith(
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

export function userEnv(): Record<string, string> {
  return JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8')).env;
}

export function titleOf(model: PanelModel, id: string): string {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view.title;
}

export function viewOf(model: PanelModel, id: string) {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view;
}

export const EMPTY_GUIDES = { bundles: {}, features: {}, options: {} };

export function bundleOf(id: string, over: Partial<BundleEntry> = {}): BundleEntry {
  return { id, group: 'messages', title: id, summary: 'x', core: [], choices: [], addons: [], uses: [], skills: [], ...over };
}

export function catalogOf(bundles: BundleEntry[], conflicts: FeatureConflict[] = []): Catalog {
  return { bundles, standalone: [], conflicts, guides: EMPTY_GUIDES };
}

export function leftIds(plan: BundlePlan): string[] {
  return plan.left.map((item) => item.id);
}

export function changeIds(plan: BundlePlan): string[] {
  return plan.changes.map((change) => ('feature' in change.target ? change.target.feature : `option:${change.target.option}`));
}

export const CHAT = repoCatalog;

// The same composition as the team-worker-safety entry of the bundle data: four parts, one add-on, runtime-v2 only in uses.
export const TEAM_WORKER_SAFETY = bundleOf('team-worker-safety', {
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

// Picking routes (`pick`)

export const DELIVERY = bundleOf('delivery', {
  choices: [{ id: 'd', title: 'Delivery', pick: 'one', of: [{ feature: 'team-pr-flow' }, { feature: 'teams-auto-merge' }] }],
});
export const ANY_ROUTES = bundleOf('any-routes', {
  choices: [{ id: 'a', title: 'Platform', pick: 'any', of: [{ feature: 'telegram' }, { feature: 'discord' }] }],
});
export const ALL_PARTS = bundleOf('all-parts', {
  choices: [{ id: 'p', title: 'Checks', pick: 'all', of: [{ feature: 'security-patterns' }, { feature: 'generated-file-guard' }] }],
});
export const ALL_CAT = catalogOf([ALL_PARTS]);
export const WRITE_CHECKS = bundleOf('write-checks', {
  choices: [{ id: 'checks', title: 'Edit checks', pick: 'all', of: [{ feature: 'security-patterns' }, { feature: 'generated-file-guard' }] }],
  addons: [
    { feature: 'content-rules', without: 'Your own text rules are not applied.', startsOff: 'Does nothing until you write rule files.' },
    { feature: 'session-guard', without: 'Writes cannot be frozen to one folder.', startsOff: 'Acts only after you freeze a folder.' },
  ],
});

// Enable: what happens to a part or an add-on

export const POSITION = (...addons: BundleEntry['addons']) => catalogOf([bundleOf('pos', { addons })]);

// Disable of a switch that another place keeps on

export const AUTO_CHECK_CORE = bundleOf('edit-checks', { core: [{ feature: 'auto-check' }] });
export const DISCIPLINE_CORE = bundleOf('verified-done', { core: [{ feature: 'discipline' }] });
export const REPLY_CORE = bundleOf('chat-control', { core: [{ feature: 'reply-enabled' }] });
export const HOME_ASSISTANT_CORE = bundleOf('home-assistant', { core: [{ feature: 'homeassistant' }] });
export const GIT_ADDON = bundleOf('git-check', { addons: [{ feature: 'auto-checkpoint', without: 'Changes are not saved before a turn.' }] });

export const AUTO_CHECK_REPOS = { autoCheck: { repos: { '/work/repo': { lint: { '.ts': { argv: ['true'] } } } } } };
export const HOME_ASSISTANT_HELD =
  'Also on through another variable: the homeassistant item of OMC_ENABLE_TOOLS (the switch "Home Assistant in the tool list") or of OMC_CHANNEL_SOURCES. Remove it from both lists, then turn this off again; turning it off also sets OMC_HOMEASSISTANT to 0.';
export const HOME_ASSISTANT_TOOLS_HELD =
  "Also on through another variable: OMC_HOMEASSISTANT=1. Set OMC_HOMEASSISTANT to 0 or remove it, then turn this off again. This feature's own switch is the homeassistant item in OMC_ENABLE_TOOLS.";

export function writeOmcConfig(value: unknown): void {
  writeFileSync(join(config, '.omc-config.json'), JSON.stringify(value));
}
