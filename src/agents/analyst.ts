/**
 * Analyst Agent
 *
 * Pre-planning consultant for identifying hidden requirements.
 *
 * Ported from oh-my-opencode's agent definitions.
 */

import type { AgentConfig, AgentPromptMetadata } from './types.js';
import { loadAgentFrontmatter, loadAgentPrompt } from './utils.js';

export const ANALYST_PROMPT_METADATA: AgentPromptMetadata = {
  category: 'planner',
  cost: 'EXPENSIVE',
  promptAlias: 'analyst',
  triggers: [
    {
      domain: 'Pre-Planning',
      trigger: 'Hidden requirements, edge cases, risk analysis',
    },
  ],
  useWhen: [
    'Before creating a work plan',
    'When requirements seem incomplete',
    'To identify hidden assumptions',
    'Risk analysis before implementation',
    'Scope validation',
  ],
  avoidWhen: [
    'Simple, well-defined tasks',
    'During implementation phase',
    'When plan already reviewed',
  ],
};

export const analystAgent: AgentConfig = {
  name: 'analyst',
  ...loadAgentFrontmatter('analyst'),
  prompt: loadAgentPrompt('analyst'),
  metadata: ANALYST_PROMPT_METADATA,
};
