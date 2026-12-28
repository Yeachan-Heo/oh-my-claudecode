# GraphQL, report templates, and leak checks

Source: hermes-agent/optional-skills/software-development/rest-graphql-debug/SKILL.md (MIT, Nous Research), adapted.

## GraphQL returns errors with HTTP 200

GraphQL often answers HTTP 200 even when the operation failed. The failure lives in the `errors` array of the JSON body. A check that looks only at the status code reports success for a broken query.

Check every response in this order:

1. Parse the JSON body. A non-JSON body on 200 is a proxy or login page.
2. If `errors` is present and non-empty, the operation failed or partly failed. Read each entry's `message`, `path`, and `extensions.code`.
3. Only then read `data`. A partial result can have `data` with some fields set to `null` and `errors` naming the nulls.

```bash
curl -sS -X POST https://api.example.test/graphql \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_TOKEN" \
  -d '{"query":"{ viewer { id } }"}' | jq '{data, errors}'
```

Print `errors` next to `data` every time. Do not summarize a 200 as success until the `errors` field has been read.

Other GraphQL checks: introspection is often disabled in production; use the schema the team publishes. Deep queries and large selections can hit a complexity limit that returns `errors` with a code, not an HTTP status.

## Report template

```
Finding: <one sentence: what is wrong, observed at which layer>
Repro: <the smallest command; the token appears only as $API_TOKEN>
Root Cause: <the mechanism, with the file or server component, or "not proven">
Fix: <the change, or the request to the provider, with the expected result>
Evidence: <status, request ID, redacted excerpt>
Unverified: <what this did not check>
```

For a provider-side defect, send the same template to the provider with the request ID and the redacted excerpt. Do not include the token or personal data.

## Regression test template

Record one response per case as a fixture with secrets removed. The test replays the fixture through the client and asserts on the parsed result:

- the status-to-error mapping for 401, 403, 404, 409, 422, 429, and 5xx (see [status playbook](status-playbook.md));
- a 200 GraphQL response whose body carries `errors` is reported as a failure;
- a paginated response is read to its last page;
- `Retry-After` is honored when present.

Keep the test offline. It must not call the live host.

## Leak checklist

Before any artifact leaves the machine, check:

- no token in a URL, because a query string ends up in access logs and proxy caches; send credentials in a header variable instead;
- no personal data in error messages you quote; replace names, emails, and addresses with `<redacted>`;
- no cookies, session IDs, or signed URLs in fixtures;
- no full request bodies that contain customer data;
- the shell history and the transcript do not hold a literal secret: use `read -s` or the environment, not a pasted value.
