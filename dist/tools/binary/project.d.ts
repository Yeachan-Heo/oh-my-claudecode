/**
 * The Ghidra project of a binary and the current binary. A binary opened by binary_open has a project id made from its file
 * name, a hash of its path and a hash of its content; the Ghidra project files and current.json are kept in the OMC state
 * directory. Ghidra reuses the analysis of a project it already holds, so a changed binary must get a new project id.
 */
export interface BinaryProject {
    /** The project id: the Ghidra project name, and the name of the project files. */
    id: string;
    /** The absolute path of the binary file. */
    binary: string;
    /** The directory that holds the Ghidra project files (the OMC state directory of the binary tools). */
    projectLocation: string;
    /** The Ghidra project name, equal to the id. */
    projectName: string;
}
/** The OMC state directory of the binary tools: <omc root>/state/binary. */
export declare function binaryStateDir(): string;
/**
 * A project id for a binary: its file name without characters that Ghidra names reject, a hash of its absolute path, and a
 * hash of its content. Rebuilding the binary at the same path gives a new id.
 */
export declare function binaryProjectId(binary: string): Promise<string>;
/** The project of a binary, with the state directory it is kept in. */
export declare function projectOf(binary: string): Promise<BinaryProject>;
/** Removes the Ghidra project files of a project: the directory named after its id and the files that start with that name. */
export declare function removeProjectFiles(project: BinaryProject): void;
/** Records the binary the binary tools work on now. */
export declare function setCurrentProject(project: BinaryProject): Promise<void>;
/** The binary the binary tools work on, or null when binary_open has not run in this project. */
export declare function currentProject(): Promise<BinaryProject | null>;
