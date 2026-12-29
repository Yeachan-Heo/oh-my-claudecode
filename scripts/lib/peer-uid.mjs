import { readFileSync } from 'node:fs';

const LOOPBACK = '0100007F';
const ESTABLISHED = '01';

function loopbackAddress(port) {
  return `${LOOPBACK}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * Check that the client end of a loopback TCP connection belongs to `uid`.
 * On Linux the client socket's row in /proc/net/tcp is the one whose local address is the client port and whose remote address is the server port, and whose state is ESTABLISHED. Its uid column names the owner. Rows in FIN_WAIT2 or TIME_WAIT do not count.
 * Any other platform returns true, because there is no table to read.
 * Zero rows, several rows, a foreign uid or a failed read all return false.
 */
export function peerAllowed({ remotePort, localPort }, {
  platform = process.platform, uid = process.getuid?.(),
  readTable = () => readFileSync('/proc/net/tcp', 'utf8') } = {}) {
  if (platform !== 'linux') return true;
  if (!Number.isInteger(remotePort) || !Number.isInteger(localPort)) return false;
  let table;
  try {
    table = readTable();
  } catch {
    return false;
  }
  const local = loopbackAddress(remotePort);
  const remote = loopbackAddress(localPort);
  const matches = [];
  for (const line of table.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length > 7 && fields[1] === local && fields[2] === remote && fields[3] === ESTABLISHED) matches.push(fields[7]);
  }
  return matches.length === 1 && Number(matches[0]) === uid;
}
