import { StringDecoder } from 'node:string_decoder';
const BRACKETED_PASTE_ON = '\u001b[?2004h';
const BRACKETED_PASTE_OFF = '\u001b[?2004l';
const MULTI_LINE = 'the value has more than one line: pass a multi-line value with --value-file';
// The silence after which a refused paste is given up when its end marker never comes. A paste that keeps arriving is read to the end.
const PASTE_END_WAIT_MS = 1000;
/**
 * Reads one line typed on a terminal without echo. Raw mode is on before the label is written, so a typed character is never
 * shown. Rejects when stdin is not a terminal (the caller then asks for --value-file), on Ctrl-C, on a value of more than one line,
 * and when the terminal ends or fails before the line does. Bracketed paste is on while the value is read and off when it ends, however
 * it ends, so a paste of several lines is refused even when its reads are split. A terminal without bracketed paste cannot tell a paste
 * from typing: a paste that arrives in one read is then refused, and one split over reads keeps its first line.
 * A refused paste is read to its end marker, so the rest of it never reaches the shell; Ctrl-C still ends the read at once.
 */
export function readHiddenValue(label, input = process.stdin, output = process.stderr) {
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
        return Promise.reject(new Error('stdin is not a terminal: pass the value with --value-file'));
    }
    return new Promise((resolve, reject) => {
        const wasRaw = input.isRaw === true;
        let value = '';
        // Inside a key sequence: after ESC, inside ESC [ (it ends at a final byte), or after ESC O. The sequences of the arrow keys,
        // Delete and the bracketed paste markers are dropped whole, also when one arrives split over two data events.
        let sequence = 'none';
        let csiParams = '';
        // Inside a bracketed paste (ESC [ 200 ~ up to ESC [ 201 ~) and whether a line end has come in it. Both carry across data events.
        let pasting = false;
        let pasteLineBreak = false;
        let pasteRefused = false;
        let idle;
        let done = false;
        // A multibyte character can arrive split across two data events; the decoder keeps the partial bytes until the rest arrives.
        const decoder = new StringDecoder('utf8');
        const finish = (error) => {
            if (done)
                return;
            done = true;
            if (idle !== undefined)
                clearTimeout(idle);
            input.removeListener('data', onData);
            input.removeListener('end', onEnd);
            input.removeListener('close', onEnd);
            input.removeListener('error', onError);
            try {
                input.setRawMode(wasRaw);
            }
            catch {
                // The terminal is already gone; the value is still returned or the error still reported below.
            }
            input.pause();
            output.write(`${BRACKETED_PASTE_OFF}\n`);
            if (error)
                reject(error);
            else
                resolve(value);
        };
        const onEnd = () => finish(new Error('the terminal ended before the value was entered'));
        const onError = (error) => finish(error);
        const onData = (chunk) => {
            if (idle !== undefined) {
                clearTimeout(idle);
                idle = undefined;
            }
            const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
            const characters = Array.from(text);
            for (let index = 0; index < characters.length; index += 1) {
                const character = characters[index];
                if (sequence === 'esc') {
                    if (character === '[') {
                        sequence = 'csi';
                        csiParams = '';
                        continue;
                    }
                    if (character === 'O') {
                        sequence = 'ss3';
                        continue;
                    }
                    // ESC and a letter is one key (Alt plus the letter): dropped. ESC then Enter, Ctrl-C or Ctrl-D is a key of its own.
                    sequence = 'none';
                    if (character !== '\r' && character !== '\n' && character !== '\u0003' && character !== '\u0004')
                        continue;
                }
                else if (sequence === 'ss3') {
                    sequence = 'none';
                    continue;
                }
                else if (sequence === 'csi') {
                    if (character >= '@' && character <= '~') {
                        sequence = 'none';
                        if (character === '~' && csiParams === '200') {
                            pasting = true;
                            pasteLineBreak = false;
                        }
                        else if (character === '~' && csiParams === '201' && pasting) {
                            pasting = false;
                            if (pasteRefused)
                                return finish(new Error(MULTI_LINE));
                            // A line end just before the end of the paste is the end of the value: the value was pasted with its Enter.
                            if (pasteLineBreak)
                                return finish();
                        }
                        csiParams = '';
                    }
                    else {
                        csiParams += character;
                    }
                    continue;
                }
                if (character === '\u001b') {
                    sequence = 'esc';
                    continue;
                }
                if (character === '\r' || character === '\n' || character === '\u0004') {
                    // Inside a paste a line end is a line break of the pasted text: text after it refuses the paste, its end accepts it.
                    if (pasting) {
                        pasteLineBreak = true;
                        continue;
                    }
                    // The line ends here. Only the \n of a \r\n pair may follow it in the same data event: more text is a multi-line value.
                    const rest = characters.slice(index + 1).join('').replace(/\u001b\[201~/g, '').replace(/(\r\n|\r|\n)+$/, '');
                    return finish(rest === '' ? undefined : new Error(MULTI_LINE));
                }
                if (character === '\u0003')
                    return finish(new Error('cancelled'));
                // Text after a line break of a paste refuses it. The paste is still read to its end marker.
                if (pasteLineBreak) {
                    pasteRefused = true;
                    continue;
                }
                if (character === '\u007f' || character === '\b') {
                    value = Array.from(value).slice(0, -1).join('');
                    continue;
                }
                if (character < ' ')
                    continue;
                value += character;
            }
            if (pasteRefused)
                idle = setTimeout(() => finish(new Error(MULTI_LINE)), PASTE_END_WAIT_MS);
        };
        input.setRawMode(true);
        output.write(`${BRACKETED_PASTE_ON}${label}: `);
        input.on('data', onData);
        input.once('end', onEnd);
        input.once('close', onEnd);
        input.once('error', onError);
        input.resume();
    });
}
