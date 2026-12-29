/**
 * Who can read a file on Windows. POSIX mode bits do not describe a Windows file, so its access rules are read with
 * PowerShell. The rules come back as SIDs and numeric rights masks, so neither account names nor the system language
 * nor the console code page take part in the decision.
 *
 * win32 only. A read that fails, times out or finds no access rule throws, and the caller reports it. An unknown ACL
 * never makes the file look private.
 */
export interface AccessRule {
    sid: string;
    allow: boolean;
    /** FileSystemRights as an unsigned 32-bit mask. */
    rights: number;
    /** InheritanceFlags: ContainerInherit 0x1, ObjectInherit 0x2. */
    inheritance: number;
    /** PropagationFlags: NoPropagateInherit 0x1, InheritOnly 0x2. */
    propagation: number;
}
export interface AccessRules {
    /** SID of the current user. */
    user: string;
    /** True when the object is a folder: the question is then about a new file created in it. */
    folder: boolean;
    rules: AccessRule[];
}
/** Parses the output of ACL_SCRIPT. Throws on any other shape, so a line that is not a rule is never read as one. */
export declare function parseAccessRules(output: string): AccessRules;
/**
 * True when an account other than the current user and the file's own accounts has an allow rule with a read-data right
 * that reaches the file. For an existing file that is every rule except the inherit-only ones. For a folder it is what a
 * new file inside it inherits: the rules with ObjectInherit. Deny rules are not used. Throws when there is no access
 * rule: an empty ACL does not say who can read the file.
 */
export declare function othersCanRead({ user, folder, rules }: AccessRules): boolean;
/**
 * True when an account other than the current user, SYSTEM, Administrators, CREATOR OWNER or OWNER RIGHTS can read `path`.
 * For a folder the answer is for a new file created in it. Throws when the ACL cannot be read.
 */
export declare function windowsReadableByOthers(path: string): boolean;
