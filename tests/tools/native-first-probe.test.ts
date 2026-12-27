import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// tools/diagnostics/native-first-probe.sh runs `claude -p` three times. These tests put a fake `claude`
// first on PATH that replays a stream-json file, so no model is called.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'diagnostics', 'native-first-probe.sh');

const init = (skills: string[]): string => JSON.stringify({ type: 'system', subtype: 'init', skills }) + '\n';
const skillCall = (skill: string): string =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } }) + '\n';
const textBlock = (text: string): string =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n';
// About 300 KB after the call, more than a pipe buffer, so a reader that stops early is visible.
const filler = (): string =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(1000) }] } }) + '\n';

const FAKE_CLAUDE = `#!/usr/bin/env bash
count="$FAKE_DIR/count"
n=$(( $(cat "$count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$count"
if [ "$n" = "\${FAKE_FAIL_RUN:-}" ]; then exit 1; fi
cat "$FAKE_STREAM"
`;

interface Scenario {
  stream: string;
  origin?: boolean;
  failRun?: number;
  nodeFails?: boolean;
}

function probe(scenario: Scenario): { status: number; stdout: string; stderr: string; runs: number } {
  const dir = mkdtempSync(join(tmpdir(), 'native-first-probe-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
    chmodSync(join(bin, 'claude'), 0o755);
    if (scenario.nodeFails) {
      writeFileSync(join(bin, 'node'), '#!/usr/bin/env bash\nexit 1\n');
      chmodSync(join(bin, 'node'), 0o755);
    }
    const stream = join(dir, 'stream.jsonl');
    writeFileSync(stream, scenario.stream);

    const repo = join(dir, 'repo');
    mkdirSync(repo);
    spawnSync('git', ['init', '-q', repo]);
    if (scenario.origin !== false) spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.invalid/r.git']);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_DIR: dir,
      FAKE_STREAM: stream,
      FAKE_FAIL_RUN: scenario.failRun === undefined ? '' : String(scenario.failRun),
    };
    const result = spawnSync('bash', [SCRIPT, repo], { encoding: 'utf8', env });
    const countFile = join(dir, 'count');
    const runs = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8').trim()) : 0;
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, runs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

(process.platform === 'win32' ? describe.skip : describe)('native-first-probe.sh', () => {
  it('counts a bare native-first call that is followed by more than a pipe buffer of output', () => {
    const stream = init(['native-first']) + skillCall('native-first') + Array.from({ length: 300 }, filler).join('');
    const result = probe({ stream });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('native-first or security-review called in 3 of 3 runs');
    expect(result.stdout).toContain('verdict: opens');
  });

  it('counts a call namespaced by the plugin, as the Skill tool names it', () => {
    const stream = init(['oh-my-claudecode:native-first']) + skillCall('oh-my-claudecode:native-first');
    const result = probe({ stream });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('native-first or security-review called in 3 of 3 runs');
  });

  it('does not count the skill name written as text in a reply', () => {
    const stream = init(['native-first']) + textBlock('I will use {"skill": "native-first"} now');
    const result = probe({ stream });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('native-first or security-review called in 0 of 3 runs');
    expect(result.stdout).toContain('verdict: closes');
  });

  it('stops with exit 2 and no verdict when a run fails', () => {
    const result = probe({ stream: init(['native-first']) + skillCall('native-first'), failRun: 2 });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('run 2 failed');
    expect(result.stdout).not.toContain('verdict:');
    expect(result.runs).toBe(2);
  });

  it('stops with exit 2 and no verdict when the run log cannot be scanned', () => {
    const result = probe({ stream: init(['native-first']) + skillCall('native-first'), nodeFails: true });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('could not read the run log');
    expect(result.stdout).not.toContain('verdict:');
  });

  it('stops before any run when the repo has no origin remote', () => {
    const result = probe({ stream: init(['native-first']), origin: false });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no origin remote');
    expect(result.runs).toBe(0);
  });

  it('reads the skill list, not the init text: a cwd or a slash command that names it is not a listing', () => {
    const cwdOnly = JSON.stringify({ type: 'system', subtype: 'init', cwd: '/work/native-first-test', skills: ['security-review'] }) + '\n';
    const commandOnly = JSON.stringify({ type: 'system', subtype: 'init', skills: [], slash_commands: ['oh-my-claudecode:native-first'] }) + '\n';
    for (const stream of [cwdOnly, commandOnly]) {
      const result = probe({ stream });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('native-first is not in the session');
      expect(result.stdout).not.toContain('verdict:');
      expect(result.runs).toBe(1);
    }
  });

  it('stops after run 1 when native-first is not in the session skill list', () => {
    const result = probe({ stream: init(['security-review']) });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('native-first is not in the session');
    expect(result.stdout).not.toContain('verdict:');
    expect(result.runs).toBe(1);
  });
});
