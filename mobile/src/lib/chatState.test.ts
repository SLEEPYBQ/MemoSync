import { describe, expect, mock, test } from "bun:test"
import {
  EMPTY_DRAFT_STATE,
  FOLLOWING_TRANSCRIPT,
  MAX_DRAFT_STORAGE_CHUNKS,
  MAX_SECURE_STORE_DRAFT_BYTES,
  OVERSIZED_UNCOMMITTED_SEND_ERROR,
  applyDraftEdit,
  applyFailedSendRestore,
  applyStartInFlightSend,
  canApplySnapshotSynchronously,
  captureColdStartBaseline,
  capturePreSendBaseline,
  clearInFlightSendState,
  createClientRequestId,
  deriveEffectiveChatStatus,
  deriveMemoryGateState,
  filterProjectSections,
  findPendingInteractiveToolId,
  hashDraftContent,
  hashExactString,
  hasUnconsumedPlanApproval,
  isStaleNativeCommandRestore,
  mergeTranscriptEntries,
  nextTranscriptPosition,
  parkRestoredDraft,
  parsePersistedDraftState,
  reconcileColdStartInFlightSend,
  reconcilePendingDequeueRestoreAgainstSnapshot,
  reconcilePendingRetryAgainstSnapshot,
  recoverConnectionModelSelection,
  resolveParkedDraft,
  resolveSendClientRequestId,
  serializePersistedDraftState,
  mobileEngines,
  readyEngines,
  shouldConfirmStaleCommandRestore,
  splitStringByUtf8Bytes,
  utf8ByteLength,
  wasSendCommittedInSnapshot,
} from "./chatState"
import { formatPairingCode, isValidHost, normalizeHostInput, parsePairingUri } from "./pairing"
import { reopenTargets } from "./memoryRecord"
import { checkedChoices, reviewDecision, reviewFor } from "./workingMemory"
import type { ChatActivityStatus, ChatSnapshot, ClientCommand, QueuedChatMessage, TranscriptEntry } from "../types"
import type { ChatCommandSocket, CommittedChatView, PendingSendReconciliation, PerformSendArgs, SnapshotCoordinatorRefs } from "./chatScreenActions"
import type { DraftStorageBackend } from "./draftStore"

const nativeRandomUUID = globalThis.crypto.randomUUID.bind(globalThis.crypto)
let expoCryptoUuidCalls = 0
mock.module("expo-crypto", () => ({
  randomUUID: () => {
    expoCryptoUuidCalls += 1
    return nativeRandomUUID()
  },
}))

mock.module("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}))

// Import only after registering the Expo native-module test doubles above.
const store = await import("./draftStore")
const actions = await import("./chatScreenActions")

function mapStorage(disk: Map<string, string>): DraftStorageBackend {
  return {
    getItemAsync: async (key) => disk.get(key) ?? null,
    setItemAsync: async (key, value) => { disk.set(key, value) },
    deleteItemAsync: async (key) => { disk.delete(key) },
  }
}

function sendArgs(socket: ChatCommandSocket, overrides?: Partial<PerformSendArgs>): PerformSendArgs {
  return {
    chatId: "chat-1",
    content: "Review the example",
    active: false,
    action: "send",
    pendingRetry: null,
    socket,
    effectivePlanMode: false,
    composerModelSelection: null,
    combinedEntries: [],
    baselineQueue: [],
    getLatestSnapshot: () => null,
    getKnownEntries: () => [],
    isMounted: () => true,
    clearPendingSendReconciliation: () => null,
    setPendingSendReconciliation: () => {},
    getPendingSendReconciliation: () => null,
    setSending: () => {},
    setReconcilingSend: () => {},
    setSendError: () => {},
    generateId: () => "K-durable",
    ...overrides,
  }
}

describe("mobile Fix 1: clientRequestId lifecycle and draft restoration", () => {
  test("reuses the same key on pure retries of identical content and mints a fresh key when edited", () => {
    const generated = ["uuid-1", "uuid-2", "uuid-3"]
    const nextId = () => generated.shift()!

    const initialKey = resolveSendClientRequestId("Regenerate report", null, nextId)
    expect(initialKey).toBe("uuid-1")

    // Unacked send restores into an empty composer -> keeps retry key.
    const restored = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      "Regenerate report",
      "Disconnected from the MemoSync host",
      initialKey,
    )
    expect(restored.draft).toBe("Regenerate report")
    expect(restored.pendingRetry).toEqual({ clientRequestId: "uuid-1", content: "Regenerate report" })

    // Pure retry (even with leading/trailing whitespace unchanged in trimmed form) reuses uuid-1.
    expect(resolveSendClientRequestId("Regenerate report", restored.pendingRetry, nextId)).toBe("uuid-1")

    // Survives serialize/parse across app restarts.
    const raw = serializePersistedDraftState(restored)
    const rehydrated = parsePersistedDraftState(raw)
    expect(rehydrated).toEqual(restored)
    expect(resolveSendClientRequestId(rehydrated!.draft, rehydrated!.pendingRetry, nextId)).toBe("uuid-1")

    // Editing content invalidates the retry key so the next send gets a fresh UUID.
    const edited = applyDraftEdit(rehydrated!, "Regenerate report for Q3")
    expect(edited.pendingRetry).toBeNull()
    expect(resolveSendClientRequestId(edited.draft, edited.pendingRetry, nextId)).toBe("uuid-2")
  })

  test("a definitely rejected ordinary send can merge with newer text without reusing its key", () => {
    const existing = { draft: "New message", pendingRetry: null, sendError: null }
    const merged = applyFailedSendRestore(existing, "Old message", "Model unavailable", "uuid-1")
    expect(merged.draft).toBe("Old message\n\nNew message")
    expect(merged.pendingRetry).toBeNull()
  })

  test("parsePersistedDraftState discards mismatched retry keys and createClientRequestId returns a UUID", () => {
    const mismatched = parsePersistedDraftState(
      JSON.stringify({
        draft: "Edited text",
        pendingRetry: { clientRequestId: "uuid-1", content: "Original text" },
        sendError: null,
      }),
    )
    expect(mismatched).toEqual({ draft: "Edited text", pendingRetry: null, sendError: null })
    expect(createClientRequestId()).toMatch(/^[0-9a-f-]{36}$/i)
  })

  test("send reconciliation excludes baseline queue ids reused as prompt ids", () => {
    const baseline = capturePreSendBaseline(
      [{ _id: "p1", createdAt: 1, kind: "user_prompt", content: "hi" }],
      [{ id: "q1", content: "same text", createdAt: 2 }],
    )
    expect(
      wasSendCommittedInSnapshot(
        "same text",
        baseline,
        [{ _id: "q1", createdAt: 3, kind: "user_prompt", content: "same text" }],
        [],
      ),
    ).toBe(false)
    expect(
      wasSendCommittedInSnapshot(
        "same text",
        baseline,
        [{ _id: "p2", createdAt: 4, kind: "user_prompt", content: "same text" }],
        [],
      ),
    ).toBe(true)
  })
})

describe("mobile Fix 2: expired slash-command restore guard", () => {
  const expiredSlash: QueuedChatMessage = {
    id: "q-slash",
    rejection: "stale_native_command",
    content: "/review",
    createdAt: 10,
  }
  const regularQueued: QueuedChatMessage = {
    id: "q-normal",
    content: "follow up",
    createdAt: 11,
  }

  test("restores directly when composer is empty, requires confirmation when nonempty", () => {
    expect(isStaleNativeCommandRestore(expiredSlash)).toBe(true)
    expect(isStaleNativeCommandRestore(regularQueued)).toBe(false)
    expect(shouldConfirmStaleCommandRestore(expiredSlash, "")).toBe(false)
    expect(shouldConfirmStaleCommandRestore(expiredSlash, "   ")).toBe(false)
    expect(shouldConfirmStaleCommandRestore(expiredSlash, "Summarize the tests")).toBe(true)
    expect(shouldConfirmStaleCommandRestore(regularQueued, "Summarize the tests")).toBe(false)
  })

  test("replacing a draft with a recovered command does not carry the draft's retry key", () => {
    const draft = applyFailedSendRestore(EMPTY_DRAFT_STATE, "Older message", "Offline", "previous-key")
    const parked = parkRestoredDraft(draft, "/review")
    const replaced = resolveParkedDraft(parked, parked.parkedDrafts![0]!, "replace")
    expect(replaced).toEqual({ draft: "/review", pendingRetry: null, sendError: null })
  })
})

describe("mobile Fix 3: stale/superseded memory-review cards", () => {
  test("active parked preview stays interactive when wire state is idle or previewing_memory", () => {
    const entries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Fix bug" },
      {
        _id: "mp1",
        createdAt: 2,
        kind: "memory_preview",
        previewId: "prev-1",
        memories: [{ id: "m1", content: "Rule A", scope: "project" }],
      },
    ]
    const idleState = deriveMemoryGateState(entries, "idle")
    expect(idleState.pendingPreviewId).toBe("prev-1")
    expect(idleState.supersededPreviewId).toBeNull()
    expect(idleState.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("idle", idleState)).toBe("waiting_for_user")

    const prepState = deriveMemoryGateState(entries, "previewing_memory")
    expect(prepState.pendingPreviewId).toBe("prev-1")
    expect(prepState.supersededPreviewId).toBeNull()
  })

  test("deactivates memory_preview as superseded when desktop reopens preparation and reactivates on matching update", () => {
    const reopenedEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Fix bug" },
      { _id: "pr1", createdAt: 2, kind: "memory_proposals", proposalsId: "prop-1", candidates: [{ id: "c1" }] },
      { _id: "prd1", createdAt: 3, kind: "memory_proposals_decision", proposalsId: "prop-1", decision: "reviewed" },
      { _id: "ck1", createdAt: 4, kind: "memory_checkup", checkupId: "chk-1" },
      { _id: "ckd1", createdAt: 5, kind: "memory_checkup_decision", checkupId: "chk-1", decision: "empty" },
      {
        _id: "mp1",
        createdAt: 6,
        kind: "memory_preview",
        previewId: "prev-1",
        memories: [{ id: "m1", content: "Rule A", scope: "project" }],
      },
      {
        _id: "rst1",
        createdAt: 7,
        kind: "memory_preparation_reset",
        previewId: "prev-1",
        revision: 1,
        from: "proposals",
        proposalsId: "prop-1",
        checkupId: "chk-1",
      },
    ]

    const reopenedState = deriveMemoryGateState(reopenedEntries, "previewing_memory")
    expect(reopenedState.pendingPreviewId).toBeNull()
    expect(reopenedState.supersededPreviewId).toBe("prev-1")
    expect(reopenedState.supersededPreviewReason).toBe("reopened")
    expect(reopenedState.openProposalsById.get("prop-1")).toMatchObject({
      proposalsId: "prop-1",
      scanning: false,
      superseded: false,
    })
    expect(reopenedState.openCheckupsById.get("chk-1")).toMatchObject({
      checkupId: "chk-1",
      waiting: true,
      superseded: false,
    })
    expect(deriveEffectiveChatStatus("previewing_memory", reopenedState)).toBe("waiting_for_user")

    // Once proposals and checkup settle, preview STILL stays superseded until memory_preview_update(rev >= 1) lands.
    const checkupScanningEntries: TranscriptEntry[] = [
      ...reopenedEntries,
      { _id: "prd2", createdAt: 8, kind: "memory_proposals_decision", proposalsId: "prop-1", decision: "reviewed" },
      {
        _id: "rst2",
        createdAt: 9,
        kind: "memory_preparation_reset",
        previewId: "prev-1",
        revision: 1,
        from: "checkup",
        proposalsId: "prop-1",
        checkupId: "chk-1",
      },
    ]
    const scanningState = deriveMemoryGateState(checkupScanningEntries, "previewing_memory")
    expect(scanningState.pendingPreviewId).toBeNull()
    expect(scanningState.supersededPreviewId).toBe("prev-1")
    expect(scanningState.hasOpenGate).toBe(true)
    expect(scanningState.hasParkedGate).toBe(false)
    expect(deriveEffectiveChatStatus("previewing_memory", scanningState)).toBe("previewing_memory")

    // After checkup finishes and host publishes memory_preview_update(revision: 1), preview reactivates.
    const refreshedEntries: TranscriptEntry[] = [
      ...checkupScanningEntries,
      { _id: "ckd2", createdAt: 10, kind: "memory_checkup_decision", checkupId: "chk-1", decision: "empty" },
      {
        _id: "mpu1",
        createdAt: 11,
        kind: "memory_preview_update",
        previewId: "prev-1",
        revision: 1,
        memories: [{ id: "m2", content: "Rule B", scope: "project" }],
      },
    ]
    const refreshedState = deriveMemoryGateState(refreshedEntries, "idle")
    expect(refreshedState.pendingPreviewId).toBe("prev-1")
    expect(refreshedState.supersededPreviewId).toBeNull()
    expect(refreshedState.previewMemoriesById.get("prev-1")).toEqual([
      { id: "m2", content: "Rule B", scope: "project" },
    ])
    expect(refreshedState.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("idle", refreshedState)).toBe("waiting_for_user")
  })

  test("marks preview and step-one gates superseded when host wire status proves it is no longer parked", () => {
    const previewEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Run" },
      { _id: "mp1", createdAt: 2, kind: "memory_preview", previewId: "prev-1", memories: [] },
    ]
    const runningState = deriveMemoryGateState(previewEntries, "running")
    expect(runningState.pendingPreviewId).toBeNull()
    expect(runningState.supersededPreviewId).toBe("prev-1")
    expect(runningState.supersededPreviewReason).toBe("inactive")
    expect(runningState.hasOpenGate).toBe(false)
    expect(runningState.hasParkedGate).toBe(false)

    // Step-one proposals gate when host restarted (wire status = idle): superseded, not parked.
    const stepOneOrphan: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Run" },
      { _id: "pr1", createdAt: 2, kind: "memory_proposals", proposalsId: "prop-1", candidates: [{ id: "c1" }] },
    ]
    const orphanState = deriveMemoryGateState(stepOneOrphan, "idle")
    expect(orphanState.openProposalsById.get("prop-1")).toMatchObject({
      proposalsId: "prop-1",
      superseded: true,
      scanning: false,
    })
    expect(orphanState.hasOpenGate).toBe(false)
    expect(orphanState.hasParkedGate).toBe(false)
    expect(deriveEffectiveChatStatus("idle", orphanState)).toBe("idle")
  })
})

