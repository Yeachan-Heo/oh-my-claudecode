/**
 * Builds the prompt text from the structured fields of a generate_image call. Ported from the prompt assembly of the
 * source tool (gajae-code image-gen.ts assemblePrompt, MIT licence).
 */

import type { ImageArgs } from './schema.js';

export function buildPrompt(args: Pick<ImageArgs, 'subject' | 'action' | 'scene' | 'composition' | 'lighting' | 'style' | 'text' | 'changes'>): string {
  const parts: string[] = [];

  // Core subject line: subject, action and scene.
  const subjectParts = [args.subject];
  if (args.action) subjectParts.push(args.action);
  if (args.scene) subjectParts.push(args.scene);
  parts.push(subjectParts.join(', '));

  // Technical details as separate sentences.
  if (args.composition) parts.push(args.composition);
  if (args.lighting) parts.push(args.lighting);
  if (args.style) parts.push(args.style);

  let prompt = `${parts.map((part) => part.replace(/[.!,;:]+$/, '')).join('. ')}.`;

  if (args.text) prompt += `\n\nText: ${args.text}`;
  if (args.changes?.length) prompt += `\n\nChanges:\n${args.changes.map((change) => `- ${change}`).join('\n')}`;
  return prompt;
}
