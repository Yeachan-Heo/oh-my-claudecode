// Council runner. One round runs four phases over a roster of provider CLIs: advice, critique, revision and chair.
// A debate run (mode debate) runs rounds in which every seat answers the others; see debate.mjs and quality.mjs.
// Seats are read-only provider processes. The run directory keeps summary.json, usage.jsonl and stderr/<seat>.log.
// The phase layout and the limits follow claude-octopus docs/COUNCIL.md (MIT); the code is written for this repository.
import { spawn, spawnSync } from 'child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { cleanTextBlock, untrustedEnvelopeAround } from '../context-text-sanitize.mjs';
import { maskHighConfidenceSecrets, maskPrivateKeys, maskSecrets } from '../jev-mask.mjs';
import { registerOwned, unregisterOwned } from '../owned-processes.mjs';
import { PROVIDER_BINARIES, buildProviderArgs, buildProviderEnv, shouldPipePromptViaStdin } from '../provider-args.mjs';
import { STYLES, debatePrompt, elaboratePrompt, roundTag, seatLabel } from './debate.mjs';
import { sourceFromFile, verifyGrounding } from './grounding.mjs';
import { GOALS, PERSONAS, VETO_ROLES } from './panel.mjs';
import { FLAG_SCORE, PASS_SCORE, qualityScore } from './quality.mjs';
import { isVerdictLine, verdictWordOf } from './verdict.mjs';

const SEAT_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const QUORUM_MIN = 2;
const DISPATCH_TIMEOUT_MS = 10 * 60 * 1000;
// Diff shown to every seat and to the chair. DIFF_READ_BYTES bounds what git may return; beyond it the diff is replaced by a marker.
const DIFF_SHOW_BYTES = 256 * 1024;
const DIFF_READ_BYTES = 16 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 10 * 1000;
// Time a dispatch killed at its limit gets to close its streams before it is reported.
const KILL_SETTLE_MS = 500;
const CHAIR_HEADER = 'You are the council chair. Synthesize the revised answers below into one recommendation. Report only positions a seat actually took.';
const VERDICT_LINE = 'End with one line: VERDICT: APPROVE, VERDICT: COMMENT or VERDICT: REJECT.';
const CITATION_RULE = 'Quote code only in inline backticks, and only text copied exactly from the Task, the attached context or the diff. Describe any other code in plain prose without backticks.';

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

// Kills the seat and every process it started: on POSIX the seat leads its own process group; on Windows taskkill /T ends
// the tree. Same pattern as killProcessTree in formatter.mjs.
function killProcessTree(child, signal) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

const isCost = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// The answer of one claude call run with `--output-format json`. The result message of that JSON gives the answer, its `result`
// text (the text claude prints without the flag), and the cost in USD, its `total_cost_usd`. An `is_error` result or one without a
// text `result` fails the call; a cost it states is kept either way. Output without a result message, such as an answer from an older
// claude, is the answer as it is, with no cost.
export function claudeOutputOf(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { stdout, ok: true, costUsd: undefined };
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const message = [...messages].reverse().find((item) => item !== null && typeof item === 'object' && item.type === 'result');
  if (!message) return { stdout, ok: true, costUsd: undefined };
  const answered = typeof message.result === 'string';
  return {
    stdout: answered ? message.result : '',
    ok: answered && message.is_error !== true,
    costUsd: isCost(message.total_cost_usd) ? message.total_cost_usd : undefined,
  };
}

// The claude result is read where the call ends, so every caller gets the answer text and the cost of the call.
function readOutcome(provider, result) {
  if (provider !== 'claude') return result;
  const output = claudeOutputOf(result.stdout);
  return { ...result, ok: result.ok && output.ok, stdout: output.stdout, costUsd: output.costUsd };
}

