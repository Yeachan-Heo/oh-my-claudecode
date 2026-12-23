// The fake DAP adapter that the DAP client tests run against: a Node script that speaks DAP over stdio. With
// `--port <n>` or `--socket <path>` it speaks the same protocol over a loopback port or a unix socket it listens on, after
// `--listen-after-ms <n>`; `--pre-connect-log-bytes <n>` writes that many bytes to stderr before it listens. `--pid-file
// <path>` records its pid, `--never-listen` stays alive without listening, `--exit-before-listen-ms <n>` exits
// before listening, and `--orphan-stdout-ms <n>` leaves a child holding stdout after the adapter exits (`--orphan-pid-file
// <path>` records that child's pid). Tests write it to a file and start it with node.
//
// Requests it handles: initialize (answers, then emits initialized), disconnect (answers, then exits), x-exit (answers,
// then exits at once), x-delayed (answers after 100 ms), x-invalid-frame (writes a framed JSON null, then answers),
// x-invalid-json (writes a framed invalid JSON body, then answers), x-reverse (answers, sends a reverse request, and emits
// reverse-answered with the success of its answer). Any other request is answered with an error.

export const FAKE_ADAPTER = String.raw`
import { spawn } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
const args = process.argv.slice(2);
if (process.env.FAKE_DAP_PID_FILE) require('node:fs').writeFileSync(process.env.FAKE_DAP_PID_FILE, String(process.pid));
if (args.includes('--keep-alive')) setInterval(() => {}, 1000);
// Stay alive on SIGTERM, as an adapter that has stopped answering DAP requests would: only SIGKILL ends it.
if (args.includes('--ignore-sigterm')) process.on('SIGTERM', () => undefined);
if (args.includes('--ignore-sigterm')) setInterval(() => {}, 1000);
const pidFile = option('--pid-file');
if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid));
if (args.includes('--stay-after-disconnect') || args.includes('--silent-disconnect')) setInterval(() => {}, 1000);
// A descendant that inherits stderr keeps the pipe open after this adapter exits.
const grandchildPidFile = option('--grandchild-pid-file');
if (grandchildPidFile !== undefined && !args.includes('--hand-off-socket')) {
  spawn(
    process.execPath,
    ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', grandchildPidFile],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
}
function option(name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}
function serve(input, output) {
  let buffer = Buffer.alloc(0);
  let nextSeq = 1;
  let reverseSeq = -1;
  function send(message) {
    const seq = nextSeq++;
    const body = JSON.stringify({ seq, ...message });
    output.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
    return seq;
  }
  function respond(request, body, message) {
    const response = { type: 'response', request_seq: request.seq, command: request.command, success: message === undefined, body };
    if (message !== undefined) response.message = message;
    send(response);
  }
  function emit(event, body) {
    send({ type: 'event', event, body: body ?? {} });
  }
  function handleRequest(request) {
    switch (request.command) {
      case 'initialize':
        respond(request, { supportsConfigurationDoneRequest: true });
        emit('initialized');
        if (args.includes('--hand-off-socket')) {
          spawn(
            process.execPath,
            ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', option('--grandchild-pid-file')],
            { stdio: ['ignore', input, 'inherit'] },
          );
          setTimeout(() => process.exit(0), 50);
          return;
        }
        if (args.includes('--close-connection')) {
          setTimeout(() => {
            input.destroy();
            if (output !== input) output.destroy();
          }, 50);
        }
        return;
      case 'disconnect':
        if (args.includes('--silent-disconnect')) return;
        respond(request, {});
        if (!args.includes('--stay-after-disconnect')) setTimeout(() => process.exit(0), 20);
        return;
      case 'x-exit':
        respond(request, {});
        process.exit(0);
        return;
      case 'x-delayed':
        setTimeout(() => {
          respond(request, {});
          emit('delayed-answered', {});
        }, 100);
        return;
      case 'x-invalid-frame':
        output.write('Content-Length: 4\r\n\r\nnull');
        respond(request, {});
        return;
      case 'x-invalid-json':
        output.write('Content-Length: 4\r\n\r\n{bad');
        respond(request, {});
        return;
      case 'x-invalid-header':
        output.write('X-Unknown: 1\r\n\r\n');
        respond(request, {});
        return;
      case 'x-reverse':
        respond(request, {});
        reverseSeq = send({ type: 'request', command: 'runInTerminal', arguments: {} });
        return;
      default:
        respond(request, undefined, 'unsupported request ' + request.command);
    }
  }
  input.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const match = /Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString());
      if (!match) return;
      const start = headerEnd + 4;
      const end = start + Number(match[1]);
      if (buffer.length < end) return;
      const message = JSON.parse(buffer.subarray(start, end).toString());
      buffer = buffer.subarray(end);
      if (message.type === 'response' && message.request_seq === reverseSeq) {
        emit('reverse-answered', { success: message.success });
      } else if (message.type === 'request') {
        handleRequest(message);
      }
    }
  });
}
const listenPort = option('--port');
const listenSocket = option('--socket');
const orphanStdoutMs = option('--orphan-stdout-ms');
if (orphanStdoutMs !== undefined) {
  const orphanPidFile = option('--orphan-pid-file');
  const orphanScript =
    (orphanPidFile !== undefined
      ? 'require("node:fs").writeFileSync(' + JSON.stringify(orphanPidFile) + ', String(process.pid)); '
      : '') + 'setTimeout(() => {}, ' + Number(orphanStdoutMs) + ')';
  spawn(process.execPath, ['-e', orphanScript], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.exit(0);
}
// Flush a startup log before listening, as a native adapter would: a pipe with no reader fills and blocks this write.
const startupLog = Number(option('--startup-log-bytes') ?? 0);
if (startupLog > 0) {
  const chunk = Buffer.alloc(64 * 1024, 'e');
  let left = startupLog;
  while (left > 0) {
    const size = Math.min(left, chunk.length);
    writeSync(2, size === chunk.length ? chunk : chunk.subarray(0, size));
    left -= size;
  }
}
const exitBeforeListenMs = option('--exit-before-listen-ms');
if (args.includes('--never-listen')) {
  // Start, write the pid, and stay up without ever accepting a connection.
  setInterval(() => {}, 1000);
} else if (exitBeforeListenMs !== undefined) {
  setTimeout(() => process.exit(1), Number(exitBeforeListenMs));
} else if (listenPort !== undefined || listenSocket !== undefined) {
  const listen = () => {
    setTimeout(() => {
      const server = createServer((socket) => serve(socket, socket));
      if (listenPort !== undefined) server.listen(Number(listenPort), '127.0.0.1');
      else server.listen(listenSocket);
    }, Number(option('--listen-after-ms') ?? 0));
  };
  const preConnectLogBytes = Number(option('--pre-connect-log-bytes') ?? 0);
  if (preConnectLogBytes > 0) process.stderr.write('x'.repeat(preConnectLogBytes), listen);
  else listen();
} else {
  serve(process.stdin, process.stdout);
}
`;
