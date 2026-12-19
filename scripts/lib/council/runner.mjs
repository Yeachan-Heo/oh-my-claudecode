// Council runner. One round runs four phases over a roster of provider CLIs: advice, critique, revision and chair.
// A debate run (mode debate) runs rounds in which every seat answers the others; see debate.mjs and quality.mjs.
// Seats are read-only provider processes. The run directory keeps summary.json, usage.jsonl and stderr/<seat>.log.
// The phase layout and the limits follow claude-octopus docs/COUNCIL.md (MIT); the code is written for this repository.
import { spawn, spawnSync } from 'child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { untrustedEnvelope } from '../context-text-sanitize.mjs';
import { PROVIDER_BINARIES, buildProviderArgs, buildProviderEnv, shouldPipePromptViaStdin } from '../provider-args.mjs';
import { debatePrompt, elaboratePrompt, roundTag, seatLabel } from './debate.mjs';
import { sourceFromFile, verifyGrounding } from './grounding.mjs';
import { FLAG_SCORE, PASS_SCORE, qualityScore } from './quality.mjs';

const SEAT_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const QUORUM_MIN = 2;
const DISPATCH_TIMEOUT_MS = 10 * 60 * 1000;
const DIFF_LIMIT_BYTES = 8 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 10 * 1000;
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

