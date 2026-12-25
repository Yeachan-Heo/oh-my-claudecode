/**
 * Replays a saved Claude transcript as ACP session/update payloads, for session/load. The turns are
 * not run again: the SDK only continues the conversation.
 */
import type { TranscriptEntry } from '../../../scripts/lib/transcript-reader.mjs';

export function historyUpdates(entries: TranscriptEntry[]): Array<Record<string, unknown>> {
  const updates: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case 'user':
        if (entry.text) updates.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: entry.text } });
        break;
      case 'text':
        if (entry.text) updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: entry.text } });
        break;
      case 'tool_use':
        updates.push({ sessionUpdate: 'tool_call', toolCallId: entry.toolUseId ?? '', title: entry.tool ?? 'tool', status: 'completed' });
        break;
      case 'tool_result':
        updates.push({
          sessionUpdate: 'tool_call_update',
          toolCallId: entry.toolUseId ?? '',
          status: entry.isError ? 'failed' : 'completed',
          ...(entry.text ? { content: [{ type: 'content', content: { type: 'text', text: entry.text } }] } : {}),
        });
        break;
      default:
        // Thinking, images, compaction markers, meta and background notification entries are not replayed.
        break;
    }
  }
  return updates;
}
