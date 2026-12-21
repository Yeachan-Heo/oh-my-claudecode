import { execFileSync } from 'node:child_process';
/**
 * When the process with this pid started, as `ps` reports it, or undefined where `ps` is missing (Windows) or the process is gone.
 * A session record saves it with the adapter pid, so the reap signals a process only while it is still that adapter: a pid that the
 * system has handed to another process has another start time.
 */
export function processStartedAt(pid) {
    if (process.platform === 'win32')
        return undefined;
    try {
        const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
        }).trim();
        return started === '' ? undefined : started;
    }
    catch {
        return undefined;
    }
}
