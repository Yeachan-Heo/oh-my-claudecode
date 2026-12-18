import { type CliAgentType } from '../../team/model-contract.js';
export interface SkillRuntimeAvailability {
    claude: boolean;
    codex: boolean;
    gemini: boolean;
    grok: boolean;
    antigravity: boolean;
}
export declare function detectSkillRuntimeAvailability(detector?: (agentType: CliAgentType) => boolean): SkillRuntimeAvailability;
export declare function hasInvocationFlag(args: string, flag: string): boolean;
export declare function maskInvocationScope(args: string): string;
export declare function selectSkillInvocationMode(skillName: string, args: string): 'comments' | 'agent-docs' | 'unslop' | undefined;
export declare function renderSkillRuntimeGuidance(skillName: string, availability?: SkillRuntimeAvailability): string;
