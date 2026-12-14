/**
 * Document Specialist Agent - Documentation and External Reference Finder
 *
 * Searches external resources: official docs, GitHub, Stack Overflow.
 * For internal codebase searches, use explore agent instead.
 *
 * Ported from oh-my-opencode's document specialist agent.
 */

import type { AgentConfig, AgentPromptMetadata } from "./types.js";
import { loadAgentFrontmatter, loadAgentPrompt } from './utils.js';

export const DOCUMENT_SPECIALIST_PROMPT_METADATA: AgentPromptMetadata = {
  category: "exploration",
  cost: "CHEAP",
  promptAlias: "document-specialist",
  triggers: [
    {
      domain: "Project documentation",
      trigger: "README, docs/, migration guides, local references",
    },
    {
      domain: "External documentation",
      trigger: "API references, official docs",
    },
    {
      domain: "API/framework correctness",
      trigger:
        "Context Hub / chub first when available; curated backend fallback otherwise",
    },
    {
      domain: "OSS implementations",
      trigger: "GitHub examples, package source",
    },
    {
      domain: "Best practices",
      trigger: "Community patterns, recommendations",
    },
    {
      domain: "Literature and reference research",
      trigger: "Academic papers, manuals, reference databases",
    },
  ],
  useWhen: [
    "Checking README/docs/local reference files before broader research",
    "Looking up official documentation",
    "Using Context Hub / chub (or another curated docs backend) for external API/framework correctness when available",
    "Finding GitHub examples",
    "Researching npm/pip packages",
    "Stack Overflow solutions",
    "External API references",
    "Searching external literature or academic papers",
    "Looking up manuals, databases, or reference material outside the current project",
  ],
  avoidWhen: [
    "Internal codebase implementation search (use explore)",
    "Current project source files when the task is code discovery rather than documentation lookup (use explore)",
    "When you already have the information",
  ],
};

export const documentSpecialistAgent: AgentConfig = {
  name: "document-specialist",
  ...loadAgentFrontmatter("document-specialist"),
  prompt: loadAgentPrompt("document-specialist"),
  metadata: DOCUMENT_SPECIALIST_PROMPT_METADATA,
};
