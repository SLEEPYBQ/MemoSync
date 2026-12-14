# Verifying a custom model gateway

Use MemoSync's existing model connections; no built-in vendor or memory-provider
change is required. A recipe describes configuration, not completed live testing.

## Connection recipe

1. Add a model connection with a descriptive name and store its API key through
   the existing credential flow. Never put the key in exported fixtures or docs.
2. Select the endpoint protocol explicitly. For [A2Agent](https://a2agent.me/),
   OpenAI Chat uses `https://api.a2agent.me/v1`; Anthropic Messages uses
   `https://api.a2agent.me`. Treat Responses as a separate endpoint and verify it
   independently; Chat success does not establish Responses success.
3. Add the exact ID advertised by that endpoint and select the connection/model
   for the intended engine. Do not substitute an engine subscription credential.
4. Begin with synthetic text and no real memory or repository contents. Test the
   selected connection before asking the engine to use it.

## Reproducible report

Record the MemoSync commit, engine version, protocol, exact model ID and date.
Check text streaming, tool invocation followed by a tool-result continuation,
cancellation and invalid-key errors separately. For a translated protocol, also
record that the engine used MemoSync's gateway rather than a native endpoint.
Do not expose upstream credentials in logs or child-process configuration.

The existing offline regression entry points are:

```sh
bun test src/server/model-access/gateway/translation.test.ts src/server/model-access/gateway/gateway.test.ts
```

They use synthetic fixtures and do not establish live upstream compatibility.
`scripts/smoke-protocol-gateway.ts` additionally exercises a bundled CLI against a
loopback fake upstream; it also is not a live provider result. Include actual
pass/fail results and limitations rather than marking an unrun capability tested.

A2Agent is an example endpoint, not a default provider or project endorsement.

## Initial connection-helper result: 2026-12-14

At MemoSync `97eeb5ac144be06d0b1e118f16fd88ecff90d44d`, the project's own
`testEndpoint` function returned success for `deepseek-v4-flash` with
`openai-chat`, `openai-responses` and `anthropic-messages` against the endpoints
above. Its invalid Chat API-key check returned `unauthorized`. The existing
translation/gateway tests passed (86 tests, Bun 1.4.5).

These are connection-helper and offline fixture results only. No bundled-engine
session, live streaming/tool continuation, UI workflow or other model was
verified, so none is marked supported by this report.
