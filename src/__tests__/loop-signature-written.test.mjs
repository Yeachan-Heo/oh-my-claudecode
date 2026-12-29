import { describe, expect, it } from 'vitest';
import { callSignature } from '../../scripts/tool-loop-warning.mjs';
import { commandAsWritten } from '../../scripts/lib/secret-substitute.mjs';

describe('loop signature of a command with secret markers', () => {
  it('reads the variable of an env read inside double quotes as the marker the model wrote', () => {
    const written = 'curl -H "Authorization: Bearer {{omc-secret:API_KEY}}" https://example.com';
    const rewritten = 'OMC_SECRET_API_KEY="$(omc secret get API_KEY --nonce abc_DEF-123)" && {\ncurl -H "Authorization: Bearer ${OMC_SECRET_API_KEY}" https://example.com\n}';
    expect(commandAsWritten(rewritten)).toBe(written);
    expect(commandAsWritten(written)).toBe(written);
  });

  it('reads a bare env marker, quoted by the rewrite, as the bare marker', () => {
    const rewritten = 'OMC_SECRET_API_KEY="$(omc secret get API_KEY --nonce N1)" && {\ncurl "${OMC_SECRET_API_KEY}" https://example.com\n}';
    expect(commandAsWritten(rewritten)).toBe('curl {{omc-secret:API_KEY}} https://example.com');
  });

  it('takes the proxy wrapper of a protected marker off and reads its variables as markers', () => {
    const rewritten = "omc secret proxy --names DB_PASS -- bash -c 'psql ${DB_PASS}'";
    expect(commandAsWritten(rewritten)).toBe('psql {{omc-secret:DB_PASS}}');
  });

  it('reads the reads of a 1Password item and of a protected marker inside the proxy wrapper back as markers', () => {
    const rewritten = "omc secret proxy --names DB_PASS -- bash -c 'OMC_OP_TOKEN=\"$(omc secret get TOKEN --nonce N1)\" && {\npsql ${DB_PASS} \"${OMC_OP_TOKEN}\"\n}'";
    expect(commandAsWritten(rewritten)).toBe('psql {{omc-secret:DB_PASS}} {{omc-secret:TOKEN}}');
  });

  it('leaves a command without markers as it is', () => {
    expect(commandAsWritten('ls -la')).toBe('ls -la');
  });

  it('gives a rewritten call the signature of the call as written, whatever the nonce', () => {
    const written = { command: 'curl {{omc-secret:API_KEY}} https://example.com' };
    const rewrittenWith = (nonce) => ({ command: `OMC_SECRET_API_KEY="$(omc secret get API_KEY --nonce ${nonce})" && {\ncurl "\${OMC_SECRET_API_KEY}" https://example.com\n}` });
    const first = rewrittenWith('N1');
    const second = rewrittenWith('N2');
    expect(callSignature('Bash', first)).toBe(callSignature('Bash', written));
    expect(callSignature('Bash', second)).toBe(callSignature('Bash', written));
  });

  it('keeps different markers apart', () => {
    expect(callSignature('Bash', { command: 'echo {{omc-secret:A_KEY}}' }))
      .not.toBe(callSignature('Bash', { command: 'echo {{omc-secret:B_KEY}}' }));
  });
});
