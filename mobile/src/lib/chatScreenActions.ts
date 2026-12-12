import {
  EMPTY_DRAFT_STATE,
  applyFailedSendRestore,
  applyStartInFlightSend,
  applyStartPendingDequeueRestore,
  canApplySnapshotSynchronously,
  captureColdStartBaseline,
  capturePreSendBaseline,
  clearInFlightSendState,
  clearPendingDequeueRestore,
  completePendingDequeueRestore,
  createClientRequestId,
  hashExactString,
  isAmbiguousSendTransportError,
  isStaleNativeCommandRestore,
  mergeTranscriptEntries,
  modelCommandFields,
  reconcileColdStartInFlightSend,
  reconcilePendingDequeueRestoreAgainstSnapshot,
  reconcilePendingRetryAgainstSnapshot,
  resolveSendClientRequestId,
  wasSendCommittedInSnapshot,
  type ComposerModelSelection,
  type PersistedDraftState,
  type PreSendBaseline,
  type SendRetryAction,
} from "./chatState"
import {
  clearDequeueActive,
  clearInFlightSendActive,
  getCachedDraftState,
  hasActiveDequeueRestore,
  isDequeueActive,
  isInFlightSendActive,
  markDequeueActive,
  markInFlightSendActive,
  updatePersistedDraftState,
  updatePersistedDraftStateDurable,
} from "./draftStore"
import type {
  ChatHistoryPage,
  ChatSnapshot,
  ClientCommand,
  QueuedChatMessage,
  TranscriptEntry,
} from "../types"

export const SEND_RECONCILE_TIMEOUT_MS = 8_000

export interface ChatCommandSocket {
  command<T = unknown>(command: ClientCommand): Promise<T>
}

export interface CommittedChatView {
  snapshot: ChatSnapshot | null
  knownEntries: TranscriptEntry[]
}

export const EMPTY_CHAT_VIEW: CommittedChatView = {
  snapshot: null,
  knownEntries: [],
}

export interface PendingSendReconciliation {
  content: string
  clientRequestId: string
  action: SendRetryAction
  baseline: PreSendBaseline
  errorMessage: string
  timer: ReturnType<typeof setTimeout>
}

/** The host intentionally returns stable machine codes for model-access
 * preparation failures; translate the common ones instead of exposing kebab-case. */
export function describeSendError(error: unknown): string {
  const raw = error instanceof Error ? error.message : ""
  switch (raw) {
    case "account-signed-out":
      return "Sign in to the agent CLI or choose an API connection on the host."
    case "connection-missing":
    case "connection-key-missing":
      return "Choose or configure an API connection in MemoSync settings on the host."
    case "executable-missing":
    case "executable-broken":
    case "executable-incompatible":
      return "Repair the agent CLI installation in MemoSync settings on the host."
    default:
      return raw || "Message could not be sent"
  }
}

/** Reconcile persisted cold-start in-flight sends, post-timeout `pendingRetry`
 * drafts (checking BOTH `messages` and `queuedMessages`), and interrupted
 * expired-command `pendingDequeueRestore` records against an authoritative
 * host `ChatSnapshot`. */
export function reconcilePersistedDraftAgainstChatSnapshot(
  chatId: string,
  snapshot: ChatSnapshot,
  entriesOverride?: readonly TranscriptEntry[],
  fallbackState?: PersistedDraftState,
): void {
  const entries = entriesOverride ?? snapshot.messages
  const live = getCachedDraftState(chatId) ?? fallbackState ?? EMPTY_DRAFT_STATE
  const canReconcileInFlight = Boolean(
    live.inFlightSend && !isInFlightSendActive(chatId, live.inFlightSend.clientRequestId),
  )
  const hasPendingRetry = live.pendingRetry || live.parkedDrafts?.some((parked) => parked.retry)
  const canReconcileDequeueRestore = Boolean(
    live.pendingDequeueRestore && !isDequeueActive(chatId, live.pendingDequeueRestore.queuedMessageId),
  )
  if (!canReconcileInFlight && !hasPendingRetry && !canReconcileDequeueRestore) return
  updatePersistedDraftState(
    chatId,
    (current) => {
      let next = current
      if (next.inFlightSend && !isInFlightSendActive(chatId, next.inFlightSend.clientRequestId)) {
        next = reconcileColdStartInFlightSend(
          next,
          entries,
          snapshot.queuedMessages,
          snapshot.history.hasOlder,
          snapshot.runtime.supportsClientRequestId,
        ).state
      }
      next = reconcilePendingRetryAgainstSnapshot(next, entries, snapshot.queuedMessages)
      if (next.pendingDequeueRestore && !isDequeueActive(chatId, next.pendingDequeueRestore.queuedMessageId)) {
        next = reconcilePendingDequeueRestoreAgainstSnapshot(next, snapshot.queuedMessages).state
      }
      return next
    },
    { immediate: true },
  )
}

