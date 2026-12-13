import process from "node:process"
import type {
  ChatRuntime,
  ChatPreview,
  ChatSnapshot,
  ChatActivityStatus,
  LocalProjectsSnapshot,
  SidebarChatRow,
  SidebarData,
  SidebarProjectGroup,
  TranscriptEntry,
} from "../shared/types"
import { isLocalAcpProvider } from "../shared/types"
import type { ChatRecord, StoreState } from "./events"
import { resolveLocalPath } from "./paths"
import { deployedProviders } from "./provider-catalog"
import { toMessagePreview } from "../shared/message-preview"

const SIDEBAR_RECENT_WINDOW_MS = 24 * 60 * 60 * 1_000
const SIDEBAR_FALLBACK_PREVIEW_LIMIT = 5

/** Only visible assistant prose or the currently pending question/plan of the
 * latest turn may escape; a turn without either (e.g. one that failed) has none. */
export function deriveChatPreview(entries: TranscriptEntry[], pendingToolId?: string): ChatPreview | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    if (entry.kind === "user_prompt") break
    if (entry.hidden) continue
    let text = ""
    if (entry.kind === "assistant_text") {
      text = entry.text
    } else if (entry.kind === "tool_call" && entry.tool.toolId === pendingToolId) {
      const tool = entry.tool
      if (tool.toolKind === "ask_user_question") {
        text = tool.input.questions.map((question) => question.question).join("\n")
      } else if (tool.toolKind === "exit_plan_mode") {
        text = tool.input.summary?.trim() || tool.input.plan || ""
      }
    }
    const preview = toMessagePreview(text)
    if (preview) {
      return { lastAgentMessagePreview: preview.length > 140 ? `${preview.slice(0, 139)}…` : preview }
    }
  }
  return null
}

const MEMORY_RECORD_KINDS = new Set<TranscriptEntry["kind"]>([
  "memory_candidates",
  "memory_trace",
  "memory_expired",
  "memory_team_updated",
  "memory_trace_correction",
  "memory_preview",
  "memory_preview_decision",
  "memory_interrupt",
  "memory_interrupt_resolution",
  "memory_preview_relevance",
  "memory_preview_update",
  "memory_proposals",
  "memory_proposals_result",
  "memory_proposals_decision",
  "memory_checkup",
  "memory_checkup_result",
  "memory_checkup_decision",
  "memory_transfer",
  "memory_transfer_result",
  "memory_transfer_decision",
  "memory_preparation_reset",
])

/** Keep the Memory Record complete without rebroadcasting tool-heavy history. */
export function deriveMemoryRecordTranscript(entries: TranscriptEntry[] | null | undefined): TranscriptEntry[] {
  const record: TranscriptEntry[] = []
  for (const entry of entries ?? []) {
    if (entry.kind === "user_prompt") {
      // Both clients count dispatched prompts, including steers and recoveries.
      // Keep only the boundary: prompt text, wrappers and attachments stay in chat.
      record.push({ _id: entry._id, createdAt: entry.createdAt, kind: "user_prompt", hidden: true, content: "" })
    } else if (MEMORY_RECORD_KINDS.has(entry.kind)) {
      record.push(entry)
    } else {
      const text = entry.kind === "assistant_text" ? entry.text : entry.kind === "interrupted" ? entry.assistantText : undefined
      if (text && /\[M-\d+\]/.test(text)) record.push(entry)
    }
  }
  return record
}

export function deriveStatus(chat: ChatRecord, activeStatus?: ChatActivityStatus): ChatActivityStatus {
  if (activeStatus) return activeStatus
  if (chat.lastTurnOutcome === "failed") return "failed"
  return "idle"
}

function getSidebarChatSortTimestamp(chat: ChatRecord) {
  return chat.lastMessageAt ?? chat.createdAt
}

function canForkChat(
  chat: ChatRecord,
  activeStatuses: Map<string, ChatActivityStatus>,
  drainingChatIds: Set<string>,
) {
  if (chat.draft || !chat.provider || chat.provider === "antigravity" || isLocalAcpProvider(chat.provider)) return false
  if (!chat.sessionToken && !chat.pendingForkSessionToken) return false
  if (activeStatuses.has(chat.id)) return false
  if (drainingChatIds.has(chat.id)) return false
  return true
}

