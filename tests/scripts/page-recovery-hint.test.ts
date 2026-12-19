/**
 * The blocked-page hint of the PostToolUse hook. The hook passes the whole WebFetch tool_response; the hint must judge the
 * result text and the numeric status code, never the JSON envelope around them.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { blockedOutputHint } from '../../scripts/lib/page-recovery-hint.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const webFetch = { url: 'https://ex.example/a' };

describe('the page recovery switch reaches the plugin hooks only', () => {
  it('is not read by the installer hook templates, and REFERENCE.md says so', () => {
    for (const hook of ['post-tool-use-failure.mjs', 'post-tool-use.mjs']) {
      expect(readFileSync(join(REPO, 'templates', 'hooks', hook), 'utf8'), hook).not.toContain('OMC_PAGE_RECOVERY');
    }
    expect(readFileSync(join(REPO, 'docs', 'REFERENCE.md'), 'utf8')).toContain('plugin hooks only');
  });
});

describe('blockedOutputHint on a WebFetch tool_response', () => {
  it('gives no hint for a 200 response whose only 403 or 429 is a number of the envelope', () => {
    expect(blockedOutputHint('WebFetch', webFetch, { code: 200, durationMs: 429, bytes: 403, result: 'ok' })).toBeNull();
  });

  it('gives a hint for a 403 response, judged by its status code', () => {
    expect(blockedOutputHint('WebFetch', webFetch, { code: 403, durationMs: 12, result: 'Access denied' })).not.toBeNull();
  });

  it('gives a hint when the result text is a bot wall', () => {
    expect(blockedOutputHint('WebFetch', webFetch, { code: 200, result: '<title>Just a moment...</title>' })).not.toBeNull();
  });
});
