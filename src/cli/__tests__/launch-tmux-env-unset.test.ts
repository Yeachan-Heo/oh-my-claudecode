import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvExportPrefix, buildTmuxClaudeLaunch } from '../launch.js';

const NAME = 'OMC_LAUNCH_REMOVED_VAR';

describe('tmux export prefix for a variable removed from the launching shell', () => {
  beforeEach(() => {
    delete process.env[NAME];
  });

  afterEach(() => {
    delete process.env[NAME];
  });

  it('unsets the variable in the pane instead of leaving the old value there', () => {
    expect(buildEnvExportPrefix([NAME])).toBe(`unset ${NAME}; `);
  });

  it('still exports a variable that is set in the launching shell', () => {
    process.env[NAME] = 'kept';

    expect(buildEnvExportPrefix([NAME])).toBe(`export ${NAME}='kept'; `);
  });
});

describe('buildTmuxClaudeLaunch environment source', () => {
  const SAVED = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of SAVED) saved[name] = process.env[name];
    process.env.CLAUDE_CONFIG_DIR = '/launcher/config';
    process.env.ANTHROPIC_API_KEY = 'launcher-secret-value';
  });

  afterEach(() => {
    for (const name of SAVED) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('exports the launching shell environment into the command', () => {
    const launch = buildTmuxClaudeLaunch(['--print'], { useExec: true, preflight: '', inTmux: false });
    try {
      expect(launch.command).toContain('/launcher/config');
    } finally {
      launch.cleanup();
    }
  });

  it('sends a credential of the launching shell through the transport file, not the command', () => {
    const launch = buildTmuxClaudeLaunch(['--print'], { useExec: true, preflight: '', inTmux: false });
    try {
      expect(launch.command).toContain('env.sh');
      expect(launch.command).not.toContain('launcher-secret-value');
    } finally {
      launch.cleanup();
    }
  });
});
