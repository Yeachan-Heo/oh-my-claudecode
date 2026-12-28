/** A short lowercase ascii name for a chat: letters without accents, digits, single dashes. */
export declare function slugify(name: string): string;
export interface ChatProject {
    project: string;
    slug: string;
}
/**
 * The project of each chat, kept in `chats.json`. A chat keeps its project and slug from the first time it is seen,
 * so renaming the group does not move its notes. The file holds chat names and project names, never message text.
 */
export declare class ChatRegistry {
    private readonly file;
    constructor(file: string);
    projectFor(sourceId: string, chatId: string, chatName: string): ChatProject;
    private load;
    private save;
}
