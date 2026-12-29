export type ValidationLevel = 'low' | 'medium' | 'high';
export type ValidationLane = 'unit' | 'types-lint' | 'qa' | 'code-review' | 'architect-review';
export interface ValidationPlan {
    base: string;
    level: ValidationLevel;
    lanes: ValidationLane[];
    paths: string[];
    /** Set when the default-branch base counts no commit (HEAD is at its merge-base), so only uncommitted paths are in `paths`. */
    note?: string;
}
/** Every validation lane, in the order the high level runs them. A finalize command names one of these in its `lane` field. */
export declare const VALIDATION_LANES: readonly ValidationLane[];
/**
 * Chooses the validation level and the lanes that must run for a set of changed paths.
 * `declaredRisk` may raise the level from the paths; it never lowers it.
 */
export declare function selectValidationLanes(changedPaths: readonly string[], declaredRisk?: ValidationLevel): {
    level: ValidationLevel;
    lanes: ValidationLane[];
};
/** The base for the committed part of the change set: an explicit ref, else the merge-base with the default branch. */
export declare function resolveValidationBase(cwd: string, explicitBase?: string): string;
/** The validation plan of the working tree against a base (see resolveValidationBase). */
export declare function buildValidationPlan(cwd: string, options: {
    base?: string;
    risk?: ValidationLevel;
}): ValidationPlan;
