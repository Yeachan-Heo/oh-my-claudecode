// Council runner. One round runs four phases over a roster of provider CLIs: advice, critique, revision and chair.
// Seats are read-only provider processes. The run directory keeps summary.json, usage.jsonl and stderr/<seat>.log.
// The phase layout and the limits follow claude-octopus docs/COUNCIL.md (MIT); the code is written for this repository.
import { spawn } from 'child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { untrustedEnvelope } from '../context-text-sanitize.mjs';
import { PROVIDER_BINARIES, buildProviderArgs, buildProviderEnv, shouldPipePromptViaStdin } from '../provider-args.mjs';

const SEAT_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const QUORUM_MIN = 2;
const DISPATCH_TIMEOUT_MS = 10 * 60 * 1000;
const CHAIR_HEADER = 'You are the council chair. Synthesize the revised answers below into one recommendation. Report only positions a seat actually took.';
const VERDICT_LINE = 'End with one line: VERDICT: APPROVE, VERDICT: COMMENT or VERDICT: REJECT.';

// Runs jobs under a global limit and a per-provider limit. Each job is { provider, run }; results keep job order.
export function runLimited(jobs, { max, providerMax }) {
  const results = new Array(jobs.length);
  const pending = jobs.map((job, index) => ({ ...job, index }));
  const active = new Map();
  let running = 0;
  return new Promise((resolve) => {
    const pump = () => {
      for (let i = 0; i < pending.length && running < max; ) {
        const job = pending[i];
        const used = active.get(job.provider) ?? 0;
        if (used >= providerMax(job.provider)) {
          i += 1;
          continue;
        }
        pending.splice(i, 1);
        running += 1;
        active.set(job.provider, used + 1);
        Promise.resolve()
          .then(job.run)
          .then(
            (value) => { results[job.index] = value; },
            (error) => { results[job.index] = { ok: false, stdout: '', stderr: String(error?.message ?? error), ms: 0 }; },
          )
          .finally(() => {
            running -= 1;
            active.set(job.provider, active.get(job.provider) - 1);
            pump();
          });
      }
      if (pending.length === 0 && running === 0) resolve(results);
    };
    pump();
  });
}

// One provider CLI call with the read-only argv. Resolves with the outcome; never rejects.
export function dispatch({ provider, prompt, cwd, env }) {
  return new Promise((resolve) => {
    const pipe = shouldPipePromptViaStdin(provider, prompt);
    const args = buildProviderArgs(provider, prompt, { pipePromptViaStdin: pipe, readOnly: true });
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(PROVIDER_BINARIES[provider], args, {
        cwd,
        env: buildProviderEnv(provider, env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, stdout, stderr: String(error.message), ms: 0 });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), DISPATCH_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: stderr + error.message, ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr, ms: Date.now() - started });
    });
    child.stdin.end(pipe ? prompt : '');
  });
}

function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

// The trimmed answer of a successful, non-empty dispatch; null otherwise.
function answerOf(result) {
  const text = result.stdout.trim();
  return result.ok && text ? text : null;
}

function seatPrompt(seat, task, evidence, body) {
  return [
    `You are seat ${seat} on an advisory council. Work read-only and do not modify files.`,
    '',
    'Task:',
    task,
    ...(evidence ? ['', evidence] : []),
    '',
    body,
    '',
    VERDICT_LINE,
  ].join('\n');
}

function chairPrompt(task, answers) {
  return [CHAIR_HEADER, '', 'Task:', task, '', answers, '', VERDICT_LINE].join('\n');
}