// One provider CLI call with the read-only argv. Resolves with the outcome; never rejects. A dispatch that runs past
// timeoutMs is killed with its process tree and resolves as failed, even when a child it started keeps stdout open.
export function dispatch({ provider, prompt, cwd, env, timeoutMs = DISPATCH_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    // On Windows the prompt always goes over stdin, so the command line given to cmd.exe holds no prompt text.
    const windows = process.platform === 'win32';
    const pipe = windows || shouldPipePromptViaStdin(provider, prompt);
    const args = buildProviderArgs(provider, prompt, { pipePromptViaStdin: pipe, readOnly: true });
    // claude answers in JSON so that the cost of the call is stated; readOutcome reads the answer from it.
    if (provider === 'claude') args.unshift('--output-format', 'json');
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let child;
    let timer = null;
    let bound = null;
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(bound);
      resolve({ ...readOutcome(provider, result), ms: Date.now() - started });
    };
    try {
      const options = {
        cwd,
        env: buildProviderEnv(provider, env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX: the seat leads its own process group, so the limit can end every process it started.
        detached: !windows,
      };
      // The npm shims (codex.cmd, gemini.cmd, claude.cmd) start only through cmd.exe, so on Windows it gets a command
      // line built from the binary name and the fixed read-only flags.
      child = windows
        ? spawn(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', [PROVIDER_BINARIES[provider], ...args].join(' ')], {
          ...options,
          windowsVerbatimArguments: true,
        })
        : spawn(PROVIDER_BINARIES[provider], args, { ...options });
    } catch (error) {
      finish({ ok: false, stdout, stderr: String(error.message) });
      return;
    }
    const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
    const registration = registerOwned({ pid: child.pid, kind: 'council', group: !windows, deadlineAt });
    timer = setTimeout(() => {
      timedOut = true;
      stderr += `\n[council] killed after ${timeoutMs} ms`;
      killProcessTree(child, 'SIGKILL');
      // A child that keeps stdout open delays close: the dispatch ends after a short bound.
      bound = setTimeout(() => finish({ ok: false, stdout, stderr }), KILL_SETTLE_MS);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      unregisterOwned(registration);
      finish({ ok: false, stdout, stderr: stderr + error.message });
    });
    child.on('close', (code) => {
      unregisterOwned(registration);
      finish({ ok: !timedOut && code === 0, stdout, stderr });
    });
    child.stdin.end(pipe ? prompt : '');
  });
}

// Source code files, by extension. Every other file (configuration, an unknown name, no extension) takes the configuration rules.
const CODE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'py', 'go', 'rs', 'java', 'kt', 'rb', 'php', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift', 'scala']);
// A quoted text in double quotes, apostrophes or backticks. Each kind is read on its own, so another kind may stand inside it. The
// fourth reads a text between two equal marks as before, so an apostrophe inside a double-quoted text cannot hide a value in apostrophes.
const QUOTED_TEXTS = [/"([^"\r\n]*)"/g, /'([^'\r\n]*)'/g, /`([^`\r\n]*)`/g, /(["'`])([^"'`\r\n]*)\1/g];
// A URL credential: a `://` followed by an `@` in the same run of non-space characters (`scheme://user:password@host`). The line is
// read run by run, so the cost stays linear in its length.
function hasUrlCredential(text) {
  return text.split(/\s/).some((run) => {
    const at = run.indexOf('://');
    return at >= 0 && run.indexOf('@', at) >= 0;
  });
}

// True when a path from a diff header names a source code file.
function isCodePath(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && CODE_EXTENSIONS.has(name.slice(dot + 1));
}

// True when a quoted text of the line has 8 or more characters that are not white space, with a letter and a digit.
function hasQuotedSecretShape(text) {
  return QUOTED_TEXTS.flatMap((pattern) => [...text.matchAll(pattern)]).some((match) => {
    const chars = match[match.length - 1].replace(/\s/g, '');
    return chars.length >= 8 && /[A-Za-z]/.test(chars) && /[0-9]/.test(chars);
  });
}

