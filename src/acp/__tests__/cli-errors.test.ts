import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportAcpError } from '../../cli/commands/acp.js';
import { AcpError } from '../jsonrpc.js';

describe('omc acp failures in the CLI entry', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('prints an AcpError as one line on stderr, sets exit code 1 and reports it as handled', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const handled = reportAcpError(new AcpError('ACP_DISABLED', 'ACP is off. Set OMC_ACP=1 to use omc acp.'));

    expect(handled).toBe(true);
    expect(errors).toHaveBeenCalledWith('ACP_DISABLED: ACP is off. Set OMC_ACP=1 to use omc acp.');
    expect(process.exitCode).toBe(1);
  });

  it('leaves other errors to the caller', () => {
    expect(reportAcpError(new Error('boom'))).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });
});
