import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildEnvExportPrefix } from '../launch.js';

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