// Working-tree diff against the base as evidence. Null when the directory is not a repository or the diff is too large.
function readDiff(cwd, base) {
  const result = spawnSync('git', ['diff', '--no-ext-diff', '--no-textconv', base, '--'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: DIFF_LIMIT_BYTES,
    timeout: DIFF_TIMEOUT_MS,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout : null;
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

function poolOf(limits) {
  return {
    max: limits.max,
    providerMax: (provider) => limits.providerMax[provider] ?? limits.providerDefault,
  };
}

// Context files as untrusted evidence for every seat.
function evidenceOf(contextFiles) {
  const files = contextFiles.map((path) => ({ name: path, text: readFileSync(path, 'utf8') }));
  const evidence = files.length
    ? untrustedEnvelope(files.map((file) => `--- ${file.name} ---\n${file.text}`).join('\n\n'), 'file-content')
    : '';
  return { files, evidence };
}

// One provider call that appends a usage line and, on failure, its stderr. Resolves with the outcome.
function recordingDispatch(runDir, usage, cwd, env) {
  return async (phase, seat, prompt) => {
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
}

function usageOf(usage) {
  return usage.reduce(
    (sum, entry) => ({
      dispatches: sum.dispatches + 1,
      bytes_in: sum.bytes_in + entry.bytes_in,
      bytes_out: sum.bytes_out + entry.bytes_out,
      ms: sum.ms + entry.ms,
    }),
    { dispatches: 0, bytes_in: 0, bytes_out: 0, ms: 0 },
  );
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

const REJECTED = new Set(['invalid-ungrounded', 'blind']);

// Runs one round and writes summary.json into request.runDir.
export async function runCouncil(request) {
  if (request.mode === 'debate') return runDebate(request);
  const { runDir, runId, command, task, roster, contextFiles, cwd, env, limits, chairFallbackMax, grounding } = request;
  const pool = poolOf(limits);
  const seats = roster.map((provider, index) => ({ seat: SEAT_LETTERS[index], provider }));
  const { files, evidence } = evidenceOf(contextFiles);
  const diff = readDiff(cwd, grounding.diffBase);
  const sources = [
    ...files.map((file) => sourceFromFile(file.name, file.text)),
    ...(diff === null ? [] : [{ name: 'git diff', text: diff, doc: false }]),
  ];
  const check = (text) => verifyGrounding(text, { sources }, grounding);

  const usage = [];
  const dispatchSeat = recordingDispatch(runDir, usage, cwd, env);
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
  const grades = new Map(active.map((seat) => [seat.seat, check(finalText.get(seat.seat))]));

  // Chair: the first seats with a final answer synthesize, in roster order. A failed dispatch or a rejected
  // answer moves on to the next candidate, up to 1 + chairFallbackMax dispatches.
  const candidates = active.filter((seat) => !REJECTED.has(grades.get(seat.seat).status));
  const chairAnswers = candidates.map((seat) => `Seat ${seat.seat}:\n${finalText.get(seat.seat)}`).join('\n\n');
  const chair = { seat: null, text: null, grounding: null, attempts: 0 };
  for (const candidate of candidates.slice(0, 1 + chairFallbackMax)) {
    chair.attempts += 1;
    const text = answerOf(await dispatchSeat('chair', candidate, chairPrompt(task, chairAnswers)));
    if (text === null) continue;
    const grade = check(text);
    if (REJECTED.has(grade.status)) continue;
    Object.assign(chair, { seat: candidate.seat, text, grounding: grade });
    break;
  }
  if (chair.text !== null) writeFileSync(join(runDir, 'chair.txt'), `${chair.text}\n`);

  const seatRecords = seats.map((seat, i) => {
    if (!adviceResults[i].ok) return { seat: seat.seat, provider: seat.provider, status: 'failed', grounding: null };
    const grade = grades.get(seat.seat);
    return {
      seat: seat.seat,
      provider: seat.provider,
      status: REJECTED.has(grade.status) ? 'blind' : 'valid',
      grounding: grade,
    };
  });
  const valid = seatRecords.filter((seat) => seat.status === 'valid').length;
  const failed = seatRecords.filter((seat) => seat.status === 'failed').map((seat) => seat.seat);
  const blind = seatRecords.filter((seat) => seat.status === 'blind').map((seat) => seat.seat);
  const met = valid >= QUORUM_MIN;
  const summary = {
    command,
    run_id: runId,
    status: !met ? 'failed' : failed.length + blind.length > 0 ? 'partial' : 'complete',
    quorum: { met, valid, blind_seats: blind },
    failed,
    seats: seatRecords,
    chair: {
      seat: chair.seat,
      status: chair.grounding ? chair.grounding.status : 'failed',
      attempts: chair.attempts,
    },
    usage: usageOf(usage),
  };
  writeJson(join(runDir, 'summary.json'), summary);
  return summary;
}

// The other seats' answers from the previous round, labelled for this run's critique mode.
function debateOthers(self, seats, previous, critique) {
  const text = seats
    .filter((seat) => seat.seat !== self.seat && previous.has(seat.seat))
    .map((seat) => `${seatLabel(seat.index, seat.provider, critique)}:\n${previous.get(seat.seat)}`)
    .join('\n\n');
  return text || '(none)';
}

// Labels and provider names of the other seats: a reference to either scores the quality gate's peer check.
function debatePeers(self, seats, critique) {
  return seats
    .filter((seat) => seat.seat !== self.seat)
    .flatMap((seat) => (critique === 'blinded'
      ? [`Doradca ${seat.index + 1}`]
      : [`Doradca ${seat.index + 1}`, seat.provider]));
}

// Debate: every seat answers in every round; round 2 onward sees the previous round's accepted answers. A seat under
// PASS_SCORE gets one elaboration request; an answer that still fails is excluded. A round with fewer than QUORUM_MIN
// accepted answers is incomplete and ends the debate. Writes state.json after each round.
export async function runDebate(request) {
  const { runDir, runId, command, task, roster, contextFiles, cwd, env, limits, debate } = request;
  const pool = poolOf(limits);
  const seats = roster.map((provider, index) => ({ seat: SEAT_LETTERS[index], provider, index }));
  const { evidence } = evidenceOf(contextFiles);

  const usage = [];
  const dispatchSeat = recordingDispatch(runDir, usage, cwd, env);
  const phase = (name, items, buildPrompt) => runLimited(
    items.map((seat) => ({ provider: seat.provider, run: () => dispatchSeat(name, seat, buildPrompt(seat)) })),
    pool,
  );

  const state = {
    mode: 'debate',
    rounds_total: debate.rounds,
    rounds_completed: 0,
    style: debate.style,
    critique: debate.critique,
    words: debate.words,
    seats: seats.map(({ seat, provider }) => ({ seat, provider })),
    rounds: [],
  };
  mkdirSync(join(runDir, 'rounds'), { recursive: true });
  writeJson(join(runDir, 'state.json'), state);

  let previous = new Map();
  let lastAccepted = new Map();
  let lastOutcome = new Map();
  let partial = false;
  for (let round = 1; round <= debate.rounds; round += 1) {
    const tag = roundTag(round);
    const prompts = new Map(seats.map((seat) => [seat.seat, debatePrompt({
      label: seatLabel(seat.index, seat.provider, debate.critique),
      round,
      rounds: debate.rounds,
      task,
      evidence,
      style: debate.style,
      words: debate.words,
      others: debateOthers(seat, seats, previous, debate.critique),
      ownEarlier: previous.get(seat.seat),
    })]));
    const results = await phase(`round-${round}`, seats, (seat) => prompts.get(seat.seat));
    const texts = new Map(seats.map((seat, i) => [seat.seat, answerOf(results[i])]));
    for (const [letter, text] of texts) {
      if (text !== null) writeFileSync(join(runDir, 'rounds', `${tag}_${letter}.md`), `${text}\n`);
    }

    // Quality gate: an answer under PASS_SCORE gets one elaboration from the same provider.
    const accepted = new Map();
    const retry = [];
    for (const seat of seats) {
      const text = texts.get(seat.seat);
      if (text === null) continue;
      const score = qualityScore(text, { peers: debatePeers(seat, seats, debate.critique) });
      if (score >= PASS_SCORE) accepted.set(seat.seat, { text, path: `rounds/${tag}_${seat.seat}.md`, score });
      else retry.push(seat);
    }
    if (retry.length > 0) {
      const elaborated = await phase(`retry-${round}`, retry, (seat) => elaboratePrompt(prompts.get(seat.seat), texts.get(seat.seat)));
      for (let i = 0; i < retry.length; i += 1) {
        const seat = retry[i];
        const dir = join(runDir, 'retries', `${tag}_${seat.seat}`);
        mkdirSync(dir, { recursive: true });
        const text = answerOf(elaborated[i]);
        if (text === null) continue;
        const score = qualityScore(text, { peers: debatePeers(seat, seats, debate.critique) });
        if (score < PASS_SCORE) continue;
        writeFileSync(join(dir, 'response.md.tmp'), `${text}\n`);
        renameSync(join(dir, 'response.md.tmp'), join(dir, 'response.md'));
        accepted.set(seat.seat, { text, path: `retries/${tag}_${seat.seat}/response.md`, score });
      }
    }

    const complete = accepted.size >= QUORUM_MIN;
    if (accepted.size < seats.length) partial = true;
    const outcome = new Map(seats.map((seat) => [seat.seat, accepted.has(seat.seat)
      ? 'valid'
      : texts.get(seat.seat) === null ? 'failed' : 'excluded']));
    state.rounds.push({
      round,
      status: complete ? 'complete' : 'incomplete',
      accepted: [...accepted.keys()],
      excluded: [...outcome].filter(([, value]) => value !== 'valid').map(([letter]) => letter),
      flagged: [...accepted].filter(([, entry]) => entry.score < FLAG_SCORE).map(([letter]) => letter),
    });
    if (complete) state.rounds_completed = round;
    writeJson(join(runDir, 'state.json'), state);
    lastAccepted = accepted;
    lastOutcome = outcome;
    if (!complete) break;
    previous = new Map([...accepted].map(([letter, entry]) => [letter, entry.text]));
  }

  const met = state.rounds_completed === debate.rounds;
  const seatRecords = seats.map((seat) => {
    const entry = lastAccepted.get(seat.seat);
    if (entry) {
      return {
        seat: seat.seat,
        provider: seat.provider,
        status: 'valid',
        flagged: entry.score < FLAG_SCORE,
        answer: entry.path,
      };
    }
    return { seat: seat.seat, provider: seat.provider, status: lastOutcome.get(seat.seat), flagged: false, answer: null };
  });
  const summary = {
    command,
    run_id: runId,
    mode: 'debate',
    status: !met ? 'failed' : partial ? 'partial' : 'complete',
    quorum: { met, valid: lastAccepted.size, blind_seats: [] },
    failed: seatRecords.filter((seat) => seat.status === 'failed').map((seat) => seat.seat),
    seats: seatRecords,
    rounds_completed: state.rounds_completed,
    usage: usageOf(usage),
  };
  writeJson(join(runDir, 'summary.json'), summary);
  return summary;
}
