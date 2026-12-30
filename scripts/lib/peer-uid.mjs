import { readFileSync } from 'node:fs';

const LOOPBACK = '0100007F';
const ESTABLISHED = '01';
// A read of /proc/net/tcp is not a snapshot: while the table changes, a row can be listed twice or missed.
const READ_ATTEMPTS = 3;

function loopbackAddress(port) {
  return `${LOOPBACK}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * Check that the client end of a loopback TCP connection belongs to `uid`.
 * On Linux the client socket's row in /proc/net/tcp is the one whose local address is the client port and whose remote address is the server port, and whose state is ESTABLISHED. Its uid column names the owner.
 * A row listed twice in one read (the same socket, the same inode) counts once. A read that does not list the row is repeated.
 * Any other platform returns true, because there is no table to read.
 * No row after the repeated reads, several sockets, a foreign uid or a failed read all return false.
 */
export function peerAllowed({ remotePort, localPort }, {
  platform = process.platform, uid = process.getuid?.(),
  readTable = () => readFileSync('/proc/net/tcp', 'utf8') } = {}) {
  if (platform !== 'linux') return true;
  if (!Number.isInteger(remotePort) || !Number.isInteger(localPort)) return false;
  const local = loopbackAddress(remotePort);
  const remote = loopbackAddress(localPort);
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    let table;
    try {
      table = readTable();
    } catch {
      return false;
    }
    const owners = new Map(); // inode -> uid column of the row
    for (const line of table.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields.length > 9 && fields[1] === local && fields[2] === remote && fields[3] === ESTABLISHED) owners.set(fields[9], fields[7]);
    }
    if (owners.size === 0) continue;
    const found = [...owners.values()];
    return found.length === 1 && Number(found[0]) === uid;
  }
  return false;
}
