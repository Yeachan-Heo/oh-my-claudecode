export interface SkillPipelineMetadata {
    steps: string[];
    nextSkill?: string;
    nextSkillArgs?: string;
    handoff?: string;
    handoffRequiresApproval?: boolean;
}
export declare function parseSkillPipelineMetadata(frontmatter: Record<string, string>): SkillPipelineMetadata | undefined;
export declare function renderSkillPipelineGuidance(skillName: string, pipeline: SkillPipelineMetadata | undefined): string;
