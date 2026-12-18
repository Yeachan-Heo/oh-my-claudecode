/**
 * The gbrain sink against a fake `gbrain` command: the project page first, then one page per entry, the request ids, the already-present
 * answers, a missing binary, and the cut of a long page.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGbrainSink, GBRAIN_MAX_CONTENT_CHARS } from '../gbrain.js';
import type { PublishEntry } from '../queue.js';

// A stand-in for the gbrain command: it logs its arguments and the page on stdin, then answers by GBRAIN_MODE.
const FAKE_GBRAIN = `#!/bin/sh
printf '%s\\n' "$*" >> "$GBRAIN_LOG"
cat > "$GBRAIN_STDIN"
if [ "$GBRAIN_MODE" = "revision" ]; then
  printf '{"code":"revision_required","message":"page exists"}\\n'
  exit 1
fi
printf '{"status":"ok"}\\n'
exit 0
`;

let root: string;
let bin: string;
let log: string;
let stdinFile: string;

function entry(key: string, overrides: Partial<PublishEntry> = {}): PublishEntry {
  return {
    project: '/work/demo',
    key,
    kind: 'wiki',
    title: `Title ${key}`,
    body: `Body of ${key}.\n`,
    tags: [],
    sources: [],
    created: '2026-12-18T00:00:00.000Z',
    sinks: ['gbrain'],
    ...overrides,
  };
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-gbrain-sink-'));
  bin = join(root, 'gbrain');
  log = join(root, 'calls.log');
  stdinFile = join(root, 'stdin.md');
  writeFileSync(bin, FAKE_GBRAIN);
  chmodSync(bin, 0o755);
  vi.stubEnv('GBRAIN_LOG', log);
  vi.stubEnv('GBRAIN_STDIN', stdinFile);
  vi.stubEnv('GBRAIN_MODE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('gbrain sink', () => {
  it('writes the project page once, before the first entry of a project', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1' });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    const first = calls();
    expect(first).toHaveLength(2);
    expect(first[0]).toMatch(/^put omc\/projects\/demo-[0-9a-f]{8} --request-id /);
    expect(first[1]).toMatch(/^put omc\/obs\/source-1\/auth --request-id /);

    expect(await sink.publish(entry('billing.md'))).toEqual({ kind: 'done' });
    expect(calls()).toHaveLength(3);
  });

  it('never passes --force, and links the observation page to the project page', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1' });
    await sink.publish(entry('auth.md'));
    expect(calls().some(line => line.includes('--force'))).toBe(false);
    const page = readFileSync(stdinFile, 'utf8');
    expect(page).toContain('type: note');
    expect(page).toMatch(/\[\[omc\/projects\/demo-[0-9a-f]{8}\]\]/);
  });

  it('counts revision_required as written and does not retry it', async () => {
    vi.stubEnv('GBRAIN_MODE', 'revision');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1' });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    expect(calls()).toHaveLength(2);
  });

  it('stops the sink when the binary is missing', async () => {
    const sink = createGbrainSink({ bin: join(root, 'no-such-gbrain'), prefix: 'omc', sourceId: 'source-1' });
    const result = await sink.publish(entry('auth.md'));
    expect(result.kind).toBe('stop');
    expect(result).toMatchObject({ reason: expect.stringContaining('ENOENT') });
  });

  it('cuts a page longer than the cap and keeps the project link', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1' });
    await sink.publish(entry('long.md', { body: 'x'.repeat(GBRAIN_MAX_CONTENT_CHARS + 5000) }));
    const page = readFileSync(stdinFile, 'utf8');
    expect(page.length).toBeLessThanOrEqual(GBRAIN_MAX_CONTENT_CHARS);
    expect(page).toMatch(/\[\[omc\/projects\/demo-[0-9a-f]{8}\]\]/);
  });

  it('uses the slug prefix it is given', async () => {
    const sink = createGbrainSink({ bin, prefix: 'notes/claude', sourceId: 'source-1' });
    await sink.publish(entry('auth.md'));
    expect(calls()[0]).toMatch(/^put notes\/claude\/projects\//);
  });
});
