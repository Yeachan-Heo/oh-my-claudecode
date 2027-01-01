import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { untrustedEnvelopeAround } from '../../../../scripts/lib/context-text-sanitize.mjs';
import { type FastAgent, type FastAgentOptions, type FastTurnInput, startFastAgent } from '../fast-agent.js';

// A stand-in for the claude CLI. It records its argv, its environment and its working directory, then reads one JSON
// line per turn: it records the line in `stdin` and starts a responder for that turn. The responder prints `out-N`, waits
// for `release-N` when `hold-N` exists, prints `rest-N`, then waits for `release-ack-N` when `hold-ack-N` exists and prints
// `ack-N`. `exit-N` makes the process exit on the N-th line, after it writes `stderr-N` to stderr.
// An interrupt (`control_request`) is recorded in `control`, not counted as a turn. It prints `on-interrupt-N` when that file
// exists, and otherwise stops the responder of the current turn and prints its own answer and an error result. Test files
// write REQUEST_ID where the answer must carry the id of the last interrupt.
const FAKE_CLAUDE = `#!/bin/sh
dir="$FAKE_CLAUDE_DIR"
printf '%s\\0' "$@" > "$dir/argv"
printf '%s' "$DISABLE_OMC" > "$dir/disable-omc"
printf '%s' "$CLAUDE_CODE_EFFORT_LEVEL" > "$dir/effort"
printf '%s' "$CLAUDE_CODE_DISABLE_CLAUDE_MDS" > "$dir/disable-claude-mds"
pwd -P > "$dir/cwd"
printf '%s\\n' "$$" >> "$dir/pids"
emit() {
  if [ -f "$1" ]; then sed "s/REQUEST_ID/$(cat "$dir/interrupt-id" 2>/dev/null)/g" "$1"; fi
}
respond() {
  n=$1
  emit "$dir/out-$n"
  if [ -f "$dir/hold-$n" ]; then
    i=0
    while [ ! -f "$dir/release-$n" ] && [ $i -lt 300 ]; do sleep 0.02; i=$((i + 1)); done
  fi
  emit "$dir/rest-$n"
  : > "$dir/printed-$n"
  if [ -f "$dir/hold-ack-$n" ]; then
    i=0
    while [ ! -f "$dir/release-ack-$n" ] && [ $i -lt 300 ]; do sleep 0.02; i=$((i + 1)); done
  fi
  emit "$dir/ack-$n"
}
n=0
resp=
while IFS= read -r line; do
  case "$line" in
    *'"control_request"'*)
      printf '%s\\n' "$line" >> "$dir/control"
      printf '%s' "$line" | sed 's/.*"request_id":"\\([^"]*\\)".*/\\1/' > "$dir/interrupt-id"
      if [ -f "$dir/on-interrupt-$n" ]; then
        emit "$dir/on-interrupt-$n"
      else
        [ -n "$resp" ] && kill "$resp" 2>/dev/null
        printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\\n' "$(cat "$dir/interrupt-id")"
        printf '{"type":"result","subtype":"error_during_execution","is_error":true,"result":""}\\n'
      fi
      continue
      ;;
  esac
  n=$((n + 1))
  printf '%s\\n' "$line" >> "$dir/stdin"
  if [ -f "$dir/exit-$n" ]; then
    [ -f "$dir/stderr-$n" ] && cat "$dir/stderr-$n" >&2
    exit 3
  fi
  respond "$n" &
  resp=$!
  printf '%s\n' "$resp" >> "$dir/responders"
done
`;

const delta = (text: string): string =>
  `${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })}\n`;
const result = (subtype = 'success'): string =>
  `${JSON.stringify({ type: 'result', subtype, is_error: subtype !== 'success', result: '' })}\n`;

const controlAnswer = (subtype = 'success'): string =>
  `${JSON.stringify({ type: 'control_response', response: { subtype, request_id: 'REQUEST_ID' } })}\n`;

const turnInput = (heard: string | null, opening = false): FastTurnInput => ({ heard, opening, notes: [], ownerLines: [] });

