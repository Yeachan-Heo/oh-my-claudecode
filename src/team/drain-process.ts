import { readdirSync, readFileSync } from 'node:fs';

export function exited(pid: number, group = false): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(group ? -pid : pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
  // Linux still answers signal 0 for unreaped children. A zombie Git leader
  // alone does not prove that its hooks and filters have stopped.
  if (process.platform !== 'linux') return false;
  let found = false;
  for (const id of group ? readdirSync('/proc') : [String(pid)]) {
    if (!/^\d+$/.test(id)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${id}/stat`, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return false;
    }
    const [state, , pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 3);
    if (group && Number(pgid) !== pid) continue;
    if (state !== 'Z') return false;
    found = true;
  }
  if (found) return true;
  // The last zombie may have been reaped between signal 0 and the scan.
  // An empty scan alone is not proof: require ESRCH on the same target.
  try {
    process.kill(group ? -pid : pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