// One line of a code file. A quoted secret shape takes the full rules. A line with no digit and no URL credential stays as it is,
// so ordinary code is not touched; any other line takes the high-confidence rules.
function maskCodeLine(text) {
  if (hasQuotedSecretShape(text)) return maskSecrets(text);
  if (!/[0-9]/.test(text) && !hasUrlCredential(text)) return text;
  return maskHighConfidenceSecrets(text);
}

// One diff line, read without its marker. The final CR is taken off before the rules and put back after them. A line with no marker
// may be a hunk header: its `@@ ... @@` range is kept and the text after it is read as a line of the file. A line with a marker is a
// line of the file whole, so a `@@` in it is content. A configuration line takes the full rules, with no gate.
function maskDiffLine(line, code, unmarked) {
  const cr = line.endsWith('\r') ? '\r' : '';
  const body = line.slice(0, line.length - cr.length);
  const range = unmarked ? (/^@@ [^@]*@@ ?/.exec(body)?.[0] ?? '') : '';
  const text = body.slice(range.length);
  return range + (code ? maskCodeLine(text) : maskSecrets(text)) + cr;
}

// Each file of the diff is its own grounding source, so the hunks of a documentation file get `doc: true` (see sourceFromFile).
// A diff without a `diff --git` line is one source named `git diff`.
export function diffSources(diff) {
  if (!diff) return [];
  return diff.split(/(?=^diff --git )/m).filter(Boolean).map((chunk) => {
    const names = headerNames(chunk.split('\n'));
    const name = names?.[1] ?? 'git diff';
    return sourceFromFile(name, chunk);
  });
}

// The names of the old and the new file of a chunk that starts with a `diff --git` line, as git writes them. A rename or copy names
// both in its `rename from`/`rename to` (or `copy from`/`copy to`) lines. Any other chunk names one file, written twice in its header:
// `a/<name> b/<name>`, or `"a/<name>" "b/<name>"` when git quotes the name. A quoted name is read as written: git escapes only quotes and
// backslashes by name, and no other escape changes a file extension. Null when the header is neither form (for example a prefix other
// than `a/` and `b/`), so the file takes the configuration rules.
function headerNames(lines) {
  const field = (prefix) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).replace(/\r$/, '');
  const from = field('rename from ') ?? field('copy from ');
  const to = field('rename to ') ?? field('copy to ');
  if (from !== undefined && to !== undefined) return [unquotedName(from), unquotedName(to)];
  const header = /^diff --git (?:"a\/((?:[^"\\]|\\.)*)" "b\/\1"|a\/(.*) b\/\2)\r?$/.exec(lines[0]);
  if (!header) return null;
  const name = header[1] ?? header[2];
  return [name, name];
}

const unquotedName = (name) => (name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name);

// Masks the secrets of a diff. A hunk takes its file from the `diff --git` line that starts it, and that file decides the rules of each
// line (see maskDiffLine). Each line is read without its diff marker (`+`, `-` or a space). A private key block runs at most to the end
// of its hunk: a `diff --git` or `@@` line starts the next one.
export function maskDiff(diff) {
  let code = false;
  return diff
    .split(/(?=^(?:@@|diff --git))/m)
    .map((hunk) => {
      // A key block that runs to the end of the hunk takes the hunk's last newline with it, so the newline is put back.
      const end = hunk.endsWith('\n') ? '\n' : '';
      const lines = maskPrivateKeys(end ? hunk.slice(0, -1) : hunk).split('\n');
      // A chunk that starts with a `diff --git` line sets the rules of its file. A file whose names are not both source code, or whose
      // header is not read, takes the configuration rules; a `@@` chunk keeps the rules of the file it belongs to.
      if (lines[0].startsWith('diff --git ')) {
        const names = headerNames(lines);
        code = names !== null && names.every(isCodePath);
      }
      return (
        lines
          .map((line) => {
            const marker = /^[+\- ]/.test(line) ? line[0] : '';
            return marker + maskDiffLine(line.slice(marker.length), code, marker === '');
          })
          .join('\n') + end
      );
    })
    .join('');
}

