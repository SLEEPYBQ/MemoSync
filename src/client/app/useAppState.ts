import type { LandingDraft } from "./useLandingDraft"
import { subscribeModelAccess, type AccessModelOptions } from "../model-access/modelAccess"
import { t, useI18n, getLocale } from "../i18n"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { useShallow } from "zustand/react/shallow"
import { DISPLAY_NAME, SELF_UPDATE_ENABLED } from "../../shared/branding"
import { AttachmentsNotAdmittedError, type EditorOpenSettings, type OpenExternalAction } from "../../shared/protocol"
import type { ChatSnapshot, LocalProjectsSnapshot, SidebarChatRow, SidebarData } from "../../shared/types"
import { isLocalAcpProvider, isPiReasoningEffort, normalizeClaudeContextWindow, type AgentProvider, type AppSettingsPatch, type AppSettingsSnapshot, type AskUserQuestionAnswerMap, type ChatAttachment, type ChatDiffSnapshot, type ChatHistoryPage, type ExpectedMemoryUse, type KeybindingsSnapshot, type LlmProviderSnapshot, type LlmProviderValidationResult, type MemoryPreviewDecision, type ModelOptions, type ProviderCatalogEntry, type QueuedChatMessage, type StandaloneTranscriptExportCommandResult, type TranscriptEntry, type UpdateInstallResult, type UpdateSnapshot, type ReleaseNoticeSnapshot, type UserPromptEntry } from "../../shared/types"
import type { OpenLocalLinkTarget } from "../components/messages/shared"
import type { AskUserQuestionItem } from "../components/messages/types"
import { useAppDialog } from "../components/ui/app-dialog"
import { useTheme, useThemeSettingsWriter } from "../hooks/useTheme"
import { copyTextToClipboard } from "../lib/clipboard"
import { discardFileDraftsAfterSignOut, hasUnsavedFileDrafts } from "../lib/fileEditorDrafts"
import { processTranscriptMessages } from "../lib/parseTranscript"
import { useServerProviders } from "../lib/providerApi"
import { generateUUID } from "../lib/utils"
import { useAppSettingsStore } from "../stores/appSettingsStore"
import { useChatInputStore } from "../stores/chatInputStore"
import { NEW_CHAT_COMPOSER_ID, useChatPreferencesStore, type ComposerState } from "../stores/chatPreferencesStore"
import { useChatSoundPreferencesStore } from "../stores/chatSoundPreferencesStore"
import { useRightSidebarStore } from "../stores/rightSidebarStore"
import { useTerminalLayoutStore } from "../stores/terminalLayoutStore"
import { getEditorPresetLabel, useTerminalPreferencesStore } from "../stores/terminalPreferencesStore"
import { canCancelStatus, getLatestToolIds, hasPendingMemoryPreview, isProcessingStatus } from "./derived"
import { AppSocket, type SocketStatus } from "./socket"

const CHAT_SNAPSHOT_STALE_MS = 20_000

export function shouldRefreshStaleChatSnapshot(input: {
  activeChatId: string | null
  isProcessing: boolean
  connectionStatus: SocketStatus
  now: number
  lastSnapshotAt: number
  lastRefreshAt: number
}) {
  return Boolean(input.activeChatId)
    && input.isProcessing
    && input.connectionStatus === "connected"
    && input.now - input.lastSnapshotAt >= CHAT_SNAPSHOT_STALE_MS
    && input.now - input.lastRefreshAt >= CHAT_SNAPSHOT_STALE_MS
}

function sameRuntime(left: ChatSnapshot["runtime"] | null | undefined, right: ChatSnapshot["runtime"] | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  return left.chatId === right.chatId
    && left.projectId === right.projectId
    && left.localPath === right.localPath
    && left.title === right.title
    && left.status === right.status
    && left.isDraining === right.isDraining
    && left.provider === right.provider
    && left.memoryDisabled === right.memoryDisabled
    && left.planMode === right.planMode
    && left.sessionToken === right.sessionToken
    && left.streamingText === right.streamingText
    && (left.harness === right.harness || JSON.stringify(left.harness) === JSON.stringify(right.harness))
    && (left.commandCatalog === right.commandCatalog || JSON.stringify(left.commandCatalog) === JSON.stringify(right.commandCatalog))
}

function sameTranscriptEntries(left: ChatSnapshot["messages"] | null | undefined, right: ChatSnapshot["messages"] | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.length !== right.length) return false
  return left.every((entry, index) => entry === right[index] || JSON.stringify(entry) === JSON.stringify(right[index]))
}

function sameMemoryRecordEntries(
  left: ChatSnapshot["memoryRecordMessages"] | null | undefined,
  right: ChatSnapshot["memoryRecordMessages"] | null | undefined,
) {
  if (left === right) return true
  if (!left || !right) return !left && !right
  if (left.length !== right.length) return false
  return left.every((entry, index) => entry._id === right[index]?._id)
}

function sameStringArray(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function sameProviders(left: ProviderCatalogEntry[] | null | undefined, right: ProviderCatalogEntry[] | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.length !== right.length) return false
  return left.every((provider, index) => {
    const other = right[index]
    return Boolean(other)
      && provider.id === other.id
      && provider.label === other.label
      && provider.defaultModel === other.defaultModel
      && provider.defaultEffort === other.defaultEffort
      && provider.supportsPlanMode === other.supportsPlanMode
      && provider.efforts.length === other.efforts.length
      && provider.efforts.every((effort, effortIndex) => {
        const otherEffort = other.efforts[effortIndex]
        return Boolean(otherEffort) && effort.id === otherEffort.id && effort.label === otherEffort.label
      })
      && provider.models.length === other.models.length
      && provider.models.every((model, modelIndex) => {
        const otherModel = other.models[modelIndex]
        return Boolean(otherModel)
          && model.id === otherModel.id
          && model.label === otherModel.label
          && model.resolvedModel === otherModel.resolvedModel
          && model.supportsEffort === otherModel.supportsEffort
          && sameStringArray(model.reasoningEfforts, otherModel.reasoningEfforts)
          && model.defaultReasoningEffort === otherModel.defaultReasoningEffort
          && model.connectionId === otherModel.connectionId
          && model.vendor === otherModel.vendor
          && model.supportsMaxReasoningEffort === otherModel.supportsMaxReasoningEffort
          && sameStringArray(model.aliases, otherModel.aliases)
          && (model.contextWindowOptions?.length ?? 0) === (otherModel.contextWindowOptions?.length ?? 0)
      })
  })
}

function sameHistory(left: ChatSnapshot["history"] | null | undefined, right: ChatSnapshot["history"] | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  return left.hasOlder === right.hasOlder
    && left.olderCursor === right.olderCursor
    && left.recentLimit === right.recentLimit
}

function sameQueuedMessage(left: QueuedChatMessage, right: QueuedChatMessage) {
  return left.id === right.id
    && left.content === right.content
    && left.rejection === right.rejection
    && left.createdAt === right.createdAt
    && left.provider === right.provider
    && left.model === right.model
    && left.planMode === right.planMode
    && left.clientRequestId === right.clientRequestId
    && JSON.stringify(left.modelOptions) === JSON.stringify(right.modelOptions)
    && sameAttachmentArray(left.attachments, right.attachments)
}

function sameAttachmentArray(left: ChatAttachment[], right: ChatAttachment[]) {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((attachment, index) => {
    const other = right[index]
    return Boolean(other)
      && attachment.id === other.id
      && attachment.kind === other.kind
      && attachment.displayName === other.displayName
      && attachment.absolutePath === other.absolutePath
      && attachment.relativePath === other.relativePath
      && attachment.contentUrl === other.contentUrl
      && attachment.mimeType === other.mimeType
      && attachment.size === other.size
  })
}

function sameQueuedMessages(left: ChatSnapshot["queuedMessages"] | null | undefined, right: ChatSnapshot["queuedMessages"] | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.length !== right.length) return false
  return left.every((message, index) => sameQueuedMessage(message, right[index]!))
}

function sameDiffs(left: ChatDiffSnapshot | null | undefined, right: ChatDiffSnapshot | null | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.status !== right.status) return false
  if (left.branchName !== right.branchName) return false
  if (left.defaultBranchName !== right.defaultBranchName) return false
  if (left.hasOriginRemote !== right.hasOriginRemote) return false
  if (left.originRepoSlug !== right.originRepoSlug) return false
  if (left.hasUpstream !== right.hasUpstream) return false
  if (left.aheadCount !== right.aheadCount) return false
  if (left.behindCount !== right.behindCount) return false
  if (left.lastFetchedAt !== right.lastFetchedAt) return false
  const leftHistory = left.branchHistory?.entries ?? []
  const rightHistory = right.branchHistory?.entries ?? []
  if (leftHistory.length !== rightHistory.length) return false
  const sameBranchHistory = leftHistory.every((entry, index) => {
    const other = rightHistory[index]
    return Boolean(other)
      && entry.sha === other.sha
      && entry.summary === other.summary
      && entry.description === other.description
      && entry.authorName === other.authorName
      && entry.authoredAt === other.authoredAt
      && entry.githubUrl === other.githubUrl
      && entry.tags.length === other.tags.length
      && entry.tags.every((tag, tagIndex) => tag === other.tags[tagIndex])
  })
  if (!sameBranchHistory) return false
  if (left.files.length !== right.files.length) return false
  return left.files.every((file, index) => {
    const other = right.files[index]
    return Boolean(other)
      && file.path === other.path
      && file.changeType === other.changeType
      && file.isUntracked === other.isUntracked
      && file.additions === other.additions
      && file.deletions === other.deletions
      && file.patchDigest === other.patchDigest
      && file.mimeType === other.mimeType
      && file.size === other.size
  })
}

function shouldPreserveExistingProjectDiffs(
  current: ChatDiffSnapshot | null | undefined,
  next: ChatDiffSnapshot | null | undefined
) {
  return Boolean(
    current
    && current.status !== "unknown"
    && next
    && next.status === "unknown"
    && next.files.length === 0
  )
}

function sameChatSnapshotCore(left: ChatSnapshot | null, right: ChatSnapshot | null) {
  if (left === right) return true
  if (!left || !right) return false
  return sameRuntime(left.runtime, right.runtime)
    && sameQueuedMessages(left.queuedMessages, right.queuedMessages)
    && sameTranscriptEntries(left.messages, right.messages)
    && sameMemoryRecordEntries(left.memoryRecordMessages, right.memoryRecordMessages)
    && sameHistory(left.history, right.history)
    && sameProviders(left.availableProviders, right.availableProviders)
}

function mergeTranscriptEntries(olderHistoryEntries: TranscriptEntry[], recentEntries: TranscriptEntry[]) {
  const deduped = new Map<string, TranscriptEntry>()
  for (const entry of olderHistoryEntries) {
    deduped.set(entry._id, entry)
  }
  for (const entry of recentEntries) {
    deduped.set(entry._id, entry)
  }
  return [...deduped.values()]
}

export function getPreviousPrompt(messages: ReturnType<typeof processTranscriptMessages>) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.kind === "user_prompt" && message.content.trim().length > 0) {
      return message.content
    }
  }
  return null
}

const NEW_CHAT_OPTIMISTIC_SCOPE = "__new_chat__"
const LEGACY_THEME_STORAGE_KEY = "lever-theme"
const LEGACY_CHAT_SOUND_STORAGE_KEY = "chat-sound-preferences"
const LEGACY_TERMINAL_STORAGE_KEY = "terminal-preferences"
const LEGACY_CHAT_PREFERENCES_STORAGE_KEY = "chat-preferences"

