/**
 * Reproduction of the cli:launch finding D00476 (review range 72-104, s5959-n2): a variable removed from the launching
 * shell is skipped by the tmux export prefix, so the old tmux server keeps its value. The correct behavior is that the
 * prefix unsets it.
 */
import { describe, expect, it } from 'vitest';
import { buildEnvExportPrefix } from '../../cli/launch.js';

describe('[D00476] tmux export prefix for a variable removed from the launching shell', () => {
  it('[D00476] unsets the variable in the panel instead of leaving the old value there', () => {
    const name = 'OMC_S5959N2_REMOVED_VAR';
    delete process.env[name];

    expect(buildEnvExportPrefix([name])).toContain(`unset ${name}`);
  });
});