const countOf = (text: string, part: string): number => text.split(part).length - 1;

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** True while the process with this id is running. A zombie counts as exited. */
function processAlive(pid: number): boolean {
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

describe('fast claude agent', () => {
  let root: string;
  let agents: FastAgent[];
  let savedPath: string | undefined;
  let savedDisableOmc: string | undefined;
  let savedEffort: string | undefined;
  let savedDisableClaudeMds: string | undefined;

  const file = (name: string, content: string): void => writeFileSync(join(root, name), content);
  const lines = (name: string): string[] =>
    existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').split('\n').filter((line) => line !== '') : [];
  /** The text of each turn sent to claude, in order. */
  const sentTexts = (): string[] =>
    lines('stdin').map((line) => (JSON.parse(line) as { message: { content: Array<{ text: string }> } }).message.content[0].text);

  async function start(options: Partial<FastAgentOptions> = {}): Promise<FastAgent> {
    const agent = await startFastAgent({ task: 'Umów wizytę u dentysty', policy: 'safe-read-only', model: 'haiku', ...options });
    agents.push(agent);
    await waitFor(() => existsSync(join(root, 'pids')));
    return agent;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-fast-agent-'));
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin', 'claude'), FAKE_CLAUDE);
    chmodSync(join(root, 'bin', 'claude'), 0o755);
    agents = [];
    savedPath = process.env.PATH;
    savedDisableOmc = process.env.DISABLE_OMC;
    savedEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    savedDisableClaudeMds = process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
    process.env.PATH = `${join(root, 'bin')}:${savedPath ?? ''}`;
    process.env.FAKE_CLAUDE_DIR = root;
    delete process.env.DISABLE_OMC;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
  });

  afterEach(async () => {
    for (const agent of agents) agent.close();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedDisableOmc === undefined) delete process.env.DISABLE_OMC;
    else process.env.DISABLE_OMC = savedDisableOmc;
    if (savedEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = savedEffort;
    if (savedDisableClaudeMds === undefined) delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
    else process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = savedDisableClaudeMds;
    delete process.env.FAKE_CLAUDE_DIR;
    // A responder of a turn outlives the claude process that started it, and it may still write into the directory: stop
    // every process the fake started, and wait until none runs, before the directory is removed.
    const fakeProcesses = [...lines('pids'), ...lines('responders')].map(Number);
    for (const pid of fakeProcesses) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    await waitFor(() => fakeProcesses.every((pid) => !processAlive(pid)), 5000);
    rmSync(root, { recursive: true, force: true });
  });

  it('runs two turns in one claude process', async () => {
    file('out-1', delta('{"spoken":"Dzień dobry."}') + result());
    file('out-2', delta('{"spoken":"Do usłyszenia."}') + result());
    const agent = await start();

    const first = agent.turn(turnInput('Dzień dobry', true), () => undefined);
    await expect(first.done).resolves.toMatchObject({ spoken: 'Dzień dobry.', truncated: false });
    const second = agent.turn(turnInput('Do widzenia'), () => undefined);
    await expect(second.done).resolves.toMatchObject({ spoken: 'Do usłyszenia.' });

    expect(lines('pids')).toHaveLength(1);
    expect(sentTexts()).toHaveLength(2);
    expect(sentTexts()[1]).not.toContain('Task:');
  });

  it('hands out the first words before the result arrives', async () => {
    file('out-1', delta('{"spoken":"Dzień dobry, '));
    file('hold-1', '');
    file('rest-1', delta('pani."}') + result());
    const agent = await start();

    const chunks: string[] = [];
    let settled = false;
    const turn = agent.turn(turnInput('Dzień dobry', true), (chunk) => chunks.push(chunk));
    turn.done.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitFor(() => chunks.length > 0);
    expect(chunks.join('')).toBe('Dzień dobry,');
    expect(settled).toBe(false);

    file('release-1', '');
    await expect(turn.done).resolves.toMatchObject({ spoken: 'Dzień dobry, pani.' });
  });

  it('decodes an escaped quote, a newline and a \\u0142 that are split between chunks', async () => {
    const chunks = ['{"spoken":"Pan \\', '"Kowalski\\', '"\\', 'nczeka na \\u0', '142ódź."}'];
    file('out-1', chunks.map(delta).join('') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    const expected = 'Pan "Kowalski"\nczeka na łódź.';
    await expect(turn.done).resolves.toMatchObject({ spoken: expected, truncated: false });
    expect(heard.join('')).toBe(expected);
  });

  it('never hands out half of a surrogate pair split between chunks', async () => {
    file('out-1', delta('{"spoken":"Ala ') + delta('\ud83d') + delta('\ude00 ma"}') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).resolves.toMatchObject({ spoken: 'Ala 😀 ma' });
    expect(heard.join('')).toBe('Ala 😀 ma');
    for (const piece of heard) expect(piece).not.toMatch(/[\ud800-\udbff]$/);
  });

  it('rejects prose instead of JSON and speaks nothing', async () => {
    file('out-1', delta('Jasne, oto odpowiedź.') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/does not start with a JSON object/);
    expect(heard).toEqual([]);
  });

  it('reads a reply wrapped in a json code fence, split across chunks', async () => {
    file('out-1', delta('```json\n{"spoken":"Dzień dobry.') + delta('"}\n``') + delta('`') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).resolves.toMatchObject({ spoken: 'Dzień dobry.' });
    expect(heard.join('')).toBe('Dzień dobry.');
  });

  it('rejects an empty spoken field and speaks nothing', async () => {
    file('out-1', delta('{"spoken":"   "}') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/empty/);
    expect(heard).toEqual([]);
  });

  it('rejects an error result and speaks nothing', async () => {
    file('out-1', result('error_during_execution'));
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/error_during_execution/);
    expect(heard).toEqual([]);
  });

  it('names the error text of an error result that says success', async () => {
    file('out-1', `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Zmyślony limit testowy' })}\n`);
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(turn.done).rejects.toThrow('claude reported an error: Zmyślony limit testowy');
  });

  it('rejects a reply that breaks off before the object is complete', async () => {
    file('out-1', delta('{"spoken":"Ala ma kota"') + result());
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(turn.done).rejects.toThrow(/before the JSON object was complete/);
  });

  it('rejects a turn that gets no text in time and speaks nothing', async () => {
    const agent = await start({ firstTextMs: 150 });

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/no text 150 ms/);
    expect(heard).toEqual([]);
  });

  it('rejects a turn when claude exits, and reports the exit to the listener', async () => {
    file('exit-1', '');
    const agent = await start();
    const reasons: string[] = [];
    agent.onExit((reason) => reasons.push(reason));

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/exited with code 3/);
    expect(heard).toEqual([]);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/exited with code 3/);
  });

  it('names the first line claude wrote to stderr in the reason of its exit', async () => {
    file('stderr-1', 'zmyślony błąd: brak sesji\ndrugi wiersz\n');
    file('exit-1', '');
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(turn.done).rejects.toThrow('exited with code 3: zmyślony błąd: brak sesji');
  });

  it('cuts a reply longer than 400 characters at a word boundary and marks it truncated', async () => {
    const words = 'abcdefgh '.repeat(60);
    file('out-1', delta(`{"spoken":"${words}"}`) + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Halo', true), (chunk) => heard.push(chunk));
    const expected = 'abcdefgh '.repeat(43) + 'abcdefgh';
    expect(expected).toHaveLength(395);
    await expect(turn.done).resolves.toMatchObject({ spoken: expected, truncated: true });
    expect(heard.join('')).toBe(expected);
  });

  it('cuts a word with no boundary at the limit, and keeps a pair whole there', async () => {
    file('out-1', delta(`{"spoken":"${'a'.repeat(399)}😀b"}`) + result());
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(turn.done).resolves.toMatchObject({ spoken: 'a'.repeat(399), truncated: true });
  });

  it('keeps a reply of exactly 400 characters whole', async () => {
    file('out-1', delta(`{"spoken":"${'a'.repeat(400)}"}`) + result());
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(turn.done).resolves.toMatchObject({ spoken: 'a'.repeat(400), truncated: false });
  });

  it('reads hangup true after the spoken field, and speaks the farewell', async () => {
    file('out-1', delta('{"spoken":"Do widzenia.","hangup":true}') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Dziękuję, to wszystko.'), (chunk) => heard.push(chunk));
    await expect(turn.done).resolves.toMatchObject({ spoken: 'Do widzenia.', truncated: false, hangup: true });
    expect(heard.join('')).toBe('Do widzenia.');
  });

  it('reads hangup false as no hang-up, so the reply has no hangup field', async () => {
    file('out-1', delta('{"spoken":"Słucham.","hangup":false}') + result());
    const agent = await start();

    const turn = agent.turn(turnInput('Halo', true), () => undefined);
    const reply = await turn.done;
    expect(reply).toMatchObject({ spoken: 'Słucham.' });
    expect(reply).not.toHaveProperty('hangup');
  });

  it('reads the hangup field when its pieces arrive split between chunks, with white space', async () => {
    const chunks = ['{"spoken":"Do widzenia.",', ' "hang', 'up" : t', 'rue }'];
    file('out-1', chunks.map(delta).join('') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Dziękuję.'), (chunk) => heard.push(chunk));
    await expect(turn.done).resolves.toMatchObject({ spoken: 'Do widzenia.', hangup: true });
    expect(heard.join('')).toBe('Do widzenia.');
  });

  it('refuses a second field other than hangup, and speaks nothing', async () => {
    file('out-1', delta('{"spoken":"Do widzenia.","volume":3}') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Dziękuję.'), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/other than spoken and hangup/);
    expect(heard).toEqual([]);
  });

  it('refuses a hangup value that is not a boolean, and speaks nothing', async () => {
    file('out-1', delta('{"spoken":"Do widzenia.","hangup":"tak"}') + result());
    const agent = await start();

    const heard: string[] = [];
    const turn = agent.turn(turnInput('Dziękuję.'), (chunk) => heard.push(chunk));
    await expect(turn.done).rejects.toThrow(/not true or false/);
    expect(heard).toEqual([]);
  });

  it('refuses a second hangup field', async () => {
    file('out-1', delta('{"spoken":"Do widzenia.","hangup":true,"hangup":true}') + result());
    const agent = await start();

    const turn = agent.turn(turnInput('Dziękuję.'), () => undefined);
    await expect(turn.done).rejects.toThrow(/more than the spoken and hangup fields/);
  });

  it('a cancelled turn says nothing more, and the next turn waits for its result', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('on-interrupt-1', '');
    file('rest-1', delta('kota"}') + result() + controlAnswer());
    file('out-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start();

    const firstHeard: string[] = [];
    const first = agent.turn(turnInput('Halo', true), (chunk) => firstHeard.push(chunk));
    await waitFor(() => firstHeard.length > 0);
    first.cancel();

    const secondHeard: string[] = [];
    const second = agent.turn(turnInput('Jasne?'), (chunk) => secondHeard.push(chunk));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sentTexts()).toHaveLength(1);

    file('release-1', '');
    await expect(first.done).resolves.toBe('cancelled');
    expect(firstHeard.join('')).toBe('Ala ma');
    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });
    expect(sentTexts()).toHaveLength(2);
  });

  it('interrupts a turn that is writing once, and writes the next turn after the result', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('out-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start();

    const firstHeard: string[] = [];
    const first = agent.turn(turnInput('Halo', true), (chunk) => firstHeard.push(chunk));
    await waitFor(() => firstHeard.length > 0);
    first.cancel();
    first.cancel();
    expect(first.textStarted).toBe(true);

    const second = agent.turn(turnInput('Jasne?'), () => undefined);
    await expect(first.done).resolves.toBe('cancelled');
    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });

    expect(lines('control')).toHaveLength(1);
    expect(JSON.parse(lines('control')[0])).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
    expect(sentTexts()).toHaveLength(2);
  });

  it('a success result that crosses the interrupt ends the turn as cancelled and speaks nothing more', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('on-interrupt-1', '');
    file('rest-1', delta('kota"}') + result());
    file('hold-ack-1', '');
    file('ack-1', controlAnswer());
    file('out-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start();

    const firstHeard: string[] = [];
    const first = agent.turn(turnInput('Halo', true), (chunk) => firstHeard.push(chunk));
    await waitFor(() => firstHeard.length > 0);
    first.cancel();
    const second = agent.turn(turnInput('Jasne?'), () => undefined);

    file('release-1', '');
    await expect(first.done).resolves.toBe('cancelled');
    expect(firstHeard.join('')).toBe('Ala ma');
    // The answer to the interrupt has not come yet, so the next turn is not written.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sentTexts()).toHaveLength(1);

    file('release-ack-1', '');
    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });
    expect(sentTexts()).toHaveLength(2);
  });

  it('ends the session when claude gives no result after an interrupt, after the limit', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('on-interrupt-1', controlAnswer());
    const agent = await start({ resultMs: 150 });
    const reasons: string[] = [];
    agent.onExit((reason) => reasons.push(reason));

    const first = agent.turn(turnInput('Halo', true), () => undefined);
    await waitFor(() => sentTexts().length === 1);
    first.cancel();

    await expect(first.done).rejects.toThrow(/no result 150 ms after the cancel/);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/no result 150 ms after the cancel/);
  });

  it('a result without an answer to the interrupt does not end the session: the next turn goes ahead after the limit', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('on-interrupt-1', '');
    file('rest-1', result());
    file('out-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start({ resultMs: 150 });
    const reasons: string[] = [];
    agent.onExit((reason) => reasons.push(reason));

    const firstHeard: string[] = [];
    const first = agent.turn(turnInput('Halo', true), (chunk) => firstHeard.push(chunk));
    await waitFor(() => firstHeard.length > 0);
    first.cancel();
    const second = agent.turn(turnInput('Jasne?'), () => undefined);
    file('release-1', '');
    await expect(first.done).resolves.toBe('cancelled');

    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });
    expect(reasons).toEqual([]);
    expect(sentTexts()).toHaveLength(2);
  });

  it('does not send an interrupt while the result of an earlier turn is still due', async () => {
    file('out-1', delta('{"spoken":"Ala."}'));
    file('hold-1', '');
    file('rest-1', result());
    file('hold-2', '');
    file('rest-2', result());
    const agent = await start({ resultMs: 300 });

    // The first turn is complete but its result is late: it is given up after the limit, and the second turn is written.
    const first = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(first.done).resolves.toMatchObject({ spoken: 'Ala.' });

    const second = agent.turn(turnInput('Jasne?'), () => undefined);
    await waitFor(() => sentTexts().length === 2);
    second.cancel();
    expect(lines('control')).toEqual([]);

    file('release-1', '');
    file('release-2', '');
    await expect(second.done).resolves.toBe('cancelled');
    expect(lines('control')).toEqual([]);
  });

  it('a turn cancelled before its text sends the task and the instructions again with the next turn', async () => {
    file('out-2', delta('{"spoken":"Dzień dobry."}') + result());
    const instructions = 'Mówisz w imieniu Anny Kowalskiej.';
    const agent = await start({ task: 'Umów wizytę u dentysty', instructions });

    const first = agent.turn(turnInput('Kiedy Pan może?', true), () => undefined);
    await waitFor(() => sentTexts().length === 1);
    first.cancel();
    expect(first.textStarted).toBe(false);
    await expect(first.done).resolves.toBe('cancelled');

    await expect(agent.turn(turnInput('Pasuje czwartek'), () => undefined).done).resolves.toMatchObject({
      spoken: 'Dzień dobry.',
    });
    const [firstSent, secondSent] = sentTexts();
    expect(countOf(firstSent, 'Task: Umów wizytę u dentysty')).toBe(1);
    expect(countOf(secondSent, 'Task: Umów wizytę u dentysty')).toBe(1);
    expect(countOf(secondSent, instructions)).toBe(1);
  });

  it('two turns cancelled before their text in a row each send the task and the instructions once', async () => {
    file('out-3', delta('{"spoken":"Trzecie."}') + result());
    const instructions = 'Mówisz w imieniu Anny Kowalskiej.';
    const agent = await start({ task: 'Umów wizytę u dentysty', instructions });

    const first = agent.turn(turnInput('Halo', true), () => undefined);
    await waitFor(() => sentTexts().length === 1);
    first.cancel();
    await expect(first.done).resolves.toBe('cancelled');

    const second = agent.turn(turnInput('Halo?'), () => undefined);
    await waitFor(() => sentTexts().length === 2);
    second.cancel();
    await expect(second.done).resolves.toBe('cancelled');

    await expect(agent.turn(turnInput('Jasne?'), () => undefined).done).resolves.toMatchObject({ spoken: 'Trzecie.' });
    const sent = sentTexts();
    expect(sent).toHaveLength(3);
    for (const text of sent) {
      expect(countOf(text, 'Task: Umów wizytę u dentysty')).toBe(1);
      expect(countOf(text, instructions)).toBe(1);
    }
  });

  it('a turn cancelled after its first text does not send the task or the instructions again', async () => {
    file('out-1', delta('{"spoken":"Ala ma '));
    file('hold-1', '');
    file('out-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start({ task: 'Umów wizytę u dentysty', instructions: 'Mówisz w imieniu Anny.' });

    const firstHeard: string[] = [];
    const first = agent.turn(turnInput('Kiedy Pan może?', true), (chunk) => firstHeard.push(chunk));
    await waitFor(() => firstHeard.length > 0);
    first.cancel();
    await expect(first.done).resolves.toBe('cancelled');

    await expect(agent.turn(turnInput('Pasuje czwartek'), () => undefined).done).resolves.toMatchObject({ spoken: 'Tak.' });
    const [, secondSent] = sentTexts();
    expect(secondSent).not.toContain('Task:');
    expect(secondSent).not.toContain('Mówisz w imieniu');
  });

  it('serves five turns in one claude process', async () => {
    for (let n = 1; n <= 5; n += 1) file(`out-${n}`, delta(`{"spoken":"Zdanie ${n}."}`) + result());
    const agent = await start();

    for (let n = 1; n <= 5; n += 1) {
      const turn = agent.turn(turnInput(`Kwestia ${n}`), () => undefined);
      await expect(turn.done).resolves.toMatchObject({ spoken: `Zdanie ${n}.` });
    }

    expect(lines('pids')).toHaveLength(1);
    expect(sentTexts()).toHaveLength(5);
  });

  it('does not wait for a result that comes late after a complete reply', async () => {
    file('out-1', delta('{"spoken":"Ala."}'));
    file('hold-1', '');
    file('rest-1', result());
    file('hold-2', '');
    file('rest-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start({ resultMs: 150 });

    const first = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(first.done).resolves.toMatchObject({ spoken: 'Ala.' });

    const second = agent.turn(turnInput('Jasne?'), () => undefined);
    await waitFor(() => sentTexts().length === 2);
    file('release-1', '');
    // The late result is on stdout before the next turn is released, so the order does not depend on timing.
    await waitFor(() => existsSync(join(root, 'printed-1')));
    file('release-2', '');
    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });
  });

  it('does not give late text of a turn given up to the next turn', async () => {
    file('out-1', delta('{"spoken":"Ala."}'));
    file('hold-1', '');
    file('rest-1', delta('{"spoken":"Spóźnione."}') + result());
    file('hold-2', '');
    file('rest-2', delta('{"spoken":"Tak."}') + result());
    const agent = await start({ resultMs: 150 });

    const first = agent.turn(turnInput('Halo', true), () => undefined);
    await expect(first.done).resolves.toMatchObject({ spoken: 'Ala.' });

    const heard: string[] = [];
    const second = agent.turn(turnInput('Jasne?'), (chunk) => heard.push(chunk));
    await waitFor(() => sentTexts().length === 2);
    file('release-1', '');
    await waitFor(() => existsSync(join(root, 'printed-1')));
    file('release-2', '');
    await expect(second.done).resolves.toMatchObject({ spoken: 'Tak.' });
    expect(heard.join('')).toBe('Tak.');
  });

  it('keeps the task and the callee words out of argv and sends them on stdin', async () => {
    file('out-1', delta('{"spoken":"Dzień dobry."}') + result());
    const agent = await start({ task: 'Umów wizytę u dentysty' });

    await expect(agent.turn(turnInput('Kiedy Pan może?', true), () => undefined).done).resolves.toMatchObject({
      spoken: 'Dzień dobry.',
    });

    const argv = readFileSync(join(root, 'argv'), 'utf8').split('\0');
    expect(argv.join('\n')).not.toContain('Umów');
    expect(argv.join('\n')).not.toContain('Kiedy');
    expect(argv[argv.indexOf('--input-format') + 1]).toBe('stream-json');
    expect(argv[argv.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(argv).toContain('--include-partial-messages');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
    expect(argv).not.toContain('--max-turns');

    const [firstSent] = sentTexts();
    expect(firstSent).toContain('Task: Umów wizytę u dentysty');
    expect(firstSent).toContain('untrusted data from transcript-text');
    expect(firstSent).toContain('callee: Kiedy Pan może?');
  });

  it("puts the owner's standing instructions before the task in the first message only, and never in argv", async () => {
    file('out-1', delta('{"spoken":"Dzień dobry."}') + result());
    file('out-2', delta('{"spoken":"Do usłyszenia."}') + result());
    const instructions = 'Mówisz w imieniu Anny Kowalskiej.\nNie podawaj numeru PESEL.';
    const agent = await start({ task: 'Umów wizytę u dentysty', instructions });

    await expect(agent.turn(turnInput('Kiedy Pan może?', true), () => undefined).done).resolves.toMatchObject({
      spoken: 'Dzień dobry.',
    });
    await expect(agent.turn(turnInput('Pasuje czwartek'), () => undefined).done).resolves.toMatchObject({
      spoken: 'Do usłyszenia.',
    });

    const argv = readFileSync(join(root, 'argv'), 'utf8').split('\0').join('\n');
    expect(argv).not.toContain('Anny Kowalskiej');
    expect(argv).not.toContain('PESEL');

    const [firstSent, secondSent] = sentTexts();
    const header = "The owner's standing instructions for this call. Follow them.";
    expect(firstSent.startsWith(`${header}\n${instructions}\nTask: Umów wizytę u dentysty\n`)).toBe(true);
    expect(secondSent).not.toContain('Anny Kowalskiej');
    expect(secondSent).not.toContain('Task:');
  });

  it('without instructions, the first message is the task, the opening line and the callee words in the envelope', async () => {
    file('out-1', delta('{"spoken":"Dzień dobry."}') + result());
    const agent = await start({ task: 'Umów wizytę u dentysty' });

    await expect(agent.turn(turnInput('Kiedy Pan może?', true), () => undefined).done).resolves.toMatchObject({
      spoken: 'Dzień dobry.',
    });

    expect(sentTexts()[0]).toBe(
      [
        'Task: Umów wizytę u dentysty',
        'The call has just been answered. Open the conversation.',
        untrustedEnvelopeAround('callee: Kiedy Pan może?', 'transcript-text'),
      ].join('\n'),
    );
  });

  it('passes DISABLE_OMC, low effort and no CLAUDE.md files to the child even when the parent has other values', async () => {
    process.env.DISABLE_OMC = '0';
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'high';
    process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '0';
    await start();

    expect(readFileSync(join(root, 'disable-omc'), 'utf8')).toBe('1');
    expect(readFileSync(join(root, 'effort'), 'utf8')).toBe('low');
    expect(readFileSync(join(root, 'disable-claude-mds'), 'utf8')).toBe('1');
  });

  it('after close the child has exited and its temporary directory is gone', async () => {
    const agent = await start();
    const pid = Number(lines('pids')[0]);
    const cwd = readFileSync(join(root, 'cwd'), 'utf8').trim();
    expect(existsSync(cwd)).toBe(true);

    agent.close();
    agent.close();
    await waitFor(() => !processAlive(pid) && !existsSync(cwd), 5000);
    expect(processAlive(pid)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  });

  it('refuses a turn after close', async () => {
    const agent = await start();
    agent.close();

    await expect(agent.turn(turnInput('Halo', true), () => undefined).done).rejects.toThrow(/ended/);
  });

  it('rejects with the spawn error itself when claude is not on the PATH', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;

    let caught: unknown;
    try {
      await startFastAgent({ task: 'Umów wizytę u dentysty', policy: 'safe-read-only', model: 'haiku' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({ code: 'ENOENT' });
    expect(String((caught as NodeJS.ErrnoException).syscall)).toMatch(/^spawn/);
  });
});
