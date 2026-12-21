import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getOmcToolsServerForWorkingDirectory, MAX_CACHED_OMC_TOOL_SERVERS } from '../omc-tools-server.js';

describe('getOmcToolsServerForWorkingDirectory cache', () => {
  it('evicts the least-recently-used server once the cache bound is reached', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-tools-server-cache-'));
    try {
      const paths = Array.from({ length: MAX_CACHED_OMC_TOOL_SERVERS + 1 }, (_, index) => {
        const path = join(dir, String(index));
        mkdirSync(path);
        return path;
      });
      const first = getOmcToolsServerForWorkingDirectory(paths[0]);
      expect(getOmcToolsServerForWorkingDirectory(paths[0])).toBe(first);
      const second = getOmcToolsServerForWorkingDirectory(paths[1]);
      for (let index = 2; index < paths.length; index += 1) {
        getOmcToolsServerForWorkingDirectory(paths[index]);
      }
      expect(getOmcToolsServerForWorkingDirectory(paths[1])).toBe(second);
      expect(getOmcToolsServerForWorkingDirectory(paths[0])).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
