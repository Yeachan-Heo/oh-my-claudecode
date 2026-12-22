export interface SkillResourceSummary {
    skillDirectory: string;
    entries: string[];
}
export declare function summarizeSkillResources(skillFilePath: string): SkillResourceSummary | undefined;
export declare function renderSkillResourcesGuidance(skillFilePath: string): string;
