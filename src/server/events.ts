import type { UiTextReference } from "../shared/ui-copy"
import type { ExecutionPolicyState, NativeExecutionPolicy } from "../shared/harness-capabilities"
import type { AgentProvider, ProjectSummary, QueuedChatMessage, TranscriptEntry } from "../shared/types"

export interface ProjectRecord extends ProjectSummary {
  /** Created for a home composer; not an opened project yet. */
  draftOnly?: boolean
  sidebarTitle?: string
  deletedAt?: number
}

export interface ChatRecord {
  /** Disposable home composer, excluded from every chat listing. */
  draft?: boolean
  id: string
  projectId: string
  /** Exact admission of the project-scoped send that created this chat. */
  creationRequest?: { clientRequestId: string; turnId: string }
  title: string
  titleUiText?: UiTextReference
  createdAt: number
  updatedAt: number
  deletedAt?: number
  archivedAt?: number
  unread: boolean
  provider: AgentProvider | null
  memoryDisabled?: boolean
  /** Missing on existing chats: retain their explicit legacy execution behavior. */
  executionPolicyVersion?: 1
  executionPolicies?: Partial<Record<AgentProvider, { policy: NativeExecutionPolicy; revision: number }>>
  executionPolicyStates?: Partial<Record<AgentProvider, ExecutionPolicyState>>
  planMode: boolean
  sessionToken: string | null
  pendingForkSessionToken?: string | null
  hasMessages?: boolean
  lastMessageAt?: number
  lastTurnOutcome: "success" | "failed" | "cancelled" | null
}

/** Private transport attribution, not a capability or part of a chat snapshot. */
export interface StoredQueuedMessage extends QueuedChatMessage {
  hostClientId?: string
}

export interface StoreState {
  projectsById: Map<string, ProjectRecord>
  projectIdsByPath: Map<string, string>
  chatsById: Map<string, ChatRecord>
  queuedMessagesByChatId: Map<string, StoredQueuedMessage[]>
}

export interface SnapshotFile {
  v: 2
  generatedAt: number
  projects: ProjectRecord[]
  chats: ChatRecord[]
  sidebarProjectOrder?: string[]
  queuedMessages?: Array<{ chatId: string; entries: StoredQueuedMessage[] }>
  messages?: Array<{ chatId: string; entries: TranscriptEntry[] }>
}

export type ProjectEvent = {
  v: 2
  type: "project_opened"
  timestamp: number
  projectId: string
  localPath: string
  title: string
  draftOnly?: boolean
} | {
  v: 2
  type: "project_draft_discarded"
  timestamp: number
  projectId: string
} | {
  v: 2
  type: "project_sidebar_renamed"
  timestamp: number
  projectId: string
  title: string | null
} | {
  v: 2
  type: "project_removed"
  timestamp: number
  projectId: string
}

export type ChatEvent =
  | { v: 2; type: "chat_promoted"; timestamp: number; chatId: string }
  | { v: 2; type: "chat_draft_discarded"; timestamp: number; chatId: string }
  | {
      v: 2
      type: "chat_last_message_at_set"
      timestamp: number
      chatId: string
      /** Persist prompt recency independently of transcript size and compaction. */
      at: number
    }
  | { v: 2; type: "chat_memory_disabled_set"; timestamp: number; chatId: string; disabled: boolean }
  | { v: 2; type: "chat_execution_policy_set"; timestamp: number; chatId: string; policy: NativeExecutionPolicy; revision: number }
  | { v: 2; type: "chat_execution_policy_state_set"; timestamp: number; chatId: string; state: ExecutionPolicyState; executionPolicyVersion?: 1 }
  | {
      v: 2
      type: "chat_created"
      draft?: boolean
      creationRequest?: ChatRecord["creationRequest"]
      executionPolicyVersion?: 1
      timestamp: number
      chatId: string
      projectId: string
      title: string
      titleUiText?: UiTextReference
    }
  | {
      v: 2
      type: "chat_renamed"
      timestamp: number
      chatId: string
      title: string
    }
  | {
      v: 2
      type: "chat_deleted"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_archived"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_unarchived"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_provider_set"
      timestamp: number
      chatId: string
      provider: AgentProvider
    }
  | {
      v: 2
      type: "chat_plan_mode_set"
      timestamp: number
      chatId: string
      planMode: boolean
    }
  | {
      v: 2
      type: "chat_read_state_set"
      timestamp: number
      chatId: string
      unread: boolean
    }

export type MessageEvent = {
  v: 2
  type: "message_appended"
  timestamp: number
  chatId: string
  entry: TranscriptEntry
}

export type QueuedMessageEvent =
  | {
      v: 2
      type: "queued_message_enqueued"
      timestamp: number
      chatId: string
      message: StoredQueuedMessage
    }
  | {
      v: 2
      type: "queued_message_removed" | "queued_native_command_rejected"
      timestamp: number
      chatId: string
      queuedMessageId: string
    }

export type TurnEvent =
  | {
      v: 2
      type: "turn_started"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "turn_finished"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "turn_failed"
      timestamp: number
      chatId: string
      error: string
    }
  | {
      v: 2
      type: "turn_cancelled"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "session_token_set"
      timestamp: number
      chatId: string
      sessionToken: string | null
    }
  | {
      v: 2
      type: "pending_fork_session_token_set"
      timestamp: number
      chatId: string
      pendingForkSessionToken: string | null
    }

export type StoreEvent = ProjectEvent | ChatEvent | MessageEvent | QueuedMessageEvent | TurnEvent

export function createEmptyState(): StoreState {
  return {
    projectsById: new Map(),
    projectIdsByPath: new Map(),
    chatsById: new Map(),
    queuedMessagesByChatId: new Map(),
  }
}

export function cloneTranscriptEntries(entries: TranscriptEntry[]): TranscriptEntry[] {
  return entries.map((entry) => ({ ...entry }))
}