export interface PerformSendArgs {
  chatId: string
  content: string
  active: boolean
  action: SendRetryAction
  pendingRetry: PersistedDraftState["pendingRetry"]
  socket: ChatCommandSocket
  effectivePlanMode: boolean
  composerModelSelection: ComposerModelSelection | null
  combinedEntries: TranscriptEntry[]
  baselineQueue: QueuedChatMessage[]
  getLatestSnapshot: () => ChatSnapshot | null
  getKnownEntries: () => TranscriptEntry[]
  isMounted: () => boolean
  canDispatch?: () => boolean
  clearPendingSendReconciliation: () => PendingSendReconciliation | null
  setPendingSendReconciliation: (next: PendingSendReconciliation | null) => void
  getPendingSendReconciliation: () => PendingSendReconciliation | null
  setSending: (value: boolean) => void
  setReconcilingSend: (value: boolean) => void
  setSendError: (value: string | null) => void
  reconcileTimeoutMs?: number
  generateId?: () => string
  now?: () => number
}

/** Execute the full mobile composer send/enqueue/steer lifecycle, including
 * live snapshot reconciliation, unmount persistence, and post-timeout recovery. */
export async function performChatSendAction(args: PerformSendArgs): Promise<void> {
  const {
    chatId,
    content,
    active,
    action,
    pendingRetry,
    socket,
    effectivePlanMode,
    composerModelSelection,
    combinedEntries,
    baselineQueue,
    getLatestSnapshot,
    getKnownEntries,
    isMounted,
    canDispatch,
    clearPendingSendReconciliation,
    setPendingSendReconciliation,
    getPendingSendReconciliation,
    setSending,
    setReconcilingSend,
    setSendError,
    reconcileTimeoutMs = SEND_RECONCILE_TIMEOUT_MS,
    generateId = createClientRequestId,
    now = Date.now,
  } = args

  // The same chat can be reopened while its previous screen is still waiting
  // for an ack. A new send must not replace the only durable recovery record.
  if (getCachedDraftState(chatId)?.inFlightSend) return

  const clientRequestId = resolveSendClientRequestId(content, pendingRetry, { action, generateId })
  const supportsClientRequestId = getLatestSnapshot()?.runtime.supportsClientRequestId
  const baseline = capturePreSendBaseline(combinedEntries, baselineQueue)
  const coldStartBaseline = captureColdStartBaseline(combinedEntries, baselineQueue)
  setSending(true)
  setSendError(null)
  markInFlightSendActive(chatId, clientRequestId)
  const restoreFailedSend = (errorMessage: string, delivery?: "uncertain") => {
    updatePersistedDraftState(chatId, (live) =>
      live.inFlightSend?.clientRequestId === clientRequestId
        ? applyFailedSendRestore(
            clearInFlightSendState(live, clientRequestId), content, errorMessage, clientRequestId, action, delivery,
          )
        : live
    )
  }
  try {
    const { persisted } = await updatePersistedDraftStateDurable(chatId, (current) =>
      applyStartInFlightSend(current, { clientRequestId, content, action, baseline: coldStartBaseline, sentAt: now() })
    )
    // A wipe may have removed this record while the disk operation was pending.
    if (getCachedDraftState(chatId)?.inFlightSend?.clientRequestId !== clientRequestId) {
      clearInFlightSendActive(chatId, clientRequestId)
      return
    }
    if (!persisted) {
      clearInFlightSendActive(chatId, clientRequestId)
      const message = "Could not save send state on this device. Message was not sent — try again."
      restoreFailedSend(message)
      if (isMounted()) setSendError(message)
      return
    }
    if (canDispatch && !canDispatch()) {
      clearInFlightSendActive(chatId, clientRequestId)
      restoreFailedSend("Chat changed while reconnecting. Try sending again.")
      return
    }
    if (active) {
      await socket.command({
        type: "message.enqueue",
        chatId,
        clientRequestId,
        content,
        ...modelCommandFields(composerModelSelection),
        planMode: effectivePlanMode,
        steer: action === "steer",
      })
    } else {
      await socket.command({
        type: "chat.send",
        chatId,
        clientTraceId: generateId(),
        clientRequestId,
        content,
        ...modelCommandFields(composerModelSelection),
        planMode: effectivePlanMode,
      })
    }
    clearInFlightSendActive(chatId, clientRequestId)
    updatePersistedDraftState(
      chatId,
      (live) => clearInFlightSendState(live, clientRequestId),
      { immediate: true },
    )
  } catch (error) {
    if (getCachedDraftState(chatId)?.inFlightSend?.clientRequestId !== clientRequestId) {
      clearInFlightSendActive(chatId, clientRequestId)
      return
    }
    const errorMessage = describeSendError(error)
    if (!isMounted()) {
      clearInFlightSendActive(chatId, clientRequestId)
      if (isAmbiguousSendTransportError(error)) {
        updatePersistedDraftState(
          chatId,
          (live) =>
            live.inFlightSend?.clientRequestId === clientRequestId
              ? { ...live, inFlightSend: { ...live.inFlightSend, errorMessage } }
              : live,
          { immediate: true },
        )
      } else {
        restoreFailedSend(errorMessage)
      }
      return
    }
    if (isAmbiguousSendTransportError(error)) {
      const latestSnapshot = getLatestSnapshot()
      const latestEntries = mergeTranscriptEntries(getKnownEntries(), latestSnapshot?.messages ?? [])
      if (
        wasSendCommittedInSnapshot(
          content,
          baseline,
          latestEntries,
          latestSnapshot?.queuedMessages ?? [],
          clientRequestId,
          supportsClientRequestId || latestSnapshot?.runtime.supportsClientRequestId,
        )
      ) {
        clearInFlightSendActive(chatId, clientRequestId)
        updatePersistedDraftState(
          chatId,
          (live) => clearInFlightSendState(live, clientRequestId),
          { immediate: true },
        )
        return
      }
      clearPendingSendReconciliation()
      setReconcilingSend(true)
      updatePersistedDraftState(
        chatId,
        (live) =>
          live.inFlightSend?.clientRequestId === clientRequestId
            ? { ...live, inFlightSend: { ...live.inFlightSend, errorMessage } }
            : live,
        { immediate: true },
      )
      const timer = setTimeout(() => {
        if (getPendingSendReconciliation()?.timer !== timer) return
        setPendingSendReconciliation(null)
        setReconcilingSend(false)
        clearInFlightSendActive(chatId, clientRequestId)
        const settledSnapshot = getLatestSnapshot()
        const settledEntries = mergeTranscriptEntries(getKnownEntries(), settledSnapshot?.messages ?? [])
        if (
          !wasSendCommittedInSnapshot(
            content,
            baseline,
            settledEntries,
            settledSnapshot?.queuedMessages ?? [],
            clientRequestId,
            supportsClientRequestId || settledSnapshot?.runtime.supportsClientRequestId,
          )
        ) {
          restoreFailedSend(errorMessage, "uncertain")
        } else {
          updatePersistedDraftState(
            chatId,
            (live) => clearInFlightSendState(live, clientRequestId),
            { immediate: true },
          )
        }
      }, reconcileTimeoutMs)
      setPendingSendReconciliation({
        content,
        clientRequestId,
        action,
        baseline,
        errorMessage,
        timer,
      })
      return
    }
    clearInFlightSendActive(chatId, clientRequestId)
    restoreFailedSend(errorMessage)
  } finally {
    if (isMounted()) setSending(false)
  }
}

