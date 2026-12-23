import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { askWithOmc, parseJudgeResponse } from '../judges.js';
import { initRun, loadRunRubric } from '../ledger.js';

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-sender-'));
  const candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'A short plan.\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A stand-in for the omc entry point that askWithOmc runs (process.argv[1]). Its body is the script after `fs` is loaded.
function fakeOmc(body: string): string {
  const script = join(root, `fake-omc-${Math.random().toString(36).slice(2)}.cjs`);
  // The stand-in is the call askWithOmc makes: `ask <provider> --read-only --prompt <prompt>` with the sidecar flag set. Any other call fails.
  const guard = "if (process.argv[2] !== 'ask' || process.argv[4] !== '--read-only' || process.argv[5] !== '--prompt' || process.env.OMC_ASK_ARTIFACT_JSON !== '1') process.exit(3);";
  writeFileSync(script, `const fs = require('node:fs');\n${guard}\n${body}\n`);
  return script;
}

async function withEntry<T>(entry: string, run: () => Promise<T>): Promise<T> {
  const saved = process.argv[1];
  process.argv[1] = entry;
  try {
    return await run();
  } finally {
    process.argv[1] = saved;
  }
}

describe('askWithOmc reply', () => {
  it('returns the reply in the sidecar of the artifact that omc ask printed', async () => {
    const artifact = join(root, 'ask.md');
    const entry = fakeOmc(
      `fs.writeFileSync(${JSON.stringify(artifact.replace(/\.md$/, '.json'))}, JSON.stringify({ exitCode: 0, stdout: 'the reply' }));\n` +
        `process.stdout.write(${JSON.stringify(`${artifact}\n`)});`,
    );
    await expect(withEntry(entry, () => askWithOmc('claude', 'prompt'))).resolves.toBe('the reply');
  });

  it('does not take the reply from stdout when there is no sidecar', async () => {
    const entry = fakeOmc(`process.stdout.write('the reply on stdout\\n');`);
    await expect(withEntry(entry, () => askWithOmc('claude', 'prompt'))).rejects.toThrow(/gave no reply/);
  });

  it('gives no reply when the sidecar records a failed run', async () => {
    const artifact = join(root, 'failed.md');
    const entry = fakeOmc(
      `fs.writeFileSync(${JSON.stringify(artifact.replace(/\.md$/, '.json'))}, JSON.stringify({ exitCode: 1, stdout: 'partial' }));\n` +
        `process.stdout.write(${JSON.stringify(`${artifact}\n`)});`,
    );
    await expect(withEntry(entry, () => askWithOmc('codex', 'prompt'))).rejects.toThrow(/gave no reply/);
  });
});

describe('judge response with a null criterion', () => {
  it('refuses a criterion entry that is not an object, as an invalid reply', () => {
    expect(() => parseJudgeResponse(JSON.stringify({ criteria: [null], blockers: [] }), loadRunRubric(runDir))).toThrow(/not an object/);
  });
});
