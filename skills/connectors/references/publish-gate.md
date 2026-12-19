# Publish gate

## Consent file

Default path: `<OMC state root>/connectors/consent.json`, or `--consent <path>`. Written by the owner, not by an agent.

```json
{
  "approved_by": "owner",
  "channel": "github",
  "account": "<account that will post>",
  "scope": "<what this consent covers>",
  "approved_at": "2026-12-18T10:00:00Z"
}
```

No consent file means publication is refused and nothing is recorded.

## Draft file

```json
{
  "body": "<exact text to publish>",
  "channel": "github",
  "account": "<account that will post>",
  "sources": ["<source URL>"],
  "stop_conditions": ["<condition that stops the post>"]
}
```

The draft's channel and account must equal the consent's. A mismatch is refused.

## Audit log

`publish-gate` appends one JSON line per accepted draft to `<OMC state root>/connectors/audit.jsonl`: time, channel, account, body, sources, stop conditions, consent scope and consent time. The user or the channel tool publishes afterwards; OMC does not.

Source: loopx value-connectors (Apache-2.0), docs/agent-reach-ops-source-map.md (publish record fields).
