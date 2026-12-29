/**
 * `omc memory utility [--json]`: the memory utility conclusions, reduced from the stored observation rows.
 * Prints ids, labels and numbers only.
 */
import { loadProjection } from '../../lib/memory-utility/projection.js';
export function memoryUtilityCommand(root, options) {
    const projection = loadProjection(root);
    if (options.json) {
        console.log(JSON.stringify(projection, null, 2));
        return 0;
    }
    if (projection.subjects.length === 0) {
        console.log('No memory utility conclusions. Observations are recorded only with OMC_MEMORY_UTILITY=1.');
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