export interface OptimisticUserPrompt {
  id: string
  scopeId: string
  signature: string
  requiredMatchCount: number
  entry: UserPromptEntry
}

interface OptimisticProcessingState {
  optimisticId: string
  scopeId: string
  ackedAt: number | null
  ownerId: string
}

function readPersistedZustandState(key: string): Record<string, unknown> | null {
  if (typeof window === "undefined") return null
  const raw = window.localStorage.getItem(key)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { state?: unknown }
    return parsed.state && typeof parsed.state === "object" && !Array.isArray(parsed.state)
      ? parsed.state as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function readLegacyBrowserSettingsPatch(): AppSettingsPatch | null {
  if (typeof window === "undefined") return null

  const patch: AppSettingsPatch = {}
  const theme = window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
  if (theme === "light" || theme === "dark" || theme === "system") {
    patch.theme = theme
  }

  const chatSoundState = readPersistedZustandState(LEGACY_CHAT_SOUND_STORAGE_KEY)
  if (chatSoundState?.chatSoundPreference === "never" || chatSoundState?.chatSoundPreference === "unfocused" || chatSoundState?.chatSoundPreference === "always") {
    patch.chatSoundPreference = chatSoundState.chatSoundPreference
  }
  if (
    chatSoundState?.chatSoundId === "blow"
    || chatSoundState?.chatSoundId === "bottle"
    || chatSoundState?.chatSoundId === "frog"
    || chatSoundState?.chatSoundId === "funk"
    || chatSoundState?.chatSoundId === "glass"
    || chatSoundState?.chatSoundId === "ping"
    || chatSoundState?.chatSoundId === "pop"
    || chatSoundState?.chatSoundId === "purr"
    || chatSoundState?.chatSoundId === "tink"
  ) {
    patch.chatSoundId = chatSoundState.chatSoundId
  }

  const terminalState = readPersistedZustandState(LEGACY_TERMINAL_STORAGE_KEY)
  if (terminalState) {
    patch.terminal = {}
    if (typeof terminalState.scrollbackLines === "number") {
      patch.terminal.scrollbackLines = terminalState.scrollbackLines
    }
    if (typeof terminalState.minColumnWidth === "number") {
      patch.terminal.minColumnWidth = terminalState.minColumnWidth
    }
    const editorPatch: NonNullable<AppSettingsPatch["editor"]> = {}
    if (
      terminalState.editorPreset === "cursor"
      || terminalState.editorPreset === "vscode"
      || terminalState.editorPreset === "xcode"
      || terminalState.editorPreset === "windsurf"
      || terminalState.editorPreset === "custom"
    ) {
      editorPatch.preset = terminalState.editorPreset
    }
    if (typeof terminalState.editorCommandTemplate === "string") {
      editorPatch.commandTemplate = terminalState.editorCommandTemplate
    }
    if (Object.keys(editorPatch).length > 0) {
      patch.editor = editorPatch
    }
  }

  const chatPreferencesState = readPersistedZustandState(LEGACY_CHAT_PREFERENCES_STORAGE_KEY)
  if (
    chatPreferencesState?.defaultProvider === "last_used"
    || chatPreferencesState?.defaultProvider === "claude"
    || chatPreferencesState?.defaultProvider === "codex"
    || chatPreferencesState?.defaultProvider === "opencode"
    || chatPreferencesState?.defaultProvider === "antigravity"
    || chatPreferencesState?.defaultProvider === "devin"
    || chatPreferencesState?.defaultProvider === "omp"
  ) {
    patch.defaultProvider = chatPreferencesState.defaultProvider
  }
  if (chatPreferencesState?.providerDefaults && typeof chatPreferencesState.providerDefaults === "object") {
    patch.providerDefaults = chatPreferencesState.providerDefaults as AppSettingsPatch["providerDefaults"]
  }

  patch.browserSettingsMigrated = true
  return Object.keys(patch).length > 1 ? patch : null
}

function clearLegacyBrowserSettings() {
  if (typeof window === "undefined") return
  window.localStorage.removeItem(LEGACY_THEME_STORAGE_KEY)
  window.localStorage.removeItem(LEGACY_CHAT_SOUND_STORAGE_KEY)
  window.localStorage.removeItem(LEGACY_TERMINAL_STORAGE_KEY)
  window.localStorage.removeItem(LEGACY_CHAT_PREFERENCES_STORAGE_KEY)
}

function syncRuntimeStoresFromAppSettings(snapshot: AppSettingsSnapshot) {
  useAppSettingsStore.getState().setFromServer(snapshot)
  const terminalPreferences = useTerminalPreferencesStore.getState()
  terminalPreferences.setScrollbackLines(snapshot.terminal.scrollbackLines)
  terminalPreferences.setMinColumnWidth(snapshot.terminal.minColumnWidth)
  terminalPreferences.setEditorPreset(snapshot.editor.preset)
  terminalPreferences.setEditorCommandTemplate(snapshot.editor.commandTemplate)

  const chatSoundPreferences = useChatSoundPreferencesStore.getState()
  chatSoundPreferences.setChatSoundPreference(snapshot.chatSoundPreference)
  chatSoundPreferences.setChatSoundId(snapshot.chatSoundId)

  useChatPreferencesStore.getState().syncProviderDefaults(snapshot.defaultProvider, snapshot.providerDefaults)
}

function serializeAttachmentSignature(attachment: ChatAttachment) {
  return JSON.stringify({
    id: attachment.id,
    kind: attachment.kind,
    displayName: attachment.displayName,
    relativePath: attachment.relativePath,
    mimeType: attachment.mimeType,
    size: attachment.size,
    contentUrl: attachment.contentUrl,
  })
}

export function getUserPromptSignature(content: string, attachments: ChatAttachment[] = []) {
  return JSON.stringify({
    content,
    attachments: attachments.map(serializeAttachmentSignature),
  })
}

export function countMatchingUserPrompts(entries: TranscriptEntry[], signature: string) {
  return entries.reduce((count, entry) => {
    if (entry.kind !== "user_prompt") return count
    return count + (getUserPromptSignature(entry.content, entry.attachments ?? []) === signature ? 1 : 0)
  }, 0)
}

export function reconcileOptimisticUserPrompts(
  optimisticPrompts: OptimisticUserPrompt[],
  scopeId: string,
  serverEntries: TranscriptEntry[],
) {
  const matchCounts = new Map<string, number>()
  for (const entry of serverEntries) {
    if (entry.kind !== "user_prompt") continue
    const signature = getUserPromptSignature(entry.content, entry.attachments ?? [])
    matchCounts.set(signature, (matchCounts.get(signature) ?? 0) + 1)
  }

  return optimisticPrompts.filter((prompt) => {
    if (prompt.scopeId !== scopeId) return true
    return (matchCounts.get(prompt.signature) ?? 0) < prompt.requiredMatchCount
  })
}

const INITIAL_CHAT_RECENT_LIMIT = 200
const CHAT_HISTORY_PAGE_SIZE = 500

export function getNewestRemainingChatId(projectGroups: SidebarData["projectGroups"], activeChatId: string): string | null {
  const projectGroup = projectGroups.find((group) => group.chats.some((chat) => chat.chatId === activeChatId))
  if (!projectGroup) return null

  return projectGroup.chats.find((chat) => chat.chatId !== activeChatId)?.chatId ?? null
}

export function applySidebarProjectOrder(
  projectGroups: SidebarData["projectGroups"],
  projectIds: string[] | null | undefined
) {
  if (!projectIds?.length || projectGroups.length <= 1) {
    return projectGroups
  }

  const indexByProjectId = new Map(projectGroups.map((group, index) => [group.groupKey, index]))
  const seen = new Set<string>()
  const orderedGroups = projectIds
    .map((projectId) => {
      if (seen.has(projectId)) {
        return null
      }
      seen.add(projectId)
      const index = indexByProjectId.get(projectId)
      return index === undefined ? null : projectGroups[index]
    })
    .filter((group): group is SidebarData["projectGroups"][number] => Boolean(group))

  if (orderedGroups.length === 0) {
    return projectGroups
  }

  const nextProjectGroups = [
    ...orderedGroups,
    ...projectGroups.filter((group) => !seen.has(group.groupKey)),
  ]

  return nextProjectGroups.every((group, index) => group === projectGroups[index])
    ? projectGroups
    : nextProjectGroups
}

export function shouldMarkActiveChatRead(doc: Pick<Document, "visibilityState" | "hasFocus"> = document) {
  return doc.visibilityState === "visible" && doc.hasFocus()
}

function wsUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
  return `${protocol}//${window.location.host}/ws`
}

function useAppSocket() {
  useI18n()
  const socketRef = useRef<AppSocket | null>(null)
  if (!socketRef.current) {
    socketRef.current = new AppSocket(wsUrl())
  }

  useEffect(() => {
    const socket = socketRef.current
    socket?.start()
    return () => {
      socket?.dispose()
    }
  }, [])

  return socketRef.current as AppSocket
}

function logAppState(message: string, details?: unknown) {
  void message
  void details
}

const SEND_TO_STARTING_PROFILE_STORAGE_KEY = "memosync:profile-send-to-starting"

interface SendToStartingTrace {
  traceId: string
  optimisticId: string
  startedAt: number
  serverChatId: string | null
  routeChatIdAtSend: string | null
  contentPreview: string
  ackAt?: number
  snapshotAt?: number
  startingStatusAt?: number
  startingRenderedAt?: number
}

