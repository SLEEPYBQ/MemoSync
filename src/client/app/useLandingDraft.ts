import { useEffect, useMemo, useState } from "react"
import type { ChatHarnessSnapshot, NativeExecutionPolicy } from "../../shared/harness-capabilities"
import type { ChatSnapshot } from "../../shared/types"
import type { AppSocket } from "./socket"

export interface LandingDraft {
  chatId: string
  projectId: string
  shared?: boolean
}

// A hidden chat is disposable on disconnect or navigation. Keep only the
// explicit reviewer choice for this window's unsent composer, never full access.
const reviewerKey = "memosync.landing.codexAutoReview"

function reviewerPath() {
  try { return sessionStorage.getItem(reviewerKey) } catch { return null }
}

function rememberReviewer(path: string | null) {
  try {
    if (path) sessionStorage.setItem(reviewerKey, path)
    else sessionStorage.removeItem(reviewerKey)
  } catch { /* Storage may be disabled. The live draft still owns its policy. */ }
}

async function restoreReviewer(socket: AppSocket, draft: LandingDraft, current: () => boolean) {
  if (draft.shared) return
  const { policy, nativeRuntime } = await socket.command<ChatHarnessSnapshot>({
    type: "chat.readHarness", chatId: draft.chatId, engine: "codex",
  })
  const { desired, desiredRevision } = policy
  if (!current() || nativeRuntime !== "absent" || desiredRevision !== 1 ||
      desired.engine !== "codex" || desired.approvalPolicy !== "on-request" ||
      desired.sandbox !== "workspace-write" || desired.approvalsReviewer !== "user") return
  await socket.command({
    type: "chat.setExecutionPolicy", chatId: draft.chatId,
    policy: { ...desired, approvalsReviewer: "auto_review" }, expectedRevision: desiredRevision,
  })
}

// The server gives the same socket one hold on a draft, not one per ensure.
// Re-entering a folder must not race the previous visit's outstanding discard.
const releasesBySocket = new WeakMap<AppSocket, Map<string, Promise<void>>>()

/**
 * The landing page has no chat yet, so it holds a hidden draft for the chosen project.
 * Native commands and Mode then work as in any empty chat; the first send promotes it.
 */
export function useLandingDraft(socket: AppSocket, localPath: string | null, connected: boolean) {
  const owner = useMemo(() => connected && localPath ? { socket, localPath } : null, [socket, localPath, connected])
  const [session, setSession] = useState<{
    error?: string
    owner: NonNullable<typeof owner>
    draft: LandingDraft | null
    runtime: ChatSnapshot["runtime"] | null
  } | null>(null)

  useEffect(() => {
    if (!owner) return
    const { socket, localPath } = owner
    if (reviewerPath() !== localPath) rememberReviewer(null)
    const releases = releasesBySocket.get(socket) ?? new Map<string, Promise<void>>()
    releasesBySocket.set(socket, releases)
    let left = false
    let owned: string | null = null
    let unsubscribe: (() => void) | undefined
    const request = (async () => {
      await releases.get(localPath)
      if (left) return
      try {
        const draft = await socket.command<LandingDraft>({ type: "chat.ensureDraft", localPath })
        owned = draft.chatId
        if (left) return
        let error: string | undefined
        if (reviewerPath() === localPath) {
          try {
            await restoreReviewer(socket, draft, () => !left && reviewerPath() === localPath)
          } catch (cause) {
            if (left) return
            rememberReviewer(null)
            error = String(cause)
          }
          if (left) return
        }
        setSession({ owner, draft, error, runtime: null })
        unsubscribe = socket.subscribe<ChatSnapshot | null>({ type: "chat", chatId: draft.chatId, recentLimit: 1 }, snapshot => {
          if (!left) setSession({ owner, draft, error, runtime: snapshot?.runtime ?? null })
        })
      } catch (cause) {
        if (left) return
        const error = reviewerPath() === localPath ? String(cause) : undefined
        // Text-only sending can still open the selected path without a draft.
        setSession({ owner, draft: null, runtime: null, error })
      }
    })()
    return () => {
      left = true
      unsubscribe?.()
      // The server keeps a draft that a send has already promoted.
      const release = request.then(async () => {
        if (owned) await socket.command({ type: "chat.discardDraft", chatId: owned }).catch(() => undefined)
      })
      releases.set(localPath, release)
      void release.then(() => { if (releases.get(localPath) === release) releases.delete(localPath) })
    }
  }, [owner])

  // The new composer's first render happens before passive effect cleanup.
  const current = session?.owner === owner ? session : null
  const draft = current?.draft ?? null
  const restoring = Boolean(owner && !current && reviewerPath() === localPath)
  const clearReviewer = () => {
    if (localPath && reviewerPath() === localPath) rememberReviewer(null)
  }
  const changePolicy = draft ? async (policy: NativeExecutionPolicy, expectedRevision: number) => {
    await socket.command({ type: "chat.setExecutionPolicy", chatId: draft.chatId, policy, expectedRevision })
    setSession(previous => previous?.owner === owner && previous?.error ? { ...previous, error: undefined } : previous)
    if (policy.engine === "codex") {
      if (policy.approvalsReviewer === "auto_review" && policy.sandbox === "workspace-write") rememberReviewer(localPath)
      else clearReviewer()
    }
  } : undefined
  return {
    draft, runtime: current?.runtime ?? null, pending: Boolean(owner && !current),
    restoring, changePolicy, clearReviewer, error: current?.error,
  }
}
