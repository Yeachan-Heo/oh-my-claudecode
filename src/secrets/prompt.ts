/**
 * Reads one line typed on a terminal without echo. Raw mode is on before the label is written, so a typed character is never
 * shown. Rejects when stdin is not a terminal (the caller then asks for --value-file), and on Ctrl-C.
 */
export function readHiddenValue(
  label: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stderr,
): Promise<string> {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.reject(new Error('stdin is not a terminal: pass the value with --value-file'));
  }
  return new Promise<string>((resolve, reject) => {
    const wasRaw = input.isRaw === true;
    let value = '';
    const finish = (error?: Error): void => {
      input.removeListener('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\r' || character === '\n' || character === '\u0004') return finish();
        if (character === '\u0003') return finish(new Error('cancelled'));
        if (character === '\u007f' || character === '\b') {
          value = Array.from(value).slice(0, -1).join('');
          continue;
        }
        if (character < ' ') continue;
        value += character;
      }
    };
    input.setRawMode(true);
    output.write(`${label}: `);
    input.on('data', onData);
    input.resume();
  });
}
