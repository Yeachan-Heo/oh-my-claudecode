/**
 * Judges of content rules (a `classifier` block, OMC_CONTENT_RULES_WHEN=1). A rule's classifier questions go to the judgment
 * point content-rule-judge through the script path (recordJevShadow, as the other script points do): a yes or no (noul), a
 * score from 0 to 4 (score), or one of the listed choices (choice). The point decides how the question is asked: off sends
 * nothing, shadow sends and records but gives no answer to the rule, and active waits for the answer.
 */

import process from 'node:process';
import { choiceOf, noulProbability, scoreOf } from './jev-answers.mjs';
import { maskHighConfidenceSecrets } from './jev-mask.mjs';
import { jevModeFor, recordJevShadow } from './jev-shadow.mjs';
import { offRecordMarkedSync } from './off-record-gate.mjs';
import { INTENT_CHARS } from './content-rule-when.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';
import { maskStoredSecretsWith } from './secret-mask.mjs';

/** The judgment point the judges ask (scripts/lib/jev-points.mjs). */
export const JUDGE_POINT = 'content-rule-judge';
/**
 * Time the judge questions of one hook call may take together. A question waits for its answer and cannot be cut short, so it
 * starts only while the whole budget is left: one awaited question per hook call, and the hook stays under its own limit.
 */
export const JUDGE_BUDGET_MS = 2500;
/** The lowest confidence of an answer that counts. */
export const JUDGE_MIN_CONFIDENCE = 0.5;
/** The scale of a score question. */
export const JUDGE_SCORE_MIN = 0;
export const JUDGE_SCORE_MAX = 4;
/** Characters of the input and of the output a judge sees, after the secrets are masked. */
export const JUDGE_TEXT_CHARS = 2000;

const CLASSIFIER_TYPES = new Set(['noul', 'score', 'choice']);
const SCORE_LABELS = { 0: 'lowest', 1: 'low', 2: 'middle', 3: 'high', 4: 'highest' };

/** Whether one classifier block is usable: a known type, a question, and the choices a choice question needs. */
export function classifierIsValid(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  if (!CLASSIFIER_TYPES.has(spec.type)) return false;
  if (typeof spec.question !== 'string' || spec.question.trim() === '') return false;
  if (spec.type !== 'choice') return spec.choices === undefined;
  return Array.isArray(spec.choices)
    && spec.choices.length >= 2
    && spec.choices.every((choice) => typeof choice === 'string' && choice.trim() !== '');
}

function criteriaOf(spec) {
  if (spec.type === 'choice') return Object.fromEntries(spec.choices.map((choice) => [choice, choice]));
  if (spec.type === 'score') return { ...SCORE_LABELS };
  return {};
}

/**
 * The questions of a rule's classifier blocks, keyed by the block name, in the form the judgment point takes. Only the question text
 * is masked: the block names and the choices come from the rule file, and the answers are matched against them.
 */
export function judgeQuestions(classifier, literals) {
  const questions = {};
  for (const [name, spec] of Object.entries(classifier)) {
    questions[name] = { type: spec.type, instructions: maskStoredSecretsIn(spec.question, literals), criteria: criteriaOf(spec) };
  }
  return questions;
}

/**
 * The text a judge sees, cut to `limit` characters: the stored secret values and the known patterns are found on the original
 * text and their union is masked, then the text is cut. A cut before the masking could leave part of a stored value, so the
 * masking always runs on the whole text.
 */
function cappedMasked(text, literals, limit = JUDGE_TEXT_CHARS) {
  return maskStoredSecretsWith(String(text ?? ''), literals, maskHighConfidenceSecrets).slice(0, limit);
}

/** The state the judge sees: the tool, the masked input and output (no output before the call), and the intent (its start). */
function judgeState({ tool, input, output, intent }, literals) {
  return {
    tool: maskStoredSecretsIn(tool, literals),
    input: cappedMasked(input, literals),
    ...(output === undefined ? {} : { output: cappedMasked(output, literals) }),
    intent: cappedMasked(intent, literals, INTENT_CHARS),
  };
}

/**
 * The answers of the judge as facts: { noul, score, choice } maps from the block name to the value, or { error } when an
 * answer is missing, unreadable, below JUDGE_MIN_CONFIDENCE, or not one of the listed choices. An error gives no fact.
 */
function factsOf(classifier, answers) {
  const facts = { noul: {}, score: {}, choice: {} };
  for (const [name, spec] of Object.entries(classifier)) {
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined;
    if (!answer || typeof answer !== 'object') return { error: 'no-answer' };
    if (typeof answer.confidence === 'number' && answer.confidence < JUDGE_MIN_CONFIDENCE) return { error: 'low-confidence' };
    if (spec.type === 'noul') {
      const probability = noulProbability(answer);
      if (probability === undefined) return { error: 'no-answer' };
      facts.noul[name] = probability;
    } else if (spec.type === 'score') {
      const score = scoreOf(answer, JUDGE_SCORE_MIN, JUDGE_SCORE_MAX);
      if (score === undefined) return { error: 'no-answer' };
      facts.score[name] = score;
    } else {
      const choice = choiceOf(answer);
      if (choice === undefined || !spec.choices.some((listed) => listed.toLowerCase() === choice)) return { error: 'no-answer' };
      facts.choice[name] = choice;
    }
  }
  return { facts };
}

/**
 * Asks the judge about one rule's classifier blocks. Returns { facts } with the answers, or { error } with a short reason when
 * an answer is not there in time or the budget is spent (the caller writes a judge-error row), or null when no answer is
 * awaited: the point is off, the session is off-record (nothing is sent), or the point is in shadow mode (sent and recorded,
 * the rule gets no fact). The stored secret values are masked in the question text of every request sent here; when the secret store
 * cannot be read the question is not sent and the error is 'secrets'. `budget` is the mutable { left } of one hook call, starting at JUDGE_BUDGET_MS.
 */
export function judgeRule({ classifier, state, sessionId, budget }) {
  const mode = jevModeFor(JUDGE_POINT, process.env);
  if (mode === 'off' || offRecordMarkedSync(sessionId)) return null;
  if (mode === 'active' && budget.left < JUDGE_BUDGET_MS) return { error: 'budget' };
  // This is the one place every judge question passes through: the input, the output, the intent and the questions go out masked.
  const { literals, notice } = loadSecretLiterals();
  if (notice) return { error: 'secrets' };
  const started = Date.now();
  let result;
  let failed = false;
  try {
    result = recordJevShadow({
      point: JUDGE_POINT,
      state: judgeState(state, literals),
      questions: judgeQuestions(classifier, literals),
      waitForAnswer: true,
    });
  } catch {
    failed = true;
  }
  if (mode !== 'active') return null;
  const elapsed = Date.now() - started;
  budget.left -= elapsed;
  if (failed) return { error: 'error' };
  if (elapsed >= JUDGE_BUDGET_MS) return { error: 'timeout' };
  if (result?.mode !== 'active' || !result.answers || typeof result.answers !== 'object') return { error: 'no-answer' };
  return factsOf(classifier, result.answers);
}
