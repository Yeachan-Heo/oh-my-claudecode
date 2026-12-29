/**
 * Owner check of loopback connections (scripts/lib/peer-uid.mjs). Most cases use a fake /proc/net/tcp table; the real-connection cases run only on Linux.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { type AddressInfo, type Server, type Socket, connect, createServer } from 'node:net';

import { peerAllowed } from '../../scripts/lib/peer-uid.mjs';

const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const OWN_UID = 1000;
const OTHER_UID = 1001;
const CLIENT_PORT = 40001; // 0x9C41
const SERVER_PORT = 4567; // 0x11D7
const CLIENT_ADDRESS = '0100007F:9C41';
const SERVER_ADDRESS = '0100007F:11D7';
const PEER = { remotePort: CLIENT_PORT, localPort: SERVER_PORT };

// Row layout: index, local, remote, state, tx:rx, tr:tm, retransmits, uid, timeout, inode. State 01 is ESTABLISHED.
// Each socket has its own inode, so rows with the same inode are the same socket listed twice.
function tableRow(local: string, remote: string, uid: number, index = 0, state = '01', inode = 12345 + index): string {
  return `${String(index).padStart(4)}: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

// The client socket: local is the client port, remote is the server port.
const clientRow = (uid: number, index = 0, state = '01', inode = 12345 + index) => tableRow(CLIENT_ADDRESS, SERVER_ADDRESS, uid, index, state, inode);
// The server socket of the same connection: the addresses are swapped.
const serverRow = (uid: number, index = 0) => tableRow(SERVER_ADDRESS, CLIENT_ADDRESS, uid, index);

function tableWith(...rows: string[]): string {
  return [HEADER, ...rows].join('\n') + '\n';
}

function allowedWith(table: string, uid = OWN_UID): boolean {
  return peerAllowed(PEER, { platform: 'linux', uid, readTable: () => table });
}

const servers: Server[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const server of servers.splice(0)) {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(server.listening).toBe(false);
  }
});

async function startServer(onConnection: (socket: Socket) => void, options: { allowHalfOpen?: boolean } = {}): Promise<number> {
  const server = createServer({ allowHalfOpen: options.allowHalfOpen ?? false }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    onConnection(socket);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

// The server answers each connection with one byte: '1' when the peer is allowed, '0' otherwise.
function readAnswer(client: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    client.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')));
    client.on('error', reject);
    client.once('close', () => reject(new Error('connection closed before the server answered')));
  });
}

describe('peerAllowed', () => {
  it('allows the client row that belongs to the expected user', () => {
    expect(allowedWith(tableWith(clientRow(OWN_UID)))).toBe(true);
  });

  it('reads the client row and ignores the server row of the same connection', () => {
    expect(allowedWith(tableWith(clientRow(OTHER_UID), serverRow(OWN_UID)))).toBe(false);
  });

  it('matches the addresses in the spelled-out format of /proc/net/tcp', () => {
    const table = tableWith(tableRow('0100007F:9C41', '0100007F:11D7', OWN_UID));
    expect(allowedWith(table)).toBe(true);
    expect(allowedWith(tableWith(tableRow('0100007F:9C41', '0100007F:11D8', OWN_UID)))).toBe(false);
  });

  it('refuses a client row owned by another user', () => {
    expect(allowedWith(tableWith(clientRow(OTHER_UID)))).toBe(false);
  });

  it('refuses when the row is missing and only unrelated rows exist', () => {
    expect(allowedWith(tableWith(serverRow(OWN_UID), tableRow('0100007F:0050', '0100007F:0051', OWN_UID)))).toBe(false);
  });

  it('refuses when the table has no rows at all', () => {
    expect(allowedWith(HEADER + '\n')).toBe(false);
  });

  it('refuses when two rows match with the expected user', () => {
    expect(allowedWith(tableWith(clientRow(OWN_UID, 0), clientRow(OWN_UID, 1)))).toBe(false);
  });

  it('refuses when two rows match with different owners', () => {
    expect(allowedWith(tableWith(clientRow(OWN_UID, 0), clientRow(OTHER_UID, 1)))).toBe(false);
  });

  it('counts a row that one read lists twice once', () => {
    expect(allowedWith(tableWith(clientRow(OWN_UID, 3, '01', 777), clientRow(OWN_UID, 9, '01', 777)))).toBe(true);
  });

  it('repeats the read when the first one does not list the row', () => {
    const tables = [tableWith(serverRow(OWN_UID)), tableWith(serverRow(OWN_UID), clientRow(OWN_UID))];
    let reads = 0;
    const readTable = () => tables[Math.min(reads++, tables.length - 1)];
    expect(peerAllowed(PEER, { platform: 'linux', uid: OWN_UID, readTable })).toBe(true);
    expect(reads).toBe(2);
  });

  it.each(['05', '06'])('refuses a client row in state %s (FIN_WAIT2 or TIME_WAIT)', (state) => {
    expect(allowedWith(tableWith(clientRow(OWN_UID, 0, state)))).toBe(false);
  });

  it('ignores a closed row of another owner when the live row of the connection is the only match', () => {
    expect(allowedWith(tableWith(clientRow(OTHER_UID, 0, '06'), clientRow(OWN_UID, 1)))).toBe(true);
  });

  it('refuses when the table cannot be read', () => {
    const readTable = () => {
      throw new Error('EACCES: permission denied, open /proc/net/tcp');
    };
    expect(peerAllowed(PEER, { platform: 'linux', uid: OWN_UID, readTable })).toBe(false);
  });

  it('refuses when a port is missing', () => {
    const table = tableWith(clientRow(OWN_UID));
    expect(peerAllowed({ remotePort: undefined as unknown as number, localPort: SERVER_PORT }, { platform: 'linux', uid: OWN_UID, readTable: () => table })).toBe(false);
  });

  it('refuses when the expected uid is missing', () => {
    const table = tableWith(clientRow(OWN_UID));
    expect(peerAllowed(PEER, { platform: 'linux', uid: null as unknown as number, readTable: () => table })).toBe(false);
  });

  it.each(['win32', 'darwin'])('allows every peer on %s without reading the table', (platform) => {
    let reads = 0;
    const readTable = () => {
      reads++;
      return tableWith(clientRow(OTHER_UID));
    };
    expect(peerAllowed(PEER, { platform, uid: OWN_UID, readTable })).toBe(true);
    expect(reads).toBe(0);
  });

  if (process.platform === 'linux') {
    it('accepts 1000 real loopback connections from the same user without a false refusal', async () => {
      const port = await startServer((socket) => {
        const allowed = peerAllowed({ remotePort: socket.remotePort as number, localPort: socket.localPort as number });
        socket.end(allowed ? '1' : '0');
      });
      for (let i = 0; i < 1000; i++) {
        const client = connect(port, '127.0.0.1');
        const answer = await readAnswer(client);
        client.destroy();
        expect(answer, `connection ${i}`).toBe('1');
      }
    }, 60_000);

    it('accepts a client that keeps its sending side open', async () => {
      const port = await startServer((socket) => {
        socket.once('data', () => {
          const allowed = peerAllowed({ remotePort: socket.remotePort as number, localPort: socket.localPort as number });
          socket.end(allowed ? '1' : '0');
        });
      });
      for (let i = 0; i < 100; i++) {
        const client = connect(port, '127.0.0.1');
        client.write('ping');
        const answer = await readAnswer(client);
        client.destroy();
        expect(answer, `connection ${i}`).toBe('1');
      }
    }, 60_000);

    // The client sends its request and closes its sending side (FIN). The check runs after the FIN has arrived,
    // so the client socket is already in FIN_WAIT1 or FIN_WAIT2 and the row is refused every time.
    it('refuses a client that has closed its sending side before the check, every time', async () => {
      const port = await startServer((socket) => {
        socket.resume();
        socket.on('end', () => {
          const allowed = peerAllowed({ remotePort: socket.remotePort as number, localPort: socket.localPort as number });
          socket.end(allowed ? '1' : '0');
        });
      }, { allowHalfOpen: true });
      for (let i = 0; i < 100; i++) {
        const client = connect(port, '127.0.0.1');
        client.end('ping');
        const answer = await readAnswer(client);
        client.destroy();
        expect(answer, `connection ${i}`).toBe('0');
      }
    }, 60_000);

    it('refuses a real loopback connection when the expected uid is not the owner', async () => {
      const otherUid = (process.getuid?.() ?? 0) + 1;
      const port = await startServer((socket) => {
        const allowed = peerAllowed({ remotePort: socket.remotePort as number, localPort: socket.localPort as number }, { uid: otherUid });
        socket.end(allowed ? '1' : '0');
      });
      const client = connect(port, '127.0.0.1');
      const answer = await readAnswer(client);
      client.destroy();
      expect(answer).toBe('0');
    });
  }
});
