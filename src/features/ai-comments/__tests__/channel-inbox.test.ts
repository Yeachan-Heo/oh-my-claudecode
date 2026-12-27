import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { channelInboxDir, deliverToChannelInbox } from '../channel-inbox.js';

describe('channel inbox writer', () => {
  let omcRoot: string;

  beforeEach(() => {
    omcRoot = mkdtempSync(join(tmpdir(), 'omc-inbox-'));
  });

  afterEach(() => {
    rmSync(omcRoot, { recursive: true, force: true });
  });

  it('writes a private entry with the trigger as meta and leaves no temporary file', () => {
    const ok = deliverToChannelInbox(omcRoot, {
      prompt: 'add retry',
      origin: 'uncommitted',
      trigger: { file: 'a.py', line: 3, text: 'add retry AI!', kind: 'action' },
    });

    expect(ok).toBe(true);
    const dir = channelInboxDir(omcRoot);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const [name] = readdirSync(dir);
    expect(name).toMatch(/\.json$/);
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, name), 'utf8'))).toEqual({
      content: 'add retry',
      meta: { kind: 'action', file: 'a.py', line: '3', origin: 'uncommitted' },
    });
  });
});