// Working-tree diff against the base, as the seats see it. Null when the directory is not a repository or git fails.
// Secrets are masked before the cut. A diff longer than DIFF_SHOW_BYTES is cut and the cut is marked; a diff longer than
// DIFF_READ_BYTES is not shown.
function readDiff(cwd, base) {
  // The prefixes are fixed, so a diff.mnemonicPrefix or diff.noprefix setting of the repository cannot change the headers maskDiff reads.
  const result = spawnSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, '--'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: DIFF_READ_BYTES,
    timeout: DIFF_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error?.code === 'ENOBUFS') return `[diff not shown: it is larger than ${DIFF_READ_BYTES} bytes]`;
  if (result.status !== 0) return null;
  const bytes = Buffer.byteLength(result.stdout, 'utf8');
  // Masked before the cut, so a secret cut in half at the limit is masked too.
  const masked = maskDiff(result.stdout);
  if (Buffer.byteLength(masked, 'utf8') <= DIFF_SHOW_BYTES) return masked;
  const shown = Buffer.from(masked, 'utf8').subarray(0, DIFF_SHOW_BYTES).toString('utf8');
  return `${shown}\n[diff truncated: showing the first ${DIFF_SHOW_BYTES} of ${bytes} bytes]\n`;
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

// Context files and the working-tree diff against the base, as untrusted evidence for every seat. Each text is cleaned
// once, the way the seats receive it, and quotes are checked against that same cleaned text.
function evidenceOf(contextFiles, cwd, diffBase) {
  const files = contextFiles.map((path) => ({ name: path, text: cleanTextBlock(readFileSync(path, 'utf8')) }));
  const rawDiff = readDiff(cwd, diffBase);
  const diff = rawDiff === null ? null : cleanTextBlock(rawDiff);
  const parts = [];
  if (files.length) {
    parts.push(untrustedEnvelopeAround(files.map((file) => `--- ${file.name} ---\n${file.text}`).join('\n\n'), 'file-content'));
  }
  if (diff) parts.push(untrustedEnvelopeAround(diff, 'file-content'));
  return { files, diff, evidence: parts.join('\n\n') };
}

