import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStdinApprovalGate } from '../../graph/runtime/approval.js';
import type { ApprovalRequest } from '../../graph/runtime/types.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('graph approval gate', () => {
  it('[D00229] after a y/n answer the gate releases the input stream so the process can exit', async () => {
    const input = new PassThrough();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const gate = createStdinApprovalGate(input);
      const decision = gate.prompt({ node_id: 'deploy', prompt_text: 'Run deploy?' } as unknown as ApprovalRequest);
      input.write('y\n');

      await expect(decision).resolves.toBe('approved');
      // approval.ts pauses the stream on purpose (so no line without \n is lost), so no 'data' listener is expected.
      expect(input.readableFlowing).not.toBe(true);
    } finally {
      input.destroy();
    }
  });
});
