/**
 * Tests for `omc memory report`: the lint report written under .omc/wiki/reports/ (needs OMC_WIKI_CLAIMS=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { memoryReportCommand } from '../memory.js';
import { resolveProjectMemoryRoot, resolveReportRoot } from '../../../hooks/project-memory/root.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';

describe('omc memory report', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousClaims: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'memory-report-cli-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    writePage(tempDir, {
      filename: 'rate.md',
      frontmatter: {
        title: 'Rate',
        tags: ['rate'],
        created: '2026-01-10T09:00:00.000Z',
        updated: '2026-01-10T09:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rate\n\nfirst text\n',
    });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
    else process.env.OMC_WIKI_CLAIMS = previousClaims;
  });

  it('writes the lint report and prints its path when OMC_WIKI_CLAIMS=1', async () => {
    process.env.OMC_WIKI_CLAIMS = '1';
    const logs: string[] = [];
    const logger = { log: (m?: unknown) => logs.push(String(m)), error: (m?: unknown) => logs.push(String(m)) };
    const code = await memoryReportCommand(tempDir, logger);
    expect(code).toBe(0);
    const reportPath = path.join(tempDir, '.omc', 'wiki', 'reports', 'lint.md');
    expect(fs.existsSync(reportPath)).toBe(true);
    expect(logs.join('\n')).toContain(reportPath);
  });

  it('refuses without OMC_WIKI_CLAIMS=1 and writes nothing', async () => {
    delete process.env.OMC_WIKI_CLAIMS;
    const errors: string[] = [];
    const logger = { log: () => undefined, error: (m?: unknown) => errors.push(String(m)) };
    const code = await memoryReportCommand(tempDir, logger);
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('OMC_WIKI_CLAIMS=1');
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'reports'))).toBe(false);
  });

  it('reads the repository root when run from a subdirectory of a git repository', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-report-root-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const sub = path.join(repo, 'src', 'deep');
      fs.mkdirSync(sub, { recursive: true });

      expect(resolveReportRoot(sub)).toBe(repo);
      expect(resolveProjectMemoryRoot(sub)).toBe(sub);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