export interface PerformDequeueArgs {
  chatId: string
  message: QueuedChatMessage
  mode: "remove" | "restore_empty" | "replace"
  socket: ChatCommandSocket | null
  getLatestSnapshot: () => ChatSnapshot | null
  isMounted: () => boolean
  onDequeueStart?: (queuedMessageId: string) => void
  onDequeueEnd?: (queuedMessageId: string) => void
  onError?: (message: string) => void
}

/** Execute `message.dequeue` with double-tap protection and disconnect/unmount-safe
 * expired slash-command restoration (F-7). */
export async function performQueuedMessageDequeueAction(args: PerformDequeueArgs): Promise<void> {
  const {
    chatId,
    message,
    mode,
    socket,
    getLatestSnapshot,
    isMounted,
    onDequeueStart,
    onDequeueEnd,
    onError,
  } = args
  if (!socket || isDequeueActive(chatId, message.id)) return
  const shouldRestore = mode === "replace" || (mode === "restore_empty" && isStaleNativeCommandRestore(message))
  if (getCachedDraftState(chatId)?.pendingDequeueRestore?.queuedMessageId === message.id ||
      (shouldRestore && hasActiveDequeueRestore(chatId))) return
  markDequeueActive(chatId, message.id)
  try {
    const recoveryWrite = shouldRestore
      ? updatePersistedDraftStateDurable(chatId, (live) =>
          applyStartPendingDequeueRestore(live, {
            queuedMessageId: message.id,
            content: message.content,
            mode: mode === "replace" ? "replace" : "restore_empty",
            ...(mode === "replace" ? { replaceDraftHash: hashExactString(live.draft) } : {}),
          })
        )
      : null
    onDequeueStart?.(message.id)
    if (recoveryWrite) {
      const { persisted } = await recoveryWrite
      if (getCachedDraftState(chatId)?.pendingDequeueRestore?.queuedMessageId !== message.id) return
      if (!persisted) {
        updatePersistedDraftState(chatId, (live) => clearPendingDequeueRestore(live, message.id))
        if (isMounted()) onError?.("Could not save restore state on this device. Message was not removed — try again.")
        return
      }
    }
    await socket.command({ type: "message.dequeue", chatId, queuedMessageId: message.id })
    clearDequeueActive(chatId, message.id)
    if (shouldRestore) {
      updatePersistedDraftState(
        chatId,
        (live) => completePendingDequeueRestore(live, message.id),
        { immediate: true },
      )
    }
  } catch (error) {
    clearDequeueActive(chatId, message.id)
    if (shouldRestore && getCachedDraftState(chatId)?.pendingDequeueRestore?.queuedMessageId !== message.id) return
    if (shouldRestore) {
      if (isAmbiguousSendTransportError(error)) {
        // If a snapshot already arrived while `message.dequeue` was timing out
        // and proved the host already deleted the row, complete the restore now;
        // otherwise keep `pendingDequeueRestore` persisted in draftStore so the
        // next post-reconnect / post-remount ChatSnapshot reconciles it.
        const latestSnapshot = getLatestSnapshot()
        if (latestSnapshot && !latestSnapshot.queuedMessages.some((item) => item.id === message.id)) {
          updatePersistedDraftState(
            chatId,
            (live) => reconcilePendingDequeueRestoreAgainstSnapshot(live, latestSnapshot.queuedMessages).state,
            { immediate: true },
          )
        } else if (isMounted()) {
          onError?.(describeSendError(error))
        }
      } else {
        updatePersistedDraftState(
          chatId,
          (live) => clearPendingDequeueRestore(live, message.id),
          { immediate: true },
        )
        if (isMounted()) onError?.(describeSendError(error))
      }
    } else if (isMounted()) {
      onError?.(describeSendError(error))
    }
  } finally {
    clearDequeueActive(chatId, message.id)
    if (isMounted()) onDequeueEnd?.(message.id)
  }
}