describe("mobile smoke assertions: plan mode, model selection, pending tool, pairing", () => {
  test("plan approval, connection recovery, pending interactive tool, and pairing helpers", () => {
    const planEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Plan it" },
      { _id: "tc1", createdAt: 2, kind: "tool_call", tool: { kind: "tool", toolKind: "exit_plan_mode", toolId: "t1" } },
      { _id: "tr1", createdAt: 3, kind: "tool_result", toolId: "t1", content: { confirmed: true } },
    ]
    expect(hasUnconsumedPlanApproval(planEntries)).toBe(true)
    expect(findPendingInteractiveToolId(planEntries.slice(0, 2), "waiting_for_user")).toBe("t1")
    expect(findPendingInteractiveToolId(planEntries, "waiting_for_user")).toBeNull()

    const recovered = recoverConnectionModelSelection(
      { provider: "claude", model: "removed-model", modelOptions: { connectionId: "deleted-conn" } },
      { connections: [], engines: {} },
    )
    expect(recovered).toEqual({ provider: "claude" })

    expect(parsePairingUri("memosync://pair?host=192.168.1.20&port=4040")).toEqual({
      host: "192.168.1.20",
      port: 4040,
      secure: false,
    })
    expect(parsePairingUri("memosync://pair?host=evil.com/path&port=4040")).toBeNull()
    expect(normalizeHostInput("http://192.168.1.20:4040/", "")).toEqual({
      host: "192.168.1.20", port: 4040, secure: false,
    })
    expect(isValidHost("192.168.1.20")).toBe(true)
    expect(isValidHost("999.1.1.1")).toBe(false)
    expect(formatPairingCode("abcd1234efgh")).toBe("ABCD-1234-EFGH")
  })

  test("the host identifies which outstanding tool can receive an answer", () => {
    const entries: TranscriptEntry[] = [
      { _id: "tool-1", createdAt: 1, kind: "tool_call", tool: { kind: "tool", toolKind: "ask_user_question", toolId: "active" } },
      { _id: "tool-2", createdAt: 2, kind: "tool_call", tool: { kind: "tool", toolKind: "ask_user_question", toolId: "not-active" } },
    ]
    expect(findPendingInteractiveToolId(entries, "waiting_for_user", "active")).toBe("active")
    expect(findPendingInteractiveToolId(entries, "waiting_for_user", null)).toBeNull()
    expect(findPendingInteractiveToolId(entries, "waiting_for_user", "outside-window")).toBeNull()
    expect(findPendingInteractiveToolId(entries, "waiting_for_user")).toBe("not-active")
  })

  test("a new prompt with the same text as a removed queue row consumes approval", () => {
    const removed: QueuedChatMessage = { id: "removed-queue-row", createdAt: 1, content: "Follow the plan" }
    const entries: TranscriptEntry[] = [
      { _id: "tc1", createdAt: 1, kind: "tool_call", tool: { kind: "tool", toolKind: "exit_plan_mode", toolId: "t1" } },
      { _id: "tr1", createdAt: 2, kind: "tool_result", toolId: "t1", content: { confirmed: true } },
      { _id: "new-prompt", createdAt: 3, kind: "user_prompt", content: removed.content },
    ]
    expect(hasUnconsumedPlanApproval(entries, [removed.id])).toBe(false)
  })

  test("a steered pre-approved queue row preserves approval even after its text changes, but only once", () => {
    const prompt: TranscriptEntry = { _id: "queue-row", createdAt: 3, kind: "user_prompt", content: "Steering: Follow the plan" }
    const entries: TranscriptEntry[] = [
      { _id: "tc1", createdAt: 1, kind: "tool_call", tool: { kind: "tool", toolKind: "exit_plan_mode", toolId: "t1" } },
      { _id: "tr1", createdAt: 2, kind: "tool_result", toolId: "t1", content: { confirmed: true } },
      prompt,
    ]
    expect(hasUnconsumedPlanApproval(entries, ["queue-row"])).toBe(true)
    expect(hasUnconsumedPlanApproval([...entries, { ...prompt, createdAt: 4 }], ["queue-row", "queue-row"])).toBe(false)
  })
})

describe("F-3.1: separated in-flight tracking, cold-start reconciliation, unmount safety, and steer action binding", () => {
  test("cold-start reconciliation clears committed sends without resurrecting draft or reusing old key on deliberate resend", () => {
    const preSendEntries: TranscriptEntry[] = [
      { _id: "p1", createdAt: 100, kind: "user_prompt", content: "Start" },
    ]
    const baseline = captureColdStartBaseline(preSendEntries, [])
    const inFlightState = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      clientRequestId: "K1",
      content: "Continue",
      action: "send",
      baseline,
      sentAt: 200,
    })

    // Visible composer draft stays empty while in-flight metadata is persisted separately.
    expect(inFlightState.draft).toBe("")
    expect(inFlightState.pendingRetry).toBeNull()
    expect(inFlightState.inFlightSend?.clientRequestId).toBe("K1")

    // Rehydrate across simulated app restart.
    const raw = serializePersistedDraftState(inFlightState)
    const rehydrated = parsePersistedDraftState(raw)
    expect(rehydrated?.draft).toBe("")
    expect(rehydrated?.inFlightSend?.clientRequestId).toBe("K1")

    // Host committed "Continue" and even replied before the app reopened.
    const postRestartSnapshotEntries: TranscriptEntry[] = [
      ...preSendEntries,
      { _id: "p2", createdAt: 210, kind: "user_prompt", content: "Continue" },
      { _id: "a2", createdAt: 220, kind: "assistant_text", text: "Done." },
    ]
    const result = reconcileColdStartInFlightSend(rehydrated!, postRestartSnapshotEntries, [])
    expect(result.reconciled).toBe(true)
    expect(result.committed).toBe(true)
    expect(result.state).toEqual(EMPTY_DRAFT_STATE)

    // Deliberate resend of identical text ("Continue") on the NEXT turn mints a brand-new key!
    const nextIds = ["K2"]
    const nextKey = resolveSendClientRequestId("Continue", result.state.pendingRetry, {
      action: "send",
      generateId: () => nextIds.shift()!,
    })
    expect(nextKey).toBe("K2")
  })

  test("cold-start reconciliation restores uncommitted sends with retry key and excludes baseline queue ids", () => {
    const preSendEntries: TranscriptEntry[] = [
      { _id: "p1", createdAt: 100, kind: "user_prompt", content: "Earlier" },
    ]
    const preSendQueue: QueuedChatMessage[] = [{ id: "q1", content: "Continue", createdAt: 150 }]
    const baseline = captureColdStartBaseline(preSendEntries, preSendQueue)
    const inFlightState = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      clientRequestId: "K1",
      content: "Continue",
      action: "queue",
      baseline,
      sentAt: 200,
    })

    // Pre-existing queued message q1 drained into a prompt with _id === "q1" — must NOT count as our new send!
    const snapshotEntries: TranscriptEntry[] = [
      ...preSendEntries,
      { _id: "q1", createdAt: 205, kind: "user_prompt", content: "Continue" },
    ]
    const result = reconcileColdStartInFlightSend(inFlightState, snapshotEntries, [])
    expect(result.reconciled).toBe(true)
    expect(result.committed).toBe(false)
    expect(result.state.draft).toBe("Continue")
    expect(result.state.pendingRetry).toEqual({
      clientRequestId: "K1",
      content: "Continue",
      action: "queue",
    })
    expect(result.state.inFlightSend).toBeUndefined()
  })

  test("keyed delivery cannot be inferred from another client's identical prompt or queue row", () => {
    const content = "Continue"
    const clientRequestId = "mobile-send"
    const initial = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      clientRequestId, content, action: "send",
      baseline: captureColdStartBaseline([], []), sentAt: 1,
    })
    const liveBaseline = capturePreSendBaseline([], [])
    const entries: TranscriptEntry[] = [
      { _id: "desktop", kind: "user_prompt", createdAt: 2, content },
    ]
    const queue: QueuedChatMessage[] = [
      { id: "other-phone", createdAt: 3, content, clientRequestId: "different-send" },
    ]
    expect(wasSendCommittedInSnapshot(content, liveBaseline, entries, queue, clientRequestId, true)).toBe(false)
    expect(reconcileColdStartInFlightSend(initial, entries, queue, false, true).state).toMatchObject({
      draft: content, pendingRetry: { clientRequestId },
    })
    // Even on a legacy host, a row with a different ID is not evidence.
    expect(wasSendCommittedInSnapshot(content, liveBaseline, [], queue, clientRequestId)).toBe(false)
    expect(reconcileColdStartInFlightSend(initial, [], queue).committed).toBe(false)
    expect(wasSendCommittedInSnapshot(content, liveBaseline, entries, queue, clientRequestId)).toBe(true)
    expect(reconcileColdStartInFlightSend(initial, entries, queue).committed).toBe(true)

    const rewrittenQueue = [{ ...queue[0]!, content: "rewritten by host", clientRequestId }]
    expect(wasSendCommittedInSnapshot(content, liveBaseline, entries, rewrittenQueue, clientRequestId, true)).toBe(true)
    expect(reconcileColdStartInFlightSend(initial, entries, rewrittenQueue, false, true).committed).toBe(true)
  })

  test("switching follow-up mode between queue and steer mints a fresh clientRequestId while queue <-> send reuses it", () => {
    const ids = ["fresh-1", "fresh-2", "fresh-3"]
    const nextId = () => ids.shift()!

    const queuedRetry = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      "Check logs",
      "Disconnected",
      "K-queue",
      "queue",
    ).pendingRetry
    expect(queuedRetry).toEqual({ clientRequestId: "K-queue", content: "Check logs", action: "queue" })

    // Pure queue retry or send retry (if turn finished while offline) reuses K-queue.
    expect(resolveSendClientRequestId("Check logs", queuedRetry, { action: "queue", generateId: nextId })).toBe("K-queue")
    expect(resolveSendClientRequestId("Check logs", queuedRetry, { action: "send", generateId: nextId })).toBe("K-queue")

    // Switching from queue -> steer MUST mint a fresh key so host doesn't skip steering.
    expect(resolveSendClientRequestId("Check logs", queuedRetry, { action: "steer", generateId: nextId })).toBe("fresh-1")

    // Conversely, switching from steer -> queue mints a fresh key, while steer -> steer and
    // steer -> send (when the active turn finishes while offline) both reuse K-steer.
    const steerRetry = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      "Check logs",
      "Disconnected",
      "K-steer",
      "steer",
    ).pendingRetry
    expect(resolveSendClientRequestId("Check logs", steerRetry, { action: "steer", generateId: nextId })).toBe("K-steer")
    expect(resolveSendClientRequestId("Check logs", steerRetry, { action: "send", generateId: nextId })).toBe("K-steer")
    expect(resolveSendClientRequestId("Check logs", steerRetry, { action: "queue", generateId: nextId })).toBe("fresh-2")
  })

  test("V-3: wasSendCommittedInSnapshot checks clientRequestId first and reconcilePendingRetryAgainstSnapshot clears post-timeout committed drafts", () => {
    const baseline = capturePreSendBaseline([], [])
    // Native skill rewritten on host from "/audit src/" -> "$audit src/" still reconciles via clientRequestId!
    expect(
      wasSendCommittedInSnapshot(
        "/audit src/",
        baseline,
        [{ _id: "p1", createdAt: 10, kind: "user_prompt", content: "$audit src/", clientRequestId: "K-skill-1" }],
        [],
        "K-skill-1",
      ),
    ).toBe(true)

    // Snapshot arriving AFTER the 8s timeout cleared inFlightSend and restored pendingRetry
    // must clear the stale restored draft, retry key, and error banner once user_prompt(K1) appears.
    const restoredAfterTimeout = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      "Refactor auth.ts",
      "Disconnected from the MemoSync host",
      "K-steer-timeout-1",
      "steer",
    )
    expect(reconcilePendingRetryAgainstSnapshot(restoredAfterTimeout, [])).toBe(restoredAfterTimeout)

    const cleared = reconcilePendingRetryAgainstSnapshot(restoredAfterTimeout, [
      { _id: "p2", createdAt: 20, kind: "user_prompt", content: "Refactor auth.ts", clientRequestId: "K-steer-timeout-1" },
    ])
    expect(cleared).toEqual(EMPTY_DRAFT_STATE)

    // Rewritten native skill draft is also cleared by clientRequestId match when composer draft is unedited.
    const restoredSkill = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      "/audit src/",
      "Disconnected from the MemoSync host",
      "K-skill-timeout-1",
      "send",
    )
    const clearedSkill = reconcilePendingRetryAgainstSnapshot(restoredSkill, [
      { _id: "p3", createdAt: 30, kind: "user_prompt", content: "$audit src/", clientRequestId: "K-skill-timeout-1" },
    ])
    expect(clearedSkill).toEqual(EMPTY_DRAFT_STATE)
  })
})

describe("F-3.2 & F-4.1: draftStore CJK capacity, serialized Keychain writes, unmount safety, forget() cleanup, and persisted restored commands", () => {
  test("compact v2 serialization eliminates doubling: 400-char CJK draft + retry key fits under 1900 bytes and round-trips", () => {
    const cjkPrompt = "请帮我检查这个并发写入竞态问题。".repeat(25) // 400 CJK chars = 1,200 UTF-8 bytes
    expect(utf8ByteLength(cjkPrompt)).toBeGreaterThan(1_100)

    const restored = applyFailedSendRestore(
      EMPTY_DRAFT_STATE,
      cjkPrompt,
      "Disconnected from the MemoSync host",
      "11111111-2222-4333-8444-555555555555",
      "queue",
    )
    const serialized = serializePersistedDraftState(restored)
    expect(serialized).not.toBeNull()
    expect(utf8ByteLength(serialized!)).toBeLessThanOrEqual(MAX_SECURE_STORE_DRAFT_BYTES)

    const rehydrated = parsePersistedDraftState(serialized)
    expect(rehydrated).toEqual(restored)
  })

  test("oversized draft (>1900 bytes) preserves hash-only clientRequestId + cold-start reconciliation metadata instead of dropping key", () => {
    const hugeCjk = "长文本测试数据用于验证超长消息的去重键和冷启动对账逻辑。".repeat(40) // >3000 UTF-8 bytes
    expect(utf8ByteLength(hugeCjk)).toBeGreaterThan(MAX_SECURE_STORE_DRAFT_BYTES)

    const baseline = captureColdStartBaseline([], [])
    const inFlight = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      clientRequestId: "K-huge-1",
      content: hugeCjk,
      action: "send",
      baseline,
      sentAt: 500,
    })
    const stored = serializePersistedDraftState(inFlight, "compact")
    expect(stored).not.toBeNull()
    expect(utf8ByteLength(stored!)).toBeLessThanOrEqual(MAX_SECURE_STORE_DRAFT_BYTES)

    const rehydrated = parsePersistedDraftState(stored)
    expect(rehydrated?.inFlightSend?.clientRequestId).toBe("K-huge-1")
    expect(rehydrated?.inFlightSend?.contentHash).toBe(hashDraftContent(hugeCjk))

    // Cold-start reconciliation still detects host commit via contentHash!
    const committed = reconcileColdStartInFlightSend(
      rehydrated!,
      [{ _id: "p1", createdAt: 510, kind: "user_prompt", content: hugeCjk }],
      [],
    )
    expect(committed.committed).toBe(true)
    expect(committed.state).toEqual(EMPTY_DRAFT_STATE)

    // And when NOT committed, pasting the exact same prompt reuses K-huge-1!
    const uncommitted = reconcileColdStartInFlightSend(rehydrated!, [], [])
    expect(uncommitted.committed).toBe(false)
    expect(
      resolveSendClientRequestId(hugeCjk, uncommitted.state.pendingRetry, {
        action: "send",
        generateId: () => "should-not-mint",
      }),
    ).toBe("K-huge-1")
  })

  test("draftStore serializes writes, preserves newer drafts across unmount, persists parked recovery, and wipes all keys", async () => {
    const draftStore = await import("./draftStore")
    const disk = new Map<string, string>()
    let releaseFirstSet!: () => void
    let setCalls = 0
    const firstSetDelay = new Promise<void>((resolve) => {
      releaseFirstSet = resolve
    })

    draftStore.setDraftStorageBackendForTesting({
      getItemAsync: async (key) => disk.get(key) ?? null,
      setItemAsync: async (key, value) => {
        setCalls += 1
        if (setCalls === 1) await firstSetDelay
        disk.set(key, value)
      },
      deleteItemAsync: async (key) => {
        disk.delete(key)
      },
    })

    try {
      // 1. Rapid save -> clear race: first setItemAsync is delayed, deleteItemAsync follows immediately.
      const s1 = applyFailedSendRestore(EMPTY_DRAFT_STATE, "Quick send", "Offline", "K-race", "send")
      draftStore.savePersistedDraftState("chat-race", s1, { immediate: true })
      draftStore.clearPersistedDraftState("chat-race")
      releaseFirstSet()
      await draftStore.flushAllDraftWrites()
      expect(disk.has(draftStore.secureStoreKeyForDraft("chat-race"))).toBe(false)
      expect(draftStore.getCachedDraftState("chat-race")).toBeNull()

      // 2. Unmounted send completion uses live draftStore state and notifies active subscriber without clobbering newer draft.
      const observed: string[] = []
      const unsub = draftStore.subscribeDraftState("chat-unmount", (next) => observed.push(next.draft))
      draftStore.markInFlightSendActive("chat-unmount", "K-in-flight")
      draftStore.updatePersistedDraftState(
        "chat-unmount",
        (cur) =>
          applyStartInFlightSend(cur, {
            clientRequestId: "K-in-flight",
            content: "Original message",
            action: "send",
            baseline: captureColdStartBaseline([], []),
            sentAt: 1,
          }),
        { immediate: true },
      )
      // Remounted instance sees empty composer and user types "New draft".
      expect(draftStore.getCachedDraftState("chat-unmount")?.draft).toBe("")
      draftStore.updatePersistedDraftState("chat-unmount", (cur) => applyDraftEdit(cur, "New draft"), {
        immediate: false,
      })
      // Unmounted first send succeeds -> clears inFlightSend ONLY, keeping "New draft".
      draftStore.clearInFlightSendActive("chat-unmount", "K-in-flight")
      draftStore.updatePersistedDraftState(
        "chat-unmount",
        (live) => clearInFlightSendState(live, "K-in-flight"),
        { immediate: true },
      )
      expect(draftStore.getCachedDraftState("chat-unmount")?.draft).toBe("New draft")
      expect(draftStore.getCachedDraftState("chat-unmount")?.inFlightSend).toBeUndefined()
      expect(observed.at(-1)).toBe("New draft")
      unsub()

      // 3. A parked command survives serialization and can be discarded.
      draftStore.updatePersistedDraftState(
        "chat-unmount",
        (live) => parkRestoredDraft(live, "/review src/"),
        { immediate: true },
      )
      await draftStore.flushAllDraftWrites()
      const rawBeforeRestart = disk.get(draftStore.secureStoreKeyForDraft("chat-unmount"))
      const reloaded = parsePersistedDraftState(rawBeforeRestart)!
      expect(reloaded.parkedDrafts).toEqual([{ content: "/review src/" }])
      const afterKeep = resolveParkedDraft(reloaded, reloaded.parkedDrafts![0]!, "discard")
      expect(afterKeep).toEqual({ ...EMPTY_DRAFT_STATE, draft: "New draft" })

      // 4. F-3.2: clearAllPersistedDrafts (called by hostStore.forget()) wipes RAM + all Keychain entries + index,
      // even after a cold restart where RAM is empty.
      draftStore.savePersistedDraftState("chat-other", { draft: "Secret prompt", pendingRetry: null, sendError: null })
      await draftStore.flushAllDraftWrites()
      expect(disk.size).toBeGreaterThanOrEqual(3) // 2 chats + _index

      // Simulate cold restart with empty memoryDrafts before forget() runs.
      const diskBackend = {
        getItemAsync: async (key: string) => disk.get(key) ?? null,
        setItemAsync: async (key: string, value: string) => {
          disk.set(key, value)
        },
        deleteItemAsync: async (key: string) => {
          disk.delete(key)
        },
      }
      draftStore.setDraftStorageBackendForTesting(diskBackend)
      await draftStore.clearAllPersistedDrafts()
      await draftStore.flushAllDraftWrites()
      expect(disk.size).toBe(0)
      expect(draftStore.getCachedDraftState("chat-other")).toBeNull()
    } finally {
      draftStore.setDraftStorageBackendForTesting()
    }
  })
})

