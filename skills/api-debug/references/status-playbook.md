# Status playbook

Read this when layer 6 or 7 of [api-debug](../SKILL.md) shows a status code. Each entry names what the code usually means, what to check first, and what not to do. The server's error body and request ID decide; the code only narrows the search.

Source for the layering and the status list: hermes-agent/optional-skills/software-development/rest-graphql-debug/SKILL.md (MIT, Nous Research), rewritten for this skill.

## 401 Unauthorized

- Meaning: the server does not accept the credential it received.
- Check first: the variable is set and non-empty (`test -n "$API_TOKEN"`); the token is not expired (decode `exp`, see layer 4); the scope and audience match the endpoint.
- Do not: retry in a loop, or log the token to see what was sent.

## 403 Forbidden

- Meaning: the credential is valid, but this identity may not do this action.
- Check first: the scope or role the endpoint requires; whether the resource belongs to another tenant.
- Do not: treat 403 as a bug in the client until the permission model is read.

## 404 Not Found

- Meaning: the path or the resource ID is not found, or the server hides the resource from this caller.
- Check first: the path and version prefix; the ID's environment (a staging ID on production); trailing slashes and redirects (`curl -sSI` shows `Location`).
- Do not: assume the resource was deleted before checking the list endpoint.

## 409 Conflict

- Meaning: the request conflicts with current state, such as a duplicate key or a stale version.
- Check first: a version or ETag field; an idempotency key that was reused with a different body.
- Do not: force the write through by dropping the version check.

## 422 Unprocessable Content

- Meaning: the body is well formed but fails validation.
- Check first: the error body lists fields; compare each with the schema for types, required keys, and enum values.
- Do not: loosen the client validator to match the failing request.

## 429 Too Many Requests

- Meaning: rate limit reached.
- Check first: the `Retry-After` header in seconds or as a date. Honor it.
- Backoff when `Retry-After` is absent: start at 1 s, double per attempt, add jitter, cap the total wait, and stop after a small number of attempts. Report the attempts.
- Do not: retry a non-idempotent write in the same loop.

## 5xx

- Meaning: the server failed. A 502 or 504 often means a proxy or upstream timeout.
- Check first: the request ID header; whether the failure repeats with a read-only call; whether the status page reports an incident.
- Do not: retry writes without an idempotency key.

## Pagination

- Check whether the response has `next`, `Link`, or a cursor. Follow the cursor until it ends; a client that reads only the first page reports missing data.
- Check the page size limits and whether the cursor is opaque. Do not construct cursors by hand.

## Idempotency

- Safe methods (`GET`, `HEAD`, `OPTIONS`) can be retried freely.
- `PUT` and `DELETE` should be idempotent by contract; verify with the same call twice in a test environment.
- `POST` needs an idempotency key header when the API offers one. Without it, a retry after a timeout can create a duplicate.

## Correlation IDs

- Record the request ID the server returns, and send your own ID in the request if the API accepts one. Quote the ID in the report so the operator can find the server log.

## Contract validation

- Validate each response against the documented schema in a test, using recorded fixtures. Fail on unknown required fields and on type changes.
- Keep fixtures free of tokens and personal data.
