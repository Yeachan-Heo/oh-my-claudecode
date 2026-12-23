/** Tests for maskedCallData (scripts/lib/secret-literals.mjs): the call text the PostToolUse hooks write or send. */

import { describe, expect, it } from 'vitest';

import { maskedCallData } from '../../scripts/lib/secret-literals.mjs';

// A made-up value that matches no credential pattern: only the stored-literal masking can hide it.
const STORED_SECRET = 'SEKRET-TESTOWY-7f3a9c2e';

describe('maskedCallData: the call text with the stored secret literals masked', () => {
  it('returns the input itself when the store holds no secret', () => {
    const data = { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } };
    expect(maskedCallData(data, [])).toBe(data);
  });

  it('masks the values and the keys of the call text, and leaves the identifiers alone', () => {
    const data = maskedCallData({
      session_id: 's1', tool_name: 'Bash',
      tool_input: { command: `echo ${STORED_SECRET}`, [STORED_SECRET]: 1 },
      tool_response: { stdout: `out ${STORED_SECRET}` },
      error: `err ${STORED_SECRET}`,
    }, [STORED_SECRET]);
    expect(JSON.stringify(data)).not.toContain(STORED_SECRET);
    expect(data.session_id).toBe('s1');
    expect(data.tool_name).toBe('Bash');
  });

  it('masks a string response before its first line is taken', () => {
    const data = maskedCallData({ tool_response: `ok ${STORED_SECRET}\nnext` }, [STORED_SECRET]);
    expect(data.tool_response.split('\n', 1)[0]).not.toContain(STORED_SECRET);
  });
});
