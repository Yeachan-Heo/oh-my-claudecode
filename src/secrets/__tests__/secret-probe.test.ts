import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeFile, recordClientCapabilities } from '../probe.js';

// Owner probe of protected secrets (sub-step 0 of E18-07). The live part needs a logged-in Claude Code session and is run by the
// owner; these tests cover the recorder of the client's declared capabilities and the transcript count of the probe script.
const SCRIPT = join(import.meta.dirname, '../../../scripts/secret-probe.mjs');
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-probe-'));
  savedHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(home, 'omc');
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe('the client capabilities probe', () => {
  it('records the capabilities the client declared at initialize, under the state directory', () => {
    recordClientCapabilities({ elicitation: { form: {}, url: {} } }, 1000);
    expect(probeFile()).toBe(join(home, 'omc', 'state', 'secret-probe.json'));
    const recorded = JSON.parse(readFileSync(probeFile(), 'utf8'));
    expect(recorded.capabilities).toEqual({ elicitation: { form: {}, url: {} } });
    expect(recorded.at).toBe(new Date(1000).toISOString());
    expect(statSync(probeFile()).mode & 0o777).toBe(0o600);
  });

  it('counts the occurrences of a probe value in a transcript and prints the count, never the value', () => {
    const transcript = join(home, 'session.jsonl');
    writeFileSync(transcript, `{"text":"PROBE-VALUE-9af3"}\n{"text":"nothing"}\n{"text":"PROBE-VALUE-9af3 again"}\n`);
    const out = execFileSync('node', [SCRIPT, 'transcript', transcript, 'PROBE-VALUE-9af3'], { encoding: 'utf8' });
    expect(out).toMatch(/occurrences: 2/);
    expect(out).not.toContain('PROBE-VALUE-9af3');
  });

  it('counts a value with a quote in its JSON-escaped form too, which is how a transcript line holds it', () => {
    const transcript = join(home, 'session.jsonl');
    writeFileSync(transcript, '{"text":"ab\\"cd"}\n');
    const out = execFileSync('node', [SCRIPT, 'transcript', transcript, 'ab"cd'], { encoding: 'utf8' });
    expect(out).toMatch(/occurrences: 1/);
    expect(out).not.toContain('ab"cd');
  });
});
