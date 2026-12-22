/**
 * Skill Writer
 *
 * Writes skill files to disk with proper formatting.
 */

import { writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { ensureSkillsDir, getSkillsDir } from './finder.js';
import { loadAllSkills } from './loader.js';
import { generateSkillFrontmatter } from './parser.js';
import { validateExtractionRequest } from './validator.js';
import { DEBUG_ENABLED } from './constants.js';
import { withSkillLifecycleLock } from './curator.js';
import { ensureClaudeCodeUserSkillCompat } from '../../utils/user-skill-compat.js';
import type { SkillMetadata, SkillExtractionRequest, QualityValidation } from './types.js';

/**
 * Generate a unique skill ID.
 */
function generateSkillId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 6);
  return `skill-${timestamp}-${random}`;
}

/**
 * Sanitize a string for use as filename.
 */
function sanitizeFilename(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

/**
 * Result of skill writing operation.
 */
export interface WriteSkillResult {
  success: boolean;
  path?: string;
  error?: string;
  validation: QualityValidation;
}

/**
 * Write a new skill from extraction request.
 */
export function writeSkill(
  request: SkillExtractionRequest,
  projectRoot: string | null,
  skillName: string
): WriteSkillResult {
  // Validate first
  const validation = validateExtractionRequest(request);

  if (!validation.valid) {
    return {
      success: false,
      error: `Quality validation failed: ${validation.missingFields.join(', ')}`,
      validation,
    };
  }

  // Ensure directory exists
  if (!ensureSkillsDir(request.targetScope, projectRoot || undefined)) {
    return {
      success: false,
      error: `Failed to create skills directory for scope: ${request.targetScope}`,
      validation,
    };
  }

  // Generate metadata
  const metadata: SkillMetadata = {
    id: generateSkillId(),
    name: skillName,
    description: request.problem.slice(0, 200),
    source: 'extracted',
    createdAt: new Date().toISOString(),
    triggers: request.triggers,
    tags: request.tags,
    quality: validation.score,
    usageCount: 0,
  };

  // Generate content
  const frontmatter = generateSkillFrontmatter(metadata);
  const content = `${frontmatter}

# Problem

${request.problem}

# Solution

${request.solution}
`;

  // A name without ASCII letters or digits sanitizes to '', which would write '.md'.
  // Mixed names that share an ASCII fragment (e.g. '인증 v2' and '데이터 v2') still map
  // to one file name; the second write is refused below and nothing is overwritten.
  const safeSkillName = sanitizeFilename(skillName) || metadata.id;
  const filename = `${safeSkillName}.md`;
  const skillsDir = getSkillsDir(request.targetScope, projectRoot || undefined);
  const filePath = join(skillsDir, filename);

  // The duplicate check and the write share the lifecycle lock, so an archive cannot move the file in between.
  try {
    return withSkillLifecycleLock(() => {
      if (existsSync(filePath)) {
        return {
          success: false,
          error: `Skill file already exists: ${filename}`,
          validation,
        };
      }
      writeFileSync(filePath, content);
      if (request.targetScope === 'user') {
        ensureClaudeCodeUserSkillCompat(safeSkillName, filePath);
      }
      return {
        success: true,
        path: filePath,
        validation,
      };
    });
  } catch (e) {
    if (DEBUG_ENABLED) {
      console.error('[learner] Error writing skill file:', e);
    }
    return {
      success: false,
      error: `Failed to write skill file: ${e}`,
      validation,
    };
  }
}

/**
 * Check if a skill with similar triggers already exists.
 */
export function checkDuplicateTriggers(
  triggers: string[],
  projectRoot: string | null
): { isDuplicate: boolean; existingSkillId?: string } {
  // With no triggers, the overlap test below would be 0 >= 0 and match any skill.
  if (triggers.length === 0) {
    return { isDuplicate: false };
  }

  const skills = loadAllSkills(projectRoot);

  const normalizedTriggers = new Set(triggers.map(t => t.toLowerCase()));

  for (const skill of skills) {
    const skillTriggers = skill.metadata.triggers.map((t: string) => t.toLowerCase());
    const overlap = skillTriggers.filter((t: string) => normalizedTriggers.has(t));

    if (overlap.length >= triggers.length * 0.5) {
      return {
        isDuplicate: true,
        existingSkillId: skill.metadata.id,
      };
    }
  }

  return { isDuplicate: false };
}
