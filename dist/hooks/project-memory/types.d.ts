/**
 * Project Memory Type Definitions
 * Schema version: 1.0.0
 */
export interface ProjectMemory {
    version: string;
    lastScanned: number;
    projectRoot: string;
    techStack: TechStack;
    build: BuildInfo;
    conventions: CodeConventions;
    structure: ProjectStructure;
    customNotes: CustomNote[];
    directoryMap: Record<string, DirectoryInfo>;
    hotPaths: HotPath[];
    userDirectives: UserDirective[];
}
export interface TechStack {
    languages: LanguageDetection[];
    frameworks: FrameworkDetection[];
    packageManager: string | null;
    runtime: string | null;
}
export interface LanguageDetection {
    name: string;
    version: string | null;
    confidence: "high" | "medium" | "low";
    markers: string[];
}
export interface FrameworkDetection {
    name: string;
    version: string | null;
    category: "frontend" | "backend" | "fullstack" | "testing" | "build";
}
export interface BuildInfo {
    buildCommand: string | null;
    testCommand: string | null;
    lintCommand: string | null;
    devCommand: string | null;
    scripts: Record<string, string>;
}
export interface CodeConventions {
    namingStyle: string | null;
    importStyle: string | null;
    testPattern: string | null;
    fileOrganization: string | null;
}
export interface ProjectStructure {
    isMonorepo: boolean;
    workspaces: string[];
    mainDirectories: string[];
    gitBranches: GitBranchPattern | null;
}
export interface GitBranchPattern {
    defaultBranch: string;
    branchingStrategy: string | null;
}
export interface CustomNote {
    timestamp: number;
    source: "manual" | "learned";
    category: string;
    content: string;
    /** Set by the memory write guard when a write conflicts with this note */
    conflicted?: boolean;
    /** Ids of the memory items this note conflicts with */
    conflict_with?: string[];
}
export interface ConfigPattern {
    file: string;
    indicates: {
        language?: string;
        packageManager?: string;
        framework?: string;
    };
}
/**
 * Directory information for project structure tracking
 */
export interface DirectoryInfo {
    path: string;
    purpose: string | null;
    fileCount: number;
    lastAccessed: number;
    keyFiles: string[];
}
/**
 * Hot path tracking for frequently accessed files/directories
 */
export interface HotPath {
    path: string;
    accessCount: number;
    lastAccessed: number;
    type: "file" | "directory";
}
/**
 * A correction of a directive proposed by the preference tuner. It waits for `omc tune confirm` or `omc tune reject`.
 */
export interface DirectiveProvisional {
    id: string;
    text: string;
    /** The later user words that the proposal rests on. */
    evidence: string;
    /** Absolute epoch milliseconds of the proposal. */
    proposedAt: number;
}
/**
 * User directive that must survive compaction
 */
export interface UserDirective {
    id?: string;
    timestamp: number;
    directive: string;
    context: string;
    source: "explicit" | "inferred";
    priority: "high" | "normal";
    /** Absolute epoch milliseconds after which the directive no longer applies. */
    expiresAt?: number;
    /** Correction waiting for review. Used in the start context only while the offline tuner is on. */
    provisional?: DirectiveProvisional;
    /** Absolute epoch ms when the user confirmed a correction. A merge compares it with `timestamp`, so a confirmed text beats an older copy. */
    confirmedAt?: number;
    /** Epoch ms of the newest user message the offline tuner has sent to the model; only later user messages are checked again. */
    checkedAt?: number;
    /** Answers in a row that the offline tuner could not read for this directive. From 3 on the directive is checked after the others. */
    unreadableRuns?: number;
    /** Corrections the user rejected. The offline tuner does not propose them again. */
    rejected?: string[];
    /** Set by the memory write guard when a write conflicts with this directive */
    conflicted?: boolean;
    /** Ids of the memory items this directive conflicts with */
    conflict_with?: string[];
}
export interface ProjectMemoryContext {
    workingDirectory?: string;
    scopeKey?: string;
    now?: number;
    /** The offline tuner is on: provisional corrections replace the directive text in the summary. */
    tunerOn?: boolean;
}
