export interface PlaybookRecipe {
    readonly owner: string;
    readonly resource: string;
    readonly source: string;
}
export interface PlaybookCatalog {
    readonly schemaVersion: 1;
    readonly upstream: Readonly<{
        name: string;
        version: string;
        commit: string;
        author: string;
        license: string;
    }>;
    readonly recipes: Readonly<Record<string, PlaybookRecipe>>;
}
export interface SelectedSkillPlaybook extends PlaybookRecipe {
    readonly id: string;
    readonly instructions: string;
}
type SelectionErrorCode = 'invalid-arguments' | 'conflicting-playbooks' | 'unknown-playbook' | 'owner-mismatch' | 'invalid-catalog' | 'resource-unavailable';
export declare class PlaybookSelectionError extends Error {
    readonly code: SelectionErrorCode;
    constructor(code: SelectionErrorCode, message: string);
}
/** Only bare option tokens select recipes; quoted and escaped task text stays literal. */
export declare function parsePlaybookInvocation(args: string): string | undefined;
/** Read and freeze the bundled catalog; no scheduler, install, or upstream checkout is needed. */
export declare function loadPlaybookCatalog(skillsDir?: string): PlaybookCatalog;
/** A default invocation returns nothing. Explicit selection returns only one resource's instructions. */
export declare function selectSkillPlaybook(skillName: string, args: string, skillsDir?: string): SelectedSkillPlaybook | undefined;
export {};
