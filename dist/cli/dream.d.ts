export interface DreamOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
}
export interface DreamCommandResult {
    code: number;
    stdout: string;
}
export declare const DREAM_CLASSIFICATIONS: readonly ["dreaming_exploration_proposal", "dreaming_memory_consolidation", "dreaming_refactor_warning", "dreaming_archive_suggestion"];
export type DreamClassification = (typeof DREAM_CLASSIFICATIONS)[number];
export interface DreamProposal {
    id: string;
    classification: DreamClassification;
    text: string;
    evidence: string;
}
export interface DreamPreview {
    schema_version: 'dream_run_record_preview_v0';
    advisory: true;
    execution_allowed: false;
    delivery_spend_allowed: false;
    limit: number;
    proposals: DreamProposal[];
}
export type DreamDecision = 'submit' | 'promote' | 'reject' | 'defer';
/** The proposals of the dry run. Reads git history and .omc only; it never creates or changes a file. */
export declare function collectDreamProposals(options: {
    cwd: string;
    limit: number;
    now: Date;
}): DreamProposal[];
export interface DreamDecisionOptions extends DreamOptions {
    limit?: number;
}
/**
 * `omc dream submit|promote|reject|defer <id>`. A proposal is kept as an idea wish under `dream:<id>`; promote, reject and
 * defer only change that wish. Nothing here runs the proposal: promote prints its text for the user.
 */
export declare function dreamDecisionCommand(action: DreamDecision, id: string, options?: DreamDecisionOptions): DreamCommandResult;
/** `omc dream loop-template`: the body of .claude/loop.md, which runs the dry run and nothing else. */
export declare function dreamLoopTemplateCommand(options?: DreamOptions): DreamCommandResult;
/** `omc dream dry-run`: prints the proposals of the last `limit` commits and the .omc state. Writes nothing. */
export declare function dreamDryRunCommand(args: {
    json?: boolean;
    limit?: number;
}, options?: DreamOptions): DreamCommandResult;
