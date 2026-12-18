# MemoSync memory branches

MemoSync uses native branches where available. Devin Local and OMP use manual review unless the user explicitly enables a separate analysis model. It does not require a DeepSeek sidecar key.

## Interaction contract for harness adapters

Keep the four points of intervention in [MemoSync, sections 4.1-4.5 and Figure 9](https://arxiv.org/html/2611.24165v1#S4).
An adapter changes how a turn reaches a runtime, not what a decision in the UI means.

| Stage | What must survive a change of transport |
| --- | --- |
| Evolution | Candidate, transfer and change reviews stay ordered, even when prepared in parallel. Apply decisions before selecting the working set. |
| Selection | Preserve the scope, expected use and final user selection, including an empty selection. An engine may not expand that selection during startup. |
| Execution | Keep citations attached to the streamed reply. A correction on an interrupted run applies to that continuation; it is not a standing instruction. |
| Impact | Audit the same versioned set against the completed turn. Keep self-reports distinct from audit findings, preserve evidence links and carry next-run enforcement forward. |

The Memory Board and per-turn Memory Record remain the places to inspect and correct this state. Keep the existing confirmation and automatic modes, including review-only restrictions. A missing runtime capability must not produce a simulated citation, successful recovery or audit verdict.

For a normal turn, send each selected short form through **one** channel. The runtime manifest can reference the same IDs and revisions without repeating the text. A standalone context restore has no accompanying memory block and needs its own payload. A preview decision, submission to an adapter, native acknowledgement and evidence of use are distinct. Only the matching native acknowledgement may advance a context baseline.

## Turn lifecycle

1. `AgentCoordinator` starts C (candidate extraction and routing), T (portable-rule extraction, relevance, localization and landing), and M (conflict, redundancy and staleness) together against the same main-session handle and project snapshot.
2. The UI presents Candidate, Transfer and Change reviews sequentially. Candidate decisions continue both T and M. Transfer decisions continue M. Follow-ups resume each original child session and merge stable-ID proposal deltas, including accepted edits, discarded candidates, acknowledged relations and declined transfers.
3. Approved changes are persisted by the existing memory store and review routes. Version and dependency checks reject obsolete results. A separate W conversation selects working memory from the updated store and supplies each item's expected use. Manual planning and natural-language adjustments continue W. Provider failure is displayed as a failed selection with retry controls.
4. Confirmed memories form the main Memory Block. Claude receives a selected boot snapshot and later deltas. Codex appends the selected block, expected uses and enforced items as a native developer message through `thread/inject_items`, awaiting acknowledgement at the idle boundary before `turn/start`. Native/configured developer instructions and collaboration modes remain intact. Pi receives the block prepended to the prompt. OpenCode keeps stable system instructions and sends changing memory in normal text prompt parts, retaining native conversation history. Detail tools are restricted to that turn's confirmed IDs. Memory reasoning never enters the main transcript.
5. After successful execution, A runs independently of the main turn, using a native fork where supported or the configured isolated analysis path. It audits every injected item against the actual delivered memory snapshot and this turn's reply, tool calls and results. The existing persisted labels map to **Shaped**, **Not applicable**, **No visible effect**, and **Violated**. Malformed or incomplete audit output is a failed audit, not a fabricated verdict. Version checks discard verdicts for memories edited during auditing.
6. A tool-based verdict may contain a validated `toolId` and quote. **Where used** reveals the virtualized transcript row, expands its tool group and body, and highlights that evidence. The citation parser and citation rendering are unchanged. Interruption and correction are available across all seven adapters. Audit actions require a supported chat and a memory in its current visible pool. Devin Local and OMP also require an active analysis grant. The chat and Memory Record count the same four verdicts after user corrections. A pending or discarded audit is not an empty audit.

Read-only branches retain file search and file reading; Claude branches also get bounded read-only shell inspection, while Pi branches expose read-only file tools with no shell at all. They cannot edit the project or commit speculative memory changes. Claude branches load no inherited MCP servers, hooks or plugins. Codex branches read the effective configuration, disable each configured MCP server through per-thread overrides, and disable native subagents and web search; failure to establish these restrictions blocks startup. These overrides do not edit the user's CLI configuration. Cancelling preparation aborts the provider calls and prevents late branch results from advancing a cancelled turn.

## Analysis budgets

Each branch request has a 120-second deadline and a bounded allowance. These limits apply to C/T/M/W/A and auxiliary memory analysis, independently of the main coding agent.

| Request | Model/visible step limit | Read-tool allowance |
| --- | ---: | ---: |
| Initial analysis | 6 | 4 |
| Review or working-memory adjustment | 3 | 1 |
| One schema-only correction | 2 | 0 |

Claude enforces the model-turn limit through SDK `maxTurns` and checks every read call before permission, including parallel calls. Its `StructuredOutput` completion tool does not consume the read allowance. Codex has no native model-turn limit in the app-server interface: MemoSync counts distinct streamed tool calls and completed assistant messages as visible steps, then interrupts and closes on overflow. A native Codex command may already have started when its event arrives, and hidden provider retries are not visible to this counter. The read-only sandbox and deadline remain in force.

Review messages reuse saved analysis rather than restarting project exploration. Only one schema correction is permitted; a second malformed result fails. Budget or provider failures remain visible instead of producing fabricated empty proposals or audit verdicts. Structured output is checked locally against its JSON schema for every engine. A single unambiguous JSON object can be recovered from surrounding prose or a code fence; multiple competing objects fail. A format failure gets one correction in the same child session with two model turns, no read allowance, and the original deadline. Pi also requests native JSON-schema output when the registry advertises support. Transfer schemas restrict source IDs and versions to their snapshot; an empty source set admits no suggestions. These checks do not guarantee factual correctness of free-text model judgments.

## Runtime boundary

Claude branches use SDK `query({resume, forkSession: true})` once, then `resume` the returned child session. Codex uses `thread/fork` once and subsequent turns on that child. Pi branches run through the in-process `PiAgentManager` (`src/server/pi-agent.ts`): the first ask forks the persisted parent session file via `SessionManager.forkFrom` (or starts empty-history before the first persisted turn), and later asks resume the branch's own session file on read-only built-ins (`read`, `grep`, `find`, `ls`). A returned parent or changed branch token is rejected. All three keep the parent unchanged.

Before the first main turn, there is no persisted Claude session to fork. Even SDK initialization on an empty asynchronous prompt queue creates no session JSONL. These initial branches start with the same empty history, project tools and new-task input; the `memory.branch` event explicitly records `mode: "empty-history"`. Later branches record `mode: "fork"`. Missing or invalid existing parent handles produce an error rather than silently starting a fresh conversation. No synthetic warm-up turn or fabricated SDK transcript is inserted into the main conversation.

Codex developer injection requires an app-server that implements experimental `thread/inject_items`. The pinned `CODEX_PROTOCOL_COMPAT=0.9x` path (0.92–0.94), and servers explicitly rejecting that method as unsupported, receive memory prepended to user input with a visible status explaining that developer priority is unavailable. Other injection errors stop turn startup. Memory is never placed in `collaborationMode.settings.developer_instructions`, where a model catalog can replace it. Native injections append history; they do not erase earlier memory snapshots or guarantee survival through native compaction.

Pi reuses a runtime only while the explicit stable system prompt, built-in tool set, and complete compiled custom-tool descriptions/JSON schemas match. A definition change recreates the SDK session around the saved native history. Fresh dispatch callbacks alone do not recreate the session.

Session forking preserves available parent history. Actual prompt-cache reuse and latency depend on provider/runtime behavior and are not guaranteed by this implementation.

## Local ACP engines: opt-in isolated analysis

Devin Local and OMP run under the user's own CLI sign-in and have no branch transport: neither ACP surface offers a *verified read-only* native fork (OMP's fork shares the parent's permissions), so these two engines do not get native memory branches at all. Their default is manual working-memory review: every turn's preview lists the memory pool, the user picks what injects, and no expected-use text is written for them.

The separate **memory analysis** model is off by default and strictly opt-in. In Settings → Providers on an enabled Devin Local or OMP card, the user picks an explicit connection/model pair — a saved (non-environment) connection offering `openai-chat` or `openai-responses` — and confirms a dialog that names the exact model and endpoint and discloses what the model sees: the task, recent conversation, the full memory pool (including unselected and cross-project items), replies and tool results. Picking "Manual review only" or disabling the CLI revokes the grant; a saved connection whose endpoint, protocol or model list changed drops the stored target instead of silently retargeting it.

When granted, the four memory stages (C/T/M/W/A) still run and produce the same reviews, but the analysis itself is a tool-free, in-memory completion against the user's own connection — no tools, no workspace, no files, no environment fallback. It keeps its own conversation history for schema corrections; it never receives CLI credentials, and the CLI never receives its markers or instructions. The per-request budgets and deadlines from the table above apply unchanged, minus the read-tool allowance (there are no tools). The grant is re-checked against live settings immediately before and after every awaited call and before the audit boots: an opt-out, a changed target or a deleted connection aborts the current turn's analysis rather than completing against stale consent. Provider, timeout, budget and malformed-output failures surface as a failed selection or audit — never a fabricated one — and a mid-turn revocation fails the audit rather than producing a verdict.

The CLI receives the short text of the confirmed memories, not the full pool or the detail fields. With analysis enabled it also receives the confirmed Expected Use instructions and any enforcement flags. Recovery takes those instructions only from the interrupted delivery, filtered to the retained IDs. Resuming requires the saved review evidence (the selected signatures, engine/session identity and, when granted, the analysis-target digest) to still match. A retargeted or removed grant stops the resume instead of silently re-routing memories to a different model. A resumed manual turn never picks up a newly configured analysis grant on its own.

## Isolation and verification

`MEMOSYNC_ISOLATE_CLI=1` uses separate app-specific `CLAUDE_CONFIG_DIR` and `CODEX_HOME` directories. Credentials are explicitly supplied to child processes; inherited OAuth/provider settings are removed. The profile must be outside personal Claude/Codex configuration directories. The GLM key stays in the local environment and is never a source-code constant or a model prompt.

```bash
bun run check
bun test
bun run scripts/smoke-isolated-branches.ts
bun run scripts/smoke-memosync-pipeline.ts claude
bun run scripts/smoke-memosync-pipeline.ts codex
```

The transport smoke creates temporary profiles, verifies inherited context and real project reads across three concurrent branches, resumes a review in its original branch, checks W/A, and proves that branch-only review content does not reach the resumed main conversation. The application smoke exercises the real coordinator, memory services and parsers over two turns with a forbidden sidecar caller. It automatically reviews only the temporary test memories. Offline integration tests cover both engines, cancellation, failed selection/retry, audit evidence and interruption/resume.

The audit evidence navigation was also checked in Chromium against the actual virtualized transcript components, including a previously unmounted row inside a collapsed tool group. This verifies navigation behavior, not a redesign of visual styling.

Validation on 2026-09-10: `bun run check` passed; the full suite reported 2,194 passing tests, 4 skipped, and no failures. GLM transport checks passed for both CLI engines. Both two-turn application smokes passed with 10 branch conversations, 6 real forks, and zero sidecar calls per engine; every request used the budgets above. A separate real Codex startup check used a dummy key and no model turn to confirm that a configured MCP server was not started under the branch overrides. Temporary CLI profiles and test projects were removed after verification.

Primary references: [Claude SDK sessions](https://code.claude.com/docs/en/agent-sdk/sessions), [Claude SDK TypeScript options](https://code.claude.com/docs/en/agent-sdk/typescript), [Codex app-server](https://developers.openai.com/codex/app-server/), [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference), and [GLM Coding Plan models and endpoints](https://docs.bigmodel.cn/cn/coding-plan/latest-model).
