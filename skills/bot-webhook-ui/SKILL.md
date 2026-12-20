---
name: bot-webhook-ui
description: Build a small local page with one button that sends one confirmed action to a bot's webhook. Use only when the user names the provider, the routine and the callers.
disable-model-invocation: true
---

# Bot Webhook UI

A page with one button. The button sends one JSON action to a webhook that the server already holds.

## Before building

Collect these from the user. Do not guess any of them:

1. Provider: the service that exposes the incoming webhook.
2. Routine: the authorized routine the webhook starts.
3. Callers: who may trigger it.
4. Payload fields: the exact field names the server accepts.
5. Acknowledgment: what the provider returns when it received the action.
6. Harmless test case: an action that changes nothing real.

A request for a page is not consent to run the routine, use real data, listen on a network interface, or deploy. Ask for each of those separately.

## Secrets

- The endpoint comes from server configuration. Never invent or guess one.
- The sender key lives in the server's secret store. It never appears in chat, files, addresses, client resources, commands or logs.
- Never put a key or token in a URL query string.

## Design

- The browser sends the action only to a same-origin endpoint.
- A request with a wrong Origin gets a 4xx from the server.
- The server checks the request against an allowlist of payload fields and drops every other field.
- The payload is one JSON object.
- Timeout: eight-second limit per request.
- Delivery: one outbound attempt, no automatic retry.
- A request that fails before it is sent is reported as failed.
- A request that times out after it was sent is reported as unknown delivery, not as failed. The user decides whether to repeat it.
- The preview listens on loopback only.
- Private network access, such as a tailnet, needs explicit user consent and one named interface. Never bind to all interfaces.

## Test

1. Serve the preview on loopback.
2. Click the button through a browser-control MCP server the user has configured, or through Chrome with Claude Code. If neither is available, mark the click test unverified.
3. Send one harmless sample. Confirm that the acknowledgment arrived.
4. Check the refusal path locally. A request with a wrong Origin gets a 4xx from the server, and an extra payload field is dropped, so the outbound body must not contain it. A request past the eight-second limit is reported as unknown delivery, not as a server rejection.

Report what was sent, what was acknowledged, and what remains unverified. A page that renders is not proof of delivery.

## Needs from the user

- A provider with an incoming webhook.
- An authorized routine behind that webhook.
- The sender key, stored in the server's secrets.