describe("F-5.1, F-5.2, F-5.3: memory preview liveness with failed previous turn, host restart orphans, recompute transfer, and atomic snapshots", () => {
  test("F-5.1: genuinely parked memory_preview stays live even when lastTurnOutcome === 'failed' (wireStatus === 'failed')", () => {
    const entries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Turn 1" },
      { _id: "r1", createdAt: 2, kind: "result", subtype: "error", isError: true, durationMs: 10, result: "Boom" },
      { _id: "u2", createdAt: 3, kind: "user_prompt", content: "Turn 2" },
      {
        _id: "mp2",
        createdAt: 4,
        kind: "memory_preview",
        previewId: "prev-2",
        memories: [{ id: "m1", content: "Rule A", scope: "project" }],
      },
    ]

    // Authoritative host runtime reports wireStatus="failed" (from Turn 1) + pendingMemoryPreviewId="prev-2".
    const liveState = deriveMemoryGateState(entries, "failed", "prev-2")
    expect(liveState.pendingPreviewId).toBe("prev-2")
    expect(liveState.supersededPreviewId).toBeNull()
    expect(liveState.hasOpenGate).toBe(true)
    expect(liveState.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("failed", liveState)).toBe("waiting_for_user")

    // Older-host fallback (pendingMemoryPreviewId === undefined) also keeps it live when no post-preview result exists,
    // while a current-turn failure (post-preview result entry) terminates the tail scan and hides the card.
    const legacyState = deriveMemoryGateState(entries, "failed")
    expect(legacyState.pendingPreviewId).toBe("prev-2")
    const currentTurnFailed = deriveMemoryGateState(
      [...entries, { _id: "r2", createdAt: 5, kind: "result", subtype: "error", isError: true, durationMs: 0, result: "Prep failed" }],
      "failed",
    )
    expect(currentTurnFailed.pendingPreviewId).toBeNull()
    expect(currentTurnFailed.supersededPreviewId).toBeNull()
  })

  test("F-5.2: orphaned memory_preview after host restart (wireStatus='idle', pendingMemoryPreviewId=null) deactivates as superseded", () => {
    const entries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Task" },
      {
        _id: "mp1",
        createdAt: 2,
        kind: "memory_preview",
        previewId: "prev-orphan",
        memories: [{ id: "m1", content: "Rule A", scope: "project" }],
      },
    ]

    const restartedState = deriveMemoryGateState(entries, "idle", null)
    expect(restartedState.pendingPreviewId).toBeNull()
    expect(restartedState.supersededPreviewId).toBe("prev-orphan")
    expect(restartedState.supersededPreviewReason).toBe("inactive")
    expect(restartedState.hasOpenGate).toBe(false)
    expect(restartedState.hasParkedGate).toBe(false)
    expect(deriveEffectiveChatStatus("idle", restartedState)).toBe("idle")
  })

  test("F-5.2: recomputed memory_transfer_result(done: true) after proposals reopen clears prior transfer decision and surfaces the re-parked gate", () => {
    // Mirrors the exact event stream emitted by AgentCoordinator.runReopenedMemoryPreparation ->
    // refreshTransferAfterCandidateReview -> runTransferGate(..., { recompute: true }) in memoryBranches mode.
    const baseEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Task" },
      { _id: "pr1", createdAt: 2, kind: "memory_proposals", proposalsId: "prop-1", candidates: [{ id: "c1" }] },
      { _id: "prd1", createdAt: 3, kind: "memory_proposals_decision", proposalsId: "prop-1", decision: "reviewed" },
      { _id: "tr1", createdAt: 4, kind: "memory_transfer", transferId: "tr-1", suggestions: [{ sourceId: "s1", content: "Old" }] },
      { _id: "trd1", createdAt: 5, kind: "memory_transfer_decision", transferId: "tr-1", decision: "handled" },
      { _id: "mp1", createdAt: 6, kind: "memory_preview", previewId: "prev-1", memories: [] },
      // Host reopens proposals (from: "proposals", NOT from: "transfer")
      {
        _id: "rst1",
        createdAt: 7,
        kind: "memory_preparation_reset",
        previewId: "prev-1",
        revision: 1,
        from: "proposals",
        proposalsId: "prop-1",
        transferId: "tr-1",
        checkupId: "chk-1",
      },
      // Proposals settles again; refreshTransferAfterCandidateReview runs with recompute: true
      // and appends the final done: true result when the gate re-parks.
      { _id: "prd2", createdAt: 8, kind: "memory_proposals_decision", proposalsId: "prop-1", decision: "reviewed" },
    ]

    const parkedTransfer = deriveMemoryGateState(
      [
        ...baseEntries,
        {
          _id: "trr2",
          createdAt: 10,
          kind: "memory_transfer_result",
          transferId: "tr-1",
          suggestions: [{ sourceId: "s2", content: "Updated transfer" }],
          done: true,
        },
      ],
      "previewing_memory",
      null,
    )
    expect(parkedTransfer.openTransfersById.get("tr-1")).toMatchObject({
      transferId: "tr-1",
      count: 1,
      scanning: false,
      superseded: false,
    })
    expect(parkedTransfer.hasParkedGate).toBe(true)
    expect(parkedTransfer.pendingPreviewId).toBeNull()
    expect(parkedTransfer.supersededPreviewId).toBe("prev-1")
    expect(deriveEffectiveChatStatus("previewing_memory", parkedTransfer)).toBe("waiting_for_user")
  })

  test("F-5.3: synchronous atomic snapshot fast-path applies contiguous updates without splitting wireStatus and transcript", () => {
    const initial: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Hi" },
      { _id: "mp1", createdAt: 2, kind: "memory_preview", previewId: "prev-1", memories: [] },
    ]
    const nextWindow: TranscriptEntry[] = [
      ...initial,
      { _id: "mpd1", createdAt: 3, kind: "memory_preview_decision", previewId: "prev-1", decision: "go_on" },
    ]

    // Normal decision update includes anchor "mp1" and has no pending backfill -> synchronous atomic commit!
    expect(canApplySnapshotSynchronously(initial, nextWindow, false)).toBe(true)
    const merged = mergeTranscriptEntries(initial, nextWindow)
    const afterDecision = deriveMemoryGateState(merged, "starting", null)
    expect(afterDecision.pendingPreviewId).toBeNull()
    expect(afterDecision.supersededPreviewId).toBeNull()

    // Gap beyond 200 messages (anchor "mp1" missing) OR active backfill forces async atomic commit (deferring snapshot until backfill completes).
    const gappedWindow: TranscriptEntry[] = [
      { _id: "u50", createdAt: 500, kind: "user_prompt", content: "Much later" },
    ]
    expect(canApplySnapshotSynchronously(initial, gappedWindow, false)).toBe(false)
    expect(canApplySnapshotSynchronously(initial, nextWindow, true)).toBe(false)
  })

  test("V-5: memory_preparation_reset(from: 'checkup') on in-place checkup invalidation transitions mobile card to scanning until fresh result lands", () => {
    const parkedEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Check migrations" },
      { _id: "ck1", createdAt: 2, kind: "memory_checkup", checkupId: "chk-1", pending: true },
      {
        _id: "ckr1",
        createdAt: 3,
        kind: "memory_checkup_result",
        checkupId: "chk-1",
        suggestions: [{ kind: "staleness", memoryId: "M-01", reason: "Old suggestion" }],
      },
    ]
    const parked = deriveMemoryGateState(parkedEntries, "previewing_memory", null)
    expect(parked.openCheckupsById.get("chk-1")).toMatchObject({
      checkupId: "chk-1",
      count: 1,
      scanning: false,
      waiting: false,
      superseded: false,
    })
    expect(parked.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("previewing_memory", parked)).toBe("waiting_for_user")

    // Host invalidates the parked checkup gate and emits memory_preparation_reset(from: "checkup", checkupId).
    const invalidatingEntries: TranscriptEntry[] = [
      ...parkedEntries,
      {
        _id: "rst-chk-1",
        createdAt: 4,
        kind: "memory_preparation_reset",
        revision: 1,
        from: "checkup",
        checkupId: "chk-1",
      },
    ]
    const recomputing = deriveMemoryGateState(invalidatingEntries, "previewing_memory", null)
    expect(recomputing.openCheckupsById.get("chk-1")).toMatchObject({
      checkupId: "chk-1",
      count: 0,
      scanning: true,
      waiting: false,
      superseded: false,
    })
    expect(recomputing.hasOpenGate).toBe(true)
    expect(recomputing.hasParkedGate).toBe(false)
    expect(deriveEffectiveChatStatus("previewing_memory", recomputing)).toBe("previewing_memory")

    // Once recomputation finishes and publishes a fresh memory_checkup_result, the card becomes interactive again.
    const refreshed = deriveMemoryGateState(
      [
        ...invalidatingEntries,
        {
          _id: "ckr2",
          createdAt: 5,
          kind: "memory_checkup_result",
          checkupId: "chk-1",
          suggestions: [{ kind: "conflict", memoryId: "M-02", reason: "Refreshed suggestion" }],
        },
      ],
      "previewing_memory",
      null,
    )
    expect(refreshed.openCheckupsById.get("chk-1")).toMatchObject({
      checkupId: "chk-1",
      count: 1,
      scanning: false,
      waiting: false,
      superseded: false,
    })
    expect(refreshed.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("previewing_memory", refreshed)).toBe("waiting_for_user")
  })

  test("F-9: invalidateMemoryGate({ kind: 'transfer' }) emitting memory_transfer_result(done: false) flips mobile card to scanning until done: true lands", () => {
    const parkedEntries: TranscriptEntry[] = [
      { _id: "u1", createdAt: 1, kind: "user_prompt", content: "Review auth token refresh" },
      {
        _id: "tr1",
        createdAt: 2,
        kind: "memory_transfer",
        transferId: "tr-live-1",
        suggestions: [{ sourceId: "s1", content: "Old transfer suggestion" }],
      },
    ]
    const parked = deriveMemoryGateState(parkedEntries, "previewing_memory", null)
    expect(parked.openTransfersById.get("tr-live-1")).toMatchObject({
      transferId: "tr-live-1",
      count: 1,
      scanning: false,
      superseded: false,
    })
    expect(parked.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("previewing_memory", parked)).toBe("waiting_for_user")

    // Host invalidates transfer gate -> emits memory_transfer_result(suggestions: [], done: false) before recomputation.
    const invalidatingEntries: TranscriptEntry[] = [
      ...parkedEntries,
      {
        _id: "trr-inv",
        createdAt: 3,
        kind: "memory_transfer_result",
        transferId: "tr-live-1",
        suggestions: [],
        done: false,
      },
    ]
    const recomputing = deriveMemoryGateState(invalidatingEntries, "previewing_memory", null)
    expect(recomputing.openTransfersById.get("tr-live-1")).toMatchObject({
      transferId: "tr-live-1",
      count: 0,
      scanning: true,
      superseded: false,
    })
    expect(recomputing.hasOpenGate).toBe(true)
    expect(recomputing.hasParkedGate).toBe(false)
    expect(deriveEffectiveChatStatus("previewing_memory", recomputing)).toBe("previewing_memory")

    // Recomputed done: true result arrives -> card re-parks and becomes actionable again.
    const refreshed = deriveMemoryGateState(
      [
        ...invalidatingEntries,
        {
          _id: "trr-done",
          createdAt: 4,
          kind: "memory_transfer_result",
          transferId: "tr-live-1",
          suggestions: [{ sourceId: "s1", content: "Refreshed transfer suggestion" }],
          done: true,
        },
      ],
      "previewing_memory",
      null,
    )
    expect(refreshed.openTransfersById.get("tr-live-1")).toMatchObject({
      transferId: "tr-live-1",
      count: 1,
      scanning: false,
      superseded: false,
    })
    expect(refreshed.hasParkedGate).toBe(true)
    expect(deriveEffectiveChatStatus("previewing_memory", refreshed)).toBe("waiting_for_user")
  })
})