export interface SnapshotCoordinatorRefs {
  chatId: string
  socket: ChatCommandSocket
  getSnapshot: () => ChatSnapshot | null
  setSnapshot: (value: ChatSnapshot | null) => void
  getKnownEntries: () => TranscriptEntry[]
  setKnownEntries: (entries: TranscriptEntry[]) => void
  getHistoryInitialized: () => boolean
  setHistoryInitialized: (value: boolean) => void
  getHistoryGeneration: () => number
  bumpHistoryGeneration: () => number
  getPendingWindowUpdates: () => number
  setPendingWindowUpdates: (value: number) => void
  getWindowUpdates: () => Promise<void>
  setWindowUpdates: (promise: Promise<void>) => void
  clearPendingSendReconciliation: () => PendingSendReconciliation | null
  getDraftStateFallback: () => PersistedDraftState
  setChatView: (view: CommittedChatView) => void
  setMissing: (missing: boolean) => void
  setOlderEntries: (entries: TranscriptEntry[]) => void
  setHistoryCursor: (cursor: string | null) => void
  setHasOlderHistory: (hasOlder: boolean) => void
  setHistoryError: (error: string | null) => void
}

/** Process an incoming live `ChatSnapshot` atomically (unavailable view cleanup,
 * pending send + dequeue-restore reconciliation, synchronous contiguous fast-path,
 * and gap-bridging async backfill). */
