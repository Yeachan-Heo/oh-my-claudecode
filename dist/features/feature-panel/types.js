/**
 * Types of the feature panel (`omc features`): the registry entries, the state the panel shows, the changes it applies and
 * the screen. The screen is written against these types and sample data only, so they describe every field it may show.
 */
/** Every effect kind. `entryProblems` (coverage-scan.ts) reports an effect whose kind is not listed here. */
export const EFFECT_KINDS = [
    'costs-money',
    'sends-data',
    'blocks',
    'writes-files',
    'git-or-github',
    'removes-protection',
    /** Starts another program in the background or listens on a port. */
    'runs-program',
    /** Claude sees a shortened or changed version of some text. */
    'less-context',
];
/** The needs that a need stands for: the need itself, or for `any`, the leaves of its members, each in turn. */
export function leafNeeds(need) {
    return need.kind === 'any' ? need.of.flatMap(leafNeeds) : [need];
}
export const STANDALONE_REASONS = [
    'OWN_SERVICE', 'ONE_COMMAND', 'SINGLE_TOOL', 'GENERAL_RULE', 'OFF_SWITCH',
    'CONFLICT', 'DEV_ONLY', 'DEPRECATED', 'OWN_CONSENT',
];
