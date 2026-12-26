import { memoryRootOf } from '../../hooks/project-memory/root.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import { projectMemoryWriteTool } from '../memory-tools.js';

/**
 * Adds a manual project note the way the removed project_memory_add_note tool did: a write of the whole memory,
 * which the memory guard judges like any other write.
 */
export async function addProjectNote(workingDirectory: string, category: string, content: string) {
  const current = await loadProjectMemory(memoryRootOf(workingDirectory));
  const memory: Record<string, unknown> = {
    ...current,
    customNotes: [...(current?.customNotes ?? []), { timestamp: Date.now(), source: 'manual', category, content }],
  };
  return projectMemoryWriteTool.handler({ memory, workingDirectory });
}
