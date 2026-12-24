/**
 * Probe a model on examples before relying on its judgments. The examples are a JSONL file, one object per line:
 * {"text": string, "labels": [string, ...], "expected": string}. The classifier's most probable label is compared with
 * expected. The result is the accuracy and the spread of the top probabilities: the probabilities are model estimates,
 * not calibrated guarantees, so they are reported as measured.
 */

import { JevOnnxInputError } from './answers.mjs';

/** The examples of a JSONL text, one per line. Blank lines are skipped; a bad line fails with its line number. */
export function parseExamples(text) {
  const examples = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    const at = `line ${index + 1}`;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      throw new JevOnnxInputError(`${at} is not JSON`);
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new JevOnnxInputError(`${at} must be an object`);
    }
    const { labels, expected, text: example } = value;
    if (typeof example !== 'string' || example.trim() === '') throw new JevOnnxInputError(`${at}: text must be a non-empty string`);
    if (!Array.isArray(labels) || labels.length < 2 || !labels.every((label) => typeof label === 'string')) {
      throw new JevOnnxInputError(`${at}: labels must be a list of at least two strings`);
    }
    if (!labels.includes(expected)) throw new JevOnnxInputError(`${at}: expected must be one of its labels`);
    examples.push({ text: example, labels, expected });
  });
  if (examples.length === 0) throw new JevOnnxInputError('the examples file has no examples');
  return examples;
}

/**
 * Classify every example and measure the result. classify({instructions, state}, labels, modelId) resolves to
 * {probabilities, truncated}, one probability per label; an example is a state with no instructions, so the classifier
 * reads it as the question's text does. A tie for the top probability goes to the label listed first. An example the
 * classifier cut to its token limit is counted in `truncated`: the probabilities were measured on the head of its text.
 */
export async function runProbe({ classify, examples, modelId }) {
  const rows = [];
  for (const example of examples) {
    const { probabilities, truncated } = await classify({ instructions: '', state: example.text }, example.labels, modelId);
    let top = 0;
    for (let i = 1; i < probabilities.length; i++) if (probabilities[i] > probabilities[top]) top = i;
    rows.push({
      expected: example.expected,
      predicted: example.labels[top],
      topProbability: probabilities[top],
      hit: example.labels[top] === example.expected,
      truncated: truncated === true,
    });
  }
  const hits = rows.filter((row) => row.hit).length;
  const tops = rows.map((row) => row.topProbability);
  return {
    total: rows.length,
    hits,
    accuracy: hits / rows.length,
    meanTop: tops.reduce((sum, value) => sum + value, 0) / rows.length,
    minTop: Math.min(...tops),
    maxTop: Math.max(...tops),
    truncated: rows.filter((row) => row.truncated).length,
    rows,
  };
}

/** One line for the terminal: accuracy first, then the spread of the top probabilities, then the examples cut to the token limit. */
export function formatProbe(result) {
  const round = (value) => value.toFixed(2);
  const cut = result.truncated > 0 ? `; ${result.truncated}/${result.total} examples were cut to the token limit` : '';
  return `accuracy ${round(result.accuracy)} (${result.hits}/${result.total}); top probability mean ${round(result.meanTop)}, min ${round(result.minTop)}, max ${round(result.maxTop)}${cut}`;
}
