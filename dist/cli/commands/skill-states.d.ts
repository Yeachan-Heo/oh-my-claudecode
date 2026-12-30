export declare const SKILLS_HELP: string;
export interface SkillStatesOptions {
    /** Working directory for the project file; defaults to the process working directory. */
    cwd?: string;
}
export declare function skillStatesCommand(args: string[], options?: SkillStatesOptions): Promise<void>;
