/**
 * ssh_exec: runs one command on a host from the ssh host registry (src/lib/ssh-hosts.ts). The host is looked up by its
 * registry name, ssh starts without a local shell, and host keys are checked strictly.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
export { resolveSshExecutable, terminateActiveSshProcesses } from './ssh/transport.js';
declare const sshExecShape: {
    host: z.ZodString;
    command: z.ZodString;
    cwd: z.ZodOptional<z.ZodString>;
    timeout: z.ZodOptional<z.ZodNumber>;
};
/** The ssh tools, bound to the project of `workingDirectory` (the current project when it is omitted). */
export declare function createSshTools(workingDirectory?: string): (ToolDefinition<typeof sshExecShape> & {
    describe: () => string;
})[];
export declare const sshTools: (ToolDefinition<{
    host: z.ZodString;
    command: z.ZodString;
    cwd: z.ZodOptional<z.ZodString>;
    timeout: z.ZodOptional<z.ZodNumber>;
}> & {
    describe: () => string;
})[];
