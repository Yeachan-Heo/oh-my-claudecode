/**
 * The remote side of the ssh file tools: one python3 program, sent base64-encoded as an argument of `python3 -c`, so
 * nothing is installed on the host. It reads one JSON request from stdin and prints one JSON line.
 *
 * Every path is resolved on the host. A path that leaves the root, through ".." or through a link, is refused with
 * outside_root. Writes go to a temporary file in the same directory followed by a rename, and keep the owner, group and
 * mode of the file they replace. A write into a .git directory, or into the metadata directory that a .git link or gitdir file in the
 * root points to, is refused. Search reads git's file list only from the repository whose .git is the nearest one at or above the
 * root, and only when that .git is a real directory owned by the account that runs the program. A root whose contents the repository
 * ignores is walked as plain files. Needs a POSIX shell and python3 on the host.
 */
/** The remote shell command: it runs the program from its base64 text and reads the request from stdin. */
export declare const REMOTE_COMMAND: string;
