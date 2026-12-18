/**
 * `omc memory utility [--json]`: the memory utility conclusions of the projection. Prints ids, labels and numbers only.
 */

import { loadProjection } from '../../lib/memory-utility/projection.js';

export function memoryUtilityCommand(root: string, options: { json?: boolean }): number {
  const projection = loadProjection(root);
  if (projection === null) {
    console.log('No memory utility projection yet; it is written once an observation is recorded with OMC_MEMORY_UTILITY=1.');
    return 0;
  }
  if (options.json) {
    console.log(JSON.stringify(projection, null, 2));
    return 0;
  }
  if (projection.subjects.length === 0) {
    console.log('No memory utility conclusions.');
    return 0;
  }
  for (const subject of projection.subjects) {
    const flags = [subject.attenuated ? 'attenuated' : '', subject.review_required ? 'review' : ''].filter(Boolean);
    console.log([
      subject.key,
      subject.label,
      `utility=${subject.utility}`,
      `confidence=${subject.confidence}`,
      `evidence=${subject.evidence}`,
      `support=${subject.support}`,
      ...flags,
    ].join(' '));
  }
  return 0;
}
