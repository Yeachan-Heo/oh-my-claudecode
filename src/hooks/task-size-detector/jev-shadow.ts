/**
 * Shadow judgment point wired to the task-size detector (issue #790,
 * ticket 09).
 *
 * Detector-type (blocking:false): the detector's existing classifyTaskSize
 * computation is the heuristic twin and always decides; Jev's Choice over
 * small/medium/large is only recorded for later comparison. resolveJudgment
 * never rejects on the Jev path, so callers fire this without awaiting it —
 * prompt submission latency is unchanged. With TYPESAFE_API_KEY unset (and no
 * literal loopback endpoint) the resolver short-circuits to the twin with zero
 * HTTP calls.
 *
 * The point declaration (questions, blocking flag) lives in the jev registry
 * (hooks/jev/points.ts); this module keeps the twin and the call-specific
 * state construction. The classification result is consumed by
 * getAllKeywordsWithSizeCheck in bridge.ts; the recorder is wired at the
 * detector level only (runtime invocation from the bridge is a recorded
 * follow-up).
 */

import { classifyTaskSize, type TaskSizeResult } from './index.js';
import { recordJudgment } from '../jev/index.js';
import type { JevAnswer, ResolveResult } from '../jev/index.js';
import { choiceOf } from '../../../scripts/lib/jev-answers.mjs';

/**
 * Point "task-size" (ticket 09): the detector's word-count/regex
 * classification decides in shadow/off mode; Jev's Choice is recorded per prompt.
 * In active mode, Jev's answer is mapped to the TaskSizeResult type. An answer
 * without a readable choice maps to undefined: the caller uses the detector's
 * classification with its own word limits.
 */
export function recordTaskSizeShadow(
  prompt: string,
  fetchFn?: typeof fetch,
): Promise<ResolveResult<TaskSizeResult | undefined>> {
  return recordJudgment<TaskSizeResult | undefined>('task-size', {
    state: { prompt, source: 'user-prompt-submit' },
    twin: () => classifyTaskSize(prompt),
    mapHeuristic: (result, questionSet) => result?.size,
    mapAnswer: (answer: JevAnswer) => {
      // Jev answer is a Choice over { small, medium, large }; any other text is medium
      const choice = choiceOf(answer);
      if (choice === undefined) return undefined;
      const size: TaskSizeResult['size'] = choice === 'small' || choice === 'large' ? choice : 'medium';
      return {
        size,
        reason: `Jev active-mode classification: ${choice}`,
        wordCount: 0, // Not available from Jev answer
        hasEscapeHatch: false, // Not available from Jev answer
        confidence: answer.confidence,
      };
    },
    fetchFn,
  });
}
