import { afterEach, describe, expect, it } from 'vitest';
import { paneTreeCaptureRequired, paneTreeKillEnabled } from '../pane-tree-switch.js';

const PLATFORMS: NodeJS.Platform[] = ['linux', 'darwin', 'win32'];

afterEach(() => {
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
});

describe('the switch of the process-tree kill of a worker pane', () => {
  it.each(PLATFORMS)('is off on %s when the variable is unset', (platform) => {
    expect(paneTreeKillEnabled({}, platform)).toBe(false);
    expect(paneTreeCaptureRequired({})).toBe(false);
  });

  it.each(PLATFORMS)('is off on %s when the variable is 0', (platform) => {
    const env = { OMC_TEAM_KILL_PANE_TREE: '0' };
    expect(paneTreeKillEnabled(env, platform)).toBe(false);
    expect(paneTreeCaptureRequired(env)).toBe(false);
  });

  it.each(PLATFORMS)('is on on %s only when the variable is exactly 1', (platform) => {
    const env = { OMC_TEAM_KILL_PANE_TREE: '1' };
    expect(paneTreeKillEnabled(env, platform)).toBe(true);
    expect(paneTreeCaptureRequired(env)).toBe(true);
  });

  it.each(['true', ' 1', '1 ', 'yes', ''])('is off for the value %j', (value) => {
    const env = { OMC_TEAM_KILL_PANE_TREE: value };
    expect(paneTreeKillEnabled(env, 'linux')).toBe(false);
    expect(paneTreeCaptureRequired(env)).toBe(false);
  });

  it('reads process.env at the time of the call when no environment is given', () => {
    expect(paneTreeKillEnabled()).toBe(false);
    expect(paneTreeCaptureRequired()).toBe(false);
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    expect(paneTreeKillEnabled()).toBe(true);
    expect(paneTreeCaptureRequired()).toBe(true);
    process.env.OMC_TEAM_KILL_PANE_TREE = '0';
    expect(paneTreeKillEnabled()).toBe(false);
    expect(paneTreeCaptureRequired()).toBe(false);
  });
});