function getSidebarChatTimestamp(chat: Pick<SidebarChatRow, "lastMessageAt" | "_creationTime">) {
  return chat.lastMessageAt ?? chat._creationTime
}

function isSidebarChatRecent(chat: Pick<SidebarChatRow, "lastMessageAt" | "_creationTime">, nowMs: number) {
  return Math.max(0, nowMs - getSidebarChatTimestamp(chat)) < SIDEBAR_RECENT_WINDOW_MS
}

function getSidebarChatBuckets(chats: SidebarChatRow[], nowMs: number) {
  const recentChats = chats.filter((chat) => isSidebarChatRecent(chat, nowMs))
  const previewChats = recentChats.length > 0
    ? recentChats
    : chats.slice(0, Math.min(SIDEBAR_FALLBACK_PREVIEW_LIMIT, chats.length))
  const previewChatIds = new Set(previewChats.map((chat) => chat.chatId))

  return {
    previewChats,
    olderChats: chats.filter((chat) => !previewChatIds.has(chat.chatId)),
  }
}

export function deriveSidebarData(
  state: StoreState,
  activeStatuses: Map<string, ChatActivityStatus>,
  options?: {
    nowMs?: number
    sidebarProjectOrder?: string[]
    drainingChatIds?: Set<string>
  }
): SidebarData {
  const nowMs = options?.nowMs ?? Date.now()
  const drainingChatIds = options?.drainingChatIds ?? new Set<string>()
  const chatsByProjectId = new Map<string, ChatRecord[]>()
  const archivedChatsByProjectId = new Map<string, ChatRecord[]>()
  for (const chat of state.chatsById.values()) {
    if (chat.deletedAt || chat.draft) continue
    const targetMap = chat.archivedAt ? archivedChatsByProjectId : chatsByProjectId
    const projectChats = targetMap.get(chat.projectId)
    if (projectChats) {
      projectChats.push(chat)
      continue
    }
    targetMap.set(chat.projectId, [chat])
  }

  const allProjects = [...state.projectsById.values()]
    .filter((project) => !project.deletedAt && !project.draftOnly)
  const unorderedProjects = allProjects
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const projectById = new Map(unorderedProjects.map((project) => [project.id, project]))
  const orderedProjects = (options?.sidebarProjectOrder ?? [])
    .map((projectId) => projectById.get(projectId))
    .filter((project): project is NonNullable<typeof project> => Boolean(project))
  const orderedProjectIds = new Set(orderedProjects.map((project) => project.id))
  const projects = [
    ...orderedProjects,
    ...unorderedProjects.filter((project) => !orderedProjectIds.has(project.id)),
  ]

  function toSidebarChatRows(project: NonNullable<typeof projects[number]>, projectChats: ChatRecord[]) {
    return projectChats
      .sort((a, b) => getSidebarChatSortTimestamp(b) - getSidebarChatSortTimestamp(a))
      .map((chat) => ({
        _id: chat.id,
        _creationTime: chat.createdAt,
        chatId: chat.id,
        title: chat.title,
        ...(chat.titleUiText ? { titleUiText: chat.titleUiText } : {}),
        status: deriveStatus(chat, activeStatuses.get(chat.id)),
        unread: chat.unread,
        localPath: project.localPath,
        provider: chat.provider,
        lastMessageAt: chat.lastMessageAt,
        memoryDisabled: chat.memoryDisabled ?? false,
        hasAutomation: false,
        canFork: canForkChat(chat, activeStatuses, drainingChatIds) || undefined,
      }))
  }

  const projectGroups: SidebarProjectGroup[] = projects.map((project) => {
    const chats = toSidebarChatRows(project, chatsByProjectId.get(project.id) ?? [])
    const archivedChats = toSidebarChatRows(project, archivedChatsByProjectId.get(project.id) ?? [])
    const { previewChats, olderChats } = getSidebarChatBuckets(chats, nowMs)

    return {
      groupKey: project.id,
      title: project.sidebarTitle ?? project.title,
      realTitle: project.title,
      ...(project.sidebarTitle ? { sidebarTitle: project.sidebarTitle } : {}),
      localPath: project.localPath,
      chats,
      previewChats,
      olderChats,
      ...(archivedChats.length ? { archivedChats } : {}),
      defaultCollapsed: chats.every((chat) => !isSidebarChatRecent(chat, nowMs)),
    }
  })

  return { projectGroups }
}

