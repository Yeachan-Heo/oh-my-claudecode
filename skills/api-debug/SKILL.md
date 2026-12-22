---
name: api-debug
description: Diagnose a failing HTTP or GraphQL API call layer by layer, from connectivity to semantics, with redacted evidence. Manual only; tokens come from an environment variable and are never pasted into chat.
disable-model-invocation: true
---

# API Debug

Use this when a call to an HTTP or GraphQL API fails, returns the wrong data, or behaves differently across environments. Work from the bottom layer up. Each layer either passes or names the failure; stop at the first failing layer.

## Ground rules

- The token lives in an environment variable. Read it as `"$API_TOKEN"` in commands. Never write a literal token into a command, file, log, or message.
- Redact before you quote. Replace the host's path secrets, cookies, and personal data with `<redacted>` and say what was replaced.
- Read-only requests first. Use `GET` or `HEAD` until the failure is understood. A `POST`, `PUT`, `PATCH`, or `DELETE` against a live system needs the operator's go-ahead.
- Record the exact command, the time, the status, and the request ID header the server returns.

## Layer 1: connectivity

Confirm DNS and the TCP port before blaming the application.

```bash
nslookup api.example.test
curl -sS -o /dev/null -w '%{http_code} %{time_total}s\n' --connect-timeout 5 https://api.example.test/health
```

A DNS failure or a refused connection is not an application bug. Check the proxy environment variables (`HTTPS_PROXY`, `NO_PROXY`) before going further.

## Layer 2: timeouts

Set explicit timeouts on every probe. `--connect-timeout` bounds the handshake, `--max-time` bounds the whole call. A call with no bound hides a hang as a slow success.

## Layer 3: TLS

```bash
openssl s_client -connect api.example.test:443 -servername api.example.test -verify_hostname api.example.test -verify_return_error </dev/null 2>&1 | grep -E 'verify|Verify return code'
openssl s_client -connect api.example.test:443 -servername api.example.test </dev/null 2>/dev/null | openssl x509 -noout -subject -issuer -enddate -ext subjectAltName
```

Check the certificate name, the issuer chain, and the expiry date. An expired or mismatched certificate is a TLS failure; do not add `-k` to the curl command to get past it. Report it.

## Layer 4: authentication

Decode the token's claims without verifying its signature, only to read `exp`, `aud`, `iss`, and `scope`. Verification belongs to the server.

```bash
printf '%s' "$API_TOKEN" | cut -d. -f2 | tr '_-' '/+' | base64 -d 2>/dev/null | jq '{exp,iat,aud,iss,scope,scp}'
```

Pad the segment with `=` if `base64` complains. The filter needs `jq` and prints only the technical claims; the rest of the payload, which may name a person, stays out of the output. An expired `exp` explains a 401 without any code change.

Send the token with the header form the API documents, reading the value from the variable:

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" -H "Accept: application/json" https://api.example.test/v1/me
```

## Layer 5: request format

Compare what you sent with the documented contract: method, path, query encoding, `Content-Type`, body schema, and required headers. Capture the request with `curl -v` and redact the credential headers and token query parameters in the same pipeline, so the live token never reaches a file:

```bash
curl -sS -v -o /dev/null -H "Authorization: Bearer $API_TOKEN" -H "Accept: application/json" https://api.example.test/v1/me 2>&1 | sed -E -e 's/(authorization|cookie|x-api-key|api-key|x-auth-token|private-token): .*/\1: <redacted>/I' -e 's/([?&](access_token|token|api_key|apikey)=)[^& ]*/\1<redacted>/Ig' > request.txt
```

If the API sends the token in another header or parameter, add its name to the pattern before the run.

## Layer 6: response parsing

Check the status line, then the `Content-Type`, then the body. A JSON endpoint that returns HTML is usually a proxy or login page. Validate the body against the contract the client expects: required keys, types, and enum values.

## Layer 7: semantics

Only now ask whether the answer is right. Compare with a known-good record, check ordering, pagination, time zones, and idempotency. For status-specific causes, see [status playbook](references/status-playbook.md). For GraphQL, see [GraphQL and templates](references/graphql-and-templates.md).

## Checklist

1. Name the failing layer and the command that proves it.
2. Confirm the fix at that layer with the same command, then rerun the lower layers to show nothing else broke.
3. Write a regression test against the recorded response shape, not against a live host.
4. Report: finding, repro command with the token variable, root cause, fix, and what remains unverified.

## Boundaries

- No live writes without the operator's go-ahead.
- No token, cookie, or personal data in logs, state files, issues, or the conversation.
- Do not disable TLS verification, relax the contract validator, or retry a non-idempotent call to make a test pass.