function isSendToStartingProfilingEnabled() {
  try {
    return window.sessionStorage.getItem(SEND_TO_STARTING_PROFILE_STORAGE_KEY) === "1"
      || window.localStorage.getItem(SEND_TO_STARTING_PROFILE_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

function elapsedTraceMs(startedAt: number) {
  return Number((performance.now() - startedAt).toFixed(1))
}

function logSendToStartingTrace(
  trace: SendToStartingTrace | null | undefined,
  stage: string,
  details?: Record<string, unknown>
) {
  if (!trace || !isSendToStartingProfilingEnabled()) {
    return
  }

  console.debug("[memosync/send->starting][client]", {
    traceId: trace.traceId,
    stage,
    elapsedMs: elapsedTraceMs(trace.startedAt),
    serverChatId: trace.serverChatId,
    routeChatIdAtSend: trace.routeChatIdAtSend,
    ...details,
  })
}

export function composerStateFromSendOptions(options?: {
  provider?: AgentProvider
  model?: string
  modelOptions?: AccessModelOptions
  planMode?: boolean
}): ComposerState | null {
  const connectionId = options?.modelOptions?.connectionId ?? (options?.provider && options.provider !== "opencode" && options.provider !== "antigravity" && !isLocalAcpProvider(options.provider) ? options.modelOptions?.[options.provider]?.connectionId : undefined)
  if (options?.provider === "claude" && options.model && (options.modelOptions?.claude || connectionId)) {
    return {
      provider: "claude",
      model: options.model,
      ...(connectionId ? { connectionId } : {}),
      modelOptions: {
        reasoningEffort: options.modelOptions?.claude?.reasoningEffort ?? "high",
        contextWindow: normalizeClaudeContextWindow(options.model, options.modelOptions?.claude?.contextWindow),
      },
      planMode: Boolean(options.planMode),
    }
  }

  if (options?.provider === "codex" && options.model && (options.modelOptions?.codex || connectionId)) {
    return {
      provider: "codex",
      model: options.model,
      ...(connectionId ? { connectionId } : {}),
      modelOptions: {
        reasoningEffort: options.modelOptions?.codex?.reasoningEffort ?? "high",
        fastMode: options.modelOptions?.codex?.fastMode ?? false,
      },
      planMode: Boolean(options.planMode),
    }
  }

  if (options?.provider === "pi" && options.model && (options.modelOptions?.pi || connectionId)) {
    return {
      provider: "pi",
      model: options.model,
      ...(connectionId ? { connectionId } : {}),
      modelOptions: {
        reasoningEffort: isPiReasoningEffort(options.modelOptions?.pi?.reasoningEffort)
          ? options.modelOptions.pi.reasoningEffort
          : "medium",
      },
      planMode: false,
    }
  }

  if (options?.provider === "opencode" && options.model) {
    return { provider: "opencode", model: options.model, ...(connectionId ? { connectionId } : {}), modelOptions: {}, planMode: false }
  }

  if (options?.provider === "antigravity" && typeof options.model === "string") {
    return { provider: "antigravity", model: options.model, modelOptions: {}, planMode: Boolean(options.planMode) }
  }

  // Local ACP engines carry the literal account id only — no connection,
  // plan mode, or borrowed model options.
  if (isLocalAcpProvider(options?.provider) && typeof options.model === "string") {
    return { provider: options.provider, model: options.model, modelOptions: {}, planMode: false }
  }

  return null
}

export function shouldAutoFollowTranscript(distanceFromBottom: number) {
  return distanceFromBottom < 24
}

export function getUiUpdateRestartReconnectAction(
  phase: string | null,
  connectionStatus: SocketStatus
): "none" | "awaiting_server_ready" {
  if (phase === "awaiting_disconnect" && connectionStatus === "disconnected") {
    return "awaiting_server_ready"
  }

  return "none"
}

export const TRANSCRIPT_PADDING_BOTTOM_OFFSET = 30
const UI_UPDATE_RESTART_STORAGE_KEY = "memosync:ui-update-restart"
const UI_UPDATE_RELOAD_REQUEST_STORAGE_KEY = "memosync:last-update-reload-request"

export function getTranscriptPaddingBottom(inputHeight: number) {
  return inputHeight + TRANSCRIPT_PADDING_BOTTOM_OFFSET
}

export function getNextMeasuredInputHeight(previousHeight: number, measuredHeight: number) {
  return measuredHeight > 0 ? measuredHeight : previousHeight
}

function getUiUpdateRestartPhase() {
  return window.sessionStorage.getItem(UI_UPDATE_RESTART_STORAGE_KEY)
}

function setUiUpdateRestartPhase(phase: "awaiting_disconnect" | "awaiting_server_ready") {
  window.sessionStorage.setItem(UI_UPDATE_RESTART_STORAGE_KEY, phase)
}

function clearUiUpdateRestartPhase() {
  window.sessionStorage.removeItem(UI_UPDATE_RESTART_STORAGE_KEY)
}

export function shouldHandleUiUpdateReloadRequest(
  reloadRequestedAt: number | null | undefined,
  lastHandledReloadRequest: string | null
) {
  if (!reloadRequestedAt) return false
  return String(reloadRequestedAt) !== lastHandledReloadRequest
}

function getLastHandledUiUpdateReloadRequest() {
  return window.sessionStorage.getItem(UI_UPDATE_RELOAD_REQUEST_STORAGE_KEY)
}

function setLastHandledUiUpdateReloadRequest(reloadRequestedAt: number) {
  window.sessionStorage.setItem(UI_UPDATE_RELOAD_REQUEST_STORAGE_KEY, String(reloadRequestedAt))
}

export function getUiUpdateReadinessPath() {
  return "/auth/status"
}

async function isServerReady(fetchImpl: typeof fetch = fetch) {
  const response = await fetchImpl(getUiUpdateReadinessPath(), {
    method: "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json",
    },
  })

  return response.ok
}

export interface ProjectRequest {
  mode: "new" | "existing"
  localPath: string
  title: string
}

export type StartChatIntent =
  | { kind: "project_id"; projectId: string }
  | { kind: "local_path"; localPath: string }
  | { kind: "project_request"; project: ProjectRequest }

export type ChatStartResult =
  | { ok: true }
  | { ok: false; error: string }

export async function runChatStartAction(
  action: () => Promise<void>,
  reportError: (message: string) => void
): Promise<ChatStartResult> {
  try {
    await action()
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reportError(message)
    return { ok: false, error: message }
  }
}

export function resolveComposeIntent(params: {
  /** A project the user explicitly picked (landing composer) — beats any remembered selection. */
  explicitLocalPath?: string | null
  selectedProjectId: string | null
  sidebarProjectId?: string | null
  fallbackLocalProjectPath?: string | null
}): StartChatIntent | null {
  if (params.explicitLocalPath) {
    return { kind: "local_path", localPath: params.explicitLocalPath }
  }

  const projectId = params.selectedProjectId ?? params.sidebarProjectId ?? null
  if (projectId) {
    return { kind: "project_id", projectId }
  }

  if (params.fallbackLocalProjectPath) {
    return { kind: "local_path", localPath: params.fallbackLocalProjectPath }
  }

  return null
}

export function getActiveChatSnapshot(chatSnapshot: ChatSnapshot | null, activeChatId: string | null): ChatSnapshot | null {
  if (!chatSnapshot) return null
  if (!activeChatId) return null
  if (chatSnapshot.runtime.chatId !== activeChatId) {
    logAppState("stale snapshot masked", {
      routeChatId: activeChatId,
      snapshotChatId: chatSnapshot.runtime.chatId,
      snapshotProvider: chatSnapshot.runtime.provider,
    })
    return null
  }
  return chatSnapshot
}

export interface AppState {
  socket: AppSocket
  activeChatId: string | null
  activeProjectId: string | null
  sidebarData: SidebarData
  localProjects: LocalProjectsSnapshot | null
  updateSnapshot: UpdateSnapshot | null
  releaseNotice: ReleaseNoticeSnapshot | null
  chatSnapshot: ChatSnapshot | null
  chatDiffSnapshot: ChatDiffSnapshot | null
  keybindings: KeybindingsSnapshot | null
  appSettings: AppSettingsSnapshot | null
  llmProvider: LlmProviderSnapshot | null
  connectionStatus: SocketStatus
  sidebarReady: boolean
  localProjectsReady: boolean
  commandError: string | null
  startingLocalPath: string | null
  sidebarOpen: boolean
  sidebarCollapsed: boolean
  messages: ReturnType<typeof processTranscriptMessages>
  memoryRecordMessages: ReturnType<typeof processTranscriptMessages>
  queuedMessages: QueuedChatMessage[]
  previousPrompt: string | null
  latestToolIds: ReturnType<typeof getLatestToolIds>
  runtime: ChatSnapshot["runtime"] | null
  runtimeStatus: string | null
  isHistoryLoading: boolean
  hasOlderHistory: boolean
  availableProviders: ProviderCatalogEntry[]
  isProcessing: boolean
  canCancel: boolean
  isDraining: boolean
  isExportingStandalone: boolean
  standaloneShareUrl: string | null
  standaloneShareComplete: boolean
  navbarLocalPath?: string
  editorLabel: string
  hasSelectedProject: boolean
  addProjectModalOpen: boolean
  openSidebar: () => void
  closeSidebar: () => void
  collapseSidebar: () => void
  expandSidebar: () => void
  openAddProjectModal: () => void
  closeAddProjectModal: () => void
  loadOlderHistory: () => Promise<void>
  handleCreateChat: (projectId: string) => Promise<ChatStartResult>
  handleForkChat: (chat: SidebarChatRow) => Promise<void>
  handleOpenLocalProject: (localPath: string) => Promise<void>
  handleCreateProject: (project: ProjectRequest) => Promise<void>
  handleCheckForUpdates: (options?: { force?: boolean }) => Promise<void>
  handleInstallUpdate: () => Promise<void>
  handleReadAppSettings: () => Promise<void>
  handleWriteAppSettings: (patch: AppSettingsPatch) => Promise<void>
  handleReadLlmProvider: () => Promise<void>
  handleWriteLlmProvider: (value: Pick<LlmProviderSnapshot, "provider" | "apiKey" | "model" | "baseUrl">) => Promise<void>
  handleValidateLlmProvider: (value: Pick<LlmProviderSnapshot, "provider" | "apiKey" | "model" | "baseUrl">) => Promise<LlmProviderValidationResult>
  handleSignOut: () => Promise<void>
  handleSend: (content: string, options?: { provider?: AgentProvider; model?: string; modelOptions?: ModelOptions; planMode?: boolean; memoryDisabled?: boolean; attachments?: import("../../shared/types").ChatAttachment[]; projectLocalPath?: string; steer?: boolean; draft?: LandingDraft }, isCurrentLandingVisit?: () => boolean) => Promise<void>
  handleSteerQueuedMessage: (queuedMessageId: string) => Promise<void>
  handleRemoveQueuedMessage: (queuedMessageId: string) => Promise<void>
  handleCancel: () => Promise<void>
  handleStopDraining: () => Promise<void>
  handleRenameChat: (chat: SidebarChatRow) => Promise<void>
  handleRenameProject: (projectId: string, sidebarTitle: string | undefined, realTitle: string) => Promise<void>
  handleShareChat: (chatId?: string | null) => Promise<void>
  handleArchiveChat: (chat: SidebarChatRow) => Promise<void>
  handleOpenArchivedChat: (chatId: string) => Promise<void>
  handleDeleteChat: (chat: SidebarChatRow) => Promise<void>
  handleHideProject: (projectId: string) => Promise<void>
  handleReorderProjectGroups: (projectIds: string[]) => Promise<void>
  handleCopyPath: (localPath: string) => Promise<void>
  handleOpenExternal: (action: OpenExternalAction, editor?: EditorOpenSettings) => Promise<void>
  handleOpenExternalPath: (action: "open_finder" | "open_editor", localPath: string) => Promise<void>
  handleOpenLocalLink: (target: OpenLocalLinkTarget, action?: OpenExternalAction, editor?: EditorOpenSettings) => Promise<void>
  handleCompose: () => void
  handleAskUserQuestion: (
    toolUseId: string,
    questions: AskUserQuestionItem[],
    answers: AskUserQuestionAnswerMap
  ) => Promise<void>
  handleExitPlanMode: (
    toolUseId: string,
    confirmed: boolean,
    clearContext?: boolean,
    message?: string
  ) => Promise<void>
  handleMemoryPreviewRespond: (previewId: string, decision: MemoryPreviewDecision, memoryIds?: string[], expectedUses?: ExpectedMemoryUse[]) => Promise<void>
  handleMemoryProposalsRespond: (proposalsId: string, decision: "reviewed" | "skipped") => Promise<void>
  handleMemoryCheckupRespond: (checkupId: string, decision: "handled" | "skipped") => Promise<void>
  handleMemoryTransferRespond: (transferId: string, decision: "handled" | "skipped") => Promise<void>
  handleMemoryPreparationReopen: (from: "proposals" | "checkup" | "transfer", stageId: string) => Promise<void>
  handleExportStandalone: (chatId?: string | null) => Promise<StandaloneTranscriptExportCommandResult | null>
  handleCloseStandaloneShareDialog: () => void
  handleOpenStandaloneShareLink: () => void
  handleCopyStandaloneShareLink: () => Promise<boolean>
}

export function useAppState(activeChatId: string | null): AppState {
  useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const viewOwnerRef = useRef<object | null>(null)
  useLayoutEffect(() => {
    const owner = {}
    viewOwnerRef.current = owner
    return () => {
      if (viewOwnerRef.current === owner) viewOwnerRef.current = null
    }
  }, [location.key, activeChatId])
  const socket = useAppSocket()
  const dialog = useAppDialog()
  const { resolvedTheme } = useTheme()

  const [sidebarData, setSidebarData] = useState<SidebarData>({ projectGroups: [] })
  const [optimisticSidebarProjectOrder, setOptimisticSidebarProjectOrder] = useState<string[] | null>(null)
  const [localProjects, setLocalProjects] = useState<LocalProjectsSnapshot | null>(null)
  const [updateSnapshot, setUpdateSnapshot] = useState<UpdateSnapshot | null>(null)
  const [releaseNotice, setReleaseNotice] = useState<ReleaseNoticeSnapshot | null>(null)
  const [chatSnapshot, setChatSnapshot] = useState<ChatSnapshot | null>(null)
  const [olderHistoryEntries, setOlderHistoryEntries] = useState<TranscriptEntry[]>([])
  const [isHistoryLoading, setIsHistoryLoading] = useState(false)
  const [hasOlderHistory, setHasOlderHistory] = useState(false)
  const historyOwnerRef = useRef<{
    chatId: string | null
    paged: boolean
    request: object | null
    cursor: string | null
    recentMessages: TranscriptEntry[]
    windowGeneration: object
    windowUpdates: Promise<void>
  } | null>(null)
  const [projectDiffSnapshots, setProjectDiffSnapshots] = useState<Record<string, ChatDiffSnapshot | null>>({})
  const [keybindings, setKeybindings] = useState<KeybindingsSnapshot | null>(null)
  const [appSettings, setAppSettings] = useState<AppSettingsSnapshot | null>(null)
  const [llmProvider, setLlmProvider] = useState<LlmProviderSnapshot | null>(null)
  const [connectionStatus, setConnectionStatus] = useState<SocketStatus>("connecting")
  const [sidebarReady, setSidebarReady] = useState(false)
  const [localProjectsReady, setLocalProjectsReady] = useState(false)
  const [chatReady, setChatReady] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [addProjectModalOpen, setAddProjectModalOpen] = useState(false)
  const [commandError, setCommandError] = useState<string | null>(null)
  // A command error belongs to the surface it happened on — it must not
  // follow the user to the landing page or the next chat.
  useEffect(() => {
    setCommandError(null)
  }, [activeChatId])
  const [isExportingStandalone, setIsExportingStandalone] = useState(false)
  const [standaloneShareUrl, setStandaloneShareUrl] = useState<string | null>(null)
  const [standaloneShareComplete, setStandaloneShareComplete] = useState(false)
  const [startingLocalPath, setStartingLocalPath] = useState<string | null>(null)
  const [pendingChatId, setPendingChatId] = useState<string | null>(null)
  const [optimisticUserPrompts, setOptimisticUserPrompts] = useState<OptimisticUserPrompt[]>([])
  const [optimisticProcessing, setOptimisticProcessing] = useState<OptimisticProcessingState | null>(null)
  const [focusEpoch, setFocusEpoch] = useState(0)
  const sendToStartingProfilesRef = useRef<Map<string, SendToStartingTrace>>(new Map())
  const draftChatIds = useChatInputStore(useShallow((state) => Object.keys(state.drafts).sort()))
  const attachmentDraftChatIds = useChatInputStore(
    useShallow((state) => Object.keys(state.attachmentDrafts).sort())
  )
  const chatSubscriptionDebugRef = useRef(0)
  const lastChatSnapshotAtRef = useRef(0)
  const lastChatRefreshAtRef = useRef(0)
  const lastStartingRenderedTraceIdRef = useRef<string | null>(null)
  // In-flight guard so a double-click never creates two chats (BUG LAND-3).
  const creatingChatRef = useRef(false)
  const lastActiveProjectDiffRef = useRef<{ projectId: string | null; diffs: ChatDiffSnapshot | null }>({
    projectId: null,
    diffs: null,
  })
  const editorLabel = getEditorPresetLabel(useTerminalPreferencesStore((store) => store.editorPreset))
  const sidebarProjectGroups = useMemo(
    () => applySidebarProjectOrder(sidebarData.projectGroups, optimisticSidebarProjectOrder),
    [optimisticSidebarProjectOrder, sidebarData.projectGroups]
  )
  const resolvedSidebarData = useMemo(
    () => (
      sidebarProjectGroups === sidebarData.projectGroups
        ? sidebarData
        : {
            ...sidebarData,
            projectGroups: sidebarProjectGroups,
          }
    ),
    [sidebarData, sidebarProjectGroups]
  )

  useEffect(() => socket.onStatus(setConnectionStatus), [socket])

  useEffect(() => subscribeModelAccess(socket), [socket])

  useEffect(() => {
    return socket.subscribe<SidebarData>({ type: "sidebar", patches: true }, (snapshot) => {
      setSidebarData(snapshot)
      setOptimisticSidebarProjectOrder((current) => (
        current && applySidebarProjectOrder(snapshot.projectGroups, current) === snapshot.projectGroups
          ? null
          : current
      ))
      setSidebarReady(true)
      setCommandError(null)
    })
  }, [socket])

  useEffect(() => {
    if (connectionStatus !== "connected") return

    const protectedChatIds = [...new Set([...draftChatIds, ...attachmentDraftChatIds])].sort()
    void socket.command({ type: "chat.setDraftProtection", chatIds: protectedChatIds }).catch((error) => {
      setCommandError(error instanceof Error ? error.message : String(error))
    })
  }, [attachmentDraftChatIds, connectionStatus, draftChatIds, socket])

  useEffect(() => {
    return socket.subscribe<LocalProjectsSnapshot>({ type: "local-projects" }, (snapshot) => {
      setLocalProjects(snapshot)
      setLocalProjectsReady(true)
      setCommandError(null)
    })
  }, [socket])

  useEffect(() => {
    return socket.subscribe<UpdateSnapshot>({ type: "update" }, (snapshot) => {
      setUpdateSnapshot(snapshot)
      setCommandError(null)
    })
  }, [socket])

  useEffect(() => {
    return socket.subscribe<ReleaseNoticeSnapshot>({ type: "release-notice" }, setReleaseNotice)
  }, [socket])

  useEffect(() => {
    if (!SELF_UPDATE_ENABLED) return
    if (connectionStatus !== "connected") return
    void socket.command<UpdateSnapshot>({ type: "update.check", force: true }).catch((error) => {
      setCommandError(error instanceof Error ? error.message : String(error))
    })
  }, [connectionStatus, socket])

  useEffect(() => {
    const reloadRequestedAt = updateSnapshot?.reloadRequestedAt
    if (!shouldHandleUiUpdateReloadRequest(reloadRequestedAt, getLastHandledUiUpdateReloadRequest())) {
      return
    }
    if (!reloadRequestedAt) {
      return
    }

    setLastHandledUiUpdateReloadRequest(reloadRequestedAt)
    setUiUpdateRestartPhase("awaiting_disconnect")
  }, [updateSnapshot?.reloadRequestedAt])

  useEffect(() => {
    const phase = getUiUpdateRestartPhase()
    const reconnectAction = getUiUpdateRestartReconnectAction(phase, connectionStatus)
    if (reconnectAction === "awaiting_server_ready") {
      setUiUpdateRestartPhase("awaiting_server_ready")
      return
    }
  }, [connectionStatus])

  useEffect(() => {
    if (getUiUpdateRestartPhase() !== "awaiting_server_ready") {
      return
    }

    let cancelled = false
    let timeoutId: number | null = null

    const pollServerReadiness = async () => {
      try {
        if (await isServerReady()) {
          if (cancelled) return
          clearUiUpdateRestartPhase()
          window.location.reload()
          return
        }
      } catch {
        // Keep polling while the process restarts.
      }

      if (cancelled) return
      timeoutId = window.setTimeout(() => {
        void pollServerReadiness()
      }, 500)
    }

    void pollServerReadiness()

    return () => {
      cancelled = true
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId)
      }
    }
  }, [connectionStatus])

  useEffect(() => {
    if (!SELF_UPDATE_ENABLED) return
    function handleWindowFocus() {
      if (!updateSnapshot?.lastCheckedAt) return
      if (Date.now() - updateSnapshot.lastCheckedAt <= 60 * 60 * 1000) return
      void socket.command<UpdateSnapshot>({ type: "update.check" }).catch((error) => {
        setCommandError(error instanceof Error ? error.message : String(error))
      })
    }

    window.addEventListener("focus", handleWindowFocus)
    return () => {
      window.removeEventListener("focus", handleWindowFocus)
    }
  }, [socket, updateSnapshot?.lastCheckedAt])

  useEffect(() => {
    return socket.subscribe<KeybindingsSnapshot>({ type: "keybindings" }, (snapshot) => {
      setKeybindings(snapshot)
      setCommandError(null)
    })
  }, [socket])

  useEffect(() => {
    return socket.subscribe<AppSettingsSnapshot>({ type: "app-settings" }, (snapshot) => {
      setAppSettings(snapshot)
      syncRuntimeStoresFromAppSettings(snapshot)
      setCommandError(null)
    })
  }, [socket])

  const handleReadAppSettings = useCallback(async () => {
    try {
      useAppSettingsStore.getState().setHydrationStatus("loading")
      const snapshot = await socket.command<AppSettingsSnapshot>({ type: "settings.readAppSettings" })
      setAppSettings(snapshot)
      syncRuntimeStoresFromAppSettings(snapshot)
      setCommandError(null)
    } catch (error) {
      useAppSettingsStore.getState().setHydrationStatus("error")
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [socket])

  const handleWriteAppSettings = useCallback(async (patch: AppSettingsPatch) => {
    try {
      useAppSettingsStore.getState().applyOptimisticPatch(patch)
      const snapshot = await socket.command<AppSettingsSnapshot>({
        type: "settings.writeAppSettingsPatch",
        patch,
      })
      setAppSettings(snapshot)
      syncRuntimeStoresFromAppSettings(snapshot)
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      await handleReadAppSettings()
      throw error
    }
  }, [handleReadAppSettings, socket])

  useThemeSettingsWriter(handleWriteAppSettings)

  const handleReadLlmProvider = useCallback(async () => {
    try {
      const snapshot = await socket.command<LlmProviderSnapshot>({ type: "settings.readLlmProvider" })
      setLlmProvider(snapshot)
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [socket])

  const handleWriteLlmProvider = useCallback(async (
    value: Pick<LlmProviderSnapshot, "provider" | "apiKey" | "model" | "baseUrl">
  ) => {
    try {
      const snapshot = await socket.command<LlmProviderSnapshot>({
        type: "settings.writeLlmProvider",
        provider: value.provider,
        apiKey: value.apiKey,
        model: value.model,
        baseUrl: value.baseUrl,
      })
      setLlmProvider(snapshot)
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [socket])

  const handleValidateLlmProvider = useCallback(async (
    value: Pick<LlmProviderSnapshot, "provider" | "apiKey" | "model" | "baseUrl">
  ) => {
    return await socket.command<LlmProviderValidationResult>({
      type: "settings.validateLlmProvider",
      provider: value.provider,
      apiKey: value.apiKey,
      model: value.model,
      baseUrl: value.baseUrl,
    })
  }, [socket])

  useEffect(() => {
    if (connectionStatus !== "connected") return
    void handleReadAppSettings()
  }, [connectionStatus, handleReadAppSettings])

  useEffect(() => {
    if (connectionStatus !== "connected") return
    if (appSettings?.browserSettingsMigrated !== false) return
    const patch = readLegacyBrowserSettingsPatch()
    if (!patch) return
    void handleWriteAppSettings(patch)
      .then(clearLegacyBrowserSettings)
      .catch(() => undefined)
  }, [appSettings?.browserSettingsMigrated, connectionStatus, handleWriteAppSettings])

  useEffect(() => {
    if (connectionStatus !== "connected") return
    void handleReadLlmProvider()
  }, [connectionStatus, handleReadLlmProvider])

  useEffect(() => {
    function handleFocusSignal() {
      setFocusEpoch((value) => value + 1)
    }

    window.addEventListener("focus", handleFocusSignal)
    document.addEventListener("visibilitychange", handleFocusSignal)

    return () => {
      window.removeEventListener("focus", handleFocusSignal)
      document.removeEventListener("visibilitychange", handleFocusSignal)
    }
  }, [])

  useLayoutEffect(() => {
    const owner = {
      chatId: activeChatId,
      paged: false,
      request: null as object | null,
      cursor: null as string | null,
      recentMessages: [] as TranscriptEntry[],
      windowGeneration: {},
      windowUpdates: Promise.resolve(),
    }
    historyOwnerRef.current = owner
    setOlderHistoryEntries([])
    setIsHistoryLoading(false)
    setHasOlderHistory(false)
    if (!activeChatId) {
      logAppState("clearing chat snapshot for non-chat route")
      setChatSnapshot(null)
      setChatReady(true)
      return () => { historyOwnerRef.current = null }
    }

    const subscriptionId = ++chatSubscriptionDebugRef.current
    lastChatSnapshotAtRef.current = Date.now()
    lastChatRefreshAtRef.current = 0
    logAppState("subscribing to chat", {
      subscriptionId,
      activeChatId,
      sidebarProjectGroups: sidebarProjectGroups.length,
      sidebarChatCount: sidebarProjectGroups.reduce((count, group) => count + group.chats.length, 0),
    })
    setChatSnapshot(null)
    setChatReady(false)
    const unsubscribe = socket.subscribe<ChatSnapshot | null>({ type: "chat", chatId: activeChatId, recentLimit: INITIAL_CHAT_RECENT_LIMIT }, (snapshot) => {
      if (historyOwnerRef.current !== owner) return
      lastChatSnapshotAtRef.current = Date.now()
      if (snapshot?.runtime.chatId) {
        const matchingTrace = [...sendToStartingProfilesRef.current.values()]
          .filter((trace) => trace.serverChatId === snapshot.runtime.chatId)
          .sort((left, right) => right.startedAt - left.startedAt)[0]
        if (matchingTrace && matchingTrace.snapshotAt === undefined) {
          matchingTrace.snapshotAt = performance.now()
          logSendToStartingTrace(matchingTrace, "chat_snapshot_received", {
            status: snapshot.runtime.status,
            messageCount: snapshot.messages.length,
          })
        }
      }
      setChatSnapshot((current) => {
        const reused = sameChatSnapshotCore(current, snapshot)
        logAppState("chat snapshot received", {
          subscriptionId,
          activeChatId,
          snapshotChatId: snapshot?.runtime.chatId ?? null,
          snapshotProvider: snapshot?.runtime.provider ?? null,
          snapshotStatus: snapshot?.runtime.status ?? null,
          messageCount: snapshot?.messages.length ?? 0,
          diffStatus: null,
          diffFileCount: 0,
          reusedSnapshot: reused,
        })
        if (reused) return current
        if (current && snapshot && sameTranscriptEntries(current.messages, snapshot.messages)) {
          return { ...snapshot, messages: current.messages }
        }
        return snapshot
      })
      if (!snapshot) {
        owner.paged = false
        owner.request = null
        owner.recentMessages = []
        owner.windowGeneration = {}
        owner.windowUpdates = Promise.resolve()
        setOlderHistoryEntries([])
        setIsHistoryLoading(false)
      }
      if (!owner.paged) {
        owner.recentMessages = snapshot?.messages ?? []
        owner.cursor = snapshot?.history.olderCursor ?? null
        setHasOlderHistory(snapshot?.history.hasOlder ?? false)
      } else if (snapshot) {
        const generation = owner.windowGeneration
        const isCurrent = () => historyOwnerRef.current === owner && owner.windowGeneration === generation
        // Backfill live windows in order without moving the user's older-page cursor.
        owner.windowUpdates = owner.windowUpdates.then(async () => {
          if (!isCurrent()) return
          if (sameTranscriptEntries(owner.recentMessages, snapshot.messages)) return
          const anchorId = owner.recentMessages.at(-1)?._id
          let bridge: TranscriptEntry[] = []
          if (anchorId && snapshot.messages.length > 0 && !snapshot.messages.some((entry) => entry._id === anchorId)) {
            let cursor = snapshot.history.olderCursor
            let foundAnchor = false
            const visited = new Set<string>()
            while (cursor && !visited.has(cursor)) {
              visited.add(cursor)
              const page = await socket.command<ChatHistoryPage>({
                type: "chat.loadHistory",
                chatId: activeChatId,
                beforeCursor: cursor,
                limit: CHAT_HISTORY_PAGE_SIZE,
              })
              if (!isCurrent()) return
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
            if (!foundAnchor) throw new Error(t("chat:chatHistoryChangedWhileLoadingReopenTheChatToReload"))
          }
          owner.recentMessages = snapshot.messages
          setOlderHistoryEntries((current) => mergeTranscriptEntries(
            current,
            mergeTranscriptEntries(bridge, snapshot.messages),
          ))
        }).catch((error) => {
          if (!isCurrent()) return
          setCommandError(error instanceof Error ? error.message : t("chat:failedToLoadInterveningChatHistory"))
        })
      }
      setChatReady(true)
      setCommandError(null)
    })
    return () => {
      historyOwnerRef.current = null
      logAppState("unsubscribing from chat", {
        subscriptionId,
        activeChatId,
        sidebarProjectGroups: sidebarProjectGroups.length,
        sidebarChatCount: sidebarProjectGroups.reduce((count, group) => count + group.chats.length, 0),
      })
      unsubscribe()
    }
  }, [activeChatId, socket])

  useEffect(() => {
    if (selectedProjectId) return
    const firstGroup = sidebarProjectGroups[0]
    if (firstGroup) {
      setSelectedProjectId(firstGroup.groupKey)
    }
  }, [selectedProjectId, sidebarProjectGroups])

  useEffect(() => {
    if (!activeChatId) return
    if (!sidebarReady || !chatReady) return
    const exists = sidebarProjectGroups.some((group) => group.chats.some((chat) => chat.chatId === activeChatId))
    if (exists) {
      if (pendingChatId === activeChatId) {
        setPendingChatId(null)
      }
      return
    }
    if (pendingChatId === activeChatId) {
      return
    }
    navigate("/")
  }, [activeChatId, chatReady, navigate, pendingChatId, sidebarProjectGroups, sidebarReady])

  useEffect(() => {
    if (!chatSnapshot) return
    setSelectedProjectId(chatSnapshot.runtime.projectId)
    if (pendingChatId === chatSnapshot.runtime.chatId) {
      setPendingChatId(null)
    }
  }, [chatSnapshot, pendingChatId])

  useEffect(() => {
    if (!activeChatId || !sidebarReady) return
    if (!shouldMarkActiveChatRead()) return
    const activeSidebarChat = sidebarProjectGroups
      .flatMap((group) => group.chats)
      .find((chat) => chat.chatId === activeChatId)
    if (!activeSidebarChat?.unread) return
    void socket.command({ type: "chat.markRead", chatId: activeChatId }).catch((error) => {
      setCommandError(error instanceof Error ? error.message : String(error))
    })
  }, [activeChatId, focusEpoch, sidebarProjectGroups, sidebarReady, socket])

  const activeChatSnapshot = useMemo(
    () => getActiveChatSnapshot(chatSnapshot, activeChatId),
    [activeChatId, chatSnapshot]
  )
  const sidebarChatProject = useMemo(
    () => activeChatId ? sidebarProjectGroups.find(group => group.chats.some(chat => chat.chatId === activeChatId)) : undefined,
    [activeChatId, sidebarProjectGroups]
  )
  // A remembered landing selection is not evidence that the newly opened chat belongs to it.
  const activeProjectId = activeChatId
    ? activeChatSnapshot?.runtime.projectId ?? sidebarChatProject?.groupKey ?? null
    : selectedProjectId
  const chatDiffSnapshot = useMemo(() => {
    const currentDiffs = activeProjectId ? (projectDiffSnapshots[activeProjectId] ?? null) : null
    if (activeProjectId && currentDiffs) {
      lastActiveProjectDiffRef.current = {
        projectId: activeProjectId,
        diffs: currentDiffs,
      }
      return currentDiffs
    }

    if (activeProjectId && lastActiveProjectDiffRef.current.projectId === activeProjectId) {
      return lastActiveProjectDiffRef.current.diffs
    }

    return currentDiffs
  }, [activeProjectId, projectDiffSnapshots])

  useEffect(() => {
    if (!activeProjectId) {
      return
    }

    const unsubscribe = socket.subscribe<ChatDiffSnapshot | null>({ type: "project-git", projectId: activeProjectId }, (snapshot) => {
      setProjectDiffSnapshots((current) => {
        const nextDiffs = snapshot ?? null
        if (shouldPreserveExistingProjectDiffs(current[activeProjectId] ?? null, nextDiffs)) {
          return current
        }
        if (sameDiffs(current[activeProjectId] ?? null, nextDiffs)) {
          return current
        }
        return {
          ...current,
          [activeProjectId]: nextDiffs,
        }
      })
      setCommandError(null)
    })

    return unsubscribe
  }, [activeProjectId, socket])
  useEffect(() => {
    logAppState("active snapshot resolved", {
      routeChatId: activeChatId,
      rawSnapshotChatId: chatSnapshot?.runtime.chatId ?? null,
      rawSnapshotProvider: chatSnapshot?.runtime.provider ?? null,
      activeSnapshotChatId: activeChatSnapshot?.runtime.chatId ?? null,
      activeSnapshotProvider: activeChatSnapshot?.runtime.provider ?? null,
      pendingChatId,
    })
  }, [activeChatId, activeChatSnapshot, chatSnapshot, pendingChatId])
  const serverTranscriptEntries = useMemo(
    () => mergeTranscriptEntries(olderHistoryEntries, activeChatSnapshot?.messages ?? []),
    [activeChatSnapshot?.messages, olderHistoryEntries]
  )
  const optimisticScopeId = activeChatId ?? NEW_CHAT_OPTIMISTIC_SCOPE
  const optimisticTranscriptEntries = useMemo(
    () => optimisticUserPrompts
      .filter((prompt) => prompt.scopeId === optimisticScopeId)
      .map((prompt) => prompt.entry),
    [optimisticScopeId, optimisticUserPrompts]
  )
  const transcriptEntries = useMemo(
    () => [...serverTranscriptEntries, ...optimisticTranscriptEntries],
    [optimisticTranscriptEntries, serverTranscriptEntries]
  )
  const messages = useMemo(() => processTranscriptMessages(transcriptEntries), [transcriptEntries])
  const memoryRecordMessages = useMemo(
    () => processTranscriptMessages(activeChatSnapshot?.memoryRecordMessages ?? serverTranscriptEntries),
    [activeChatSnapshot?.memoryRecordMessages, serverTranscriptEntries],
  )
  const previousPrompt = useMemo(() => getPreviousPrompt(messages), [messages])
  const latestToolIds = useMemo(() => getLatestToolIds(messages), [messages])
  const serverProviders = useServerProviders()
  const runtime = activeChatSnapshot?.runtime ?? null
  const queuedMessages = activeChatSnapshot?.queuedMessages ?? []
  const optimisticRuntimeStatus = optimisticProcessing?.scopeId === optimisticScopeId && (!runtime || runtime.status === "idle")
    ? "starting"
    : null
  const effectiveRuntimeStatus = optimisticRuntimeStatus ?? runtime?.status ?? null
  const availableProviders = activeChatSnapshot?.availableProviders ?? serverProviders
  const isProcessing = isProcessingStatus(effectiveRuntimeStatus ?? undefined)

  // A live WebSocket can still lose one terminal chat snapshot under
  // backpressure. If that snapshot was the transition to idle, the UI would
  // otherwise display Running forever even though the server is done. While
  // this chat is visibly processing, periodically rebuild only its snapshot;
  // the server clears the subscription signature and returns current truth.
  useEffect(() => {
    if (!activeChatId || !isProcessing || connectionStatus !== "connected") return
    const refreshIfStale = () => {
      const now = Date.now()
      if (!shouldRefreshStaleChatSnapshot({
        activeChatId,
        isProcessing,
        connectionStatus,
        now,
        lastSnapshotAt: lastChatSnapshotAtRef.current,
        lastRefreshAt: lastChatRefreshAtRef.current,
      })) return
      lastChatRefreshAtRef.current = now
      socket.refreshTopic({ type: "chat", chatId: activeChatId, recentLimit: INITIAL_CHAT_RECENT_LIMIT })
    }
    const timer = window.setInterval(refreshIfStale, 5_000)
    return () => window.clearInterval(timer)
  }, [activeChatId, connectionStatus, isProcessing, socket])

  // A parked preview gate has no ActiveTurn (status reads idle) but the turn
  // IS busy server-side — sends must queue, not pretend to deliver.
  const pendingMemoryPreview = useMemo(() => hasPendingMemoryPreview(messages), [messages])
  const canCancel = canCancelStatus(effectiveRuntimeStatus ?? undefined)
  const isDraining = runtime?.isDraining ?? false
  const fallbackLocalProjectPath = localProjects?.projects[0]?.localPath ?? null
  const navbarLocalPath = activeChatId
    ? runtime?.localPath ?? sidebarChatProject?.localPath
    : fallbackLocalProjectPath ?? sidebarProjectGroups[0]?.localPath
  const hasSelectedProject = activeChatId
    ? Boolean(activeProjectId)
    : Boolean(selectedProjectId ?? sidebarProjectGroups[0]?.groupKey ?? fallbackLocalProjectPath)

  useEffect(() => {
    if (optimisticProcessing?.scopeId !== optimisticScopeId) {
      return
    }
    if (runtime?.status && runtime.status !== "idle") {
      setOptimisticProcessing((current) => current?.ownerId === optimisticProcessing.ownerId ? null : current)
    }
  }, [optimisticProcessing, optimisticScopeId, runtime?.status])

  useEffect(() => {
    if (!optimisticProcessing?.ackedAt || optimisticProcessing.scopeId !== optimisticScopeId) {
      return
    }
    if (runtime?.status && runtime.status !== "idle") {
      return
    }
    const timeoutId = window.setTimeout(() => {
      setOptimisticProcessing((current) => (
        current?.scopeId === optimisticScopeId && current.ownerId === optimisticProcessing.ownerId && current.ackedAt === optimisticProcessing.ackedAt
          ? null
          : current
      ))
    }, 300)
    return () => window.clearTimeout(timeoutId)
  }, [optimisticProcessing, optimisticScopeId, runtime?.status])

  useEffect(() => {
    if (!activeChatId || runtime?.status !== "starting") {
      return
    }

    const matchingTrace = [...sendToStartingProfilesRef.current.values()]
      .filter((trace) => trace.serverChatId === activeChatId)
      .sort((left, right) => right.startedAt - left.startedAt)[0]
    if (!matchingTrace || matchingTrace.startingStatusAt !== undefined) {
      return
    }

    matchingTrace.startingStatusAt = performance.now()
    logSendToStartingTrace(matchingTrace, "runtime_status_starting", {
      status: runtime.status,
    })
  }, [activeChatId, runtime?.status])

  useEffect(() => {
    if (!activeChatId || !runtime || runtime.status === "starting") {
      return
    }

    const matchingTrace = [...sendToStartingProfilesRef.current.values()]
      .filter((trace) => trace.serverChatId === activeChatId)
      .sort((left, right) => right.startedAt - left.startedAt)[0]
    if (!matchingTrace || matchingTrace.startingRenderedAt !== undefined) {
      return
    }

    logSendToStartingTrace(matchingTrace, "starting_not_observed", {
      status: runtime.status,
    })
    sendToStartingProfilesRef.current.delete(matchingTrace.traceId)
  }, [activeChatId, runtime])

  useLayoutEffect(() => {
    if (!activeChatId || runtime?.status !== "starting") {
      lastStartingRenderedTraceIdRef.current = null
      return
    }

    const matchingTrace = [...sendToStartingProfilesRef.current.values()]
      .filter((trace) => trace.serverChatId === activeChatId)
      .sort((left, right) => right.startedAt - left.startedAt)[0]
    if (!matchingTrace) {
      return
    }

    if (lastStartingRenderedTraceIdRef.current === matchingTrace.traceId) {
      return
    }

    lastStartingRenderedTraceIdRef.current = matchingTrace.traceId
    matchingTrace.startingRenderedAt = performance.now()
    logSendToStartingTrace(matchingTrace, "starting_render_committed", {
      totalMs: elapsedTraceMs(matchingTrace.startedAt),
    })
    sendToStartingProfilesRef.current.delete(matchingTrace.traceId)
  }, [activeChatId, runtime?.status])

  useEffect(() => {
    setOptimisticUserPrompts((current) => {
      const reconciled = reconcileOptimisticUserPrompts(current, optimisticScopeId, serverTranscriptEntries)
      if (reconciled.length === current.length && reconciled.every((prompt, index) => prompt === current[index])) {
        return current
      }
      return reconciled
    })
  }, [optimisticScopeId, serverTranscriptEntries])

  const loadOlderHistory = useCallback(async () => {
    const owner = historyOwnerRef.current
    if (!activeChatId || isHistoryLoading || !hasOlderHistory
      || !owner || owner.chatId !== activeChatId || owner.request || !owner.cursor) {
      return
    }

    const request = {}
    owner.request = request
    if (!owner.paged) {
      setOlderHistoryEntries((current) => mergeTranscriptEntries(current, owner.recentMessages))
    }
    owner.paged = true
    const isCurrent = () => historyOwnerRef.current === owner && owner.request === request
    setIsHistoryLoading(true)
    try {
      const page = await socket.command<ChatHistoryPage>({
        type: "chat.loadHistory",
        chatId: activeChatId,
        beforeCursor: owner.cursor,
        limit: CHAT_HISTORY_PAGE_SIZE,
      })
      if (!isCurrent()) return
      setOlderHistoryEntries((current) => mergeTranscriptEntries(page.messages, current))
      owner.cursor = page.olderCursor
      setHasOlderHistory(page.hasOlder)
      setCommandError(null)
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : String(error)
      setCommandError(message)
    } finally {
      if (isCurrent()) {
        owner.request = null
        setIsHistoryLoading(false)
      }
    }
  }, [activeChatId, hasOlderHistory, isHistoryLoading, socket])

  const createChatForProject = useCallback(async (projectId: string) => {
    const chatPreferences = useChatPreferencesStore.getState()
    const sourceComposerState = activeChatId
      ? chatPreferences.getComposerState(activeChatId)
      : chatPreferences.getComposerState(NEW_CHAT_COMPOSER_ID)
    const result = await socket.command<{ chatId: string }>({ type: "chat.create", projectId })
    chatPreferences.initializeComposerForChat(result.chatId, { sourceState: sourceComposerState })
    setSelectedProjectId(projectId)
    setPendingChatId(result.chatId)
    navigate(`/chat/${result.chatId}`)
    setSidebarOpen(false)
    setCommandError(null)
  }, [activeChatId, navigate, socket])

  const resolveProjectIdForStartChat = useCallback(async (intent: StartChatIntent): Promise<{ projectId: string; localPath?: string }> => {
    if (intent.kind === "project_id") {
      return { projectId: intent.projectId }
    }

    if (intent.kind === "local_path") {
      const result = await socket.command<{ projectId: string }>({ type: "project.open", localPath: intent.localPath })
      return { projectId: result.projectId, localPath: intent.localPath }
    }

    const result = await socket.command<{ projectId: string }>(
      intent.project.mode === "new"
        ? { type: "project.create", localPath: intent.project.localPath, title: intent.project.title }
        : { type: "project.open", localPath: intent.project.localPath }
    )
    return { projectId: result.projectId, localPath: intent.project.localPath }
  }, [socket])

  const startChatFromIntent = useCallback(async (intent: StartChatIntent): Promise<ChatStartResult> => {
    // Guard every new-chat entry point against a double-click / concurrent
    // invocation during the async create window. The sidebar's "New Chat"
    // button had no disabled state wired for the project_id path, so two quick
    // clicks created two chats (BUG LAND-3). This source-level guard covers all
    // callers regardless of per-button UI plumbing.
    if (creatingChatRef.current) {
      return { ok: false, error: t("chat:anotherChatIsAlreadyBeingCreatedPleaseWaitAndTry") }
    }
    creatingChatRef.current = true
    try {
      return await runChatStartAction(async () => {
        const localPath = intent.kind === "project_id"
          ? null
          : intent.kind === "local_path"
            ? intent.localPath
            : intent.project.localPath
        if (localPath) {
          setStartingLocalPath(localPath)
        }

        const { projectId } = await resolveProjectIdForStartChat(intent)
        await createChatForProject(projectId)
      }, setCommandError)
    } finally {
      creatingChatRef.current = false
      setStartingLocalPath(null)
    }
  }, [createChatForProject, resolveProjectIdForStartChat, getLocale()])

  const handleCreateChat = useCallback(async (projectId: string) => {
    return await startChatFromIntent({ kind: "project_id", projectId })
  }, [startChatFromIntent])

  const handleForkChat = useCallback(async (chat: SidebarChatRow) => {
    try {
      const result = await socket.command<{ chatId: string }>({
        type: "chat.fork",
        chatId: chat.chatId,
      })
      const chatPreferences = useChatPreferencesStore.getState()
      chatPreferences.initializeComposerForChat(result.chatId, {
        sourceState: chatPreferences.getComposerState(chat.chatId),
      })
      setPendingChatId(result.chatId)
      navigate(`/chat/${result.chatId}`)
      setSidebarOpen(false)
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [navigate, socket])

  const handleOpenLocalProject = useCallback(async (localPath: string) => {
    await startChatFromIntent({ kind: "local_path", localPath })
  }, [startChatFromIntent])

  const handleCreateProject = useCallback(async (project: ProjectRequest) => {
    await startChatFromIntent({ kind: "project_request", project })
  }, [startChatFromIntent])

  const handleCheckForUpdates = useCallback(async (options?: { force?: boolean }) => {
    if (!SELF_UPDATE_ENABLED) return
    try {
      await socket.command<UpdateSnapshot>({ type: "update.check", force: options?.force })
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [socket])

  const handleInstallUpdate = useCallback(async () => {
    if (!SELF_UPDATE_ENABLED) return
    try {
      const result = await socket.command<UpdateInstallResult>({ type: "update.install" })
      if (!result.ok) {
        clearUiUpdateRestartPhase()
        setCommandError(null)
        await dialog.alert({
          title: result.userTitle ?? t("chat:updateFailed"),
          description: result.userMessage ?? t("chat:value0CouldNotInstallTheUpdateTryAgainLater", { v0: DISPLAY_NAME }),
          closeLabel: t("common:ok"),
        })
        return
      }

      if (result.ok && result.action === "reload") {
        window.location.reload()
        return
      }

      if (result.ok && result.action === "restart") {
        setUiUpdateRestartPhase("awaiting_disconnect")
      }
      setCommandError(null)
    } catch (error) {
      clearUiUpdateRestartPhase()
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [dialog, socket, getLocale()])

  const handleSignOut = useCallback(async () => {
    if (hasUnsavedFileDrafts() && !await dialog.confirm({
      title: t("settings:signOut"),
      description: t("files:discardDraftsOnSignOut"),
      confirmLabel: t("files:discardAndSignOut"),
      confirmVariant: "destructive",
    })) return

    // Do not allow new edits after consent while the session is being revoked.
    // Keep both the drafts and their normal unload guard until the request succeeds.
    const wasInert = document.body.inert
    document.body.inert = true
    try {
      const response = await fetch("/auth/logout", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/json",
        },
      })

      if (!response.ok) {
        throw new Error(t("chat:signOutFailedWithStatusValue0", { v0: response.status }))
      }

      setCommandError(null)
      discardFileDraftsAfterSignOut()
      window.location.reload()
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    } finally {
      document.body.inert = wasInert
    }
  }, [dialog, getLocale()])

  const handleSend = useCallback<AppState["handleSend"]>(async (content, options, isCurrentLandingVisit) => {
    const origin = viewOwnerRef.current
    const isOrigin = () => origin !== null && viewOwnerRef.current === origin && (isCurrentLandingVisit?.() ?? true)
    const attachments = options?.attachments ?? []
    if (activeChatId && (isProcessing || pendingMemoryPreview)) {
      try {
        await socket.command<{ queuedMessageId: string }>({
          type: "message.enqueue",
          steer: options?.steer,
          chatId: activeChatId,
          content,
          attachments,
          provider: options?.provider,
          model: options?.model,
          modelOptions: options?.modelOptions,
          planMode: options?.planMode,
        })
        setCommandError(null)
        return
      } catch (error) {
        // The composer shows a rejected send beside the message box; clear any older page banner.
        setCommandError(null)
        throw error
      }
    }

    const optimisticId = generateUUID()
    const clientTraceId = generateUUID()
    const signature = getUserPromptSignature(content, attachments)
    const optimisticScopeId = activeChatId ?? NEW_CHAT_OPTIMISTIC_SCOPE
    setOptimisticProcessing({
      optimisticId,
      scopeId: optimisticScopeId,
      ackedAt: null,
      ownerId: optimisticId,
    })
    const sendTrace: SendToStartingTrace = {
      traceId: clientTraceId,
      optimisticId,
      startedAt: performance.now(),
      serverChatId: activeChatId,
      routeChatIdAtSend: activeChatId,
      contentPreview: content.slice(0, 80),
    }
    sendToStartingProfilesRef.current.set(clientTraceId, sendTrace)
    logSendToStartingTrace(sendTrace, "handle_send_called", {
      optimisticScopeId,
      attachments: attachments.length,
      contentLength: content.length,
      contentPreview: sendTrace.contentPreview,
    })
    const requiredMatchCount = countMatchingUserPrompts(serverTranscriptEntries, signature)
      + optimisticUserPrompts.filter((prompt) => prompt.scopeId === optimisticScopeId && prompt.signature === signature).length
      + 1

    setOptimisticUserPrompts((current) => [...current, {
      id: optimisticId,
      scopeId: optimisticScopeId,
      signature,
      requiredMatchCount,
      entry: {
        _id: `optimistic:${optimisticId}`,
        kind: "user_prompt",
        content,
        attachments,
        createdAt: Date.now(),
      },
    }])
    logSendToStartingTrace(sendTrace, "optimistic_prompt_added", {
      optimisticId,
      optimisticScopeId,
    })

    let dispatched = false
    try {
      let projectId: string | null = null
      const draft = activeChatId ? undefined : options?.draft
      if (draft && isOrigin()) setSelectedProjectId(draft.projectId)
      if (!activeChatId && !draft) {
        const intent = resolveComposeIntent({
          explicitLocalPath: options?.projectLocalPath ?? null,
          selectedProjectId,
          sidebarProjectId: sidebarProjectGroups[0]?.groupKey ?? null,
          fallbackLocalProjectPath,
        })
        if (!intent) {
          throw new Error(t("chat:openAProjectFirst"))
        }
        if (intent.kind === "local_path") {
          const project = await socket.command<{ projectId: string }>({
            type: "project.open",
            localPath: intent.localPath,
          })
          projectId = project.projectId
          if (isOrigin()) setSelectedProjectId(projectId)
        } else if (intent.kind === "project_id") {
          projectId = intent.projectId
        }
      }

      dispatched = true
      const sent = await socket.command<{ chatId?: string; queued?: boolean }>({
        type: "chat.send",
        chatId: activeChatId ?? draft?.chatId,
        projectId: activeChatId || draft ? undefined : projectId ?? undefined,
        clientTraceId,
        provider: options?.provider,
        content,
        attachments,
        model: options?.model,
        modelOptions: options?.modelOptions,
        planMode: options?.planMode,
        memoryDisabled: options?.memoryDisabled,
      })
      const result = { chatId: sent.chatId ?? draft?.chatId }
      sendTrace.ackAt = performance.now()
      sendTrace.serverChatId = result.chatId ?? sendTrace.serverChatId
      if (sent.queued) {
        // Only the queue snapshot owns this row, even if it was already
        // removed or dispatched in another window before our ACK arrived.
        setOptimisticUserPrompts(current => current.filter(prompt => prompt.id !== optimisticId))
        sendToStartingProfilesRef.current.delete(clientTraceId)
      }
      setOptimisticProcessing((current) => {
        if (!current || current.ownerId !== optimisticId) return current
        if (sent.queued) return null
        const nextScopeId = !activeChatId && result.chatId ? result.chatId : current.scopeId
        return {
          optimisticId,
          scopeId: nextScopeId,
          ackedAt: performance.now(),
          ownerId: optimisticId,
        }
      })
      logSendToStartingTrace(sendTrace, "chat_send_ack_received", {
        resultChatId: result.chatId ?? null,
      })

      if (!activeChatId && result.chatId) {
        setOptimisticUserPrompts((current) => current.map((prompt) => (
          prompt.id === optimisticId ? { ...prompt, scopeId: result.chatId! } : prompt
        )))
        const chatPreferences = useChatPreferencesStore.getState()
        chatPreferences.setComposerState(
          result.chatId,
          composerStateFromSendOptions(options) ?? chatPreferences.getComposerState(NEW_CHAT_COMPOSER_ID)
        )
        if (isOrigin()) {
          setPendingChatId(result.chatId)
          navigate(`/chat/${result.chatId}`)
        }
      }
      if (isOrigin()) setCommandError(null)
    } catch (error) {
      setOptimisticUserPrompts((current) => current.filter((prompt) => prompt.id !== optimisticId))
      setOptimisticProcessing((current) => current?.ownerId === optimisticId ? null : current)
      logSendToStartingTrace(sendTrace, "handle_send_failed", {
        error: error instanceof Error ? error.message : String(error),
      })
      sendToStartingProfilesRef.current.delete(clientTraceId)
      // The composer shows a rejected send beside the message box; a page-level copy would repeat it,
      // and an older page banner would sit beside it unrelated.
      if (isOrigin()) setCommandError(null)
      if (!dispatched && attachments.length) {
        throw new AttachmentsNotAdmittedError(error instanceof Error ? error.message : String(error), { cause: error })
      }
      throw error
    }
  }, [activeChatId, fallbackLocalProjectPath, isProcessing, navigate, optimisticUserPrompts, pendingMemoryPreview, selectedProjectId, serverTranscriptEntries, sidebarProjectGroups, socket, getLocale()])

  const handleSteerQueuedMessage = useCallback(async (queuedMessageId: string) => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "message.steer",
        chatId: activeChatId,
        queuedMessageId,
      })
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, socket])

  const handleRemoveQueuedMessage = useCallback(async (queuedMessageId: string) => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "message.dequeue",
        chatId: activeChatId,
        queuedMessageId,
      })
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, socket])

  const handleCancel = useCallback(async () => {
    if (!activeChatId) return
    try {
      await socket.command({ type: "chat.cancel", chatId: activeChatId })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, socket])

  const handleStopDraining = useCallback(async () => {
    if (!activeChatId) return
    try {
      await socket.command({ type: "chat.stopDraining", chatId: activeChatId })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, socket])

  const handleRenameChat = useCallback(async (chat: SidebarChatRow) => {
    const title = await dialog.prompt({
      title: t("chat:renameChat"),
      initialValue: chat.title,
      confirmLabel: t("chat:rename"),
    })
    if (!title || title === chat.title) return
    try {
      await socket.command({ type: "chat.rename", chatId: chat.chatId, title })
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [dialog, socket, getLocale()])

  const handleRenameProject = useCallback(async (projectId: string, sidebarTitle: string | undefined, realTitle: string) => {
    const title = await dialog.prompt({
      title: t("chat:renameProject"),
      description: t("chat:thisOnlyChangesTheSidebarNameTheFolderPathOn"),
      initialValue: sidebarTitle ?? "",
      placeholder: realTitle,
      allowEmpty: true,
      resetLabel: "Reset",
      resetValue: "",
      confirmLabel: t("chat:rename"),
    })
    if (title === null || title === (sidebarTitle ?? "")) return
    try {
      await socket.command({ type: "project.rename", projectId, title })
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [dialog, socket, getLocale()])

  const handleDeleteChat = useCallback(async (chat: SidebarChatRow) => {
    const confirmed = await dialog.confirm({
      title: t("chat:deleteChat"),
      description: t("chat:deleteValue0ThisCannotBeUndone", { v0: chat.title }),
      confirmLabel: t("common:delete"),
      confirmVariant: "destructive",
    })
    if (!confirmed) return
    try {
      await socket.command({ type: "chat.delete", chatId: chat.chatId })
      if (chat.chatId === activeChatId) {
        const nextChatId = getNewestRemainingChatId(sidebarProjectGroups, chat.chatId)
        navigate(nextChatId ? `/chat/${nextChatId}` : "/")
      }
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, dialog, navigate, sidebarProjectGroups, socket, getLocale()])

  const handleArchiveChat = useCallback(async (chat: SidebarChatRow) => {
    try {
      await socket.command({ type: "chat.archive", chatId: chat.chatId })
      if (chat.chatId === activeChatId) {
        const nextChatId = getNewestRemainingChatId(sidebarProjectGroups, chat.chatId)
        navigate(nextChatId ? `/chat/${nextChatId}` : "/")
      }
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, navigate, sidebarProjectGroups, socket])

  const handleOpenArchivedChat = useCallback(async (chatId: string) => {
    try {
      setPendingChatId(chatId)
      await socket.command({ type: "chat.unarchive", chatId })
      navigate(`/chat/${chatId}`)
      setCommandError(null)
    } catch (error) {
      setPendingChatId(null)
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [navigate, socket])

  const handleHideProject = useCallback(async (projectId: string) => {
    try {
      await socket.command({ type: "project.remove", projectId })
      useTerminalLayoutStore.getState().clearProject(projectId)
      useRightSidebarStore.getState().clearProject(projectId)
      if (runtime?.projectId === projectId) {
        navigate("/")
      }
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [navigate, runtime?.projectId, socket])

  const handleReorderProjectGroups = useCallback(async (projectIds: string[]) => {
    setOptimisticSidebarProjectOrder(projectIds)
    try {
      await socket.command({ type: "sidebar.reorderProjectGroups", projectIds })
      setCommandError(null)
    } catch (error) {
      setOptimisticSidebarProjectOrder(null)
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [socket])

  const openExternal = useCallback(async (command: {
    action: OpenExternalAction
    localPath: string
    line?: number
    column?: number
    editor?: EditorOpenSettings
  }) => {
    const preferences = useTerminalPreferencesStore.getState()
    setCommandError(null)
    await socket.command({
      type: "system.openExternal",
      ...command,
      editor: command.action === "open_editor"
        ? command.editor ?? {
            preset: preferences.editorPreset,
            commandTemplate: preferences.editorCommandTemplate,
          }
        : undefined,
    })
  }, [socket])

  const handleOpenExternal = useCallback(async (action: OpenExternalAction, editor?: EditorOpenSettings) => {
    const localPath = runtime?.localPath ?? localProjects?.projects[0]?.localPath ?? sidebarProjectGroups[0]?.localPath
    if (!localPath) return
    try {
      await openExternal({
        action,
        localPath,
        editor,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [localProjects?.projects, openExternal, runtime?.localPath, sidebarProjectGroups])

  const handleCopyPath = useCallback(async (localPath: string) => {
    try {
      if (!await copyTextToClipboard(localPath)) {
        throw new Error(t("chat:copyFailedSelectThePathAndCopyItManually"))
      }
      setCommandError(null)
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [getLocale()])

  const handleOpenLocalLink = useCallback(async (
    target: OpenLocalLinkTarget,
    action: OpenExternalAction = "open_default",
    editor?: EditorOpenSettings,
  ) => {
    try {
      await openExternal({
        action,
        localPath: target.path,
        line: target.line,
        column: target.column,
        editor,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [openExternal])

  const handleOpenExternalPath = useCallback(async (action: "open_finder" | "open_editor", localPath: string) => {
    try {
      await openExternal({
        action,
        localPath,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [openExternal])

  const handleExportStandalone = useCallback(async (chatId: string | null | undefined = activeChatId) => {
    if (!chatId || isExportingStandalone) {
      return null
    }

    setIsExportingStandalone(true)
    try {
      const result = await socket.command<StandaloneTranscriptExportCommandResult>({
        type: "chat.exportStandalone",
        chatId,
        theme: resolvedTheme,
        attachmentMode: "bundle",
      })
      setCommandError(null)
      return result
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      return null
    } finally {
      setIsExportingStandalone(false)
    }
  }, [activeChatId, isExportingStandalone, resolvedTheme, socket])

  const handleShareChat = useCallback(async (chatId: string | null | undefined = activeChatId) => {
    if (!chatId || isExportingStandalone) {
      return
    }

    const confirmed = await dialog.confirm({
      title: t("chat:exportThisChat"),
      description: t("chat:thisWritesAStandaloneWebPageContainingTheFullChat"),
      confirmLabel: t("chat:export"),
      cancelLabel: t("common:cancel"),
    })
    if (!confirmed) {
      return
    }

    setStandaloneShareComplete(false)
    const result = await handleExportStandalone(chatId)
    if (result?.ok) {
      setStandaloneShareUrl(result.outputDir)
      setStandaloneShareComplete(true)
    }
  }, [activeChatId, dialog, handleExportStandalone, isExportingStandalone, getLocale()])

  const handleCloseStandaloneShareDialog = useCallback(() => {
    setStandaloneShareUrl(null)
    setStandaloneShareComplete(false)
  }, [])

  const handleCopyStandaloneShareLink = useCallback(async () => {
    if (!standaloneShareUrl) {
      return false
    }

    try {
      if (!await copyTextToClipboard(standaloneShareUrl)) {
        throw new Error(t("chat:copyFailedSelectTheLinkAndCopyItManually"))
      }
      return true
    } catch (error) {
      await dialog.alert({
        title: t("chat:copyFailed"),
        description: error instanceof Error ? error.message : String(error),
        closeLabel: t("common:close"),
      })
      return false
    }
  }, [dialog, standaloneShareUrl, getLocale()])

  const handleOpenStandaloneShareLink = useCallback(() => {
    if (!standaloneShareUrl) {
      return
    }

    void openExternal({ action: "open_finder", localPath: standaloneShareUrl }).catch((error) => {
      setCommandError(error instanceof Error ? error.message : String(error))
    })
    setStandaloneShareUrl(null)
  }, [openExternal, standaloneShareUrl])

  const handleCompose = useCallback(() => {
    const intent = resolveComposeIntent({
      selectedProjectId,
      sidebarProjectId: sidebarProjectGroups[0]?.groupKey,
      fallbackLocalProjectPath,
    })
    if (intent) {
      void startChatFromIntent(intent)
      return
    }

    navigate("/")
  }, [fallbackLocalProjectPath, navigate, selectedProjectId, sidebarProjectGroups, startChatFromIntent])

  const openSidebar = useCallback(() => setSidebarOpen(true), [])
  const closeSidebar = useCallback(() => setSidebarOpen(false), [])
  const collapseSidebar = useCallback(() => setSidebarCollapsed(true), [])
  const expandSidebar = useCallback(() => setSidebarCollapsed(false), [])
  const openAddProjectModal = useCallback(() => setAddProjectModalOpen(true), [])
  const closeAddProjectModal = useCallback(() => setAddProjectModalOpen(false), [])

  const handleAskUserQuestion = useCallback(async (
    toolUseId: string,
    questions: AskUserQuestionItem[],
    answers: AskUserQuestionAnswerMap
  ) => {
    try {
      if (!activeChatId) throw new Error("No active chat")
      await socket.command({
        type: "chat.respondTool",
        chatId: activeChatId,
        toolUseId,
        result: { questions, answers },
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [activeChatId, socket])

  const handleMemoryPreviewRespond = useCallback(async (previewId: string, decision: MemoryPreviewDecision, memoryIds?: string[], expectedUses?: ExpectedMemoryUse[]) => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "chat.respondMemoryPreview",
        chatId: activeChatId,
        previewId,
        decision,
        memoryIds,
        expectedUses,
        operationId: `control:working-memory-${decision}:${previewId}:${generateUUID()}`,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      // Re-throw so the gate card can re-enable its buttons instead of being
      // stuck on a spinner forever when the send fails (BUG MSG-5).
      throw error
    }
  }, [activeChatId, socket])

  const handleMemoryProposalsRespond = useCallback(async (proposalsId: string, decision: "reviewed" | "skipped") => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "chat.respondMemoryProposals",
        chatId: activeChatId,
        proposalsId,
        decision,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [activeChatId, socket])

  const handleMemoryTransferRespond = useCallback(async (transferId: string, decision: "handled" | "skipped") => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "chat.respondMemoryTransfer",
        chatId: activeChatId,
        transferId,
        decision,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [activeChatId, socket])

  const handleMemoryCheckupRespond = useCallback(async (checkupId: string, decision: "handled" | "skipped") => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "chat.respondMemoryCheckup",
        chatId: activeChatId,
        checkupId,
        decision,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [activeChatId, socket])

  const handleMemoryPreparationReopen = useCallback(async (from: "proposals" | "checkup" | "transfer", stageId: string) => {
    if (!activeChatId) return
    try {
      await socket.command({
        type: "chat.reopenMemoryPreparation",
        chatId: activeChatId,
        from,
        stageId,
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [activeChatId, socket])

  const handleExitPlanMode = useCallback(async (toolUseId: string, confirmed: boolean, clearContext?: boolean, message?: string) => {
    if (!activeChatId) return
    if (confirmed) {
      useChatPreferencesStore.getState().setChatComposerPlanMode(activeChatId, false)
    }
    try {
      await socket.command({
        type: "chat.respondTool",
        chatId: activeChatId,
        toolUseId,
        result: {
          confirmed,
          ...(clearContext ? { clearContext: true } : {}),
          ...(message ? { message } : {}),
        },
      })
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error))
    }
  }, [activeChatId, socket])

  return {
    socket,
    activeChatId,
    activeProjectId,
    sidebarData: resolvedSidebarData,
    localProjects,
    updateSnapshot,
    releaseNotice,
    chatSnapshot,
    chatDiffSnapshot,
    keybindings,
    appSettings,
    llmProvider,
    connectionStatus,
    sidebarReady,
    localProjectsReady,
    commandError,
    startingLocalPath,
    sidebarOpen,
    sidebarCollapsed,
    messages,
    memoryRecordMessages,
    queuedMessages,
    previousPrompt,
    latestToolIds,
    runtime,
    runtimeStatus: effectiveRuntimeStatus,
    isHistoryLoading,
    hasOlderHistory,
    availableProviders,
    isProcessing,
    canCancel,
    isDraining,
    isExportingStandalone,
    standaloneShareUrl,
    standaloneShareComplete,
    navbarLocalPath,
    editorLabel,
    hasSelectedProject,
    addProjectModalOpen,
    openSidebar,
    closeSidebar,
    collapseSidebar,
    expandSidebar,
    openAddProjectModal,
    closeAddProjectModal,
    loadOlderHistory,
    handleCreateChat,
    handleForkChat,
    handleOpenLocalProject,
    handleCreateProject,
    handleCheckForUpdates,
    handleInstallUpdate,
    handleReadAppSettings,
    handleWriteAppSettings,
    handleReadLlmProvider,
    handleWriteLlmProvider,
    handleValidateLlmProvider,
    handleSignOut,
    handleSend,
    handleSteerQueuedMessage,
    handleRemoveQueuedMessage,
    handleCancel,
    handleStopDraining,
    handleRenameChat,
    handleRenameProject,
    handleShareChat,
    handleArchiveChat,
    handleOpenArchivedChat,
    handleDeleteChat,
    handleHideProject,
    handleReorderProjectGroups,
    handleCopyPath,
    handleOpenExternal,
    handleOpenExternalPath,
    handleOpenLocalLink,
    handleCompose,
    handleAskUserQuestion,
    handleExitPlanMode,
    handleMemoryPreviewRespond,
    handleMemoryProposalsRespond,
    handleMemoryCheckupRespond,
    handleMemoryTransferRespond,
    handleMemoryPreparationReopen,
    handleExportStandalone,
    handleCloseStandaloneShareDialog,
    handleOpenStandaloneShareLink,
    handleCopyStandaloneShareLink,
  }
}