export function deriveLocalProjectsSnapshot(
  state: StoreState,
  discoveredProjects: Array<{ localPath: string; title: string; modifiedAt: number }>,
  machineName: string
): LocalProjectsSnapshot {
  const projects = new Map<string, LocalProjectsSnapshot["projects"][number]>()

  for (const project of discoveredProjects) {
    const normalizedPath = resolveLocalPath(project.localPath)
    projects.set(normalizedPath, {
      localPath: normalizedPath,
      title: project.title,
      source: "discovered",
      lastOpenedAt: project.modifiedAt,
      chatCount: 0,
    })
  }

  for (const project of [...state.projectsById.values()].filter((entry) => !entry.deletedAt && !entry.draftOnly)) {
    const chats = [...state.chatsById.values()].filter((chat) => chat.projectId === project.id && !chat.deletedAt && !chat.archivedAt && !chat.draft)
    const lastOpenedAt = chats.reduce(
      (latest, chat) => Math.max(latest, getSidebarChatSortTimestamp(chat)),
      project.updatedAt
    )

    projects.set(project.localPath, {
      localPath: project.localPath,
      title: project.title,
      source: "saved",
      lastOpenedAt,
      chatCount: chats.length,
    })
  }

  return {
    machine: {
      id: "local",
      displayName: machineName,
      platform: process.platform,
    },
    projects: [...projects.values()].sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0)),
  }
}

export function deriveChatSnapshot(
  state: StoreState,
  activeStatuses: Map<string, ChatActivityStatus>,
  drainingChatIds: Set<string>,
  chatId: string,
  getMessages: (chatId: string) => Pick<ChatSnapshot, "messages" | "history" | "memoryRecordMessages">,
  streamingTexts?: Map<string, string>,
  commandCatalog?: ChatRuntime["commandCatalog"],
  harness?: import("../shared/harness-capabilities").ChatHarnessSnapshot,
  pendingMemoryPreviewId?: string | null,
  pendingToolId: string | null = null,
): ChatSnapshot | null {
  const chat = state.chatsById.get(chatId)
  if (!chat || chat.deletedAt) return null
  const project = state.projectsById.get(chat.projectId)
  if (!project || project.deletedAt) return null

  const runtime: ChatRuntime = {
    chatId: chat.id,
    projectId: project.id,
    localPath: project.localPath,
    title: chat.title,
        ...(chat.titleUiText ? { titleUiText: chat.titleUiText } : {}),
    status: deriveStatus(chat, activeStatuses.get(chat.id)),
    ...(pendingMemoryPreviewId !== undefined ? { pendingMemoryPreviewId } : {}),
    pendingToolId,
    supportsClientRequestId: true,
    isDraining: drainingChatIds.has(chat.id),
    provider: chat.provider,
    memoryDisabled: chat.memoryDisabled ?? false,
    ...(harness ? { harness } : {}),
    planMode: chat.planMode,
    sessionToken: chat.sessionToken,
    streamingText: streamingTexts?.get(chat.id) ?? null,
    ...(commandCatalog ? { commandCatalog } : {}),
  }

  const transcript = getMessages(chat.id)

  return {
    runtime,
    queuedMessages: (state.queuedMessagesByChatId.get(chat.id) ?? []).map(({ hostClientId: _origin, ...entry }) => ({
      ...entry,
      attachments: [...entry.attachments],
    })),
    messages: transcript.messages,
    memoryRecordMessages: transcript.memoryRecordMessages,
    history: transcript.history,
    availableProviders: deployedProviders(),
  }
}