describe("Round-4 regressions: CSPRNG (F-3), queued reconciliation (F-4), chunked drafts (F-5), dequeue resilience (F-7), slash non-merge (F-8), and ChatScreen actions (F-10)", () => {
  function makeSnapshot(overrides?: Partial<ChatSnapshot>): ChatSnapshot {
    return {
      runtime: {
        memoryDisabled: false,
        chatId: "chat-1",
        projectId: "proj-1",
        localPath: "/repo",
        title: "Test Chat",
        status: "running",
        pendingMemoryPreviewId: null,
        isDraining: false,
        provider: "pi",
        planMode: false,
        sessionToken: null,
        streamingText: null,
      },
      queuedMessages: [],
      messages: [],
      history: { hasOlder: false, olderCursor: null, recentLimit: 200 },
      ...overrides,
    }
  }

  test("F-3: draftStore registers expo-crypto CSPRNG so createClientRequestId does not fall back to Math.random() on Hermes", async () => {
    await import("./draftStore")
    const before = expoCryptoUuidCalls
    const originalCrypto = globalThis.crypto
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true })
    try {
      const id = createClientRequestId()
      expect(id).toMatch(/^[0-9a-f-]{36}$/i)
      expect(expoCryptoUuidCalls).toBe(before + 1)
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: originalCrypto, configurable: true, writable: true })
    }
  })

  test("F-5: draftStore chunks >1900-byte drafts cleanly across SecureStore keys without wiping Keychain while typing, restores full text on cold start, and uses truthful copy past the multi-chunk cap", async () => {
    const draftStore = await import("./draftStore")
    const disk = new Map<string, string>()
    const oversizedWrites: Array<{ key: string; bytes: number }> = []
    const makeBackend = () => ({
      getItemAsync: async (key: string) => disk.get(key) ?? null,
      setItemAsync: async (key: string, value: string) => {
        const bytes = utf8ByteLength(value)
        if (bytes > MAX_SECURE_STORE_DRAFT_BYTES) {
          oversizedWrites.push({ key, bytes })
        }
        disk.set(key, value)
      },
      deleteItemAsync: async (key: string) => {
        disk.delete(key)
      },
    })
    draftStore.setDraftStorageBackendForTesting(makeBackend())

    try {
      // 1. Typing across the 1,900-byte boundary (1,800B -> 3,600B -> 10,000B CJK + emoji surrogate pairs).
      const smallDraft = "a".repeat(1_500)
      draftStore.savePersistedDraftState("chat-long", { draft: smallDraft, pendingRetry: null, sendError: null }, { immediate: true })
      await draftStore.flushAllDraftWrites()
      expect(disk.has(draftStore.secureStoreKeyForDraft("chat-long"))).toBe(true)

      const mediumCjkDraft = "请帮我排查这个多段落长消息的持久化问题🚀。".repeat(80) // ~4,800 UTF-8 bytes
      expect(utf8ByteLength(mediumCjkDraft)).toBeGreaterThan(4_000)
      expect(splitStringByUtf8Bytes(mediumCjkDraft, MAX_SECURE_STORE_DRAFT_BYTES).join("")).toBe(mediumCjkDraft)
      draftStore.savePersistedDraftState("chat-long", { draft: mediumCjkDraft, pendingRetry: null, sendError: null }, { immediate: true })
      await draftStore.flushAllDraftWrites()
      expect(oversizedWrites).toEqual([])
      expect(disk.has(draftStore.secureStoreKeyForDraft("chat-long"))).toBe(true)
      const mediumKey = draftStore.secureStoreKeyForDraft("chat-long")
      const mediumManifest = JSON.parse(disk.get(mediumKey)!)
      const mediumChunks = [...disk.keys()].filter((key) => key.startsWith(`${mediumKey}.g${mediumManifest.g}.c`))
      expect(mediumChunks.length).toBeGreaterThanOrEqual(2)

      // Cold restart: empty in-memory cache -> loads 100% verbatim draft from chunks!
      draftStore.setDraftStorageBackendForTesting(makeBackend())
      const loadedDraft = await draftStore.loadPersistedDraftState("chat-long")
      expect(loadedDraft?.draft).toBe(mediumCjkDraft)

      // 2. Cold-start uncommitted send >1,900 bytes (~6,000 bytes) restores FULL prompt text verbatim!
      const largeUnackedPrompt = "Detailed multi-paragraph review prompt with CJK 中文 and context. ".repeat(90)
      expect(utf8ByteLength(largeUnackedPrompt)).toBeGreaterThan(5_000)
      const inFlight = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
        clientRequestId: "K-large-chunked",
        content: largeUnackedPrompt,
        action: "send",
        baseline: captureColdStartBaseline([], []),
        sentAt: 1000,
      })
      draftStore.savePersistedDraftState("chat-inflight-large", inFlight, { immediate: true })
      await draftStore.flushAllDraftWrites()
      expect(oversizedWrites).toEqual([])

      draftStore.setDraftStorageBackendForTesting(makeBackend())
      const rehydratedInFlight = await draftStore.loadPersistedDraftState("chat-inflight-large")
      expect(rehydratedInFlight?.inFlightSend?.content).toBe(largeUnackedPrompt.trim())
      const reconciled = reconcileColdStartInFlightSend(rehydratedInFlight!, [], [])
      expect(reconciled.committed).toBe(false)
      expect(reconciled.state.draft).toBe(largeUnackedPrompt.trim())
      expect(reconciled.state.pendingRetry?.clientRequestId).toBe("K-large-chunked")

      // 3. Shrinking back below 1,900 bytes cleans up stale chunk keys.
      draftStore.savePersistedDraftState("chat-long", { draft: "Short again", pendingRetry: null, sendError: null }, { immediate: true })
      await draftStore.flushAllDraftWrites()
      for (const key of mediumChunks) expect(disk.has(key)).toBe(false)

      // 4. Exceeding the 8-chunk (~15 KB) cap falls back to hash-only metadata and surfaces truthful non-actionable copy.
      const giantPrompt = "超大文本提示词".repeat(1_200) // >25,000 UTF-8 bytes (> 8 * 1,900)
      expect(utf8ByteLength(giantPrompt)).toBeGreaterThan(MAX_DRAFT_STORAGE_CHUNKS * MAX_SECURE_STORE_DRAFT_BYTES)
      const giantInFlight = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
        clientRequestId: "K-giant-1",
        content: giantPrompt,
        action: "send",
        baseline: captureColdStartBaseline([], []),
        sentAt: 2000,
      })
      draftStore.savePersistedDraftState("chat-giant", giantInFlight, { immediate: true })
      await draftStore.flushAllDraftWrites()
      expect(oversizedWrites).toEqual([])

      draftStore.setDraftStorageBackendForTesting(makeBackend())
      const rehydratedGiant = await draftStore.loadPersistedDraftState("chat-giant")
      expect(rehydratedGiant?.inFlightSend?.clientRequestId).toBe("K-giant-1")
      expect(rehydratedGiant?.inFlightSend?.content).toBe("")
      const reconciledGiant = reconcileColdStartInFlightSend(rehydratedGiant!, [], [])
      expect(reconciledGiant.committed).toBe(false)
      expect(reconciledGiant.state.draft).toBe("")
      expect(reconciledGiant.state.sendError).toBe(OVERSIZED_UNCOMMITTED_SEND_ERROR)
      expect(reconciledGiant.state.sendError).not.toContain("Tap send to retry")

      // 5. clearAllPersistedDrafts wipes all chunk keys as well as base keys and index.
      await draftStore.clearAllPersistedDrafts()
      await draftStore.flushAllDraftWrites()
      expect(disk.size).toBe(0)
    } finally {
      draftStore.setDraftStorageBackendForTesting()
    }
  })

  test("flushing an oversized unsent edit preserves the last saved multi-chunk draft", async () => {
    const chatId = "chat-oversized-edit"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const original = applyDraftEdit(EMPTY_DRAFT_STATE, "a".repeat(14_000))
    const oversized = applyDraftEdit(original, original.draft + "b".repeat(
      MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS,
    ))
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, original)
      await store.flushAllDraftWrites()
      const committed = new Map(disk)
      store.savePersistedDraftState(chatId, oversized, { immediate: false })
      await store.flushAllDraftWrites()
      expect(store.getCachedDraftState(chatId)).toEqual(oversized)
      expect(disk).toEqual(committed)

      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(original)

      store.savePersistedDraftState(chatId, EMPTY_DRAFT_STATE, { immediate: false })
      await store.flushAllDraftWrites()
      expect(disk.size).toBe(0)
      expect(await store.loadPersistedDraftState(chatId)).toBeNull()
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("dismissing a parked command over an oversized edit clears recovery without losing the last saved draft", async () => {
    const chatId = "chat-discard"
    const key = store.secureStoreKeyForDraft(chatId)
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const saved = applyDraftEdit(EMPTY_DRAFT_STATE, "saved text")
    const parked = applyFailedSendRestore(saved, "/review", "Offline", "K-discard", "send")
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, parked)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(parked)
      const pasted = "b".repeat(MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS)
      store.updatePersistedDraftState(chatId, (live) => applyDraftEdit(live, pasted), { immediate: false })
      store.flushPersistedDraftState(chatId)
      await store.flushAllDraftWrites()
      expect(parsePersistedDraftState(disk.get(key))).toMatchObject({
        draft: saved.draft,
        parkedDrafts: [{ content: "/review", retry: { clientRequestId: "K-discard" } }],
      })
      store.updatePersistedDraftState(chatId, (live) => resolveParkedDraft(live, live.parkedDrafts![0]!, "discard"))
      expect(store.getCachedDraftState(chatId)?.draft).toBe(pasted)
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(saved)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("an oversized paste preserves the last saved retry and its draft together until host reconciliation", async () => {
    const chatId = "chat-timeout"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const saved = applyFailedSendRestore(EMPTY_DRAFT_STATE, "hello", "Timed out", "r1", "send")
    const pasted = "b".repeat(MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS)
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, saved)
      await store.flushAllDraftWrites()
      store.updatePersistedDraftState(chatId, (live) => applyDraftEdit(live, pasted), { immediate: false })
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(saved)
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, makeSnapshot({
        messages: [{ _id: "p1", createdAt: 1, kind: "user_prompt", content: "hello", clientRequestId: "r1" }],
      }))
      await store.flushAllDraftWrites()
      expect(store.getCachedDraftState(chatId)).toBeNull()
      expect(disk.size).toBe(0)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("an oversized failed send keeps a hash retry without assigning its ID to the prior saved draft", async () => {
    const chatId = "chat-oversized-retry"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const saved = applyDraftEdit(EMPTY_DRAFT_STATE, "saved text")
    const content = "a".repeat(MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS)
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, saved)
      await store.flushAllDraftWrites()
      store.savePersistedDraftState(chatId, applyFailedSendRestore(EMPTY_DRAFT_STATE, content, "Timed out", "r-large"))
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      const hydrated = await store.loadPersistedDraftState(chatId)
      expect(hydrated?.draft).toBe(saved.draft)
      expect(resolveSendClientRequestId(saved.draft, hydrated?.pendingRetry ?? null, () => "fresh")).toBe("fresh")
      expect(resolveSendClientRequestId(content, hydrated?.pendingRetry ?? null, () => "fresh")).toBe("r-large")
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("parked retry text gets recovery space without displacing the prior saved draft", async () => {
    const chatId = "chat-recovery-budget"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const saved = applyDraftEdit(EMPTY_DRAFT_STATE, "a".repeat(14_000))
    const oversized = applyDraftEdit(saved, "b".repeat(MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS))
    const parked = applyFailedSendRestore(oversized, `/review ${"c".repeat(1_592)}`, "Timed out", "r-parked")
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, saved)
      await store.flushAllDraftWrites()
      store.savePersistedDraftState(chatId, parked)
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual({ ...parked, draft: saved.draft })
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a long send waits for a chunked recovery manifest and keeps its UUID and parked text across restart", async () => {
    const chatId = "chat-recovery-manifest"
    const key = store.secureStoreKeyForDraft(chatId)
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const content = "b".repeat(8_000)
    const initial = parkRestoredDraft(EMPTY_DRAFT_STATE, "草".repeat(2_666) + "ab", {
      clientRequestId: "prior", action: "queue",
    })
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const sent: ClientCommand[] = []
    let atDispatch = new Map<string, string>()
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, initial)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting({
        ...backend,
        setItemAsync: async (nextKey, value) => {
          if (nextKey === key) {
            writing.resolve()
            await release.promise
          }
          await backend.setItemAsync(nextKey, value)
        },
      })
      await store.loadPersistedDraftState(chatId)
      store.updatePersistedDraftState(chatId, state => applyDraftEdit(state, content), { immediate: false })
      const uuidCalls = expoCryptoUuidCalls
      const task = actions.performChatSendAction(sendArgs({
        command: async command => {
          atDispatch = new Map(disk)
          sent.push(command)
          return undefined as never
        },
      }, { chatId, content, generateId: undefined }))
      await Promise.race([writing.promise, task])
      expect(sent).toEqual([])
      release.resolve()
      await task
      expect(sent).toHaveLength(1)
      const outbound = sent[0]!
      if (outbound.type !== "chat.send") throw new Error("Expected a direct send")
      expect(outbound.content).toBe(content)
      expect(outbound.clientRequestId).toMatch(/^[a-f0-9-]{14}4[a-f0-9-]{21}$/i)
      expect(expoCryptoUuidCalls).toBeGreaterThan(uuidCalls)
      expect([...atDispatch.values()].every(value => utf8ByteLength(value) <= MAX_SECURE_STORE_DRAFT_BYTES)).toBe(true)
      await store.flushAllDraftWrites()

      // Simulate process death after dispatch but before the acknowledgement.
      store.setDraftStorageBackendForTesting(mapStorage(atDispatch))
      const restored = (await store.loadPersistedDraftState(chatId))!
      expect(restored.parkedDrafts).toEqual(initial.parkedDrafts)
      expect(restored.inFlightSend).toMatchObject({ clientRequestId: outbound.clientRequestId, content })
      const unconfirmed = reconcileColdStartInFlightSend(restored, [], [], false, true)
      expect(unconfirmed.state.draft).toBe(content)
      expect(resolveSendClientRequestId(content, unconfirmed.state.pendingRetry)).toBe(outbound.clientRequestId)
      const delivered = reconcileColdStartInFlightSend(restored, [
        { kind: "user_prompt", _id: "new", content, createdAt: 1, clientRequestId: outbound.clientRequestId },
      ], [], false, true)
      expect(delivered.committed).toBe(true)
      expect(delivered.state).toEqual(initial)
    } finally {
      release.resolve()
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a cold send outside the 200-entry tail stays reserved until older history supplies its receipt", async () => {
    const chatId = "chat-archived-send"
    const disk = new Map<string, string>()
    const anchor: TranscriptEntry = { kind: "user_prompt", _id: "previous", createdAt: 1, content: "Start" }
    const sent = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      content: "/review", clientRequestId: "sent-before-restart", action: "send",
      baseline: captureColdStartBaseline([anchor], []), sentAt: 2,
    })
    const tail: TranscriptEntry[] = Array.from({ length: 200 }, (_, i) => ({
      kind: "assistant_text", text: "progress", _id: `after-${i}`, createdAt: 1_000_000 + i,
    }))
    const backend = mapStorage(disk)
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, sent)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting(backend)
      await store.loadPersistedDraftState(chatId)
      const latest = makeSnapshot()
      latest.runtime.supportsClientRequestId = true
      latest.history = { hasOlder: true, olderCursor: "older", recentLimit: 200 }
      latest.messages = tail
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, latest)
      await store.flushAllDraftWrites()
      expect(store.getCachedDraftState(chatId)).toEqual(sent)
      // A failed fetch or another restart must not offer a retry either.
      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(sent)
      const receipt: TranscriptEntry = {
        kind: "user_prompt", content: "Expanded review command", _id: "submitted",
        createdAt: 3, clientRequestId: "sent-before-restart",
      }
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, latest, [receipt, ...tail])
      await store.flushAllDraftWrites()
      expect(store.getCachedDraftState(chatId)).toBeNull()
      expect(disk.size).toBe(0)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a missing receipt is retryable only after covering the pre-send prompt or exhausting history", () => {
    const anchor: TranscriptEntry = { kind: "user_prompt", _id: "before", createdAt: 10, content: "Prior" }
    for (const baseline of [[anchor], []]) {
      const state = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
        content: "Not delivered", clientRequestId: "unreceived", action: "send",
        baseline: captureColdStartBaseline(baseline, []), sentAt: 1,
      })
      for (const supportsIds of [true, false]) {
        const partial = reconcileColdStartInFlightSend(state, [], [], true, supportsIds)
        expect(partial.reconciled).toBe(false)
        expect(partial.state).toBe(state)
        const complete = reconcileColdStartInFlightSend(state, baseline, [], baseline.length > 0, supportsIds)
        expect(complete.reconciled).toBe(true)
        expect(complete.state.draft).toBe("Not delivered")
        expect(complete.state.pendingRetry?.clientRequestId).toBe("unreceived")
      }
      const queued = [{ id: "new", content: "Not delivered", createdAt: 2, clientRequestId: "unreceived" }]
      expect(reconcileColdStartInFlightSend(state, [], queued, true, true).committed).toBe(true)
    }
  })

  test("an interrupted send keeps the saved draft even when the queue baseline crosses the draft limit", async () => {
    const chatId = "chat-saved-send"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const content = "a".repeat(7_000)
    const initial = parkRestoredDraft(applyDraftEdit(EMPTY_DRAFT_STATE, content), "b".repeat(8_010))
    const baselineQueue = Array.from({ length: 4 }, (_, i) => ({
      id: `uuid-${i}-${"x".repeat(29)}`, content: "earlier", createdAt: i, attachments: [],
    }))
    let snapshot: Map<string, string> | undefined
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, initial)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(initial)
      await actions.performChatSendAction(sendArgs({
        command: async () => {
          snapshot = new Map(disk)
          return undefined as never
        },
      }, { chatId, content, baselineQueue }))
      await store.flushAllDraftWrites()
      if (!snapshot) throw new Error("Send was not dispatched")
      const restarted = mapStorage(snapshot)
      store.setDraftStorageBackendForTesting(restarted)
      const hydrated = (await store.loadPersistedDraftState(chatId))!
      expect(hydrated.inFlightSend?.baseline.queueIds).toEqual(baselineQueue.map(row => row.id))
      const retry = reconcileColdStartInFlightSend(hydrated, [], baselineQueue, false, true)
      expect(retry.state.draft).toBe(content)
      expect(retry.state.parkedDrafts).toEqual(initial.parkedDrafts)
      expect(retry.state.pendingRetry?.clientRequestId).toBe("K-durable")
      store.savePersistedDraftState(chatId, retry.state)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting(restarted)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(retry.state)
      await store.clearAllPersistedDrafts()
      expect(snapshot.size).toBe(0)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  for (const sendBytes of [14_000, 25_000]) {
    test(`a restored command survives acknowledgement and restart during a ${sendBytes}-byte send`, async () => {
      const chatId = "chat-dequeue-on-send"
      const backend = mapStorage(new Map())
      const content = "/review " + "x".repeat(1_992)
      const send = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
        content: "s".repeat(sendBytes), clientRequestId: "K-other", action: "send",
        baseline: captureColdStartBaseline([], []), sentAt: 100,
      })
      store.setDraftStorageBackendForTesting(backend)
      try {
        store.savePersistedDraftState(chatId, send)
        await store.flushAllDraftWrites()
        const commands: ClientCommand[] = []
        await actions.performQueuedMessageDequeueAction({
          chatId, mode: "restore_empty", isMounted: () => true, getLatestSnapshot: () => null,
          message: { id: "expired", content, createdAt: 1, rejection: "stale_native_command" },
          socket: { command: async command => { commands.push(command); return undefined as never } },
        })
        expect(commands).toEqual([{ type: "message.dequeue", chatId, queuedMessageId: "expired" }])
        await store.flushAllDraftWrites()
        store.setDraftStorageBackendForTesting(backend)
        const recovered = (await store.loadPersistedDraftState(chatId))!
        expect(recovered.draft).toBe(content)
        expect(recovered.pendingDequeueRestore).toBeUndefined()
        expect(recovered.inFlightSend?.clientRequestId).toBe("K-other")
        if (sendBytes === 14_000) expect(recovered.inFlightSend?.content).toBe(send.inFlightSend!.content)
        else expect(recovered.inFlightSend?.contentHash).toBe(hashDraftContent(send.inFlightSend!.content))
        const retry = reconcileColdStartInFlightSend(recovered, [], [], false, true).state
        store.savePersistedDraftState(chatId, retry)
        await store.flushAllDraftWrites()
        store.setDraftStorageBackendForTesting(backend)
        expect(await store.loadPersistedDraftState(chatId)).toEqual(retry)
      } finally {
        await store.flushAllDraftWrites()
        store.setDraftStorageBackendForTesting()
      }
    })
  }

  test("compact recovery cannot discard parked messages or a pending dequeue to admit a send", async () => {
    const chatId = "chat-compact-cap"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const pending = { queuedMessageId: "q", content: "/review " + "x".repeat(1_992), mode: "restore_empty" as const }
    const state = parkRestoredDraft({ ...EMPTY_DRAFT_STATE, pendingDequeueRestore: pending }, "a".repeat(8_000))
    store.setDraftStorageBackendForTesting(backend)
    try {
      const inFlight = { clientRequestId: "new", content: "b".repeat(25_000), action: "send" as const,
        baseline: captureColdStartBaseline([], []), sentAt: 1 }
      const saved = await store.updatePersistedDraftStateDurable(chatId, () => applyStartInFlightSend(state, inFlight))
      expect(saved.persisted).toBe(true)
      const refused = await store.updatePersistedDraftStateDurable(chatId, current => parkRestoredDraft(current, "c".repeat(6_000)))
      expect(refused.persisted).toBe(false)
      store.setDraftStorageBackendForTesting(backend)
      const restored = await store.loadPersistedDraftState(chatId)
      expect(restored?.parkedDrafts).toEqual(state.parkedDrafts)
      expect(restored?.pendingDequeueRestore).toEqual(pending)
      expect(restored?.inFlightSend?.clientRequestId).toBe("new")
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("refuses restorative dequeue replace when prior saved draft and command cannot fit together", async () => {
    const chatId = "chat-restore-budget"
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const saved = applyDraftEdit(EMPTY_DRAFT_STATE, "a".repeat(14_000))
    const largeExpiredCommand: QueuedChatMessage = {
      id: "q-large-expired",
      content: `/review ${"c".repeat(1_592)}`,
      attachments: [],
      createdAt: 1,
      rejection: "stale_native_command",
    }
    let dequeueCalls = 0
    let reportedError: string | null = null
    store.setDraftStorageBackendForTesting(backend)
    try {
      store.savePersistedDraftState(chatId, saved)
      await store.flushAllDraftWrites()
      await actions.performQueuedMessageDequeueAction({
        chatId,
        message: largeExpiredCommand,
        mode: "replace",
        socket: {
          command: async <T = unknown>() => {
            dequeueCalls += 1
            return {} as T
          },
        },
        getLatestSnapshot: () => null,
        isMounted: () => true,
        onError: (msg) => {
          reportedError = msg
        },
      })
      await store.flushAllDraftWrites()
      expect(dequeueCalls).toBe(0)
      expect(reportedError).toBe("Could not save restore state on this device. Message was not removed — try again.")

      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(saved)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("an interrupted same-length three-chunk replacement leaves the previous draft readable", async () => {
    const chatId = "chat-chunks"
    const key = store.secureStoreKeyForDraft(chatId)
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const original = { ...EMPTY_DRAFT_STATE, draft: ` ${"a".repeat(4_000)} ` }
    const replacement = { ...original, draft: ` ${"b".repeat(4_000)} ` }
    store.setDraftStorageBackendForTesting(backend)
    try {
      expect((await store.updatePersistedDraftStateDurable(chatId, () => original)).persisted).toBe(true)
      const manifest = JSON.parse(disk.get(key)!)
      expect(manifest.n).toBe(3)
      expect(manifest.l).toBe(serializePersistedDraftState(replacement)!.length)
      const committed = new Map(disk)
      for (const phase of ["chunk", "manifest"]) {
        const attemptedWrites: string[] = []
        store.setDraftStorageBackendForTesting({
          ...backend,
          setItemAsync: async (nextKey, value) => {
            attemptedWrites.push(nextKey)
            if (phase === "chunk" ? nextKey.endsWith(".c1") : nextKey === key) {
              throw new Error("Interrupted replacement")
            }
            await backend.setItemAsync(nextKey, value)
          },
        })
        expect((await store.updatePersistedDraftStateDurable(chatId, () => replacement)).persisted).toBe(false)
        const expectedWrites = [expect.stringMatching(/\.g[^.]+\.c0$/), expect.stringMatching(/\.g[^.]+\.c1$/)]
        if (phase === "manifest") expectedWrites.push(expect.stringMatching(/\.g[^.]+\.c2$/))
        expect(attemptedWrites).toEqual(phase === "manifest" ? [...expectedWrites, key] : expectedWrites)
        expect(disk).toEqual(committed)
        store.setDraftStorageBackendForTesting(backend)
        expect(await store.loadPersistedDraftState(chatId)).toEqual(original)
      }

      // A same-length fragment that still parses as JSON must fail the checksum.
      const chunk = `${key}.g${manifest.g}.c1`
      disk.set(chunk, disk.get(chunk)!.replace("a", "X"))
      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toBeNull()
      expect(hashExactString("hello")).toBe("a430d84680aabd0b")
      expect(hashExactString("hello ")).not.toBe(hashExactString("hello"))
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("unpair wipes chunks left behind by a crash before or just after manifest commit", async () => {
    const chatId = "chat-crash"
    const key = store.secureStoreKeyForDraft(chatId)
    const original = applyDraftEdit(EMPTY_DRAFT_STATE, "a".repeat(4_000))
    const replacement = applyDraftEdit(original, "b".repeat(4_000))
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const crashImages: Map<string, string>[] = []
    store.setDraftStorageBackendForTesting({
      ...backend,
      setItemAsync: async (nextKey, value) => {
        await backend.setItemAsync(nextKey, value)
        if (/\.g[^.]+\.c0$/.test(nextKey) || (nextKey === key && disk.has(`${key}.g0.c0`) && disk.has(`${key}.g1.c0`))) {
          crashImages.push(new Map(disk))
        }
      },
    })
    try {
      await store.updatePersistedDraftStateDurable(chatId, () => original)
      await store.updatePersistedDraftStateDurable(chatId, () => replacement)
      expect(crashImages.map((image) => image.get(key) && JSON.parse(image.get(key)!).g)).toEqual([undefined, "0", "1"])
      for (const image of crashImages) {
        store.setDraftStorageBackendForTesting(mapStorage(image))
        await store.clearAllPersistedDrafts()
        expect(image.size).toBe(0)
      }
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  for (const removal of ["delete", "eviction", "wipe"]) {
    test(`${removal} removes both generation-scoped and legacy chunks after migration`, async () => {
      const chatId = "chat-legacy"
      const key = store.secureStoreKeyForDraft(chatId)
      const state = { ...EMPTY_DRAFT_STATE, draft: "旧文🙂".repeat(500) }
      const serialized = serializePersistedDraftState(state)!
      const chunks = splitStringByUtf8Bytes(serialized, MAX_SECURE_STORE_DRAFT_BYTES)
      const disk = new Map([[key, JSON.stringify({ v: "chunks", n: chunks.length, l: serialized.length })]])
      chunks.forEach((chunk, index) => disk.set(store.secureStoreChunkKeyForDraft(chatId, index), chunk))
      const backend = mapStorage(disk)
      store.setDraftStorageBackendForTesting(backend)
      try {
        expect(await store.loadPersistedDraftState(chatId)).toEqual(state)
        const migrated = await store.updatePersistedDraftStateDurable(chatId, (live) => applyDraftEdit(live, live.draft + "!"))
        expect(migrated.persisted).toBe(true)
        const legacyKey = store.secureStoreChunkKeyForDraft(chatId, 0)
        expect(disk.has(legacyKey)).toBe(false)
        disk.set(legacyKey, "unreferenced legacy fragment")
        store.setDraftStorageBackendForTesting(backend)
        if (removal === "delete") store.clearPersistedDraftState(chatId)
        if (removal === "wipe") await store.clearAllPersistedDrafts()
        if (removal === "eviction") {
          for (let i = 0; i < 40; i++) {
            store.savePersistedDraftState(`chat-new-${i}`, { ...EMPTY_DRAFT_STATE, draft: "New text" })
          }
        }
        await store.flushAllDraftWrites()
        expect([...disk.keys()].filter((savedKey) => savedKey === key || savedKey.startsWith(`${key}.`))).toEqual([])
        if (removal === "eviction") {
          expect(await store.loadPersistedDraftState("chat-new-39")).toMatchObject({ draft: "New text" })
        } else {
          expect(disk.size).toBe(0)
        }
      } finally {
        await store.flushAllDraftWrites()
        store.setDraftStorageBackendForTesting()
      }
    })
  }

  for (const operation of ["send", "dequeue"] as const) {
    for (const outcome of ["persisted", "rejected"] as const) {
      test(`${operation} waits for recovery storage and aborts dispatch when it is ${outcome === "rejected" ? "rejected" : "not yet persisted"}`, async () => {
        const chatId = "chat-1"
        const key = store.secureStoreKeyForDraft(chatId)
        const initial = { ...EMPTY_DRAFT_STATE, draft: "Review the example" }
        const disk = new Map([[key, serializePersistedDraftState(initial)!]])
        const backend = mapStorage(disk)
        const startedWriting = Promise.withResolvers<void>()
        const finishWriting = Promise.withResolvers<void>()
        let attempted = false
        const sent: Array<{ command: ClientCommand; raw: string | undefined }> = []
        const errors: string[] = []
        const setError = (message: string | null) => { if (message) errors.push(message) }
        const socket: ChatCommandSocket = {
          command: async (command) => {
            sent.push({ command, raw: disk.get(key) })
            return undefined as never
          },
        }
        store.setDraftStorageBackendForTesting({
          ...backend,
          setItemAsync: async (nextKey, value) => {
            if (nextKey === key && !attempted) {
              attempted = true
              startedWriting.resolve()
              await finishWriting.promise
              if (outcome === "rejected") throw new Error("SecureStore failed")
            }
            await backend.setItemAsync(nextKey, value)
          },
        })
        await store.loadPersistedDraftState(chatId)
        const message: QueuedChatMessage = {
          id: "q-durable", content: "/review", createdAt: 1, rejection: "stale_native_command",
        }
        const task = operation === "send"
          ? actions.performChatSendAction(sendArgs(socket, { setSendError: setError }))
          : actions.performQueuedMessageDequeueAction({
              chatId, message, mode: "replace", socket, getLatestSnapshot: () => null,
              isMounted: () => true, onError: setError,
            })
        try {
          await startedWriting.promise
          expect(sent).toEqual([])
          finishWriting.resolve()
          await task
          if (outcome === "persisted") {
            expect(sent).toHaveLength(1)
            expect(sent[0]!.command.type).toBe(operation === "send" ? "chat.send" : "message.dequeue")
            const committed = parsePersistedDraftState(sent[0]!.raw)
            if (operation === "send") expect(committed?.inFlightSend?.clientRequestId).toBe("K-durable")
            else expect(committed?.pendingDequeueRestore?.queuedMessageId).toBe(message.id)
          } else {
            expect(sent).toEqual([])
            const restored = store.getCachedDraftState(chatId)
            expect(restored?.draft).toBe(initial.draft)
            if (operation === "send") {
              expect(restored?.pendingRetry?.clientRequestId).toBe("K-durable")
              expect(restored?.inFlightSend).toBeUndefined()
              expect(store.isInFlightSendActive(chatId)).toBe(false)
              expect(errors[0]).toContain("Message was not sent")
            } else {
              expect(restored?.pendingDequeueRestore).toBeUndefined()
              expect(store.isDequeueActive(chatId, message.id)).toBe(false)
              expect(errors[0]).toContain("Message was not removed")
            }
          }
        } finally {
          finishWriting.resolve()
          await task
          await store.flushAllDraftWrites()
          store.setDraftStorageBackendForTesting()
        }
      })
    }
  }

  test("a second restorative dequeue cannot overwrite the first command waiting for its ack", async () => {
    const chatId = "chat-two-restores"
    const disk = new Map<string, string>()
    const started = Promise.withResolvers<void>()
    const ack = Promise.withResolvers<void>()
    const sent: ClientCommand[] = []
    const socket: ChatCommandSocket = {
      command: async (command) => {
        sent.push(command)
        started.resolve()
        await ack.promise
        return undefined as never
      },
    }
    const restore = (id: string, content: string) => actions.performQueuedMessageDequeueAction({
      chatId, socket, mode: "restore_empty", getLatestSnapshot: () => null, isMounted: () => true,
      message: { id, content, createdAt: 1, rejection: "stale_native_command" },
    })
    store.setDraftStorageBackendForTesting(mapStorage(disk))
    const first = restore("q-first", "/review")
    try {
      await started.promise
      const second = restore("q-second", "/init")
      // Release either call in a faulty implementation so the test still settles.
      await store.flushAllDraftWrites()
      ack.resolve()
      await Promise.all([first, second])
      expect(sent).toEqual([{ type: "message.dequeue", chatId, queuedMessageId: "q-first" }])
      expect(store.getCachedDraftState(chatId)?.draft).toBe("/review")
      expect(store.getCachedDraftState(chatId)?.pendingDequeueRestore).toBeUndefined()
      await store.flushAllDraftWrites()
      expect(parsePersistedDraftState(disk.get(store.secureStoreKeyForDraft(chatId)))?.draft).toBe("/review")
    } finally {
      ack.resolve()
      await first
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a supporting host's keyless prompt cannot clear a rehydrated send", async () => {
    const chatId = "chat-reconcile-keyed"
    const content = "Same text typed on both devices"
    const initial = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
      clientRequestId: "K-mobile", content, action: "send",
      baseline: captureColdStartBaseline([], []), sentAt: 1,
    })
    store.setDraftStorageBackendForTesting(mapStorage(new Map()))
    try {
      await store.updatePersistedDraftStateDurable(chatId, () => initial)
      const base = makeSnapshot()
      const desktopPrompt: TranscriptEntry = { _id: "desktop", createdAt: 2, kind: "user_prompt", content }
      const snapshot = {
        ...base,
        runtime: { ...base.runtime, supportsClientRequestId: true },
        messages: [desktopPrompt],
      }
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, snapshot)
      expect(store.getCachedDraftState(chatId)).toMatchObject({
        draft: content, pendingRetry: { clientRequestId: "K-mobile" },
      })
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, {
        ...snapshot,
        messages: [desktopPrompt, {
          _id: "mobile", createdAt: 3, kind: "user_prompt", content: "Rewritten", clientRequestId: "K-mobile",
        }],
      })
      expect(store.getCachedDraftState(chatId)).toBeNull()
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("timed-out ordinary sends stay separate from a newer draft and earlier recovery", async () => {
    const chatId = "chat-timed-out-with-edits"
    // A v2 entry from before multiple recoveries were supported.
    const backend = mapStorage(new Map([[store.secureStoreKeyForDraft(chatId), JSON.stringify({
      v: 2, p: "/review", pr: "K-previous", pa: "queue",
    })]]))
    const started = Promise.withResolvers<void>()
    const disconnect = Promise.withResolvers<void>()
    const newerDraft = "Type this while waiting"
    const original = "Message that may have reached the host"
    let pending: PendingSendReconciliation | null = null
    const snapshot = makeSnapshot()
    const clearPending = () => {
      const current = pending
      if (current) clearTimeout(current.timer)
      pending = null
      return current
    }
    store.setDraftStorageBackendForTesting(backend)
    await store.loadPersistedDraftState(chatId)
    const settled = Promise.withResolvers<void>()
    const sending = actions.performChatSendAction(sendArgs({
      command: async () => {
        started.resolve()
        await disconnect.promise
        throw new Error("Disconnected from the MemoSync host")
      },
    }, {
      chatId, content: original, generateId: () => "K-uncertain",
      getLatestSnapshot: () => snapshot,
      getPendingSendReconciliation: () => pending,
      setPendingSendReconciliation: (next) => { pending = next },
      clearPendingSendReconciliation: clearPending,
      setReconcilingSend: (value) => { if (!value) settled.resolve() },
      reconcileTimeoutMs: 0,
    }))
    try {
      await started.promise
      store.updatePersistedDraftState(chatId, (live) => applyDraftEdit(live, newerDraft))
      disconnect.resolve()
      await sending
      await settled.promise
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      const restored = (await store.loadPersistedDraftState(chatId))!
      expect(restored.draft).toBe(newerDraft)
      const [earlier, uncertain] = restored.parkedDrafts!
      expect(earlier).toEqual({ content: "/review", retry: { clientRequestId: "K-previous", action: "queue" } })
      expect(uncertain?.content).toBe(original)
      const afterDiscard = resolveParkedDraft(restored, earlier!, "discard")
      expect(afterDiscard.draft).toBe(newerDraft)
      const toRetry = resolveParkedDraft(afterDiscard, uncertain!, "replace")
      expect(resolveSendClientRequestId(toRetry.draft, toRetry.pendingRetry)).toBe("K-uncertain")

      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, {
        ...snapshot,
        messages: [{ _id: "committed", createdAt: 2, kind: "user_prompt", content: original, clientRequestId: "K-uncertain" }],
      })
      expect(store.getCachedDraftState(chatId)).toMatchObject({
        draft: newerDraft, parkedDrafts: [earlier],
      })
    } finally {
      disconnect.resolve()
      await sending
      clearPending()
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a send waiting for durable storage does not dispatch across a chat reconnect", async () => {
    const chatId = "chat-send-reconnect"
    const key = store.secureStoreKeyForDraft(chatId)
    const startedWriting = Promise.withResolvers<void>()
    const finishWriting = Promise.withResolvers<void>()
    const backend = mapStorage(new Map())
    let currentConnection = true
    store.setDraftStorageBackendForTesting({
      ...backend,
      setItemAsync: async (nextKey, value) => {
        if (nextKey === key) {
          startedWriting.resolve()
          await finishWriting.promise
        }
        await backend.setItemAsync(nextKey, value)
      },
    })
    const command = mock(async () => undefined as never)
    const task = actions.performChatSendAction(sendArgs({ command }, {
      chatId, canDispatch: () => currentConnection,
    }))
    try {
      await startedWriting.promise
      currentConnection = false
      finishWriting.resolve()
      await task
      expect(command).not.toHaveBeenCalled()
      expect(store.getCachedDraftState(chatId)?.draft).toBe("Review the example")
      expect(store.getCachedDraftState(chatId)?.inFlightSend).toBeUndefined()
    } finally {
      finishWriting.resolve()
      await task
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a second screen cannot replace a send waiting for acknowledgment", async () => {
    const chatId = "chat-reopened-send"
    const started = Promise.withResolvers<void>()
    const ack = Promise.withResolvers<void>()
    const command = mock(async () => {
      started.resolve()
      await ack.promise
      return undefined as never
    })
    store.setDraftStorageBackendForTesting(mapStorage(new Map()))
    const first = actions.performChatSendAction(sendArgs({ command }, { chatId, isMounted: () => false }))
    try {
      await started.promise
      const laterDraft = "Type this on the reopened screen"
      store.updatePersistedDraftState(chatId, (current) => applyDraftEdit(current, laterDraft))
      await actions.performChatSendAction(sendArgs({ command }, {
        chatId, content: laterDraft, generateId: () => "K-second-screen",
      }))
      expect(command).toHaveBeenCalledTimes(1)
      expect(store.getCachedDraftState(chatId)?.inFlightSend?.clientRequestId).toBe("K-durable")
      ack.resolve()
      await first
      expect(store.getCachedDraftState(chatId)?.draft).toBe(laterDraft)
    } finally {
      ack.resolve()
      await first
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("restoring an expired command after reconnect does not replace edits made after confirmation", async () => {
    const chatId = "chat-edit-during-restore"
    const backend = mapStorage(new Map())
    const message: QueuedChatMessage = {
      id: "q-edit-during-restore", content: "/review", createdAt: 1, rejection: "stale_native_command",
    }
    const started = Promise.withResolvers<void>()
    const disconnect = Promise.withResolvers<void>()
    store.setDraftStorageBackendForTesting(backend)
    store.savePersistedDraftState(chatId, applyDraftEdit(EMPTY_DRAFT_STATE, "Approved for replacement"))
    const restoring = actions.performQueuedMessageDequeueAction({
      chatId, message, mode: "replace", getLatestSnapshot: () => null, isMounted: () => false,
      socket: {
        command: async () => {
          started.resolve()
          await disconnect.promise
          throw new Error("Disconnected from the MemoSync host")
        },
      },
    })
    try {
      await started.promise
      const laterDraft = "New text typed while waiting for the host"
      store.updatePersistedDraftState(chatId, (live) => applyDraftEdit(live, laterDraft))
      disconnect.resolve()
      await restoring
      await store.flushAllDraftWrites()

      store.setDraftStorageBackendForTesting(backend)
      await store.loadPersistedDraftState(chatId)
      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, makeSnapshot())
      expect(store.getCachedDraftState(chatId)).toMatchObject({
        draft: laterDraft,
        parkedDrafts: [{ content: message.content }],
      })
      expect(store.getCachedDraftState(chatId)?.pendingDequeueRestore).toBeUndefined()
    } finally {
      disconnect.resolve()
      await restoring
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("an ambiguous dequeue keeps its restore slot until the next authoritative snapshot reconciles it", async () => {
    const chatId = "chat-ambiguous-dequeue"
    const disk = new Map<string, string>()
    const sent: string[] = []
    const socket: ChatCommandSocket = {
      command: async (command) => {
        if (command.type === "message.dequeue") {
          sent.push(command.queuedMessageId)
          if (command.queuedMessageId === "q-first") throw new Error("Disconnected from the MemoSync host")
        }
        return undefined as never
      },
    }
    const first: QueuedChatMessage = { id: "q-first", content: "/review", createdAt: 1, rejection: "stale_native_command" }
    const second: QueuedChatMessage = { ...first, id: "q-second", content: "/init" }
    const restore = (message: QueuedChatMessage) => actions.performQueuedMessageDequeueAction({
      chatId, socket, message, mode: "restore_empty", getLatestSnapshot: () => null, isMounted: () => true,
    })
    store.setDraftStorageBackendForTesting(mapStorage(disk))
    try {
      await restore(first)
      expect(store.isDequeueActive(chatId, first.id)).toBe(false)
      await actions.performQueuedMessageDequeueAction({
        chatId, socket, message: first, mode: "remove", getLatestSnapshot: () => null, isMounted: () => true,
      })
      await restore(second)
      expect(sent).toEqual([first.id])

      actions.reconcilePersistedDraftAgainstChatSnapshot(chatId, makeSnapshot({ queuedMessages: [second] }))
      expect(store.getCachedDraftState(chatId)?.draft).toBe(first.content)
      await restore(second)
      expect(sent).toEqual([first.id, second.id])
      expect(store.getCachedDraftState(chatId)).toMatchObject({
        draft: first.content, parkedDrafts: [{ content: second.content }],
      })
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  for (const commandBytes of [1_600, 2_000]) {
    test(`a ${commandBytes}-byte restorative dequeue survives an oversized paste before and after its ack`, async () => {
      const chatId = "chat-long-restore"
      const content = `/review ${"a".repeat(commandBytes - 8)}`
      const started = Promise.withResolvers<void>()
      const ack = Promise.withResolvers<void>()
      const disk = new Map<string, string>()
      const inFlight = applyStartInFlightSend(EMPTY_DRAFT_STATE, {
        clientRequestId: "K-other-send", content: "Short send", action: "send",
        baseline: captureColdStartBaseline([], []), sentAt: 1,
      })
      const initial = parkRestoredDraft(inFlight, `/init ${"b".repeat(300)}`)
      const backend = mapStorage(disk)
      store.setDraftStorageBackendForTesting(backend)
      store.savePersistedDraftState(chatId, initial)
      store.markInFlightSendActive(chatId, "K-other-send")
      const restore = actions.performQueuedMessageDequeueAction({
        chatId, mode: "restore_empty", getLatestSnapshot: () => null, isMounted: () => true,
        message: { id: "q-long", content, createdAt: 1, rejection: "stale_native_command" },
        socket: {
          command: async () => {
            started.resolve()
            await ack.promise
            return undefined as never
          },
        },
      })
      try {
        await started.promise
        const oversized = "c".repeat(MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS)
        store.updatePersistedDraftState(chatId, (live) => applyDraftEdit(live, oversized), { immediate: false })
        await store.flushAllDraftWrites()
        const beforeAck = mapStorage(new Map(disk))
        ack.resolve()
        await restore
        await store.flushAllDraftWrites()

        store.setDraftStorageBackendForTesting(backend)
        const restored = await store.loadPersistedDraftState(chatId)
        expect(restored?.draft).toBe("")
        expect(restored?.parkedDrafts).toEqual([...initial.parkedDrafts!, { content }])
        expect(restored?.pendingDequeueRestore).toBeUndefined()

        store.setDraftStorageBackendForTesting(beforeAck)
        const pending = await store.loadPersistedDraftState(chatId)
        expect(pending?.pendingDequeueRestore).toEqual({ queuedMessageId: "q-long", content, mode: "restore_empty" })
        expect(pending?.inFlightSend).toEqual(inFlight.inFlightSend)
        expect(pending?.parkedDrafts).toEqual(initial.parkedDrafts)
      } finally {
        ack.resolve()
        await restore
        await store.flushAllDraftWrites()
        store.setDraftStorageBackendForTesting()
      }
    })
  }

  test("typing during a cold read keeps the live text, retry and error while hydrating recovery records", async () => {
    const chatId = "chat-hydrate"
    const key = store.secureStoreKeyForDraft(chatId)
    const inFlightSend = {
      clientRequestId: "K-disk", content: "Earlier send", action: "queue" as const,
      baseline: captureColdStartBaseline([], []), sentAt: 1,
    }
    const pendingDequeueRestore = { queuedMessageId: "q-disk", content: "/init", mode: "restore_empty" as const }
    const parked = applyFailedSendRestore(
      { ...EMPTY_DRAFT_STATE, draft: "Old draft", inFlightSend, pendingDequeueRestore },
      "/review", "Old error", "K-parked", "steer",
    )
    const disk = new Map([[key, serializePersistedDraftState(parked)!]])
    const backend = mapStorage(disk)
    const startedReading = Promise.withResolvers<void>()
    const finishReading = Promise.withResolvers<void>()
    store.setDraftStorageBackendForTesting({
      ...backend,
      getItemAsync: async (nextKey) => {
        if (nextKey === key) {
          startedReading.resolve()
          await finishReading.promise
        }
        return backend.getItemAsync(nextKey)
      },
    })
    const observed = mock(() => {})
    const unsub = store.subscribeDraftState(chatId, observed)
    const load = store.loadPersistedDraftState(chatId)
    try {
      await startedReading.promise
      const live = applyFailedSendRestore(EMPTY_DRAFT_STATE, "New text", "New error", "K-live")
      store.savePersistedDraftState(chatId, live, { immediate: false })
      finishReading.resolve()
      const merged = {
        ...live, inFlightSend, pendingDequeueRestore,
        parkedDrafts: [{ content: "/review", retry: { clientRequestId: "K-parked", action: "steer" } }],
      }
      expect(await load).toEqual(merged)
      expect(observed).toHaveBeenLastCalledWith(merged)
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting(backend)
      expect(await store.loadPersistedDraftState(chatId)).toEqual(merged)
    } finally {
      finishReading.resolve()
      await load
      unsub()
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("clearing one chat during hydration prevents its old recovery state from merging into new edits", async () => {
    const chatId = "chat-clear"
    const startedReading = Promise.withResolvers<void>()
    const finishReading = Promise.withResolvers<void>()
    const old = applyFailedSendRestore({ ...EMPTY_DRAFT_STATE, draft: "Old text" }, "/init", "Offline", "K-old")
    const key = store.secureStoreKeyForDraft(chatId)
    const disk = new Map([[key, serializePersistedDraftState(old)!]])
    const backend = mapStorage(disk)
    store.setDraftStorageBackendForTesting({
      ...backend,
      getItemAsync: async (nextKey) => {
        const raw = await backend.getItemAsync(nextKey)
        if (nextKey === key) {
          startedReading.resolve()
          await finishReading.promise
        }
        return raw
      },
    })
    const load = store.loadPersistedDraftState(chatId)
    try {
      await startedReading.promise
      store.clearPersistedDraftState(chatId)
      const live = applyDraftEdit(EMPTY_DRAFT_STATE, "New text")
      store.savePersistedDraftState(chatId, live)
      finishReading.resolve()
      expect(await load).toEqual(live)
      await store.flushAllDraftWrites()
      expect(parsePersistedDraftState(disk.get(key))).toEqual(live)
    } finally {
      finishReading.resolve()
      await load
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a wipe cancels queued and debounced writes, ignores stale hydration, and blocks a send awaiting storage", async () => {
    const sendKey = store.secureStoreKeyForDraft("chat-1")
    const hydrateKey = store.secureStoreKeyForDraft("chat-hydrate")
    const old = applyFailedSendRestore({ ...EMPTY_DRAFT_STATE, draft: "Old text" }, "/init", "Offline", "K-old")
    const disk = new Map([[hydrateKey, serializePersistedDraftState(old)!]])
    const backend = mapStorage(disk)
    const startedWriting = Promise.withResolvers<void>()
    const startedReading = Promise.withResolvers<void>()
    const finishIo = Promise.withResolvers<void>()
    const written: string[] = []
    const command = mock(async () => undefined as never)
    store.setDraftStorageBackendForTesting({
      ...backend,
      getItemAsync: async (key) => {
        const raw = await backend.getItemAsync(key)
        if (key === hydrateKey) {
          startedReading.resolve()
          await finishIo.promise
        }
        return raw
      },
      setItemAsync: async (key, value) => {
        written.push(key)
        if (key === sendKey) {
          startedWriting.resolve()
          await finishIo.promise
        }
        await backend.setItemAsync(key, value)
      },
    })
    const load = store.loadPersistedDraftState("chat-hydrate")
    const send = actions.performChatSendAction(sendArgs({ command }))
    try {
      await Promise.all([startedReading.promise, startedWriting.promise])
      const queued = store.updatePersistedDraftStateDurable("chat-hydrate", (live) => applyDraftEdit(live, "Queued text"))
      store.savePersistedDraftState("chat-debounce", applyDraftEdit(EMPTY_DRAFT_STATE, "Debounced text"), { immediate: false })
      const wipe = store.clearAllPersistedDrafts()
      const beforeRelease = [...written]
      expect(store.getCachedDraftState("chat-1")).toBeNull()
      finishIo.resolve()
      expect(await load).toBeNull()
      expect((await queued).persisted).toBe(false)
      await send
      await wipe
      expect(command).not.toHaveBeenCalled()
      expect(written).toEqual(beforeRelease)
      expect(store.getCachedDraftState("chat-hydrate")).toBeNull()
      expect(store.getCachedDraftState("chat-1")).toBeNull()
      expect(disk.size).toBe(0)
    } finally {
      finishIo.resolve()
      await Promise.all([load, send])
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("hiding and reopening a project preserves the draft and its retry and in-flight records until reconciliation", async () => {
    const disk = new Map<string, string>()
    const backend = mapStorage(disk)
    const chatId = "chat-1"
    const key = store.secureStoreKeyForDraft(chatId)
    const state = applyFailedSendRestore({
      ...EMPTY_DRAFT_STATE,
      inFlightSend: {
        clientRequestId: "K-hidden-send", content: "Sent from mobile", action: "send",
        baseline: captureColdStartBaseline([], []), sentAt: 1,
      },
    }, "Retry this draft", "Offline", "K-hidden-retry")
    let missing = false
    let initialized = true
    let older: TranscriptEntry[] = [
      { _id: "earlier", createdAt: 0, kind: "user_prompt", content: "Earlier page" },
    ]
    let historyCursor: string | null = "before-earlier"
    let snapshot: ChatSnapshot | null = makeSnapshot()
    let view: CommittedChatView = { snapshot, knownEntries: [] }
    const refs: SnapshotCoordinatorRefs = {
      chatId, socket: { command: async () => { throw new Error("Unexpected socket command") } },
      getSnapshot: () => snapshot, setSnapshot: (next) => { snapshot = next },
      getKnownEntries: () => [], setKnownEntries: () => {},
      getHistoryInitialized: () => initialized, setHistoryInitialized: (next) => { initialized = next },
      getHistoryGeneration: () => 0, bumpHistoryGeneration: () => 1,
      getPendingWindowUpdates: () => 0, setPendingWindowUpdates: () => {},
      getWindowUpdates: () => Promise.resolve(), setWindowUpdates: () => {},
      clearPendingSendReconciliation: () => null,
      getDraftStateFallback: () => EMPTY_DRAFT_STATE,
      setChatView: (next) => { view = next }, setMissing: (value) => { missing = value },
      setOlderEntries: (next) => { older = next }, setHistoryCursor: (next) => { historyCursor = next },
      setHasOlderHistory: () => {}, setHistoryError: () => {},
    }
    store.setDraftStorageBackendForTesting(backend)
    try {
      await store.updatePersistedDraftStateDurable(chatId, () => state)
      store.markInFlightSendActive(chatId, "K-hidden-send")
      actions.applyIncomingChatSnapshot(refs, null)
      expect(missing).toBe(true)
      expect(view.snapshot).toBeNull()
      expect(older).toEqual([])
      expect(historyCursor).toBeNull()
      expect(store.isInFlightSendActive(chatId, "K-hidden-send")).toBe(true)
      await store.flushAllDraftWrites()
      expect(store.getCachedDraftState(chatId)).toEqual(state)
      expect(parsePersistedDraftState(disk.get(key))).toEqual(state)

      store.clearInFlightSendActive(chatId, "K-hidden-send")
      actions.applyIncomingChatSnapshot(refs, makeSnapshot({
        messages: [{ _id: "p1", createdAt: 2, kind: "user_prompt", content: "Sent from mobile", clientRequestId: "K-hidden-send" }],
        history: { hasOlder: true, olderCursor: "restored-window", recentLimit: 200 },
      }))
      expect(missing).toBe(false)
      expect(historyCursor).toBe("restored-window")
      const { inFlightSend: _, ...expected } = state
      expect(store.getCachedDraftState(chatId)).toEqual(expected)
      await store.flushAllDraftWrites()
      expect(parsePersistedDraftState(disk.get(key))).toEqual(expected)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("a parked slash command keeps its retry ID across restart and disappears if the host committed it", async () => {
    const original = { ...EMPTY_DRAFT_STATE, draft: "Keep typing" }
    const parked = applyFailedSendRestore(original, "  /review", "Offline", "K-parked", "steer")
    const raw = serializePersistedDraftState(parked)
    expect(raw).not.toBeNull()
    const reloaded = parsePersistedDraftState(raw)!
    const replace = resolveParkedDraft(reloaded, reloaded.parkedDrafts![0]!, "replace")
    expect(resolveSendClientRequestId(replace.draft, replace.pendingRetry, {
      action: "steer", generateId: () => "K-new",
    })).toBe("K-parked")
    expect(replace.parkedDrafts).toBeUndefined()
    expect(resolveParkedDraft(reloaded, reloaded.parkedDrafts![0]!, "discard").parkedDrafts).toBeUndefined()
    expect(reconcilePendingRetryAgainstSnapshot(reloaded, [
      { _id: "p1", createdAt: 2, kind: "user_prompt", content: "$review", clientRequestId: "K-parked" },
    ])).toEqual(original)

    const disk = new Map([[store.secureStoreKeyForDraft("chat-1"), raw!]])
    store.setDraftStorageBackendForTesting(mapStorage(disk))
    try {
      await store.loadPersistedDraftState("chat-1")
      actions.reconcilePersistedDraftAgainstChatSnapshot("chat-1", makeSnapshot({
        queuedMessages: [{ id: "q1", createdAt: 2, content: "$review", clientRequestId: "K-parked" }],
      }))
      expect(store.getCachedDraftState("chat-1")).toEqual(original)
    } finally {
      await store.flushAllDraftWrites()
      store.setDraftStorageBackendForTesting()
    }
  })

  test("F-8: applyFailedSendRestore never merges a failed slash command into a nonempty composer draft", () => {
    const existing = { draft: "Summarize failing CI jobs", pendingRetry: null, sendError: null }
    const restored = applyFailedSendRestore(
      existing,
      "/review",
      "Disconnected from the MemoSync host",
      "K-slash-1",
      "send",
    )
    expect(restored.draft).toBe("Summarize failing CI jobs")
    expect(restored.draft).not.toContain("/review")
    expect(restored.parkedDrafts?.[0]?.content).toBe("/review")
    expect(restored.sendError).toBe("Disconnected from the MemoSync host")

    // Also works with leading whitespace and slash command arguments.
    const restoredWithArgs = applyFailedSendRestore(existing, "  /init", "Timed out", "K-init-1", "send")
    expect(restoredWithArgs.draft).toBe("Summarize failing CI jobs")
    expect(restoredWithArgs.parkedDrafts?.[0]?.content).toBe("  /init")

    // Empty composer still restores slash command directly with retry key.
    const restoredEmpty = applyFailedSendRestore(EMPTY_DRAFT_STATE, "/review", "Offline", "K-slash-2", "send")
    expect(restoredEmpty.draft).toBe("/review")
    expect(restoredEmpty.pendingRetry).toEqual({
      clientRequestId: "K-slash-2",
      content: "/review",
      action: "send",
    })
    expect(restoredEmpty.parkedDrafts).toBeUndefined()
  })

  test("F-4 + F-7 + F-8 + F-10: real ChatScreen action orchestrators handle post-timeout queued reconciliation, mid-dequeue disconnect/unmount/double-tap, slash non-merge, and atomic snapshot backfill", async () => {
    const draftStore = await import("./draftStore")
    const actions = await import("./chatScreenActions")
    const disk = new Map<string, string>()
    const makeBackend = () => ({
      getItemAsync: async (key: string) => disk.get(key) ?? null,
      setItemAsync: async (key: string, value: string) => {
        disk.set(key, value)
      },
      deleteItemAsync: async (key: string) => {
        disk.delete(key)
      },
    })
    draftStore.setDraftStorageBackendForTesting(makeBackend())

    try {
      // --- 1. F-4: Post-timeout (>8s) queued message reconciliation via real performChatSendAction + applyIncomingChatSnapshot ---
      let latestSnapshot: ChatSnapshot | null = makeSnapshot()
      let knownEntries: TranscriptEntry[] = []
      let historyInitialized = false
      let historyGeneration = 0
      let pendingWindowUpdates = 0
      let windowUpdates: Promise<void> = Promise.resolve()
      let pendingSendReconciliation: import("./chatScreenActions").PendingSendReconciliation | null = null
      const committedViews: import("./chatScreenActions").CommittedChatView[] = []
      const sentCommands: ClientCommand[] = []
      let sending = false
      let reconciling = false
      let sendError: string | null = null

      const clearPending = () => {
        const cur = pendingSendReconciliation
        if (!cur) return null
        clearTimeout(cur.timer)
        pendingSendReconciliation = null
        reconciling = false
        return cur
      }

      const buildSnapshotRefs = (socket: import("./chatScreenActions").ChatCommandSocket) => ({
        chatId: "chat-1",
        socket,
        getSnapshot: () => latestSnapshot,
        setSnapshot: (v: ChatSnapshot | null) => {
          latestSnapshot = v
        },
        getKnownEntries: () => knownEntries,
        setKnownEntries: (e: TranscriptEntry[]) => {
          knownEntries = e
        },
        getHistoryInitialized: () => historyInitialized,
        setHistoryInitialized: (v: boolean) => {
          historyInitialized = v
        },
        getHistoryGeneration: () => historyGeneration,
        bumpHistoryGeneration: () => {
          historyGeneration += 1
          return historyGeneration
        },
        getPendingWindowUpdates: () => pendingWindowUpdates,
        setPendingWindowUpdates: (v: number) => {
          pendingWindowUpdates = v
        },
        getWindowUpdates: () => windowUpdates,
        setWindowUpdates: (p: Promise<void>) => {
          windowUpdates = p
        },
        clearPendingSendReconciliation: clearPending,
        getDraftStateFallback: () => draftStore.getCachedDraftState("chat-1") ?? EMPTY_DRAFT_STATE,
        setChatView: (view: import("./chatScreenActions").CommittedChatView) => {
          committedViews.push(view)
        },
        setMissing: () => {},
        setOlderEntries: () => {},
        setHistoryCursor: () => {},
        setHasOlderHistory: () => {},
        setHistoryError: () => {},
      })

      const disconnectSocket: import("./chatScreenActions").ChatCommandSocket = {
        command: async (cmd) => {
          sentCommands.push(cmd)
          throw new Error("Disconnected from the MemoSync host")
        },
      }

      // Send while busy (action: "queue") -> socket drops before ack -> wait past reconcileTimeoutMs (25ms).
      await actions.performChatSendAction({
        chatId: "chat-1",
        content: "Also update README",
        active: true,
        action: "queue",
        pendingRetry: null,
        socket: disconnectSocket,
        effectivePlanMode: false,
        composerModelSelection: null,
        combinedEntries: [],
        baselineQueue: [],
        getLatestSnapshot: () => latestSnapshot,
        getKnownEntries: () => knownEntries,
        isMounted: () => true,
        clearPendingSendReconciliation: clearPending,
        setPendingSendReconciliation: (next) => {
          pendingSendReconciliation = next
        },
        getPendingSendReconciliation: () => pendingSendReconciliation,
        setSending: (v) => {
          sending = v
        },
        setReconcilingSend: (v) => {
          reconciling = v
        },
        setSendError: (v) => {
          sendError = v
        },
        reconcileTimeoutMs: 25,
        generateId: () => "K-f4-post-timeout",
        now: () => 100,
      })
      expect(sending).toBe(false)
      expect(reconciling).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 45))
      expect(reconciling).toBe(false)

      // Draft was restored with pendingRetry + error banner after timeout.
      const restoredAfterTimeout = draftStore.getCachedDraftState("chat-1")
      expect(restoredAfterTimeout?.draft).toBe("Also update README")
      expect(restoredAfterTimeout?.pendingRetry).toEqual({
        clientRequestId: "K-f4-post-timeout",
        content: "Also update README",
        action: "queue",
      })
      expect(restoredAfterTimeout?.sendError).toBe("Disconnected from the MemoSync host")

      // Mobile reconnects while host turn is still running; snapshot carries q-5 with clientRequestId="K-f4-post-timeout".
      actions.applyIncomingChatSnapshot(
        buildSnapshotRefs(disconnectSocket),
        makeSnapshot({
          queuedMessages: [
            { id: "q-5", content: "Also update README", createdAt: 105, clientRequestId: "K-f4-post-timeout" },
          ],
        }),
      )
      // Restored composer draft, retry key, and error banner MUST be cleared immediately!
      expect(draftStore.getCachedDraftState("chat-1")).toBeNull()

      // --- 2. F-7: Expired slash-command dequeue resilience (double-tap, disconnect before ack, unmount, and host-still-queued case) ---
      const expiredCmd: QueuedChatMessage = {
        id: "q-expired-1",
        rejection: "stale_native_command",
        content: "/review focus on auth token refresh race",
        createdAt: 200,
      }
      let releaseDequeue!: () => void
      const dequeueGate = new Promise<void>((resolve) => {
        releaseDequeue = resolve
      })
      const dequeueStarted = Promise.withResolvers<void>()
      let dequeueCalls = 0
      const slowDisconnectDequeueSocket: import("./chatScreenActions").ChatCommandSocket = {
        command: async (cmd) => {
          if (cmd.type === "message.dequeue") {
            dequeueCalls += 1
            dequeueStarted.resolve()
            await dequeueGate
            throw new Error("Disconnected from the MemoSync host")
          }
          return undefined as never
        },
      }
      const activeIds = new Set<string>()
      latestSnapshot = makeSnapshot({ queuedMessages: [expiredCmd] })

      // Double-tap "Restore": second call must be ignored while first is in flight!
      const dq1 = actions.performQueuedMessageDequeueAction({
        chatId: "chat-1",
        message: expiredCmd,
        mode: "restore_empty",
        socket: slowDisconnectDequeueSocket,
        getLatestSnapshot: () => latestSnapshot,
        isMounted: () => true,
        onDequeueStart: (id) => activeIds.add(id),
        onDequeueEnd: (id) => activeIds.delete(id),
        onError: (msg) => {
          sendError = msg
        },
      })
      const dq2 = actions.performQueuedMessageDequeueAction({
        chatId: "chat-1",
        message: expiredCmd,
        mode: "restore_empty",
        socket: slowDisconnectDequeueSocket,
        getLatestSnapshot: () => latestSnapshot,
        isMounted: () => true,
        onDequeueStart: (id) => activeIds.add(id),
        onDequeueEnd: (id) => activeIds.delete(id),
        onError: (msg) => {
          sendError = msg
        },
      })
      await dequeueStarted.promise
      expect(dequeueCalls).toBe(1)
      expect(activeIds.has("q-expired-1")).toBe(true)
      expect(draftStore.getCachedDraftState("chat-1")?.pendingDequeueRestore).toEqual({
        queuedMessageId: "q-expired-1",
        content: "/review focus on auth token refresh race",
        mode: "restore_empty",
      })

      // Host deleted the row, then socket drops before ack arrives (and app even restarts!).
      releaseDequeue()
      await Promise.all([dq1, dq2])
      expect(activeIds.has("q-expired-1")).toBe(false)
      expect(sendError).toBe("Disconnected from the MemoSync host")
      await draftStore.flushAllDraftWrites()

      // Simulate cold restart / unmount before reconnect snapshot arrives.
      draftStore.setDraftStorageBackendForTesting(makeBackend())
      const reloadedDequeue = await draftStore.loadPersistedDraftState("chat-1")
      expect(reloadedDequeue?.pendingDequeueRestore).toEqual({
        queuedMessageId: "q-expired-1",
        content: "/review focus on auth token refresh race",
        mode: "restore_empty",
      })

      // Reconnect snapshot arrives with queuedMessages: [] -> host deleted row, so restore completes!
      actions.applyIncomingChatSnapshot(buildSnapshotRefs(slowDisconnectDequeueSocket), makeSnapshot({ queuedMessages: [] }))
      const afterReconnectRestore = draftStore.getCachedDraftState("chat-1")
      expect(afterReconnectRestore?.draft).toBe("/review focus on auth token refresh race")
      expect(afterReconnectRestore?.pendingDequeueRestore).toBeUndefined()
      expect(afterReconnectRestore?.sendError).toBeNull()

      // Also verify "replace" mode across disconnect when user confirmed replacing an existing draft:
      draftStore.savePersistedDraftState(
        "chat-1",
        { draft: "Old draft user agreed to replace", pendingRetry: null, sendError: null },
        { immediate: true },
      )
      const expiredReplace: QueuedChatMessage = {
        id: "q-expired-2",
        rejection: "stale_native_command",
        content: "/init",
        createdAt: 210,
      }
      latestSnapshot = makeSnapshot({ queuedMessages: [expiredReplace] })
      await actions.performQueuedMessageDequeueAction({
        chatId: "chat-1",
        message: expiredReplace,
        mode: "replace",
        socket: disconnectSocket,
        getLatestSnapshot: () => latestSnapshot,
        isMounted: () => false, // unmounted before disconnect!
      })
      actions.applyIncomingChatSnapshot(buildSnapshotRefs(disconnectSocket), makeSnapshot({ queuedMessages: [] }))
      expect(draftStore.getCachedDraftState("chat-1")?.draft).toBe("/init")
      expect(draftStore.getCachedDraftState("chat-1")?.pendingDequeueRestore).toBeUndefined()

      // And when reconnect snapshot shows the row is STILL queued on host (never deleted),
      // pendingDequeueRestore clears cleanly without clobbering the user's draft.
      draftStore.savePersistedDraftState("chat-1", { draft: "Keep me", pendingRetry: null, sendError: null }, { immediate: true })
      const stillQueuedExpired: QueuedChatMessage = {
        id: "q-expired-3",
        rejection: "stale_native_command",
        content: "/review keep",
        createdAt: 220,
      }
      const stillQueuedState = reconcilePendingDequeueRestoreAgainstSnapshot(
        {
          draft: "Keep me",
          pendingRetry: null,
          sendError: null,
          pendingDequeueRestore: { queuedMessageId: "q-expired-3", content: "/review keep", mode: "replace" },
        },
        [stillQueuedExpired],
      )
      expect(stillQueuedState.reconciled).toBe(true)
      expect(stillQueuedState.restored).toBe(false)
      expect(stillQueuedState.state.draft).toBe("Keep me")
      expect(stillQueuedState.state.pendingDequeueRestore).toBeUndefined()

      // --- 3. F-10: CommittedChatView sync fast-path vs async gap-backfill ---
      const backfillCalls: ClientCommand[] = []
      const backfillSocket: import("./chatScreenActions").ChatCommandSocket = {
        command: async (cmd) => {
          backfillCalls.push(cmd)
          return {
            messages: [
              { _id: "m1", createdAt: 1, kind: "user_prompt", content: "First" },
              { _id: "m2", createdAt: 2, kind: "user_prompt", content: "Gap bridged", clientRequestId: "K-gap" },
            ],
            hasOlder: false,
            olderCursor: null,
          } as never
        },
      }
      historyInitialized = false
      knownEntries = []
      committedViews.length = 0
      const refs = buildSnapshotRefs(backfillSocket)
      actions.applyIncomingChatSnapshot(
        refs,
        makeSnapshot({
          messages: [{ _id: "m1", createdAt: 1, kind: "user_prompt", content: "First" }],
        }),
      )
      expect(committedViews).toHaveLength(1)

      // The user's send went through, but it is outside the new snapshot's
      // tail window. A new composer edit must not be merged with that send.
      await actions.performChatSendAction(sendArgs(disconnectSocket, {
        content: "Gap bridged",
        generateId: () => "K-gap",
        getLatestSnapshot: () => latestSnapshot,
        getKnownEntries: () => knownEntries,
        clearPendingSendReconciliation: clearPending,
        setPendingSendReconciliation: (next) => { pendingSendReconciliation = next },
        getPendingSendReconciliation: () => pendingSendReconciliation,
      }))
      draftStore.updatePersistedDraftState("chat-1", (current) => applyDraftEdit(current, "New draft"))

      // Gapped snapshot (m1 missing, m3 arrived) -> defers view commit until chat.loadHistory bridges m2!
      actions.applyIncomingChatSnapshot(
        refs,
        makeSnapshot({
          messages: [{ _id: "m3", createdAt: 3, kind: "assistant_text", text: "Latest" }],
          history: { hasOlder: true, olderCursor: "cursor-m3", recentLimit: 200 },
        }),
      )
      expect(committedViews).toHaveLength(1) // NOT split before backfill completes!
      await windowUpdates
      expect(backfillCalls).toHaveLength(1)
      expect(committedViews).toHaveLength(2)
      expect(committedViews[1]!.knownEntries.map((e) => e._id)).toEqual(["m1", "m2", "m3"])
      expect(draftStore.getCachedDraftState("chat-1")).toEqual({
        ...EMPTY_DRAFT_STATE, draft: "New draft",
      })
    } finally {
      await draftStore.flushAllDraftWrites()
      draftStore.setDraftStorageBackendForTesting()
    }
  })
})

describe("project list filters", () => {
  test("Needs you keeps only waiting chats, Unread keeps only unread chats, and input is not mutated", () => {
    const row = (chatId: string, status: ChatActivityStatus, unread: boolean) => ({ chatId, status, unread })
    const empty = { key: "empty", title: "Empty project", data: [] as ReturnType<typeof row>[] }
    const mixed = {
      key: "mixed",
      title: "Mixed project",
      data: [
        row("idle-unread", "idle", true),
        row("waiting-read", "waiting_for_user", false),
        row("waiting-unread", "waiting_for_user", true),
        row("running-read", "running", false),
      ],
    }
    const sections = [empty, mixed]

    // "all" passes sections through untouched, including empty projects.
    expect(filterProjectSections(sections, "all")).toBe(sections)

    // Needs you: both waiting rows survive, order preserved, others dropped.
    const waiting = filterProjectSections(sections, "waiting")
    expect(waiting.map((s) => s.key)).toEqual(["mixed"])
    expect(waiting[0]!.data.map((r) => r.chatId)).toEqual(["waiting-read", "waiting-unread"])

    // Unread: both unread rows survive regardless of status.
    const unread = filterProjectSections(sections, "unread")
    expect(unread.map((s) => s.key)).toEqual(["mixed"])
    expect(unread[0]!.data.map((r) => r.chatId)).toEqual(["idle-unread", "waiting-unread"])

    // Sections with no surviving rows drop out entirely.
    expect(filterProjectSections([empty], "waiting")).toEqual([])
    expect(filterProjectSections([empty], "unread")).toEqual([])
    const quiet = { key: "quiet", title: "Quiet", data: [row("idle-read", "idle", false)] }
    expect(filterProjectSections([quiet], "waiting")).toEqual([])
    expect(filterProjectSections([quiet], "unread")).toEqual([])

    // The original sections and rows are not mutated.
    expect(mixed.data.map((r) => r.chatId)).toEqual(["idle-unread", "waiting-read", "waiting-unread", "running-read"])
    expect(sections[0]).toBe(empty)
    expect(sections[1]).toBe(mixed)
  })
})

describe("transcript position tracking", () => {
  test("a short transcript can detach and does not reattach on layout alone", () => {
    const drag = nextTranscriptPosition(FOLLOWING_TRANSCRIPT, "begin", 0)
    const reading = nextTranscriptPosition(drag, "end", 48)
    expect(reading.atEnd).toBe(false)
    expect(nextTranscriptPosition(reading, "scroll", 0).atEnd).toBe(false)
    expect(nextTranscriptPosition(nextTranscriptPosition(reading, "begin", 48), "end", 0).atEnd).toBe(true)
  })

  test("layout scroll while pinned never unpins", () => {
    let position: { atEnd: boolean; interacting: boolean } = FOLLOWING_TRANSCRIPT
    // Initial batch mounting produces large layout scrolls while not interacting.
    position = nextTranscriptPosition(position, "scroll", 400)
    expect(position).toEqual({ atEnd: true, interacting: false })
  })

  test("a slow drag unpins once the gap crosses the threshold and releases cleanly", () => {
    let position: { atEnd: boolean; interacting: boolean } = FOLLOWING_TRANSCRIPT
    position = nextTranscriptPosition(position, "begin", 0)
    expect(position).toEqual({ atEnd: true, interacting: true })
    position = nextTranscriptPosition(position, "scroll", 10)
    expect(position).toEqual({ atEnd: true, interacting: true })
    position = nextTranscriptPosition(position, "scroll", 120)
    expect(position).toEqual({ atEnd: false, interacting: true })
    position = nextTranscriptPosition(position, "end", 165)
    expect(position).toEqual({ atEnd: false, interacting: false })
  })

  test("a streamed reply arriving while unpinned stays unpinned", () => {
    let position: { atEnd: boolean; interacting: boolean } = { atEnd: false, interacting: false }
    position = nextTranscriptPosition(position, "scroll", 300)
    expect(position).toEqual({ atEnd: false, interacting: false })
  })

  test("dragging back inside the threshold repins and later layout scrolls stay pinned", () => {
    let position: { atEnd: boolean; interacting: boolean } = { atEnd: false, interacting: false }
    position = nextTranscriptPosition(position, "begin", 0)
    position = nextTranscriptPosition(position, "end", 10)
    expect(position).toEqual({ atEnd: true, interacting: false })
    position = nextTranscriptPosition(position, "scroll", 400)
    expect(position).toEqual({ atEnd: true, interacting: false })
  })

  test("a short drag that repins then momentum scrolls away stays unpinned until a jump", () => {
    let position: { atEnd: boolean; interacting: boolean } = FOLLOWING_TRANSCRIPT
    position = nextTranscriptPosition(position, "begin", 0)
    position = nextTranscriptPosition(position, "end", 30)
    expect(position).toEqual({ atEnd: true, interacting: false })
    position = nextTranscriptPosition(position, "begin", 0)
    position = nextTranscriptPosition(position, "scroll", 200)
    expect(position).toEqual({ atEnd: false, interacting: true })
    position = nextTranscriptPosition(position, "end", 250)
    expect(position).toEqual({ atEnd: false, interacting: false })
    // Layout churn while unpinned cannot re-pin; only the jump control can.
    position = nextTranscriptPosition(position, "scroll", 400)
    expect(position).toEqual({ atEnd: false, interacting: false })
  })
})

describe("companion working memory", () => {
  const pool = ["M-01", "M-02", "M-03"].map((id) => ({ id, scope: "project", content: "Synthetic " + id }))
  const entry = {
    kind: "memory_preview" as const,
    previewId: "p",
    _id: "start",
    createdAt: 1,
    memories: pool,
    attentionIds: ["M-02"],
    relevancePending: true,
  }
  const hint = {
    kind: "memory_preview_relevance" as const,
    previewId: "p",
    _id: "hint",
    createdAt: 2,
    relevant: [{ id: "M-01", why: "format" }],
    expectedUses: [
      { id: "M-01", expectedUse: "Use integer cents." },
      { id: "M-02", expectedUse: "Use the unit." },
    ],
  }
  const fold = (...rows: TranscriptEntry[]) =>
    reviewFor(entry, deriveMemoryGateState([entry, ...rows], "idle", "p"))
  test("waits for suggestions, then echoes only selected text, including retained attention", () => {
    expect(() => reviewDecision(fold(), fold(), "go_on")).toThrow()
    const review = fold(hint)
    expect(review.selectedIds).toEqual(["M-02", "M-01"])
    expect(reviewDecision(review, { ...review, selectedIds: ["M-01"] }, "go_on")).toEqual({
      decision: "go_on",
      memoryIds: ["M-01"],
      expectedUses: [hint.expectedUses[0]],
    })
    expect(reviewDecision(review, { ...review, selectedIds: [] }, "go_on")).toEqual({
      decision: "without_memory",
    })
    expect(reviewDecision(review, review, "dismiss")).toEqual({ decision: "dismiss" })
  })
  test("reopen rejects stale content and relevance, failure does not pick the pool", () => {
    const update = {
      ...entry,
      _id: "u",
      kind: "memory_preview_update" as const,
      revision: 2,
      memories: [pool[2]!],
    }
    const review = fold(
      hint,
      update,
      { ...update, _id: "old", revision: 1, memories: pool },
      { ...hint, revision: 1 },
    )
    expect(review.pool).toEqual([pool[2]!])
    expect(review.waiting).toBe(true)
    const failed = fold(update, { ...hint, revision: 2, error: "Selection failed" })
    expect(failed.selectedIds).toEqual([])
    expect(failed.error).toBeTruthy()
    expect(() => checkedChoices(failed, ["M-03"], hint.expectedUses)).toThrow()
    expect(() => checkedChoices(failed, ["M-01"], [hint.expectedUses[0]!])).toThrow()
  })
  test("manual review needs no planner, same-id revision replaces the guidance", () => {
    const manual = fold({
      ...entry,
      _id: "manual",
      kind: "memory_preview_update",
      revision: 3,
      reviewOnly: true,
      relevancePending: false,
    })
    expect(reviewDecision(manual, { selectedIds: ["M-02"], expectedUses: [] }, "go_on")).toEqual({
      decision: "go_on",
      memoryIds: ["M-02"],
      expectedUses: [],
    })
    const revised = checkedChoices(fold(hint), ["M-01"], [{ id: "M-01", expectedUse: "State cents first." }])
    expect(reviewDecision(fold(hint), revised, "go_on").expectedUses).toEqual(revised.expectedUses)
  })
  test("only known ready engines are selectable", () => {
    const engines = Object.fromEntries(
      [...Object.keys(mobileEngines), "unknown"].map((id) => [id, { ready: id !== "omp" }]),
    )
    expect(readyEngines({ connections: [], engines })).toEqual([
      "claude",
      "codex",
      "pi",
      "opencode",
      "antigravity",
      "devin",
    ])
  })
})

test("only the latest decision for a still parked preparation can reopen", () => {
  const base = { createdAt: 0 }
  const rows: TranscriptEntry[] = [
    { ...base, _id: "old", kind: "memory_transfer_decision", transferId: "old", decision: "handled" },
    { ...base, _id: "u", kind: "user_prompt", content: "synthetic" },
    { ...base, _id: "a", kind: "memory_proposals_decision", proposalsId: "p", decision: "skipped" },
    { ...base, _id: "b", kind: "memory_proposals_decision", proposalsId: "p", decision: "reviewed" },
    { ...base, _id: "c", kind: "memory_checkup_decision", checkupId: "c", decision: "empty" },
    { ...base, _id: "preview", kind: "memory_preview", previewId: "current", memories: [] },
  ]
  expect([...reopenTargets(rows, deriveMemoryGateState(rows, "previewing_memory", "current"))]).toEqual([
    ["b", { from: "proposals", stageId: "p" }],
  ])
  expect(reopenTargets(rows, deriveMemoryGateState(rows, "idle", null)).size).toBe(0)
})
