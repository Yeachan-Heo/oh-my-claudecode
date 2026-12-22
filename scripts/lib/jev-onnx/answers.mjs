/**
 * Answers of the local Jev decision server (`omc jev-onnx serve`). Pure functions with no imports: they read the
 * questions of a Jev request, build the labels and the text a classifier scores, and turn the probabilities it returns
 * into the answer the API returns. The shapes are the ones the TypeScript client validates (src/hooks/jev/types.ts)
 * and the hook readers take (scripts/lib/jev-answers.mjs: noulIsYes, scoreOf, choiceOf).
 *
 * A score answer is the expected zero-based index of the ordered criteria, sum of i * p(i), so it lies in 0..n-1.
 */

export const MIN_LABELS = 2;
export const MAX_LABELS = 64;

/** A request the classifier cannot serve (a bad question, labels out of range). The server answers it with HTTP 422. */
export class JevOnnxInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JevOnnxInputError';
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The labels a noul is scored on when it has no criteria: the question itself is its rubric. */
const NOUL_LABELS = Object.freeze(['yes', 'no']);

/** Each criterion text must be a non-empty string. */
function checkTexts(values) {
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new JevOnnxInputError('every criterion must be a non-empty string');
    }
  }
}

/** The label of one criterion: the string itself, or the `what` of the `{what}` form the compaction hook sends. */
function criterionText(value) {
  return isRecord(value) && 'what' in value ? value.what : value;
}

/** The labels a classifier scores: 2 to 64 non-empty strings, all distinct. */
function checkLabels(labels) {
  if (labels.length < MIN_LABELS || labels.length > MAX_LABELS) {
    throw new JevOnnxInputError(`a question needs ${MIN_LABELS}-${MAX_LABELS} criteria, got ${labels.length}`);
  }
  checkTexts(labels);
  if (new Set(labels).size !== labels.length) {
    throw new JevOnnxInputError('criteria must be distinct');
  }
  return labels;
}

/**
 * The labels a question is classified against, in the order the classifier scores them, with the names that answer
 * them. A choice is scored on its criterion descriptions (the names are its answer keys). A score is scored on its
 * ordered criteria: a list, or a map read in declaration order, of strings or of `{what}` entries. A noul is scored on
 * the descriptions of `true` and `false`, or on NOUL_LABELS when it has no criteria; its answer is the probability of
 * `true`.
 *
 * @returns {{ type: string, keys: string[] | null, labels: string[] }}
 */
export function questionLabels(question) {
  if (!isRecord(question)) throw new JevOnnxInputError('a question must be an object');
  const { type, criteria } = question;
  if (type === 'choice') {
    if (!isRecord(criteria)) throw new JevOnnxInputError('a choice needs a criteria object');
    return { type, keys: Object.keys(criteria), labels: checkLabels(Object.values(criteria).map(criterionText)) };
  }
  if (type === 'score') {
    if (!Array.isArray(criteria) && !isRecord(criteria)) {
      throw new JevOnnxInputError('a score needs a list or a map of criteria');
    }
    const values = Array.isArray(criteria) ? criteria : Object.values(criteria);
    return { type, keys: null, labels: checkLabels(values.map(criterionText)) };
  }
  if (type === 'noul') {
    if (criteria === undefined || (isRecord(criteria) && Object.keys(criteria).length === 0)) {
      return { type, keys: ['true', 'false'], labels: [...NOUL_LABELS] };
    }
    const names = isRecord(criteria) ? Object.keys(criteria).sort() : [];
    if (names.length !== 2 || names[0] !== 'false' || names[1] !== 'true') {
      throw new JevOnnxInputError('a noul needs no criteria or exactly the criteria "true" and "false"');
    }
    return { type, keys: ['true', 'false'], labels: checkLabels([criteria.true, criteria.false]) };
  }
  throw new JevOnnxInputError(`unsupported question type: ${String(type)}`);
}

/** A distribution over the labels: finite, non-negative, summing to one (rescaled only when the sum is off). */
function distribution(probabilities, count) {
  if (!Array.isArray(probabilities) || probabilities.length !== count) {
    throw new Error('classifier returned a probability count that differs from the labels');
  }
  let sum = 0;
  for (const value of probabilities) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('classifier returned a probability that is not a finite non-negative number');
    }
    sum += value;
  }
  if (!(sum > 0)) throw new Error('classifier returned probabilities that sum to zero');
  if (Math.abs(sum - 1) <= 1e-9) return probabilities.slice();
  return probabilities.map((value) => value / sum);
}

/**
 * The answer to one question from the probabilities of its labels (aligned with questionLabels(question).labels). When the
 * state the classifier read was cut (`truncated`), the answer carries `truncated: true`: it is scored on the head of the
 * state only, and the readers of scripts/lib/jev-answers.mjs read it as no answer. The field is absent otherwise.
 *
 * @returns {object} `{type:'choice', choice, probabilities, confidence}`, `{type:'noul', noul}` or
 * `{type:'score', score, confidence}`, with `truncated: true` when the state was cut
 */
export function answerFor(question, probabilities, truncated = false) {
  const { type, keys, labels } = questionLabels(question);
  const p = distribution(probabilities, labels.length);
  const cut = truncated ? { truncated: true } : {};
  if (type === 'noul') return { type: 'noul', noul: p[0], ...cut };
  let best = 0;
  for (let i = 1; i < p.length; i++) if (p[i] > p[best]) best = i;
  if (type === 'choice') {
    return {
      type: 'choice',
      choice: keys[best],
      probabilities: Object.fromEntries(keys.map((key, i) => [key, p[i]])),
      confidence: p[best],
      ...cut,
    };
  }
  let score = 0;
  for (let i = 0; i < p.length; i++) score += i * p[i];
  return { type: 'score', score, confidence: p[best], ...cut };
}

/** The instructions of a question as one text: a string, or an object `{question, compare, focus}` read field by field. */
export function instructionsText(instructions) {
  if (instructions === undefined || instructions === null) return '';
  if (typeof instructions === 'string') return instructions;
  if (!isRecord(instructions)) throw new JevOnnxInputError('instructions must be a string or an object');
  const lines = [];
  if (instructions.question !== undefined) {
    if (typeof instructions.question !== 'string') throw new JevOnnxInputError('instructions.question must be a string');
    lines.push(instructions.question);
  }
  if (instructions.compare !== undefined) {
    const compare = Array.isArray(instructions.compare) ? instructions.compare : [instructions.compare];
    if (!compare.every((item) => typeof item === 'string')) {
      throw new JevOnnxInputError('instructions.compare must be a string or a list of strings');
    }
    lines.push(`Compare: ${compare.join(', ')}`);
  }
  if (instructions.focus !== undefined) {
    if (typeof instructions.focus !== 'string') throw new JevOnnxInputError('instructions.focus must be a string');
    lines.push(instructions.focus);
  }
  return lines.join('\n');
}

/**
 * The input a classifier reads for one question: its instructions as text, and the state as JSON cut to maxChars
 * characters (the client already cuts the state; the server keeps its own limit as well). The classifier cuts the state
 * again to the token limit of its model; the instructions and the criteria are never cut. `truncated` says the state was
 * cut here.
 *
 * @returns {{ instructions: string, state: string, truncated: boolean }}
 */
export function classifiedInput(instructions, state, maxChars) {
  const stateJson = typeof state === 'string' ? state : JSON.stringify(state ?? null);
  return {
    instructions: instructionsText(instructions),
    state: stateJson.slice(0, maxChars),
    truncated: stateJson.length > maxChars,
  };
}
