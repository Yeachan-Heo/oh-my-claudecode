import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hook loads its OpenClaw wake from ./lib/openclaw-wake.mjs; the copy here is a stub that records the prompt it receives.
const HOOK_DIR = fileURLToPath(new URL('../../templates/hooks', import.meta.url));
const LIB_DIR = fileURLToPath(new URL('../../scripts/lib', import.meta.url));
const WAKE_STUB = `import { appendFileSync } from 'node:fs';
export async function wakeOpenClawForHook(event, payload) {
  appendFileSync(process.env.PROBE_OUT, JSON.stringify({ event, prompt: payload.prompt }) + '\\n');
}
`;

function promptSentToWake(prompt: string, env: Record<string, string>): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'omc-keyword-wake-'));
  const hookDir = join(dir, 'hook');
  cpSync(HOOK_DIR, hookDir, { recursive: true });
  cpSync(LIB_DIR, join(hookDir, 'lib'), { recursive: true, force: false });
  writeFileSync(join(hookDir, 'lib', 'openclaw-wake.mjs'), WAKE_STUB);
  const recorded = join(dir, 'wake.jsonl');
  spawnSync(process.execPath, [join(hookDir, 'keyword-detector.mjs')], {
    input: JSON.stringify({ session_id: 'wake-test', prompt }),
    env: { ...process.env, HOME: dir, OMC_OPENCLAW: '', OMC_PRIVATE_TAGS: '', OMC_TEAM_WORKER: '', PROBE_OUT: recorded, ...env },
    timeout: 60_000,
  });
  return existsSync(recorded) ? JSON.parse(readFileSync(recorded, 'utf8').trim()).prompt : undefined;
}

describe('keyword-detector OpenClaw wake and private tags', () => {
  const on = { OMC_OPENCLAW: '1', OMC_PRIVATE_TAGS: '1' };

  it('sends the prompt without its <private> block when OMC_PRIVATE_TAGS=1', () => {
    expect(promptSentToWake('hi <private>TAJNE-123</private> there', on)).toBe('hi  there');
  });

  it('sends a prompt without private blocks unchanged', () => {
    expect(promptSentToWake('zwykly tekst bez tagow', on)).toBe('zwykly tekst bez tagow');
  });

  it('sends the prompt as typed when OMC_PRIVATE_TAGS is not 1', () => {
    expect(promptSentToWake('hi <private>TAJNE-123</private> there', { OMC_OPENCLAW: '1' })).toBe('hi <private>TAJNE-123</private> there');
  });
});
