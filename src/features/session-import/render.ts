/**
 * The imported continuation document: the conversation as Markdown inside an `<imported-session>` block.
 * Adapted from gajae-code (MIT), packages/coding-agent/src/session-import/provider-service.ts (renderImportContext).
 */
import type { ImportedConversation } from './types.js';

export function renderImportDocument(conversation: ImportedConversation): string {
  const providerName = conversation.provider === 'codex' ? 'Codex' : 'Claude';
  const titleLine = conversation.title ? ` titled "${conversation.title}"` : '';
  const lines: string[] = [
    `<imported-session provider="${conversation.provider}" format="${conversation.format}">`,
    '',
    `The conversation below was imported from an external ${providerName} session transcript${titleLine}.`,
    'It is reconstructed context only: roles and text are preserved, tool and provider internals were not cloned, and secrets were redacted.',
    'Continue this conversation naturally as its current participant.',
    '',
  ];
  if (conversation.cwd) lines.push(`Original workspace: ${conversation.cwd}`, '');

  for (const message of conversation.messages) {
    const speaker = message.role === 'user' ? 'User' : 'Assistant';
    const blocks: string[] = [];
    if (message.text) blocks.push(message.text);
    if (message.toolEvidence && message.toolEvidence.length > 0) {
      blocks.push(['Tool/file evidence:', ...message.toolEvidence.map((line) => `  ${line}`)].join('\n'));
    }
    if (blocks.length === 0) continue;
    lines.push(`### ${speaker}`, '', blocks.join('\n\n'), '');
  }
  lines.push('</imported-session>', '');
  return lines.join('\n');
}
