/**
 * Document Writer Agent
 *
 * Technical writer who crafts clear, comprehensive documentation.
 *
 * Ported from oh-my-opencode's agent definitions.
 */

import type { AgentConfig, AgentPromptMetadata } from './types.js';
import { loadAgentFrontmatter, loadAgentPrompt } from './utils.js';

export const DOCUMENT_WRITER_PROMPT_METADATA: AgentPromptMetadata = {
  category: 'specialist',
  cost: 'FREE',
  promptAlias: 'writer',
  triggers: [
    {
      domain: 'Documentation',
      trigger: 'README, API docs, guides, comments',
    },
  ],
  useWhen: [
    'Creating or updating README files',
    'Writing API documentation',
    'Creating user guides or tutorials',
    'Adding code comments or JSDoc',
    'Architecture documentation',
  ],
  avoidWhen: [
    'Code implementation tasks',
    'Bug fixes',
    'Non-documentation tasks',
  ],
};

export const writerAgent: AgentConfig = {
  name: 'writer',
  ...loadAgentFrontmatter('writer'),
  prompt: loadAgentPrompt('writer'),
  metadata: DOCUMENT_WRITER_PROMPT_METADATA,
};
