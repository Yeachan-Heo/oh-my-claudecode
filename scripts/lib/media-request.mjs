// Failure classification of one provider request, shared by the fal, gateway and Letta adapters. A failed start carries two
// flags that the worker reads: `paid` says the provider may already have created the job, so no other provider is tried;
// `retryable` says the same request may be sent again. A failure with neither flag passes the job to the next provider.

const NO_CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const MAX_CAUSE_DEPTH = 5;

/** The error codes of a failure and of its causes: fetch puts the socket error in `cause`. */
function errorCodes(error) {
  const codes = [];
  let current = error;
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current.code === 'string') codes.push(current.code);
    current = current.cause;
  }
  return codes;
}

/**
 * A request that got no reply. A refused connection, a host that was not found or a connect timeout means nothing was
 * sent. Any other failure of the connection (a reset, a timeout after the connection was made) may have created the job.
 * The message names neither the URL nor the key.
 */
export function transportFailure(message, error) {
  const notSent = errorCodes(error).some((code) => NO_CONNECTION_CODES.has(code));
  return Object.assign(new Error(message), { noReply: true, retryable: false, paid: !notSent });
}

/**
 * A reply whose status is not 2xx. A 429 is refused for now and may be sent again after the Retry-After in seconds (an HTTP
 * date is ignored). A 3xx answers a POST that does not follow redirects (redirect: 'manual'), and a 5xx may have created the
 * job: both end the job here. Any other 4xx is a refusal: nothing was created.
 * The message carries the status only.
 */
export function statusFailure(message, response) {
  const seconds = Number(response.headers.get('retry-after'));
  return Object.assign(new Error(message), {
    status: response.status,
    retryable: response.status === 429,
    paid: (response.status >= 300 && response.status < 400) || response.status >= 500,
    retryAfterMs: seconds > 0 ? seconds * 1000 : undefined,
  });
}
