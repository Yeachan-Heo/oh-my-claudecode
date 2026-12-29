import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { switchesOf } from '../needs.js';
import { REGISTRY } from '../registry.js';
import { applyChangesWith, defaultDeps, loadBundlePanelWith, loadPanelWith, withoutOldSessionValues, type PanelDeps } from '../panel.js';
import type { FeatureView, Gap, Need, PanelModel } from '../types.js';

// One test per row of the tables in part 5 of the plan (state and switches). Each expected value comes from running the code.

const SESSION_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';

let root: string;
let config: string;
let project: string;
let home: string;
let saved: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-state-rows-'));
  config = join(root, 'claude');
  project = join(root, 'project');
  home = join(root, 'home');
  for (const dir of [config, project, home]) mkdirSync(dir, { recursive: true });
  saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

/** The deps of a panel read: the given shell values, this sandbox's project and home. CLAUDECODE is set only when the test gives it. */
function depsWith(env: Record<string, string>): PanelDeps {
  return { ...defaultDeps(), env, cwd: project, home };
}

function writeUserEnv(env: Record<string, string>): void {
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ env }));
}

function userEnv(): Record<string, string> {
  return JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8')).env;
}

function writeProjectEnv(env: Record<string, string>): void {
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env }));
}

function featureOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view;
}

function gapOf(view: FeatureView, text: string): Gap {
  const gap = view.gaps.find((candidate) => candidate.text === text);
  if (gap === undefined) throw new Error(`no gap "${text}" in ${view.id}`);
  return gap;
}

describe('part 5: state in a Claude Code session (CLAUDECODE=1)', () => {
  it('shell value with no file value: off, enable writes it to settings.json, the note says so', async () => {
    writeUserEnv({});
    const deps = depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' });
    const before = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(before.state).toBe('off');
    expect(before.oldInSession).toBe(true);
    expect(before.note).toBe(SESSION_NOTE);
    const [result] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'on', expected: before.revision },
    ]);
    expect(result.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '1' });
  });

  it('shell value equal to the file: disable drops it from the view, enable brings it back', async () => {
    writeUserEnv({ OMC_TELEGRAM: '1' });
    const deps = depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' });
    const on = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(on.state).toBe('on');
    expect(on.source).toBe('shell');

    const [off] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'off', expected: on.revision },
    ]);
    expect(off.status).toBe('changed');
    // The file keeps a value: disable writes the off value, it does not remove the entry.
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '0' });
    const afterOff = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(afterOff.state).toBe('off');
    expect(afterOff.source).toBe('settings');
    expect(afterOff.oldInSession).toBe(true);

    const [on2] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'on', expected: afterOff.revision },
    ]);
    expect(on2.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '1' });
    const back = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(back.state).toBe('on');
    expect(back.source).toBe('shell');
  });

  it('shell list value with a file list: enable adds the item to the file list, not to the shell list', async () => {
    writeUserEnv({ OMC_ENABLE_TOOLS: 'mem,sqlite' });
    const deps = depsWith({ CLAUDECODE: '1', OMC_ENABLE_TOOLS: 'mem' });
    const view = featureOf(loadBundlePanelWith(deps), 'tools-jq');
    const [result] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'tools-jq' }, to: 'on', expected: view.revision },
    ]);
    expect(result.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_ENABLE_TOOLS: 'mem,sqlite,jq' });
  });

  it('project and shell hold 1, no user value: the project file decides, held says so', () => {
    writeUserEnv({});
    writeProjectEnv({ OMC_TELEGRAM: '1' });
    const view = featureOf(loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.state).toBe('on');
    expect(view.source).toBe('project');
    expect(view.held).toBe('.claude/settings.json sets it; change it there.');
  });

  it('the same shell value outside a Claude Code session: on from the shell, nothing is written', () => {
    writeUserEnv({});
    const view = featureOf(loadBundlePanelWith(depsWith({ OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.state).toBe('on');
    expect(view.source).toBe('shell');
    expect(view.oldInSession).toBeUndefined();
    expect(userEnv()).toEqual({});
  });
});

describe('part 5: switches of a need (switchesOf)', () => {
  it('an env need with a value: the option that turns on for that value', () => {
    expect(switchesOf({ kind: 'env', anyOf: ['OMC_REPLY_ROUTES'], values: { OMC_REPLY_ROUTES: '1' } }, REGISTRY)).toEqual([
      'option:OMC_REPLY_ROUTES',
    ]);
  });

  it('an env need of five chat features: each feature is a switch', () => {
    const eventWatch = REGISTRY.features
      .find((feature) => feature.id === 'event-watch')
      ?.needs.find((need): need is Extract<Need, { kind: 'env' }> => need.kind === 'env');
    expect(eventWatch).toBeDefined();
    expect(switchesOf(eventWatch!, REGISTRY)).toEqual(['telegram', 'discord', 'slack', 'feishu', 'webhook']);
  });

  it('an env need whose name is a value the user types: no switch, so empty', () => {
    expect(switchesOf({ kind: 'env', anyOf: ['OMC_EMAIL_AUTHSERV_ID', 'OMC_EMAIL_TRUST_FROM'] }, REGISTRY)).toEqual([]);
  });

  it('an env need of three home assistant values, two of them only values: empty', () => {
    expect(
      switchesOf(
        {
          kind: 'env',
          anyOf: ['OMC_HA_WATCH_DOMAINS', 'OMC_HA_WATCH_ENTITIES', 'OMC_HA_WATCH_ALL'],
          values: { OMC_HA_WATCH_ALL: '1' },
        },
        REGISTRY,
      ),
    ).toEqual([]);
  });
});

describe('part 5: kind of a gap (missing, unchecked, switch)', () => {
  // PATH without tmux, herdr, git or himalaya, so the program gaps are the ones of the plan.
  const noPrograms = (): PanelDeps => ({ ...defaultDeps(), env: { PATH: '/nonexistent-dir' }, cwd: project, home });

  it('a program that is not on PATH is missing', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'reply-enabled');
    expect(gapOf(view, 'tmux or herdr is not on PATH.').kind).toBe('missing');
  });

  it('a command the panel cannot see running is unchecked', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'event-watch');
    expect(gapOf(view, 'Run `omc event-watch start`; the panel cannot see whether it is running.').kind).toBe('unchecked');
  });

  it('reply listening that is off is a switch, to reply-enabled', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'dingtalk');
    const gap = gapOf(view, 'Turn on reply listening: set OMC_REPLY_ENABLED=true or notifications.reply.enabled.');
    expect(gap.kind).toBe('switch');
    expect(gap.anyOf).toEqual(['reply-enabled']);
  });

  it('an env need whose names are not switches is missing', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'email');
    expect(gapOf(view, 'Set OMC_EMAIL_AUTHSERV_ID or OMC_EMAIL_TRUST_FROM.').kind).toBe('missing');
  });
});
