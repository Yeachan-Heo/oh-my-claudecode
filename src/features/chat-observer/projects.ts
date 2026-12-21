import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SLUG_LENGTH = 40;

/** A short lowercase ascii name for a chat: letters without accents, digits, single dashes. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_LENGTH)
    .replace(/-+$/, '');
  return slug || 'chat';
}

interface RegistryEntry {
  project: string;
  slug: string;
  name: string;
}

export interface ChatProject {
  project: string;
  slug: string;
}

/**
 * The project of each chat, kept in `chats.json`. A chat keeps its project and slug from the first time it is seen,
 * so renaming the group does not move its notes. The file holds chat names and project names, never message text.
 */
export class ChatRegistry {
  constructor(private readonly file: string) {}

  projectFor(sourceId: string, chatId: string, chatName: string): ChatProject {
    const id = createHash('sha256').update(`${sourceId}\n${chatId}`).digest('hex');
    const entries = this.load();
    const existing = entries[id];
    if (existing) {
      if (existing.name !== chatName) {
        existing.name = chatName;
        this.save(entries);
      }
      return { project: existing.project, slug: existing.slug };
    }
    const slug = slugify(chatName);
    const entry: RegistryEntry = { project: `${sourceId}-${slug}-${id.slice(0, 8)}`, slug, name: chatName };
    entries[id] = entry;
    this.save(entries);
    return { project: entry.project, slug: entry.slug };
  }

  private load(): Record<string, RegistryEntry> {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, RegistryEntry>;
    } catch {
      // Starting over would give the known chats new projects, so the damaged file is kept and the owner decides.
      copyFileSync(this.file, `${this.file}.bad`);
      throw new Error(`${this.file} is damaged; a copy is kept as .bad, and the file must be fixed or moved aside`);
    }
  }

  private save(entries: Record<string, RegistryEntry>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.file);
  }
}