// Runs one round and writes summary.json into request.runDir. The request is the JSON the CLI wrote, plus env.
export async function runCouncil(request) {
  const { runDir, runId, command, task, roster, contextFiles, cwd, env, limits, chairFallbackMax } = request;
  const pool = {
    max: limits.max,
    providerMax: (provider) => limits.providerMax[provider] ?? limits.providerDefault,
  };
  const seats = roster.map((provider, index) => ({ seat: SEAT_LETTERS[index], provider }));
  const files = contextFiles.map((path) => ({ name: path, text: readFileSync(path, 'utf8') }));
  const evidence = files.length
    ? untrustedEnvelope(files.map((file) => `--- ${file.name} ---\n${file.text}`).join('\n\n'), 'file-content')
    : '';

  const usage = [];
  const dispatchSeat = async (phase, seat, prompt) => {
    const result = await dispatch({ provider: seat.provider, prompt, cwd, env });
    const entry = {
      phase,
      seat: seat.seat,
      provider: seat.provider,
      bytes_in: Buffer.byteLength(prompt),
      bytes_out: Buffer.byteLength(result.stdout),
      ms: result.ms,
      ok: result.ok,
    };
    usage.push(entry);
    appendFileSync(join(runDir, 'usage.jsonl'), `${JSON.stringify(entry)}\n`);
    if (!result.ok) {
      mkdirSync(join(runDir, 'stderr'), { recursive: true });
      appendFileSync(join(runDir, 'stderr', `${seat.seat}.log`), `[${phase}] ${result.stderr}\n`);
    }
    return result;
  };
  const phase = (name, items, buildPrompt) => runLimited(
    items.map((seat) => ({ provider: seat.provider, run: () => dispatchSeat(name, seat, buildPrompt(seat)) })),
    pool,
  );

  // Advice: every seat answers the task on its own.
  const adviceResults = await phase('advice', seats, (seat) => seatPrompt(seat.seat, task, evidence, 'Phase: advice. Give your independent answer to the task.'));
  const advice = new Map(seats.map((seat, i) => [seat.seat, answerOf(adviceResults[i])]));
  const active = seats.filter((seat) => advice.get(seat.seat) !== null);

  // Critique: every seat with an answer reviews the other answers.
  const othersOf = (letter) => active
    .filter((seat) => seat.seat !== letter)
    .map((seat) => `Seat ${seat.seat}:\n${advice.get(seat.seat)}`)
    .join('\n\n');
  const critiqueResults = await phase('critique', active, (seat) => seatPrompt(
    seat.seat,
    task,
    evidence,
    `Phase: critique. Review the other seats' answers and name their weakest claims.\n\n${othersOf(seat.seat)}`,
  ));
  const critique = new Map(active.map((seat, i) => [seat.seat, answerOf(critiqueResults[i])]));

  // Revision: each seat revises its answer against the critiques written by the other seats.
  const critiquesOf = (letter) => [...critique]
    .filter(([writer, text]) => writer !== letter && text !== null)
    .map(([writer, text]) => `Critique by seat ${writer}:\n${text}`)
    .join('\n\n');
  const revisionResults = await phase('revision', active, (seat) => seatPrompt(
    seat.seat,
    task,
    evidence,
    [
      'Phase: revision. Revise your answer against the critiques below.',
      '',
      'Your earlier answer:',
      advice.get(seat.seat),
      '',
      'Critiques:',
      critiquesOf(seat.seat) || '(none)',
    ].join('\n'),
  ));
  const finalText = new Map(active.map((seat, i) => [seat.seat, answerOf(revisionResults[i]) ?? advice.get(seat.seat)]));

  // Chair: the first seats with a final answer synthesize, in roster order; a failed dispatch falls back to the next one.
  const candidates = active.filter((seat) => finalText.get(seat.seat) !== null);
  const chairAnswers = candidates.map((seat) => `Seat ${seat.seat}:\n${finalText.get(seat.seat)}`).join('\n\n');
  const chair = { seat: null, text: null, attempts: 0 };
  for (const candidate of candidates.slice(0, 1 + chairFallbackMax)) {
    chair.attempts += 1;
    const result = await dispatchSeat('chair', candidate, chairPrompt(task, chairAnswers));
    const text = answerOf(result);
    if (text !== null) {
      chair.seat = candidate.seat;
      chair.text = text;
      break;
    }
  }
  if (chair.text !== null) writeFileSync(join(runDir, 'chair.txt'), `${chair.text}\n`);

  const seatRecords = seats.map((seat, i) => ({
    seat: seat.seat,
    provider: seat.provider,
    status: adviceResults[i].ok ? 'valid' : 'failed',
  }));
  const valid = seatRecords.filter((seat) => seat.status === 'valid').length;
  const failed = seatRecords.filter((seat) => seat.status === 'failed').map((seat) => seat.seat);
  const met = valid >= QUORUM_MIN;
  const summary = {
    command,
    run_id: runId,
    status: !met ? 'failed' : failed.length > 0 ? 'partial' : 'complete',
    quorum: { met, valid, blind_seats: [] },
    failed,
    seats: seatRecords,
    chair: { seat: chair.seat, status: chair.text !== null ? 'valid' : 'failed', attempts: chair.attempts },
    usage: usage.reduce(
      (sum, entry) => ({
        dispatches: sum.dispatches + 1,
        bytes_in: sum.bytes_in + entry.bytes_in,
        bytes_out: sum.bytes_out + entry.bytes_out,
        ms: sum.ms + entry.ms,
      }),
      { dispatches: 0, bytes_in: 0, bytes_out: 0, ms: 0 },
    ),
  };
  writeJson(join(runDir, 'summary.json'), summary);
  return summary;
}