export function applyIncomingChatSnapshot(refs: SnapshotCoordinatorRefs, value: ChatSnapshot | null): void {
  const { chatId, socket } = refs
  if (!value) {
    refs.bumpHistoryGeneration()
    refs.setPendingWindowUpdates(0)
    const pendingSend = refs.clearPendingSendReconciliation()
    if (pendingSend) {
      clearInFlightSendActive(chatId, pendingSend.clientRequestId)
    }
    refs.setSnapshot(null)
    refs.setKnownEntries([])
    refs.setHistoryInitialized(false)
    refs.setWindowUpdates(Promise.resolve())
    refs.setOlderEntries([])
    refs.setHistoryCursor(null)
    refs.setHasOlderHistory(false)
    refs.setHistoryError(null)
    refs.setChatView(EMPTY_CHAT_VIEW)
    refs.setMissing(true)
    return
  }

  refs.setSnapshot(value)
  refs.setMissing(false)

  const commitWindow = (entries: TranscriptEntry[]) => {
    refs.setKnownEntries(entries)
    // An intermediate tail can omit the sent prompt until gap backfill
    // completes. Do not restore an uncertain send against such a window.
    if (refs.getSnapshot() === value) {
      const pendingSend = refs.clearPendingSendReconciliation()
      if (pendingSend) {
        clearInFlightSendActive(chatId, pendingSend.clientRequestId)
        const committed = wasSendCommittedInSnapshot(
          pendingSend.content,
          pendingSend.baseline,
          entries,
          value.queuedMessages,
          pendingSend.clientRequestId,
          value.runtime.supportsClientRequestId,
        )
        updatePersistedDraftState(chatId, (live) => {
          if (live.inFlightSend?.clientRequestId !== pendingSend.clientRequestId) return live
          const settled = clearInFlightSendState(live, pendingSend.clientRequestId)
          return committed ? settled : applyFailedSendRestore(
            settled, pendingSend.content, pendingSend.errorMessage, pendingSend.clientRequestId, pendingSend.action, "uncertain",
          )
        }, { immediate: true })
      }
      reconcilePersistedDraftAgainstChatSnapshot(chatId, value, entries, refs.getDraftStateFallback())
    }
    refs.setChatView({ snapshot: value, knownEntries: entries })
  }

  if (!refs.getHistoryInitialized()) {
    refs.setHistoryInitialized(true)
    refs.setHistoryCursor(value.history.olderCursor)
    refs.setHasOlderHistory(value.history.hasOlder)
    commitWindow(value.messages)
    return
  }

  if (canApplySnapshotSynchronously(refs.getKnownEntries(), value.messages, refs.getPendingWindowUpdates() > 0)) {
    commitWindow(mergeTranscriptEntries(refs.getKnownEntries(), value.messages))
    return
  }

  const generation = refs.getHistoryGeneration()
  refs.setPendingWindowUpdates(refs.getPendingWindowUpdates() + 1)
  const applyWindow = async () => {
    if (refs.getHistoryGeneration() !== generation) return
    const current = refs.getKnownEntries()
    const anchorId = current[current.length - 1]?._id
    let incoming = value.messages
    if (anchorId && value.messages.length > 0 && !value.messages.some((entry) => entry._id === anchorId)) {
      let cursor = value.history.olderCursor
      let bridge: TranscriptEntry[] = []
      let foundAnchor = false
      const visited = new Set<string>()
      while (cursor && !visited.has(cursor)) {
        if (refs.getHistoryGeneration() !== generation) return
        visited.add(cursor)
        const page = await socket.command<ChatHistoryPage>({
          type: "chat.loadHistory",
          chatId,
          beforeCursor: cursor,
          limit: 100,
        })
        if (refs.getHistoryGeneration() !== generation) return
        const anchorIndex = page.messages.findIndex((entry) => entry._id === anchorId)
        bridge = mergeTranscriptEntries(
          anchorIndex >= 0 ? page.messages.slice(anchorIndex + 1) : page.messages,
          bridge,
        )
        if (anchorIndex >= 0) {
          foundAnchor = true
          break
        }
        cursor = page.hasOlder ? page.olderCursor : null
      }
      if (!foundAnchor) throw new Error("Chat history changed while reconnecting; reload the chat")
      incoming = mergeTranscriptEntries(bridge, value.messages)
    }
    if (refs.getHistoryGeneration() !== generation) return
    commitWindow(mergeTranscriptEntries(refs.getKnownEntries(), incoming))
  }

  const chained = refs
    .getWindowUpdates()
    .then(applyWindow)
    .catch((error) => {
      if (refs.getHistoryGeneration() !== generation) return
      refs.setOlderEntries([])
      refs.setHistoryCursor(value.history.olderCursor)
      refs.setHasOlderHistory(value.history.hasOlder)
      refs.setHistoryError(error instanceof Error ? error.message : "Chat history could not be synchronized")
      commitWindow(value.messages)
    })
    .finally(() => {
      if (refs.getHistoryGeneration() === generation) {
        refs.setPendingWindowUpdates(Math.max(0, refs.getPendingWindowUpdates() - 1))
      }
    })
  refs.setWindowUpdates(chained)
}
