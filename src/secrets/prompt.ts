import { StringDecoder } from 'node:string_decoder';

/**
 * Reads one line typed on a terminal without echo. Raw mode is on before the label is written, so a typed character is never
 * shown. Rejects when stdin is not a terminal (the caller then asks for --value-file), on Ctrl-C, on a value of more than one line, and when the terminal ends or
 * fails before the line does.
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
    // Inside a key sequence: after ESC, inside ESC [ (it ends at a final byte), or after ESC O. The sequences of the arrow keys,
    // Delete and the bracketed paste markers are dropped whole, also when one arrives split over two data events.
    let sequence: 'none' | 'esc' | 'csi' | 'ss3' = 'none';
    let done = false;
    // A multibyte character can arrive split across two data events; the decoder keeps the partial bytes until the rest arrives.
    const decoder = new StringDecoder('utf8');
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      input.removeListener('error', onError);
      try {
        input.setRawMode(wasRaw);
      } catch {
        // The terminal is already gone; the value is still returned or the error still reported below.
      }
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = (): void => finish(new Error('the terminal ended before the value was entered'));
    const onError = (error: Error): void => finish(error);
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const characters = Array.from(text);
      for (let index = 0; index < characters.length; index += 1) {
        const character = characters[index];
        if (sequence === 'esc') {
          if (character === '[') {
            sequence = 'csi';
            continue;
          }
          if (character === 'O') {
            sequence = 'ss3';
            continue;
          }
          // ESC and a letter is one key (Alt plus the letter): dropped. ESC then Enter, Ctrl-C or Ctrl-D is a key of its own.
          sequence = 'none';
          if (character !== '\r' && character !== '\n' && character !== '\u0003' && character !== '\u0004') continue;
        } else if (sequence === 'ss3') {
          sequence = 'none';
          continue;
        } else if (sequence === 'csi') {
          if (character >= '@' && character <= '~') sequence = 'none';
          continue;
        }
        if (character === '\u001b') {
          sequence = 'esc';
          continue;
        }
        if (character === '\r' || character === '\n' || character === '\u0004') {
          // The line ends here. Only the \n of a \r\n pair may follow it in the same data event: more text is a multi-line value.
          // A bracketed paste ends with ESC [ 201 ~, and a value pasted with its Enter ends with a line end: neither is more text.
          const rest = characters.slice(index + 1).join('').replace(/\u001b\[201~/g, '').replace(/(\r\n|\r|\n)+$/, '');
          return finish(rest === '' ? undefined : new Error('the value has more than one line: pass a multi-line value with --value-file'));
        }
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
    input.once('end', onEnd);
    input.once('close', onEnd);
    input.once('error', onError);
    input.resume();
  });
}
