/* global process */
// The one rule that decides whether memory leaves this machine through an external service. Every sender of memory content asks
// a MemoryEgress object before it opens a connection: the judge, the reranker, the embedding vectors, the Hindsight client, the
// background model and the remote event spool. The switch is read from the files at each send, never cached.
import { externalLlmDisabled } from './external-llm.mjs';
import { isLoopbackJevEndpoint } from './jev-endpoint.mjs';

export class MemoryEgressRefused extends Error {}

/**
 * The egress object of one memory: `facts` are collected by the caller (the working directory, the top of its git checkout, the
 * session state anchor, the memory root, the memory root of the location, and any extra directories). The security switch applies
 * when it is set for any of these directories, for CLAUDE_PROJECT_DIR, or for the user configuration. A location that is not known
 * (`locationUnknown`) is disabled as well.
 */
export function createMemoryEgress(facts) {
  const { env } = facts;
  const dirs = [...new Set([facts.cwd, facts.gitTop, facts.anchor, facts.root, facts.memoryRoot, ...(facts.extraDirs ?? [])]
    .filter(dir => typeof dir === 'string'))];
  const send = facts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  // Read at each call: a switch written after the object was created applies to the next send.
  const disabledNow = () => facts.locationUnknown || dirs.some(dir => externalLlmDisabled(dir, env));

  // Under the switch only a literal loopback address, and only when the caller allows loopback, may be reached.
  const blocked = (off, url, loopback) => off && !(loopback === 'allow' && isLoopbackJevEndpoint(url));

  return {
    disabled: disabledNow,
    refuses(url, loopback) {
      return blocked(disabledNow(), url, loopback);
    },
    async fetch(url, init, loopback) {
      const off = disabledNow();
      if (blocked(off, url, loopback)) {
        throw new MemoryEgressRefused('Memory egress refused: security.disableExternalLLM applies, or the memory location is unknown.');
      }
      // Under the switch a loopback request may not be redirected to a remote address.
      return send(url, off ? { ...init, redirect: 'error' } : init);
    },
  };
}