// One provider call that appends a usage line and, on failure, its stderr. Resolves with the outcome.
function recordingDispatch(runDir, usage, cwd, env) {
  return async (phase, seat, prompt) => {
    const result = await dispatch({ provider: seat.provider, prompt, cwd, env });
    const answer = answerOf(result);
    const entry = {
      phase,
      seat: seat.seat,
      provider: seat.provider,
      bytes_in: Buffer.byteLength(prompt),
      bytes_out: Buffer.byteLength(result.stdout),
      ms: result.ms,
      ok: answer !== null,
    };
    if (result.costUsd !== undefined) entry.cost_usd = result.costUsd;
    usage.push(entry);
    appendFileSync(join(runDir, 'usage.jsonl'), `${JSON.stringify(entry)}\n`);
    if (answer === null) {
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

function seatPrompt(seat, task, evidence, body, persona) {
  return [
    `You are seat ${seat} on an advisory council. Work read-only and do not modify files.`,
    ...(persona ? [`Persona: ${persona}. ${PERSONAS[persona]}`] : []),
    CITATION_RULE,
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

function chairPrompt(task, evidence, answers) {
  return [
    CHAIR_HEADER,
    CITATION_RULE,
    '',
    'Task:',
    task,
    ...(evidence ? ['', evidence] : []),
    '',
    answers,
    '',
    VERDICT_LINE,
  ].join('\n');
}

const REJECTED = new Set(['invalid-ungrounded', 'blind']);

// The first line of a ratification answer that is not a VERDICT line in any form verdictWordOf reads; it names the reason of a veto.
function reasonOf(text) {
  const line = text.split('\n').map((item) => item.trim()).find((item) => item !== '' && !isVerdictLine(item));
  return (line ?? '').slice(0, 300);
}

// Runs one round and writes summary.json into request.runDir. With request.panel the run follows the panel depth:
// goal and style shape the advice, critique runs from standard, revision on deep, and veto roles ratify the chair.
export async function runCouncil(request) {
  if (request.mode === 'debate') return runDebate(request);
  const { runDir, runId, command, task, roster, contextFiles, cwd, env, limits, chairFallbackMax, grounding, panel = null } = request;
  const pool = poolOf(limits);
  const seats = roster.map((provider, index) => ({ seat: SEAT_LETTERS[index], provider, persona: panel ? panel.personas[index] : null }));
  const quorumNeeded = panel ? panel.quorumMin : QUORUM_MIN;
  const { files, diff, evidence } = evidenceOf(contextFiles, cwd, grounding.diffBase);
  // Quotes may come from the attached files and the diff. The task counts as documentation here: a quote copied from it is
  // not invented, but it does not ground an approval.
  const sources = [
    ...files.map((file) => sourceFromFile(file.name, file.text)),
    ...diffSources(diff),
    { name: 'task', text: task, doc: true },
  ];
  const check = (text) => verifyGrounding(text, { sources }, grounding);

  const usage = [];
  const dispatchSeat = recordingDispatch(runDir, usage, cwd, env);
  const phase = (name, items, buildPrompt) => runLimited(
    items.map((seat) => ({ provider: seat.provider, run: () => dispatchSeat(name, seat, buildPrompt(seat)) })),
    pool,
  );

  // Research (panel, optional): the first seat lists the facts that the advice phase checks against the evidence.
  let research = null;
  if (panel?.researchFirst) {
    const [first] = seats;
    research = answerOf(await dispatchSeat('research', first, seatPrompt(first.seat, task, evidence, 'Phase: research. List the facts the panel needs to check the task, with their sources in the evidence. Give no opinion.', first.persona)));
  }

  // Advice: every seat answers the task on its own.
  const styleText = panel?.style ? STYLES[panel.style] : null;
  const adviceBody = [
    `Phase: advice. ${panel ? GOALS[panel.goal] : GOALS.advice}`,
    ...(styleText ? [`Style: ${styleText}`] : []),
    ...(research ? ['', 'Research notes (check them against the evidence):', research] : []),
  ].join('\n');
  const adviceResults = await phase('advice', seats, (seat) => seatPrompt(seat.seat, task, evidence, adviceBody, seat.persona));
  const advice = new Map(seats.map((seat, i) => [seat.seat, answerOf(adviceResults[i])]));
  const active = seats.filter((seat) => advice.get(seat.seat) !== null);
  // A panel that lost its quorum after advice keeps the advice artifacts and runs no further phase.
  const stopped = panel !== null && active.length < quorumNeeded;
  const critiqueRuns = !stopped && (panel === null || panel.depth !== 'quick');
  const revisionRuns = !stopped && (panel === null || panel.depth === 'deep');

  // Critique: every seat with an answer reviews the other answers.
  const othersOf = (letter) => active
    .filter((seat) => seat.seat !== letter)
    .map((seat) => `Seat ${seat.seat}:\n${advice.get(seat.seat)}`)
    .join('\n\n');
  const critiqueResults = critiqueRuns ? await phase('critique', active, (seat) => seatPrompt(
    seat.seat,
    task,
    evidence,
    `Phase: critique. Review the other seats' answers and name their weakest claims.\n\n${othersOf(seat.seat)}`,
    seat.persona,
  )) : [];
  const critique = new Map(critiqueRuns ? active.map((seat, i) => [seat.seat, answerOf(critiqueResults[i])]) : []);

  // Revision: each seat revises its answer against the critiques written by the other seats.
  const critiquesOf = (letter) => [...critique]
    .filter(([writer, text]) => writer !== letter && text !== null)
    .map(([writer, text]) => `Critique by seat ${writer}:\n${text}`)
    .join('\n\n');
  const revisionResults = revisionRuns ? await phase('revision', active, (seat) => seatPrompt(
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
    seat.persona,
  )) : [];
  const finalText = new Map(active.map((seat, i) => [seat.seat, (revisionRuns ? answerOf(revisionResults[i]) : null) ?? advice.get(seat.seat)]));
  const grades = new Map(active.map((seat) => [seat.seat, check(finalText.get(seat.seat))]));
  if (panel !== null) {
    mkdirSync(join(runDir, 'answers'), { recursive: true });
    for (const seat of active) writeFileSync(join(runDir, 'answers', `${seat.seat}.md`), `${finalText.get(seat.seat)}\n`);
  }

  // Chair: the first seats with a final answer synthesize, in roster order. A failed dispatch or a rejected
  // answer moves on to the next candidate, up to 1 + chairFallbackMax dispatches.
  const candidates = active.filter((seat) => !REJECTED.has(grades.get(seat.seat).status));
  // A panel prefers advisors as chair, so that veto roles ratify the synthesis rather than write it.
  const ordered = panel
    ? [...candidates.filter((seat) => seat.persona === 'advisor'), ...candidates.filter((seat) => seat.persona !== 'advisor')]
    : candidates;
  // Standard runs critique without revision, so its critiques reach the chair here; deep folds them into the revisions.
  // A blind seat's critique is left out with its answer, so the chair reads only the critiques of candidate seats.
  const candidateSeats = new Set(candidates.map((seat) => seat.seat));
  const chairCritiques = revisionRuns ? [] : [...critique]
    .filter(([writer, text]) => text !== null && candidateSeats.has(writer))
    .map(([writer, text]) => `Critique by seat ${writer}:\n${text}`);
  const chairAnswers = [
    candidates.map((seat) => `Seat ${seat.seat}:\n${finalText.get(seat.seat)}`).join('\n\n'),
    ...(chairCritiques.length > 0 ? [`Critiques of the answers:\n${chairCritiques.join('\n\n')}`] : []),
  ].join('\n\n');
  const chair = { seat: null, text: null, grounding: null, attempts: 0 };
  for (const candidate of stopped ? [] : ordered.slice(0, 1 + chairFallbackMax)) {
    chair.attempts += 1;
    const text = answerOf(await dispatchSeat('chair', candidate, chairPrompt(task, evidence, chairAnswers)));
    if (text === null) continue;
    const grade = check(text);
    if (REJECTED.has(grade.status)) continue;
    Object.assign(chair, { seat: candidate.seat, text, grounding: grade });
    break;
  }
  if (chair.text !== null) writeFileSync(join(runDir, 'chair.txt'), `${chair.text}\n`);

  // Ratification: veto roles answer the chair synthesis. A REJECT verdict is a veto and is recorded with its reason.
  // Every veto role gets a record: a seat that gave no answer, a failed call, an answer with no verdict line, or a run
  // without a chair synthesis is 'none'. The chair seat and a blind seat are recorded but never veto.
  const vetoes = [];
  const ratified = [];
  if (panel !== null) {
    const ratifiers = chair.text === null ? [] : active.filter((seat) => VETO_ROLES.has(seat.persona));
    const results = await phase('ratify', ratifiers, (seat) => seatPrompt(
      seat.seat,
      task,
      evidence,
      `Phase: ratify. The chair synthesis is below. Give your reason first, then VERDICT: APPROVE to ratify it or VERDICT: REJECT to veto it.\n\nChair synthesis:\n${chair.text}`,
      seat.persona,
    ));
    const answers = new Map(ratifiers.map((seat, i) => [seat.seat, answerOf(results[i])]));
    for (const seat of seats.filter((item) => VETO_ROLES.has(item.persona))) {
      const text = answers.get(seat.seat) ?? null;
      const verdict = (text === null ? '' : verdictWordOf(text)).toLowerCase() || 'none';
      const isChair = seat.seat === chair.seat;
      const grade = grades.get(seat.seat);
      const blind = grade !== undefined && REJECTED.has(grade.status);
      ratified.push({ seat: seat.seat, persona: seat.persona, verdict, chair: isChair, blind });
      if (verdict === 'reject' && !isChair && !blind) vetoes.push({ seat: seat.seat, persona: seat.persona, reason: reasonOf(text) });
    }
  }

  const seatRecords = seats.map((seat) => {
    const grade = grades.get(seat.seat) ?? null;
    const blind = grade !== null && REJECTED.has(grade.status);
    const status = advice.get(seat.seat) === null ? 'failed' : blind ? 'blind' : 'valid';
    if (panel === null) return { seat: seat.seat, provider: seat.provider, status, grounding: grade };
    return {
      seat: seat.seat,
      provider: seat.provider,
      status,
      grounding: grade,
      persona: seat.persona,
      blind,
      answer: finalText.has(seat.seat) ? `answers/${seat.seat}.md` : null,
    };
  });
  const valid = seatRecords.filter((seat) => seat.status === 'valid').length;
  const failed = seatRecords.filter((seat) => seat.status === 'failed').map((seat) => seat.seat);
  const blind = seatRecords.filter((seat) => seat.status === 'blind').map((seat) => seat.seat);
  const met = valid >= quorumNeeded;
  // A round with no chair synthesis is partial as well: the caller has no recommendation to read.
  const summary = {
    command,
    run_id: runId,
    status: !met ? 'failed' : (failed.length + blind.length > 0 || chair.text === null) ? 'partial' : 'complete',
    quorum: { met, valid, blind_seats: blind },
    failed,
    seats: seatRecords,
    chair: {
      seat: chair.seat,
      status: chair.grounding ? chair.grounding.status : 'failed',
      attempts: chair.attempts,
    },
    ...(panel ? { goal: panel.goal, depth: panel.depth, vetoes, ratified } : {}),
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
  const { runDir, runId, command, task, roster, contextFiles, cwd, env, limits, grounding, debate } = request;
  const pool = poolOf(limits);
  const seats = roster.map((provider, index) => ({ seat: SEAT_LETTERS[index], provider, index }));
  const { evidence } = evidenceOf(contextFiles, cwd, grounding.diffBase);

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
    // Round 1 has no other answers, so only later rounds score the peer check.
    const peersOf = (seat) => (round === 1 ? [] : debatePeers(seat, seats, debate.critique));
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
      const score = qualityScore(text, { peers: peersOf(seat) });
      if (score >= PASS_SCORE) accepted.set(seat.seat, { text, path: `rounds/${tag}_${seat.seat}.md`, score });
      else retry.push(seat);
    }
    if (retry.length > 0) {
      const elaborated = await phase(`retry-${round}`, retry, (seat) => elaboratePrompt(prompts.get(seat.seat), texts.get(seat.seat), round));
      for (let i = 0; i < retry.length; i += 1) {
        const seat = retry[i];
        const text = answerOf(elaborated[i]);
        if (text === null) continue;
        // Every elaboration that came back is written, including one under the gate; the gate decides only acceptance.
        const dir = join(runDir, 'retries', `${tag}_${seat.seat}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'response.md.tmp'), `${text}\n`);
        renameSync(join(dir, 'response.md.tmp'), join(dir, 'response.md'));
        const score = qualityScore(text, { peers: peersOf(seat) });
        if (score >= PASS_SCORE) accepted.set(seat.seat, { text, path: `retries/${tag}_${seat.seat}/response.md`, score });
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
