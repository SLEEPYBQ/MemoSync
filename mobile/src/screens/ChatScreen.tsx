import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useIsFocused } from "@react-navigation/native"
import { useHeaderHeight } from "@react-navigation/elements"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Ionicons } from "@expo/vector-icons"
import { cardShadow, colorWithAlpha, radius, spacing, useTheme } from "../theme"
import { MOBILE_TYPOGRAPHY } from "../lib/typography"
import { getSocket, type SocketStatus } from "../lib/socket"
import { useHostStore } from "../lib/hostStore"
import { hostBaseUrl } from "../lib/pairing"
import {
  EMPTY_DRAFT_STATE,
  FOLLOWING_TRANSCRIPT,
  applyDraftEdit,
  commandCatalogModelSelection,
  createClientRequestId,
  deriveEffectiveChatStatus,
  deriveMemoryGateState,
  findPendingInteractiveToolId,
  hasUnconsumedPlanApproval,
  isActiveStatus,
  isStaleNativeCommandRestore,
  isToolResultEntry,
  latestSystemInitModelSelection,
  mergeTranscriptEntries,
  nextTranscriptPosition,
  normalizedToolKind,
  reconcileColdStartInFlightSend,
  recoverConnectionModelSelection,
  resolveParkedDraft,
  shouldConfirmStaleCommandRestore,
  type MemoryGateState,
  type OpenCheckupGate,
  type OpenProposalsGate,
  type OpenTransferGate,
  type PersistedDraftState,
  type SendRetryAction,
} from "../lib/chatState"
import {
  EMPTY_CHAT_VIEW,
  applyIncomingChatSnapshot,
  describeSendError,
  performChatSendAction,
  performQueuedMessageDequeueAction,
  reconcilePersistedDraftAgainstChatSnapshot,
  type CommittedChatView,
  type PendingSendReconciliation,
} from "../lib/chatScreenActions"
import {
  clearInFlightSendActive,
  flushPersistedDraftState,
  getCachedDraftState,
  isDequeueActive,
  isInFlightSendActive,
  loadPersistedDraftState,
  subscribeDraftState,
  updatePersistedDraftState,
} from "../lib/draftStore"
import type {
  AskUserQuestionItem,
  AssistantTextEntry,
  ChatActivityStatus,
  ChatAttachment,
  ChatHistoryPage,
  ChatSnapshot,
  InterruptedEntry,
  MemoryCheckupEntry,
  MemoryPreviewDecision,
  MemoryPreviewEntry,
  MemoryProposalsEntry,
  MemoryTransferEntry,
  ModelAccessSnapshot,
  QueuedChatMessage,
  ResultEntry,
  SidebarData,
  ToolCallEntry,
  TranscriptEntry,
  UserPromptEntry,
} from "../types"
import type { RootStackParamList } from "../navigation"
import { MarkdownLight } from "../components/MarkdownLight"
import { StatusPill } from "../components/StatusPill"
import { CircleActionButton, ToolbarLabelButton, type ButtonIconName } from "../components/ui/Button"
import { RowPressable } from "../components/ui/RowPressable"
import {
  PendingApprovalCard,
  type PendingApprovalOption,
} from "../features/threads/PendingApprovalCard"
import {
  resolveComposerSendPresentation,
  type FollowUpBehavior,
} from "../features/threads/composerSendPresentation"

type Props = NativeStackScreenProps<RootStackParamList, "Chat">

function generateTraceId(): string {
  return createClientRequestId()
}

function isEntryRenderable(entry: TranscriptEntry, gateState: MemoryGateState): boolean {
  if (entry.hidden) return false
  switch (entry.kind) {
    case "user_prompt":
    case "assistant_text":
    case "tool_call":
    case "interrupted":
    case "result":
      return true
    case "memory_preview": {
      const previewId = (entry as MemoryPreviewEntry).previewId
      return previewId === gateState.pendingPreviewId || previewId === gateState.supersededPreviewId
    }
    case "memory_proposals":
      return gateState.openProposalsById.has((entry as MemoryProposalsEntry).proposalsId)
    case "memory_transfer":
      return gateState.openTransfersById.has((entry as MemoryTransferEntry).transferId)
    case "memory_checkup":
      return gateState.openCheckupsById.has((entry as MemoryCheckupEntry).checkupId)
    default:
      return false
  }
}

function isInterruptedEntry(entry: TranscriptEntry): entry is InterruptedEntry {
  return entry.kind === "interrupted"
}

function isAssistantTextEntry(entry: TranscriptEntry): entry is AssistantTextEntry {
  return entry.kind === "assistant_text" && "text" in entry
}

function isMemoryPreviewEntry(entry: TranscriptEntry): entry is MemoryPreviewEntry {
  return entry.kind === "memory_preview" && "previewId" in entry
}

/** Some providers persist one reply as adjacent assistant fragments. Joining
 * them before markdown parsing matters: a fragment boundary can otherwise fall
 * inside a word, link, or fenced code block and render as corrupted markdown. */
function coalesceAssistantFragments(entries: TranscriptEntry[]): TranscriptEntry[] {
  const coalesced: TranscriptEntry[] = []
  for (const candidate of entries) {
    const previous = coalesced[coalesced.length - 1]
    if (
      isAssistantTextEntry(candidate) &&
      previous &&
      isAssistantTextEntry(previous) &&
      candidate.messageId &&
      previous.messageId === candidate.messageId
    ) {
      coalesced[coalesced.length - 1] = {
        ...previous,
        text: previous.text + candidate.text,
      }
      continue
    }
    coalesced.push(candidate)
  }
  return coalesced
}

function toolInputSummary(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const record = input as Record<string, unknown>
  // Common cases first: file paths and shell commands are what a user glances at.
  for (const key of ["filePath", "file_path", "path", "command", "query", "pattern"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) {
      return value.length > 92 ? `${value.slice(0, 91)}…` : value
    }
  }
  try {
    const json = JSON.stringify(input)
    return json.length > 92 ? `${json.slice(0, 91)}…` : json
  } catch {
    return ""
  }
}

function toolInputDetail(input: unknown): string {
  if (input == null) return ""
  if (typeof input === "object" && !Array.isArray(input)) {
    const command = (input as Record<string, unknown>).command
    if (typeof command === "string" && command.trim()) return command
  }
  try {
    return JSON.stringify(input, null, 2)?.slice(0, 4_000) ?? ""
  } catch {
    return String(input).slice(0, 4_000)
  }
}

function toolDisplayName(entry: ToolCallEntry): string {
  const raw = entry.tool.toolName ?? normalizedToolKind(entry) ?? "tool"
  return raw.replace(/^mcp__memory__/, "Memory ").replace(/_/g, " ")
}

function toolIcon(entry: ToolCallEntry): ButtonIconName {
  const kind = normalizedToolKind(entry)
  const name = (entry.tool.toolName ?? "").toLowerCase()
  if (kind === "bash" || name.includes("terminal")) return "terminal-outline"
  if (kind === "read_file" || name === "read") return "document-outline"
  if (kind === "write_file" || name === "write") return "create-outline"
  if (kind === "edit_file" || name === "edit") return "pencil-outline"
  if (kind === "delete_file" || name === "delete") return "trash-bin-outline"
  if (kind === "grep" || name.includes("search")) return "search-outline"
  if (kind === "glob") return "folder-outline"
  if (kind === "web_search" || kind === "webfetch" || name.includes("web")) return "globe-outline"
  if (kind === "todo_write") return "list-outline"
  if (kind === "subagent_task") return "people-outline"
  if (kind === "ask_user_question") return "help-circle-outline"
  if (kind === "exit_plan_mode") return "checkmark-done-outline"
  if (kind === "skill") return "sparkles-outline"
  return "construct-outline"
}

function activeStatusLabel(status: ChatActivityStatus | undefined): string {
  switch (status) {
    case "starting":
      return "Starting"
    case "previewing_memory":
      return "Preparing"
    case "waiting_for_user":
      return "Waiting"
    case "running":
      return "Working"
    default:
      return "Idle"
  }
}

function questionKey(question: AskUserQuestionItem): string {
  return question.id || question.question
}

function isExecutionApprovalQuestion(question: AskUserQuestionItem): boolean {
  return question.header?.trim() === "Execution approval"
}

function splitExecutionApprovalQuestion(question: string): { prompt: string; args: string } {
  const newline = question.indexOf("\n")
  if (newline === -1) return { prompt: question, args: "" }
  return { prompt: question.slice(0, newline), args: question.slice(newline + 1) }
}

/** Plan approval changes the next composer mode, but the host only persists
 * that transition when the next turn starts. Keep the mobile override per chat
 * across screen navigation until the authoritative transcript proves a later
 * user turn consumed it. */
const planModeOverridesByChat = new Map<string, { toolUseId: string; respondedAt: number; queuedIds: string[] }>()

function sidebarChatIsUnread(data: SidebarData, chatId: string): boolean {
  for (const group of data.projectGroups) {
    const rows = [...group.chats, ...(group.previewChats ?? []), ...(group.olderChats ?? []), ...(group.archivedChats ?? [])]
    if (rows.some((chat) => chat.chatId === chatId && chat.unread)) return true
  }
  return false
}

// -- transcript rows ------------------------------------------------------------

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function attachmentSource(attachment: ChatAttachment, host: string, port: number, token: string, secure?: boolean) {
  if (/^https?:\/\//i.test(attachment.contentUrl)) {
    // Never forward the host bearer credential to an arbitrary external URL.
    return { uri: attachment.contentUrl }
  }
  const path = attachment.contentUrl.startsWith("/") ? attachment.contentUrl : `/${attachment.contentUrl}`
  return { uri: `${hostBaseUrl(host, port, secure)}${path}`, headers: { Authorization: `Bearer ${token}` } }
}

function UserBubble({ entry }: { entry: UserPromptEntry }) {
  const { colors } = useTheme()
  const credentials = useHostStore((state) => state.credentials)
  const text = entry.participantContent ?? entry.content
  const attachments = entry.attachments ?? []
  const images = attachments.filter((attachment) => attachment.kind === "image" && attachment.contentUrl.startsWith("/"))
  const files = attachments.filter((attachment) => attachment.kind !== "image" || !attachment.contentUrl.startsWith("/"))
  return (
    <View style={styles.userRow}>
      <View style={styles.userContent}>
        {images.length > 0 ? (
          <View style={styles.attachmentImageGrid}>
            {images.map((attachment) => (
              <View key={attachment.id} style={[styles.attachmentImageFrame, { backgroundColor: colors.muted, borderColor: colors.border }]}>
                {credentials ? (
                  <Image
                    source={attachmentSource(attachment, credentials.host, credentials.port, credentials.token, credentials.secure)}
                    style={styles.attachmentImage}
                    resizeMode="cover"
                    accessibilityLabel={attachment.displayName}
                  />
                ) : null}
                <Text style={[styles.attachmentCaption, { color: colors.foreground }]} numberOfLines={1}>
                  {attachment.displayName}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {files.length > 0 ? (
          <View style={styles.attachmentFileList}>
            {files.map((attachment) => (
              <View key={attachment.id} style={[styles.attachmentFileRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Ionicons name="document-outline" size={15} color={colors.mutedIcon} />
                <View style={styles.attachmentFileText}>
                  <Text style={[styles.attachmentFileName, { color: colors.foreground }]} numberOfLines={1}>{attachment.displayName}</Text>
                  <Text style={[styles.attachmentFileMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                    {attachment.mimeType} · {formatAttachmentSize(attachment.size)}
                  </Text>
                </View>
              </View>
            ))}
          </View>
        ) : null}
        {text ? (
          <View style={[styles.userBubble, { backgroundColor: colors.secondary, borderColor: colors.border }]}>
            <Text style={[styles.userText, { color: colors.secondaryForeground }]} selectable>
              {text}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  )
}

function AssistantBlock({ text, streaming }: { text: string; streaming?: boolean }) {
  const { colors } = useTheme()
  return (
    <View style={styles.assistantRow}>
      <MarkdownLight text={text} colors={colors} />
      {streaming ? (
        <View style={styles.streamingRow}>
          <ActivityIndicator size="small" color={colors.mutedIcon} />
          <Text style={[styles.streamingText, { color: colors.mutedForeground }]}>Writing</Text>
        </View>
      ) : null}
    </View>
  )
}

function InterruptedRow() {
  const { colors } = useTheme()
  return (
    <View style={styles.interruptedRow}>
      <View style={[styles.interruptedPill, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Ionicons name="stop-circle-outline" size={14} color={colors.mutedIcon} />
        <Text style={[styles.interruptedText, { color: colors.mutedForeground }]}>Interrupted</Text>
      </View>
    </View>
  )
}

function ToolCallRow({ entry }: { entry: ToolCallEntry }) {
  const { colors } = useTheme()
  const [expanded, setExpanded] = useState(false)
  const name = toolDisplayName(entry)
  const summary = toolInputSummary(entry.tool.input)
  const detail = useMemo(() => toolInputDetail(entry.tool.input), [entry.tool.input])
  const icon = toolIcon(entry)

  return (
    <View style={styles.workLogRowWrap}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${name}${summary ? `, ${summary}` : ""}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        hitSlop={6}
        interactionColor={colorWithAlpha(colors.foreground, 0.045)}
        interactionOpacity={1}
        style={styles.workLogPressable}
      >
        <View style={styles.workLogRow}>
          <View style={styles.workLogIconSlot}>
            <Ionicons name={icon} size={15} color={colors.mutedIcon} />
          </View>
          <Ionicons
            name={expanded ? "chevron-down" : "chevron-forward"}
            size={12}
            color={colors.mutedIcon}
            style={styles.workLogChevron}
          />
          <Text style={[styles.workLogText, { color: colors.mutedForeground }]} numberOfLines={1}>
            <Text style={{ color: colors.foreground, fontWeight: "500" }}>{name}</Text>
            {summary ? `  ${summary}` : ""}
          </Text>
        </View>
      </RowPressable>
      {expanded && detail ? (
        <View style={[styles.toolDetailFrame, { backgroundColor: colors.sidebar, borderColor: colors.border }]}>
          <ScrollView style={styles.toolDetailScroll} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            <Text style={[styles.toolDetail, { color: colors.mutedForeground }]} selectable>
              {detail}
            </Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  )
}

function ResultRow({ entry }: { entry: ResultEntry }) {
  const { colors } = useTheme()
  if (!entry.isError && entry.subtype !== "error") return null
  return (
    <View style={[styles.resultErrorBox, { backgroundColor: colorWithAlpha(colors.destructive, 0.07), borderColor: colorWithAlpha(colors.destructive, 0.2) }]}>
      <Ionicons name="warning-outline" size={15} color={colors.destructive} />
      <Text style={[styles.resultError, { color: colors.destructive }]} numberOfLines={4}>
        {entry.result || "The turn ended with an error."}
      </Text>
    </View>
  )
}

function MemoryReviewCard(props: {
  entry: MemoryPreviewEntry
  memories: Array<{ id: string; content: string; scope: string }>
  superseded?: boolean
  supersededReason?: "reopened" | "inactive" | null
  disabled: boolean
  respondingKey: string | null
  onRespond: (previewId: string, option: PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] }) => Promise<void>
}) {
  const { colors } = useTheme()
  const { entry, memories, superseded = false, supersededReason = null } = props
  const count = memories.length
  const memoryIds = useMemo(() => memories.map((item) => item.id), [memories])
  const unavailableReason = superseded
    ? supersededReason === "reopened"
      ? "Superseded — review reopened on the host."
      : "Superseded — this review is no longer active on the host."
    : undefined

  return (
    <PendingApprovalCard
      eyebrow={superseded ? "Working memory · Superseded" : "Working memory"}
      title="Review memory for this message"
      detail={
        count === 0
          ? "MemoSync paused before starting so you can confirm working memory."
          : `MemoSync prepared ${count === 1 ? "1 memory item" : `${count} memory items`} for this turn.`
      }
      body={
        memories.length > 0 ? (
          <View style={styles.memoryItemList}>
            {memories.map((item) => (
              <View
                key={item.id}
                style={[styles.memoryItemRow, { backgroundColor: colors.sidebar, borderColor: colors.border }]}
              >
                <Text style={[styles.memoryScopeBadge, { color: colors.mutedForeground }]}>
                  {item.scope.toUpperCase()}
                </Text>
                <Text style={[styles.memoryItemContent, { color: colors.foreground }]} selectable>
                  {item.content}
                </Text>
              </View>
            ))}
          </View>
        ) : undefined
      }
      disabled={props.disabled || superseded}
      unavailableReason={unavailableReason}
      respondingKey={props.respondingKey}
      onRespond={(option) =>
        props.onRespond(entry.previewId, option as PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] })
      }
      options={[
        {
          key: `preview-go-on:${entry.previewId}`,
          label: count > 0 ? "Continue with memory" : "Continue",
          tone: "primary",
          result: "go_on",
          decision: "go_on",
          memoryIds,
        } as PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] },
        ...(count > 0
          ? [
              {
                key: `preview-without:${entry.previewId}`,
                label: "Continue without memory",
                tone: "secondary" as const,
                result: "without_memory",
                decision: "without_memory" as const,
              },
            ]
          : []),
        {
          key: `preview-dismiss:${entry.previewId}`,
          label: "Cancel message",
          tone: "danger",
          result: "dismiss",
          decision: "dismiss",
        } as PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] },
      ]}
    />
  )
}

function MemoryPreparationCard(props: {
  stage:
    | ({ kind: "proposals" } & OpenProposalsGate)
    | ({ kind: "transfer" } & OpenTransferGate)
    | ({ kind: "checkup" } & OpenCheckupGate)
  disabled: boolean
  respondingKey: string | null
  onSkip: (kind: "proposals" | "transfer" | "checkup", stageId: string, key: string) => Promise<void>
}) {
  const { colors } = useTheme()
  const { stage } = props
  const waitingOrScanning = stage.scanning || (stage.kind === "checkup" && stage.waiting)

  if (waitingOrScanning) {
    const statusCopy =
      stage.kind === "proposals"
        ? "Scanning proposed memory changes…"
        : stage.kind === "transfer"
          ? "Checking cross-project memory…"
          : stage.waiting
            ? "Waiting for earlier memory review…"
            : "Checking memory library…"
    return (
      <View style={[styles.memoryScanningCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <ActivityIndicator size="small" color={colors.mutedIcon} />
        <Text style={[styles.memoryScanningText, { color: colors.mutedForeground }]}>{statusCopy}</Text>
      </View>
    )
  }

  const stageId =
    stage.kind === "proposals"
      ? stage.proposalsId
      : stage.kind === "transfer"
        ? stage.transferId
        : stage.checkupId
  const optionKey = `skip-${stage.kind}:${stageId}`

  const title =
    stage.kind === "proposals"
      ? "Memory candidates waiting"
      : stage.kind === "transfer"
        ? "Memory transfer review"
        : "Memory checkup waiting"

  const detail =
    stage.kind === "proposals"
      ? `MemoSync found ${stage.count === 1 ? "1 proposed memory change" : `${stage.count} proposed memory changes`}. Review details on the host, or skip for this message.`
      : stage.kind === "transfer"
        ? `MemoSync found ${stage.count === 1 ? "1 cross-project memory" : `${stage.count} cross-project memories`} that may help here. Review on the host, or skip for this message.`
        : `MemoSync found ${stage.count === 1 ? "1 memory library checkup item" : `${stage.count} memory library checkup items`}. Review on the host, or skip for this message.`

  const previewLines =
    stage.kind === "transfer"
      ? stage.suggestions
          .map((item) => item.content?.trim() || item.sourceContent?.trim())
          .filter((line): line is string => Boolean(line))
      : stage.kind === "checkup"
        ? stage.suggestions.map((item) => `${item.kind}: ${item.reason}`).filter(Boolean)
        : []

  return (
    <PendingApprovalCard
      eyebrow={stage.superseded ? "Memory preparation · Superseded" : "Memory preparation"}
      title={title}
      detail={detail}
      body={
        previewLines.length > 0 ? (
          <View style={styles.memoryItemList}>
            {previewLines.map((line, index) => (
              <View
                key={`${stageId}:${index}`}
                style={[styles.memoryItemRow, { backgroundColor: colors.sidebar, borderColor: colors.border }]}
              >
                <Text style={[styles.memoryItemContent, { color: colors.foreground }]} selectable>
                  {line}
                </Text>
              </View>
            ))}
          </View>
        ) : undefined
      }
      disabled={props.disabled || stage.superseded}
      unavailableReason={stage.superseded ? "Superseded — this review is no longer active on the host." : undefined}
      respondingKey={props.respondingKey}
      onRespond={() => props.onSkip(stage.kind, stageId, optionKey)}
      options={[
        {
          key: optionKey,
          label: "Skip for this message",
          tone: "primary",
          result: "skipped",
        },
      ]}
    />
  )
}

function InteractiveToolCard(props: {
  entry: ToolCallEntry
  disabled: boolean
  respondingKey: string | null
  onInlineInputFocusChange: (focused: boolean) => void
  onRespond: (toolUseId: string, option: PendingApprovalOption) => Promise<void>
}) {
  const { entry } = props
  const { colors } = useTheme()
  const [freeformAnswer, setFreeformAnswer] = useState("")
  const [planFeedback, setPlanFeedback] = useState("")
  const kind = normalizedToolKind(entry)
  const toolUseId = entry.tool.toolId ?? entry._id

  if (kind === "exit_plan_mode") {
    const input = (entry.tool.input ?? {}) as { summary?: string; plan?: string }
    const planText = input.plan?.trim() || input.summary?.trim() || "The agent is ready to leave plan mode."
    const trimmedFeedback = planFeedback.trim()
    return (
      <PendingApprovalCard
        eyebrow="Plan approval"
        title="Plan ready for review"
        detail="The agent is waiting for permission to start implementation."
        body={
          <View style={styles.answerBody}>
            <MarkdownLight text={planText} colors={colors} />
            <TextInput
              value={planFeedback}
              onChangeText={setPlanFeedback}
              onFocus={() => props.onInlineInputFocusChange(true)}
              onBlur={() => props.onInlineInputFocusChange(false)}
              placeholder="Optional feedback for the agent"
              placeholderTextColor={colors.mutedIcon}
              multiline
              selectionColor={colors.focus}
              style={[styles.answerInput, { borderColor: colors.input, color: colors.foreground, backgroundColor: colors.background }]}
            />
          </View>
        }
        disabled={props.disabled}
        respondingKey={props.respondingKey}
        onRespond={(option) => props.onRespond(toolUseId, option)}
        options={[
          {
            key: "decline",
            label: "Keep planning",
            tone: "secondary",
            result: trimmedFeedback ? { confirmed: false, message: trimmedFeedback } : { confirmed: false },
          },
          {
            key: "accept",
            label: "Approve plan",
            tone: "primary",
            result: trimmedFeedback ? { confirmed: true, message: trimmedFeedback } : { confirmed: true },
          },
        ]}
      />
    )
  }

  if (kind === "ask_user_question") {
    const input = (entry.tool.input ?? {}) as { questions?: AskUserQuestionItem[] }
    const questions = Array.isArray(input.questions) ? input.questions : []
    const question = questions.length === 1 ? questions[0] : undefined
    const simpleOptions = question?.options?.filter((option) => option.label?.trim()) ?? []

    if (question && !question.multiSelect && simpleOptions.length > 0) {
      const key = questionKey(question)
      const customAnswer = freeformAnswer.trim()
      const executionApproval = isExecutionApprovalQuestion(question)
      const allowCustom = question.allowCustomAnswer !== false && !executionApproval
      const executionParts = executionApproval ? splitExecutionApprovalQuestion(question.question) : null
      return (
        <PendingApprovalCard
          eyebrow={executionApproval ? "Permission" : "Question"}
          title={question.header?.trim() || "The agent needs an answer"}
          body={
            <View style={styles.answerBody}>
              {executionParts ? (
                <>
                  <Text style={[styles.executionApprovalPrompt, { color: colors.foreground }]} selectable>
                    {executionParts.prompt}
                  </Text>
                  {executionParts.args ? (
                    <ScrollView
                      style={[styles.executionArgsScroll, { backgroundColor: colors.sidebar, borderColor: colors.border }]}
                      nestedScrollEnabled
                      keyboardShouldPersistTaps="handled"
                    >
                      <Text style={[styles.executionArgsText, { color: colors.mutedForeground }]} selectable>
                        {executionParts.args}
                      </Text>
                    </ScrollView>
                  ) : null}
                </>
              ) : (
                <MarkdownLight text={question.question} colors={colors} />
              )}
              {allowCustom ? (
                <TextInput
                  value={freeformAnswer}
                  onChangeText={setFreeformAnswer}
                  onFocus={() => props.onInlineInputFocusChange(true)}
                  onBlur={() => props.onInlineInputFocusChange(false)}
                  placeholder="Or type another answer"
                  placeholderTextColor={colors.mutedIcon}
                  multiline
                  selectionColor={colors.focus}
                  style={[styles.answerInput, { borderColor: colors.input, color: colors.foreground, backgroundColor: colors.background }]}
                />
              ) : null}
            </View>
          }
          disabled={props.disabled}
          respondingKey={props.respondingKey}
          onRespond={(option) => props.onRespond(toolUseId, option)}
          options={[
            ...simpleOptions.map((option, index) => ({
              key: `answer-${index}`,
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
              tone: (index === 0 && !executionApproval ? "primary" : "secondary") as "primary" | "secondary",
              result: { questions, answers: { [key]: [option.label] } },
            })),
            ...(allowCustom ? [{
              key: "custom-answer",
              label: "Send custom answer",
              tone: "secondary" as const,
              disabled: !customAnswer,
              result: { questions, answers: { [key]: [customAnswer] } },
            }] : []),
          ]}
        />
      )
    }

    if (question && !question.multiSelect && simpleOptions.length === 0 && question.allowCustomAnswer !== false) {
      const key = questionKey(question)
      const answer = freeformAnswer.trim()
      return (
        <PendingApprovalCard
          eyebrow="Question"
          title={question.header?.trim() || "The agent needs an answer"}
          body={
            <View style={styles.answerBody}>
              <MarkdownLight text={question.question} colors={colors} />
              <TextInput
                value={freeformAnswer}
                onChangeText={setFreeformAnswer}
                onFocus={() => props.onInlineInputFocusChange(true)}
                onBlur={() => props.onInlineInputFocusChange(false)}
                placeholder="Type your answer"
                placeholderTextColor={colors.mutedIcon}
                multiline
                selectionColor={colors.focus}
                style={[styles.answerInput, { borderColor: colors.input, color: colors.foreground, backgroundColor: colors.background }]}
              />
            </View>
          }
          disabled={props.disabled || !answer}
          respondingKey={props.respondingKey}
          onRespond={(option) => props.onRespond(toolUseId, option)}
          options={[
            {
              key: "answer",
              label: "Send answer",
              tone: "primary",
              result: { questions, answers: { [key]: [answer] } },
            },
          ]}
        />
      )
    }

    return (
      <PendingApprovalCard
        eyebrow="Question"
        title="The agent needs input"
        detail="This question has multiple parts or selections. Answer it in MemoSync on the host to continue."
        disabled
        unavailableReason="The compact mobile question UI cannot represent this prompt yet."
        onRespond={(option) => props.onRespond(toolUseId, option)}
        options={[]}
      />
    )
  }

  return <ToolCallRow entry={entry} />
}

function TranscriptRow(props: {
  entry: TranscriptEntry
  pendingToolId: string | null
  memoryGateState: MemoryGateState
  interactionDisabled: boolean
  respondingKey: string | null
  onInlineInputFocusChange: (focused: boolean) => void
  onRespondTool: (toolUseId: string, option: PendingApprovalOption) => Promise<void>
  onRespondMemoryPreview: (
    previewId: string,
    option: PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] },
  ) => Promise<void>
  onSkipMemoryStage: (kind: "proposals" | "transfer" | "checkup", stageId: string, key: string) => Promise<void>
}) {
  const { entry, memoryGateState } = props
  if (entry.kind === "user_prompt") return <UserBubble entry={entry as UserPromptEntry} />
  if (entry.kind === "assistant_text") return <AssistantBlock text={(entry as AssistantTextEntry).text} />
  if (isInterruptedEntry(entry)) {
    return (
      <View style={styles.interruptedEntry}>
        {entry.assistantText ? <AssistantBlock text={entry.assistantText} /> : null}
        <InterruptedRow />
      </View>
    )
  }
  if (isMemoryPreviewEntry(entry)) {
    const isPending = entry.previewId === memoryGateState.pendingPreviewId
    const isSuperseded = entry.previewId === memoryGateState.supersededPreviewId
    if (!isPending && !isSuperseded) return null
    const memories = memoryGateState.previewMemoriesById.get(entry.previewId) ?? entry.memories ?? []
    return (
      <MemoryReviewCard
        entry={entry}
        memories={memories}
        superseded={isSuperseded}
        supersededReason={isSuperseded ? memoryGateState.supersededPreviewReason : null}
        disabled={props.interactionDisabled}
        respondingKey={props.respondingKey}
        onRespond={props.onRespondMemoryPreview}
      />
    )
  }
  if (entry.kind === "memory_proposals") {
    const stage = memoryGateState.openProposalsById.get((entry as MemoryProposalsEntry).proposalsId)
    if (!stage) return null
    return (
      <MemoryPreparationCard
        stage={{ kind: "proposals", ...stage }}
        disabled={props.interactionDisabled}
        respondingKey={props.respondingKey}
        onSkip={props.onSkipMemoryStage}
      />
    )
  }
  if (entry.kind === "memory_transfer") {
    const stage = memoryGateState.openTransfersById.get((entry as MemoryTransferEntry).transferId)
    if (!stage) return null
    return (
      <MemoryPreparationCard
        stage={{ kind: "transfer", ...stage }}
        disabled={props.interactionDisabled}
        respondingKey={props.respondingKey}
        onSkip={props.onSkipMemoryStage}
      />
    )
  }
  if (entry.kind === "memory_checkup") {
    const stage = memoryGateState.openCheckupsById.get((entry as MemoryCheckupEntry).checkupId)
    if (!stage) return null
    return (
      <MemoryPreparationCard
        stage={{ kind: "checkup", ...stage }}
        disabled={props.interactionDisabled}
        respondingKey={props.respondingKey}
        onSkip={props.onSkipMemoryStage}
      />
    )
  }
  if (entry.kind === "tool_call") {
    const toolEntry = entry as ToolCallEntry
    const toolId = toolEntry.tool.toolId ?? toolEntry._id
    const interactive = normalizedToolKind(toolEntry) === "ask_user_question" || normalizedToolKind(toolEntry) === "exit_plan_mode"
    if (interactive && props.pendingToolId === toolId) {
      return (
        <InteractiveToolCard
          entry={toolEntry}
          disabled={props.interactionDisabled}
          respondingKey={props.respondingKey}
          onInlineInputFocusChange={props.onInlineInputFocusChange}
          onRespond={props.onRespondTool}
        />
      )
    }
    return <ToolCallRow entry={toolEntry} />
  }
  if (entry.kind === "result") return <ResultRow entry={entry as ResultEntry} />
  return null // status lines and everything else stay quiet on mobile
}

// -- screen ---------------------------------------------------------------------

/**
 * Live chat view. Subscribes `{type:"chat", chatId}`; the host pushes full
 * chat snapshots, and `runtime.streamingText` is replacement-style — each
 * snapshot carries the whole in-progress reply, so it is rendered as-is and
 * never appended to.
 */
function summarizeCommandForAlert(content: string): string {
  const singleLine = content.trim().replace(/\s+/g, " ")
  return singleLine.length > 80 ? `${singleLine.slice(0, 79)}…` : singleLine
}

function formatQueuedMessageSummary(message: QueuedChatMessage): string {
  const text = message.content.trim()
  const attachmentCount = message.attachments?.length ?? 0
  const attachmentLabel =
    attachmentCount === 0
      ? ""
      : attachmentCount === 1
        ? "1 attachment"
        : `${attachmentCount} attachments`
  if (text && attachmentLabel) return `${text} (${attachmentLabel})`
  if (text) return text
  return attachmentLabel || "Queued message"
}

function hasPendingQueuedRestore(draftState: PersistedDraftState): boolean {
  // A dropped connection can leave the restore awaiting snapshot reconciliation.
  return Boolean(draftState.pendingDequeueRestore)
}

export function ChatScreen({ route, navigation }: Props) {
  const { chatId, title } = route.params
  const { colors, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const headerHeight = useHeaderHeight()
  const focused = useIsFocused()
  const credentials = useHostStore((s) => s.credentials)
  const [chatView, setChatView] = useState<CommittedChatView>(EMPTY_CHAT_VIEW)
  const snapshot = chatView.snapshot
  const knownEntries = chatView.knownEntries
  const [missing, setMissing] = useState(false)
  const [socketStatus, setSocketStatus] = useState<SocketStatus>("disconnected")
  const [chatReady, setChatReady] = useState(false)
  const chatReadyRef = useRef(false)
  const [modelAccess, setModelAccess] = useState<ModelAccessSnapshot | null>(null)
  const [draftState, setDraftState] = useState<PersistedDraftState>(
    () => getCachedDraftState(chatId) ?? EMPTY_DRAFT_STATE,
  )
  const draft = draftState.draft
  const parkedDraft = draftState.parkedDrafts?.[0]
  const parkedKind = parkedDraft?.content.trimStart().startsWith("/") ? "command" : "message"
  const [sending, setSending] = useState(false)
  const [reconcilingSend, setReconcilingSend] = useState(false)
  const [dequeuingIds, setDequeuingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [sendError, setSendError] = useState<string | null>(
    () => getCachedDraftState(chatId)?.sendError ?? null,
  )
  const [followUpBehavior, setFollowUpBehavior] = useState<FollowUpBehavior>("queue")
  const [respondingKey, setRespondingKey] = useState<string | null>(null)
  const [sidebarUnread, setSidebarUnread] = useState(false)
  const [foregrounded, setForegrounded] = useState(AppState.currentState === "active")
  const [olderEntries, setOlderEntries] = useState<TranscriptEntry[]>([])
  const [historyCursor, setHistoryCursor] = useState<string | null>(null)
  const [hasOlderHistory, setHasOlderHistory] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [atEnd, setAtEnd] = useState(true)
  const [inlineInputFocused, setInlineInputFocused] = useState(false)
  const mountedRef = useRef(true)
  const [planModeOverride, setPlanModeOverrideState] = useState<boolean | null>(() => (planModeOverridesByChat.has(chatId) ? false : null))
  const setPlanModeOverride = useCallback((value: boolean | null, approval?: { toolUseId: string; respondedAt: number; queuedIds: string[] }) => {
    if (value == null) planModeOverridesByChat.delete(chatId)
    else if (value === false && approval) planModeOverridesByChat.set(chatId, approval)
    if (mountedRef.current) setPlanModeOverrideState(value)
  }, [chatId])
  const snapshotRef = useRef<ChatSnapshot | null>(null)
  const draftStateRef = useRef<PersistedDraftState>(draftState)
  const knownEntriesRef = useRef<TranscriptEntry[]>([])
  const windowUpdatesRef = useRef<Promise<void>>(Promise.resolve())
  const pendingWindowUpdatesRef = useRef(0)
  const historyInitializedRef = useRef(false)
  const historyGenerationRef = useRef(0)
  const historyLoadingRef = useRef(false)
  const pendingSendReconciliationRef = useRef<PendingSendReconciliation | null>(null)
  const listRef = useRef<FlatList<TranscriptEntry>>(null)
  const positionRef = useRef<{ atEnd: boolean; interacting: boolean }>(FOLLOWING_TRANSCRIPT)

  const commitDraftState = useCallback(
    (
      updater: PersistedDraftState | ((current: PersistedDraftState) => PersistedDraftState),
      options?: { immediate?: boolean },
    ) => {
      return updatePersistedDraftState(
        chatId,
        (current) => (typeof updater === "function" ? updater(current) : updater),
        options,
      )
    },
    [chatId],
  )

  const canUseChatSnapshot = useCallback(
    () => chatReadyRef.current && snapshot !== null && snapshot === snapshotRef.current,
    [snapshot],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setDequeuingIds(new Set())
    const unsubscribeDraft = subscribeDraftState(chatId, (next) => {
      draftStateRef.current = next
      setDraftState(next)
      setSendError(next.sendError)
    })
    const cached = getCachedDraftState(chatId)
    const initial = cached ?? EMPTY_DRAFT_STATE
    draftStateRef.current = initial
    setDraftState(initial)
    setSendError(initial.sendError)
    if (!cached) {
      void loadPersistedDraftState(chatId).then(() => {
        if (cancelled) return
        const loaded = getCachedDraftState(chatId) ?? EMPTY_DRAFT_STATE
        draftStateRef.current = loaded
        setDraftState(loaded)
        setSendError(loaded.sendError)
        const current = snapshotRef.current
        if (chatReadyRef.current && current?.runtime.chatId === chatId) {
          reconcilePersistedDraftAgainstChatSnapshot(chatId, current, knownEntriesRef.current, loaded)
        }
      })
    }
    return () => {
      cancelled = true
      if (useHostStore.getState().credentials !== null) flushPersistedDraftState(chatId)
      unsubscribeDraft()
    }
  }, [chatId])

  const clearPendingSendReconciliation = useCallback(() => {
    const pending = pendingSendReconciliationRef.current
    if (!pending) return null
    clearTimeout(pending.timer)
    pendingSendReconciliationRef.current = null
    setReconcilingSend(false)
    return pending
  }, [])

  const transcriptEntries = useMemo(
    () => mergeTranscriptEntries(olderEntries, knownEntries),
    [olderEntries, knownEntries],
  )

  const wireStatus = snapshot?.runtime.status
  const pendingMemoryPreviewId = snapshot?.runtime.pendingMemoryPreviewId
  const memoryGateState = useMemo(
    () => deriveMemoryGateState(transcriptEntries, wireStatus, pendingMemoryPreviewId),
    [transcriptEntries, wireStatus, pendingMemoryPreviewId],
  )
  const entries = useMemo(
    () => coalesceAssistantFragments(transcriptEntries.filter((entry) => isEntryRenderable(entry, memoryGateState))),
    [transcriptEntries, memoryGateState],
  )
  const status = deriveEffectiveChatStatus(wireStatus, memoryGateState)
  const streamingText = snapshot?.runtime.streamingText ?? null
  const active = isActiveStatus(status)

  useEffect(() => {
    navigation.setOptions({
      // Generated and renamed titles live in the snapshot; the route param is
      // only the list-row label that opened the screen.
      title: snapshot?.runtime.title || title || "Chat",
      headerRight: active
        ? () => <StatusPill label={activeStatusLabel(status)} tone={status === "waiting_for_user" ? "info" : "success"} size="compact" />
        : undefined,
    })
  }, [navigation, snapshot?.runtime.title, title, active, status])

  useEffect(() => {
    const socket = getSocket()
    if (!socket) return
    const suspendChatActions = () => {
      chatReadyRef.current = false
      setChatReady(false)
    }
    const invalidateHistoryRequests = () => {
      historyGenerationRef.current += 1
      windowUpdatesRef.current = Promise.resolve()
      pendingWindowUpdatesRef.current = 0
      historyLoadingRef.current = false
      setHistoryLoading(false)
    }
    suspendChatActions()
    invalidateHistoryRequests()
    const offStatus = socket.onStatus((next) => {
      setSocketStatus(next)
      if (next !== "connected") {
        suspendChatActions()
        invalidateHistoryRequests()
      }
    })
    historyInitializedRef.current = false
    snapshotRef.current = null
    knownEntriesRef.current = []
    positionRef.current = FOLLOWING_TRANSCRIPT
    setAtEnd(true)
    setInlineInputFocused(false)
    // Navigation away must not forget a plan-approval override. Reload the
    // per-chat value instead of clearing it; it is removed only when the host
    // snapshot proves a normal-mode turn caught up.
    setPlanModeOverrideState(planModeOverridesByChat.has(chatId) ? false : null)
    setChatView(EMPTY_CHAT_VIEW)
    setMissing(false)
    setOlderEntries([])
    setHistoryCursor(null)
    setHasOlderHistory(false)
    setHistoryError(null)
    const unsubscribe = socket.subscribe<ChatSnapshot | null>(
      { type: "chat", chatId, recentLimit: 200 },
      (value) => {
        applyIncomingChatSnapshot(
          {
            chatId,
            socket,
            getSnapshot: () => snapshotRef.current,
            setSnapshot: (next) => {
              snapshotRef.current = next
              suspendChatActions()
            },
            getKnownEntries: () => knownEntriesRef.current,
            setKnownEntries: (next) => {
              knownEntriesRef.current = next
            },
            getHistoryInitialized: () => historyInitializedRef.current,
            setHistoryInitialized: (next) => {
              historyInitializedRef.current = next
            },
            getHistoryGeneration: () => historyGenerationRef.current,
            bumpHistoryGeneration: () => {
              historyGenerationRef.current += 1
              return historyGenerationRef.current
            },
            getPendingWindowUpdates: () => pendingWindowUpdatesRef.current,
            setPendingWindowUpdates: (next) => {
              pendingWindowUpdatesRef.current = next
            },
            getWindowUpdates: () => windowUpdatesRef.current,
            setWindowUpdates: (next) => {
              windowUpdatesRef.current = next
            },
            clearPendingSendReconciliation,
            getDraftStateFallback: () => draftStateRef.current,
            setChatView: (view) => {
              const ready = view.snapshot !== null && view.snapshot === snapshotRef.current && socket.getStatus() === "connected"
              chatReadyRef.current = ready
              setChatReady(ready)
              setChatView(view)
            },
            setMissing,
            setOlderEntries: (next) => {
              historyLoadingRef.current = false
              setHistoryLoading(false)
              setOlderEntries(next)
            },
            setHistoryCursor,
            setHasOlderHistory,
            setHistoryError,
          },
          value,
        )
      },
    )
    const unsubscribeSidebar = socket.subscribe<SidebarData>({ type: "sidebar" }, (value) => {
      setSidebarUnread(value ? sidebarChatIsUnread(value, chatId) : false)
    })
    return () => {
      // Invalidate queued/in-flight window backfills as well as the topic
      // subscription; the next page response must not continue paging or write
      // state for a closed chat.
      historyGenerationRef.current += 1
      pendingWindowUpdatesRef.current = 0
      chatReadyRef.current = false
      const pendingSend = clearPendingSendReconciliation()
      if (pendingSend) {
        // Release the in-process active marker while leaving `inFlightSend` in
        // draftStore so re-opening the chat reconciles against ChatSnapshot
        // instead of prematurely resurrecting a possibly-committed prompt.
        clearInFlightSendActive(chatId, pendingSend.clientRequestId)
      }
      offStatus()
      unsubscribe()
      unsubscribeSidebar()
    }
  }, [chatId, credentials, clearPendingSendReconciliation])

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      setForegrounded(state === "active")
      if (state !== "active") flushPersistedDraftState(chatId)
    })
    return () => subscription.remove()
  }, [chatId])

  useEffect(() => {
    if (!credentials) return
    const socket = getSocket()
    if (!socket) return
    return socket.subscribe<ModelAccessSnapshot>({ type: "model-access" }, setModelAccess)
  }, [credentials])

  useEffect(() => {
    if (snapshot?.runtime.planMode === false) setPlanModeOverride(null)
  }, [snapshot?.runtime.planMode, setPlanModeOverride])

  useEffect(() => {
    const override = planModeOverridesByChat.get(chatId)
    if (!override) return
    const result = [...transcriptEntries].reverse().find(
      (entry) => isToolResultEntry(entry) && entry.toolId === override.toolUseId,
    )
    const approvedAt = result?.createdAt ?? override.respondedAt
    const preApprovedQueue = new Set(override.queuedIds)
    for (const entry of transcriptEntries) {
      if (entry.kind !== "user_prompt" || entry.createdAt <= approvedAt) continue
      if (preApprovedQueue.delete(entry._id)) continue
      setPlanModeOverride(null)
      break
    }
  }, [chatId, transcriptEntries, setPlanModeOverride])

  // Clear the authoritative sidebar unread flag only while this transcript is
  // visible in the foreground. Unlike transcript length, that flag still changes
  // after the 200-entry live window fills.
  useEffect(() => {
    if (!canUseChatSnapshot() || !sidebarUnread || !foregrounded || !focused || !atEnd) return
    getSocket()
      ?.command({ type: "chat.markRead", chatId })
      .catch(() => {})
  }, [canUseChatSnapshot, chatId, chatReady, sidebarUnread, foregrounded, focused, atEnd])

  const wirePendingToolId = snapshot?.runtime.pendingToolId
  const pendingToolId = useMemo(
    () => findPendingInteractiveToolId(transcriptEntries, wireStatus, wirePendingToolId),
    [transcriptEntries, wireStatus, wirePendingToolId],
  )

  useEffect(() => {
    if (!pendingToolId) {
      setInlineInputFocused(false)
    }
  }, [pendingToolId])

  const handleInlineInputFocusChange = useCallback((focused: boolean) => {
    setInlineInputFocused(focused)
    if (focused) {
      positionRef.current = FOLLOWING_TRANSCRIPT
      setAtEnd(true)
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80)
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 280)
    }
  }, [])

  const preApprovedQueuedIds = planModeOverridesByChat.get(chatId)?.queuedIds
  const transcriptPlanApproved = useMemo(
    () => hasUnconsumedPlanApproval(transcriptEntries, preApprovedQueuedIds),
    [transcriptEntries, preApprovedQueuedIds],
  )

  const effectivePlanMode = useMemo(() => {
    if (snapshot?.runtime.planMode === false) return false
    if (planModeOverride === false || transcriptPlanApproved) return false
    return snapshot?.runtime.planMode
  }, [snapshot?.runtime.planMode, planModeOverride, transcriptPlanApproved])

  const loadOlderHistory = useCallback(async () => {
    const socket = getSocket()
    if (!socket || !canUseChatSnapshot() || !historyCursor || historyLoadingRef.current || !hasOlderHistory) return
    const generation = historyGenerationRef.current
    historyLoadingRef.current = true
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const page = await socket.command<ChatHistoryPage>({
        type: "chat.loadHistory",
        chatId,
        beforeCursor: historyCursor,
        limit: 100,
      })
      if (historyGenerationRef.current !== generation) return
      setOlderEntries((current) => mergeTranscriptEntries(page.messages, current))
      setHistoryCursor(page.olderCursor)
      setHasOlderHistory(page.hasOlder)
    } catch (error) {
      if (historyGenerationRef.current === generation) {
        setHistoryError(error instanceof Error ? error.message : "Older messages could not be loaded")
      }
    } finally {
      if (historyGenerationRef.current === generation) {
        historyLoadingRef.current = false
        setHistoryLoading(false)
      }
    }
  }, [canUseChatSnapshot, chatId, hasOlderHistory, historyCursor])

  useEffect(() => {
    // Either hydration or the previous screen's timeout may finish after the
    // subscription. Keep the send reserved until we see its receipt, the
    // pre-send prompt, or the beginning of history. A failed page is retried
    // through the existing Load older control, never by resending the prompt.
    const inFlight = draftState.inFlightSend
    if (!inFlight || historyLoading || isInFlightSendActive(chatId, inFlight.clientRequestId) ||
        !snapshot || !canUseChatSnapshot() || draftStateRef.current !== draftState) return
    const result = reconcileColdStartInFlightSend(
      draftState, transcriptEntries, snapshot.queuedMessages, hasOlderHistory,
      snapshot.runtime.supportsClientRequestId,
    )
    if (!result.reconciled) {
      if (!historyError) void loadOlderHistory()
      return
    }
    commitDraftState(current => current === draftState ? result.state : current)
  }, [canUseChatSnapshot, chatId, chatReady, commitDraftState, draftState, hasOlderHistory,
      historyError, historyLoading, loadOlderHistory, snapshot, transcriptEntries])

  const composerModelSelection = useMemo(() => {
    // Prefer the host-published command selection: unlike transcript
    // system_init, it carries connection and reasoning options. The transcript
    // fallback keeps a restarted host closer to the chat's last proven model
    // instead of silently reverting to the provider default.
    const selection = commandCatalogModelSelection(snapshot)
      ?? latestSystemInitModelSelection(transcriptEntries, snapshot?.runtime.provider ?? null)
    return recoverConnectionModelSelection(selection, modelAccess)
  }, [snapshot, transcriptEntries, modelAccess])

  const sendPresentation = resolveComposerSendPresentation({
    editingQueuedMessage: false,
    running: active,
    canSteer: active,
    followUpBehavior,
    deliveryDeferred: false,
  })

  const send = useCallback(async () => {
    const content = draftStateRef.current.draft.trim()
    const socket = getSocket()
    if (
      !content ||
      !socket ||
      sending ||
      reconcilingSend ||
      !canUseChatSnapshot() ||
      effectivePlanMode === undefined
    ) {
      return
    }
    const action: SendRetryAction = active
      ? sendPresentation.action === "steer"
        ? "steer"
        : "queue"
      : "send"
    const baselineQueue = snapshot?.queuedMessages ?? []
    const connectionGeneration = historyGenerationRef.current
    await performChatSendAction({
      chatId,
      content,
      active,
      action,
      pendingRetry: draftStateRef.current.pendingRetry,
      socket,
      effectivePlanMode,
      composerModelSelection,
      combinedEntries: transcriptEntries,
      baselineQueue,
      getLatestSnapshot: () => snapshotRef.current,
      getKnownEntries: () => knownEntriesRef.current,
      isMounted: () => mountedRef.current,
      canDispatch: () => historyGenerationRef.current === connectionGeneration,
      clearPendingSendReconciliation,
      setPendingSendReconciliation: (next) => {
        pendingSendReconciliationRef.current = next
      },
      getPendingSendReconciliation: () => pendingSendReconciliationRef.current,
      setSending,
      setReconcilingSend,
      setSendError,
    })
  }, [
    active,
    canUseChatSnapshot,
    chatId,
    sending,
    reconcilingSend,
    sendPresentation.action,
    effectivePlanMode,
    composerModelSelection,
    transcriptEntries,
    snapshot?.queuedMessages,
    clearPendingSendReconciliation,
  ])

  const interrupt = useCallback(() => {
    if (!canUseChatSnapshot()) return
    getSocket()
      ?.command({ type: "chat.cancel", chatId })
      .catch((error) => {
        if (mountedRef.current) setSendError(describeSendError(error))
      })
  }, [canUseChatSnapshot, chatId])

  const performDequeue = useCallback(
    (message: QueuedChatMessage, mode: "remove" | "restore_empty" | "replace") => {
      if (!canUseChatSnapshot() || (mode !== "remove" && hasPendingQueuedRestore(draftStateRef.current))) return
      void performQueuedMessageDequeueAction({
        chatId,
        message,
        mode,
        socket: getSocket(),
        getLatestSnapshot: () => snapshotRef.current,
        isMounted: () => mountedRef.current,
        onDequeueStart: (id) => {
          setDequeuingIds((prev) => {
            const next = new Set(prev)
            next.add(id)
            return next
          })
        },
        onDequeueEnd: (id) => {
          setDequeuingIds((prev) => {
            if (!prev.has(id)) return prev
            const next = new Set(prev)
            next.delete(id)
            return next
          })
        },
        onError: setSendError,
      })
    },
    [canUseChatSnapshot, chatId],
  )

  const dequeue = useCallback(
    (message: QueuedChatMessage) => {
      if (isDequeueActive(chatId, message.id)) return
      const shouldRestore = isStaleNativeCommandRestore(message)
      if (shouldRestore && hasPendingQueuedRestore(draftStateRef.current)) return
      if (shouldConfirmStaleCommandRestore(message, draftStateRef.current.draft)) {
        Alert.alert(
          "Replace current draft?",
          `Restoring "${summarizeCommandForAlert(message.content)}" will replace your current draft so it isn't sent as arguments to the command.`,
          [
            { text: "Keep my draft", style: "cancel" },
            {
              text: "Discard expired command",
              onPress: () => performDequeue(message, "remove"),
            },
            {
              text: "Replace draft with restored command",
              style: "destructive",
              onPress: () => performDequeue(message, "replace"),
            },
          ],
        )
        return
      }
      performDequeue(message, shouldRestore ? "restore_empty" : "remove")
    },
    [chatId, performDequeue],
  )

  const respondTool = useCallback(
    async (toolUseId: string, option: PendingApprovalOption) => {
      const socket = getSocket()
      if (!socket || !canUseChatSnapshot()) return
      setRespondingKey(option.key)
      setSendError(null)
      try {
        await socket.command({ type: "chat.respondTool", chatId, toolUseId, result: option.result })
        const toolEntry = transcriptEntries.find((entry): entry is ToolCallEntry => {
          if (entry.kind !== "tool_call") return false
          const candidate = entry as ToolCallEntry
          return (candidate.tool.toolId ?? candidate._id) === toolUseId
        })
        const confirmed = typeof option.result === "object" && option.result !== null && (option.result as { confirmed?: unknown }).confirmed === true
        if (toolEntry && normalizedToolKind(toolEntry) === "exit_plan_mode" && confirmed) {
          // Match the desktop composer: approving a plan means the next user
          // message executes normally until the host reports that transition.
          setPlanModeOverride(false, {
            toolUseId,
            respondedAt: Date.now(),
            queuedIds: (snapshot?.queuedMessages ?? []).map((message) => message.id),
          })
        }
      } catch (error) {
        if (mountedRef.current) setSendError(describeSendError(error))
      } finally {
        if (mountedRef.current) setRespondingKey(null)
      }
    },
    [canUseChatSnapshot, chatId, transcriptEntries, snapshot?.queuedMessages, setPlanModeOverride],
  )

  const respondMemoryPreview = useCallback(
    async (
      previewId: string,
      option: PendingApprovalOption & { decision: MemoryPreviewDecision; memoryIds?: string[] },
    ) => {
      const socket = getSocket()
      if (!socket || !canUseChatSnapshot()) return
      setRespondingKey(option.key)
      setSendError(null)
      try {
        await socket.command({
          type: "chat.respondMemoryPreview",
          chatId,
          previewId,
          decision: option.decision,
          ...(option.decision === "go_on" && option.memoryIds ? { memoryIds: option.memoryIds } : {}),
          operationId: `control:working-memory-${option.decision}:${previewId}:${generateTraceId()}`,
        })
      } catch (error) {
        if (mountedRef.current) setSendError(describeSendError(error))
      } finally {
        if (mountedRef.current) setRespondingKey(null)
      }
    },
    [canUseChatSnapshot, chatId],
  )

  const skipMemoryStage = useCallback(
    async (kind: "proposals" | "transfer" | "checkup", stageId: string, key: string) => {
      const socket = getSocket()
      if (!socket || !canUseChatSnapshot()) return
      setRespondingKey(key)
      setSendError(null)
      try {
        if (kind === "proposals") {
          await socket.command({
            type: "chat.respondMemoryProposals",
            chatId,
            proposalsId: stageId,
            decision: "skipped",
          })
        } else if (kind === "transfer") {
          await socket.command({
            type: "chat.respondMemoryTransfer",
            chatId,
            transferId: stageId,
            decision: "skipped",
          })
        } else {
          await socket.command({
            type: "chat.respondMemoryCheckup",
            chatId,
            checkupId: stageId,
            decision: "skipped",
          })
        }
      } catch (error) {
        if (mountedRef.current) setSendError(describeSendError(error))
      } finally {
        if (mountedRef.current) setRespondingKey(null)
      }
    },
    [canUseChatSnapshot, chatId],
  )

  const beginScroll = useCallback(() => {
    positionRef.current = nextTranscriptPosition(positionRef.current, "begin", 0)
  }, [])

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>, phase: "scroll" | "end" = "scroll") => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
    const previous = positionRef.current
    const next = nextTranscriptPosition(previous, phase, contentSize.height - layoutMeasurement.height - contentOffset.y)
    positionRef.current = next
    if (previous.atEnd !== next.atEnd) setAtEnd(next.atEnd)
  }, [])

  const endScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => handleScroll(event, "end"), [handleScroll])

  const scrollToEndIfPinned = useCallback(() => {
    const { atEnd, interacting } = positionRef.current
    if (atEnd && !interacting) listRef.current?.scrollToEnd({ animated: false })
  }, [])

  const jumpToBottom = useCallback(() => {
    positionRef.current = FOLLOWING_TRANSCRIPT
    setAtEnd(true)
    listRef.current?.scrollToEnd({ animated: true })
  }, [])

  const queuedMessages = snapshot?.queuedMessages ?? []
  const restorePending = hasPendingQueuedRestore(draftState)
  const composerIcon: ButtonIconName =
    sendPresentation.icon === "arrow.up"
      ? "arrow-up"
      : sendPresentation.icon === "tray.and.arrow.up"
        ? "file-tray-outline"
        : sendPresentation.icon === "checkmark"
          ? "checkmark"
          : sendPresentation.icon === "arrow.turn.left.up"
            ? "return-up-back"
            : "list"
  const composerModeLabel = active
    ? sendPresentation.label
    : snapshot?.runtime.memoryDisabled
      ? "Memory off"
      : snapshot?.runtime.provider
        ? String(snapshot.runtime.provider)
        : "MemoSync"

  if (missing) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.background }]}>
        <Text style={[styles.missingTitle, { color: colors.foreground }]}>Chat not found</Text>
        <Text style={[styles.missingBody, { color: colors.mutedForeground }]}>It may have been deleted, archived, or its project hidden on the host.</Text>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: colors.background }]}
      behavior="padding"
      keyboardVerticalOffset={headerHeight}
    >
      {socketStatus !== "connected" ? (
        <View style={styles.connectionRow}>
          <StatusPill
            label={socketStatus === "connecting" ? "Connecting" : "Connection lost — retrying"}
            tone={socketStatus === "connecting" ? "info" : "warning"}
            size="compact"
          />
        </View>
      ) : null}

      <View style={styles.transcriptViewport}>
        <FlatList
          ref={listRef}
          style={styles.transcriptList}
          data={entries}
          keyExtractor={(item) => item._id}
          renderItem={({ item }) => (
            <TranscriptRow
              entry={item}
              pendingToolId={pendingToolId}
              memoryGateState={memoryGateState}
              interactionDisabled={!chatReady}
              respondingKey={respondingKey}
              onInlineInputFocusChange={handleInlineInputFocusChange}
              onRespondTool={respondTool}
              onRespondMemoryPreview={respondMemoryPreview}
              onSkipMemoryStage={skipMemoryStage}
            />
          )}
          contentContainerStyle={styles.transcriptContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          maintainVisibleContentPosition={!atEnd || historyLoading ? { minIndexForVisible: 0 } : undefined}
          ListHeaderComponent={
            hasOlderHistory || historyError ? (
              <View style={styles.historyHeader}>
                {hasOlderHistory ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Load older messages"
                    disabled={historyLoading || !chatReady}
                    hitSlop={6}
                    onPress={() => void loadOlderHistory()}
                    style={({ pressed }) => [
                      styles.historyButton,
                      { backgroundColor: colors.secondary, borderColor: colors.border, opacity: historyLoading || !chatReady ? 0.55 : pressed ? 0.82 : 1 },
                    ]}
                  >
                    {historyLoading ? <ActivityIndicator size="small" color={colors.mutedForeground} /> : null}
                    <Text style={[styles.historyButtonText, { color: colors.foreground }]}>
                      {historyLoading ? "Loading older messages" : "Load older messages"}
                    </Text>
                  </Pressable>
                ) : null}
                {historyError ? <Text style={[styles.historyError, { color: colors.destructive }]}>{historyError}</Text> : null}
              </View>
            ) : null
          }
          onContentSizeChange={scrollToEndIfPinned}
          onScrollBeginDrag={beginScroll}
          onScrollEndDrag={endScroll}
          onMomentumScrollBegin={beginScroll}
          onMomentumScrollEnd={endScroll}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          ListFooterComponent={
            streamingText != null && streamingText.length > 0 ? (
              <AssistantBlock text={streamingText} streaming />
            ) : active && !memoryGateState.hasOpenGate && pendingToolId === null ? (
              <View style={styles.thinkingRow}>
                <ActivityIndicator size="small" color={colors.mutedIcon} />
                <Text style={[styles.thinkingText, { color: colors.mutedForeground }]}>
                  {status === "starting" ? "Starting…" : status === "previewing_memory" ? "Preparing…" : status === "waiting_for_user" ? "Waiting for input…" : "Working…"}
                </Text>
              </View>
            ) : null
          }
          ListEmptyComponent={
            <View style={styles.emptyTranscript}>
              <View style={[styles.emptyIconWell, { backgroundColor: colors.secondary }]}>
                <Ionicons name="chatbubble-ellipses-outline" size={22} color={colors.mutedIcon} />
              </View>
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>{snapshot ? "No messages yet" : "Loading transcript"}</Text>
              <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
                {snapshot ? "Ask a question or give the agent its first task." : "Reading the conversation from your MemoSync host."}
              </Text>
            </View>
          }
        />

        {!atEnd && entries.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={sidebarUnread ? "Jump to new reply" : "Jump to bottom"}
            hitSlop={8}
            onPress={jumpToBottom}
            style={({ pressed }) => [
              styles.jumpToBottomButton,
              cardShadow(dark),
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            {sidebarUnread ? (
              <Text style={[MOBILE_TYPOGRAPHY.label, { color: colors.foreground }]}>New reply</Text>
            ) : null}
            <Ionicons name="arrow-down" size={18} color={colors.foreground} />
          </Pressable>
        ) : null}
      </View>

      {!inlineInputFocused ? (
        <View style={[styles.composerRegion, { paddingBottom: Math.max(insets.bottom, spacing.sm) }]}>
          {queuedMessages.length > 0 ? (
            <ScrollView
              style={styles.queueScroll}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
            >
              <View style={styles.queueList}>
                {queuedMessages.map((message) => {
                  const rejected = message.rejection === "stale_native_command"
                  const rowActionDisabled =
                    !chatReady ||
                    draftState.pendingDequeueRestore?.queuedMessageId === message.id ||
                    dequeuingIds.has(message.id) ||
                    isDequeueActive(chatId, message.id)
                  const primaryActionDisabled = rowActionDisabled || (rejected && restorePending)
                  return (
                    <View
                      key={message.id}
                      style={[
                        styles.queueRow,
                        {
                          backgroundColor: rejected ? colorWithAlpha(colors.destructive, 0.06) : colors.card,
                          borderColor: rejected ? colorWithAlpha(colors.destructive, 0.24) : colors.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name={rejected ? "alert-circle-outline" : "time-outline"}
                        size={15}
                        color={rejected ? colors.destructive : colors.mutedIcon}
                      />
                      <Text
                        style={[styles.queueText, { color: rejected ? colors.destructive : colors.mutedForeground }]}
                        numberOfLines={1}
                      >
                        {rejected ? `Command expired: ${formatQueuedMessageSummary(message)}` : formatQueuedMessageSummary(message)}
                      </Text>
                      <View style={styles.queueActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={rejected ? "Restore to draft" : "Remove queued message"}
                          disabled={primaryActionDisabled}
                          onPress={() => dequeue(message)}
                          hitSlop={10}
                        >
                          <Text style={[styles.queueRemove, { color: colors.focus, opacity: primaryActionDisabled ? 0.45 : 1 }]}>
                            {rejected ? "Restore" : "Remove"}
                          </Text>
                        </Pressable>
                        {rejected ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Dismiss expired command"
                            disabled={rowActionDisabled}
                            onPress={() => performDequeue(message, "remove")}
                            hitSlop={10}
                          >
                            <Text style={[styles.queueRemove, { color: colors.mutedForeground, opacity: rowActionDisabled ? 0.45 : 1 }]}>
                              Dismiss
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  )
                })}
              </View>
            </ScrollView>
          ) : null}

          {parkedDraft ? (
            <View style={[styles.restoredCommandBox, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.restoredCommandTitle, { color: colors.foreground }]} numberOfLines={2}>
                Restored {parkedKind}: {summarizeCommandForAlert(parkedDraft.content)}
              </Text>
              <View style={styles.restoredCommandActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Replace draft with restored ${parkedKind}`}
                  onPress={() => {
                    commitDraftState((current) => resolveParkedDraft(current, parkedDraft, "replace"), { immediate: true })
                  }}
                  hitSlop={8}
                >
                  <Text style={[styles.restoredCommandAction, { color: colors.destructive }]}>
                    Replace draft with restored {parkedKind}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Keep my draft"
                  onPress={() => {
                    commitDraftState((current) => resolveParkedDraft(current, parkedDraft, "discard"), { immediate: true })
                  }}
                  hitSlop={8}
                >
                  <Text style={[styles.restoredCommandAction, { color: colors.focus }]}>Keep my draft</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {reconcilingSend || (draftState.inFlightSend && !sending) ? (
            <View style={[styles.reconcileBox, { backgroundColor: colors.sidebar, borderColor: colors.border }]}>
              <ActivityIndicator size="small" color={colors.mutedIcon} />
              <Text style={[styles.reconcileText, { color: colors.mutedForeground }]}>
                Checking whether your previous message was delivered…
              </Text>
            </View>
          ) : null}

          {sendError ? (
            <View style={[styles.sendErrorBox, { backgroundColor: colorWithAlpha(colors.destructive, 0.07), borderColor: colorWithAlpha(colors.destructive, 0.2) }]}>
              <Ionicons name="warning-outline" size={15} color={colors.destructive} />
              <Text style={[styles.sendErrorText, { color: colors.destructive }]}>{sendError}</Text>
            </View>
          ) : null}

          <View style={[styles.composerCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <TextInput
              value={draft}
              onChangeText={(value) => {
                commitDraftState((current) => applyDraftEdit(current, value), { immediate: false })
              }}
              onBlur={() => flushPersistedDraftState(chatId)}
              placeholder={active ? "Follow up…" : "Message…"}
              placeholderTextColor={colors.mutedIcon}
              multiline
              textAlignVertical="top"
              selectionColor={colors.focus}
              style={[styles.composerInput, { color: colors.foreground }]}
            />
            <View style={styles.composerToolbar}>
              <ToolbarLabelButton
                label={composerModeLabel}
                icon={active ? composerIcon : snapshot?.runtime.memoryDisabled ? "sparkles-outline" : "chatbubble-outline"}
                selected={active && sendPresentation.action === "steer"}
                onPress={
                  active && sendPresentation.offersFollowUpChoice
                    ? () => setFollowUpBehavior((mode) => (mode === "queue" ? "steer" : "queue"))
                    : undefined
                }
              />
              <View style={styles.composerSpacer} />
              {active ? (
                <CircleActionButton
                  accessibilityLabel="Stop the running turn"
                  icon="stop"
                  variant="secondary"
                  size={34}
                  disabled={!chatReady}
                  onPress={interrupt}
                  style={styles.stopButton}
                />
              ) : null}
              <CircleActionButton
                accessibilityLabel={sendPresentation.label}
                icon={composerIcon}
                onPress={send}
                disabled={!draft.trim() || !chatReady || Boolean(draftState.inFlightSend) || reconcilingSend}
                loading={sending || Boolean(draftState.inFlightSend) || reconcilingSend}
                size={38}
              />
            </View>
          </View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    padding: spacing.xl,
  },
  missingTitle: {
    ...MOBILE_TYPOGRAPHY.title,
  },
  missingBody: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
  },
  connectionRow: {
    alignItems: "center",
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  transcriptViewport: {
    flex: 1,
    position: "relative",
  },
  transcriptList: {
    // Constrain the scroll viewport to the space above the composer. Without
    // this, tall interactive cards can extend underneath the composer instead
    // of remaining scrollable into view.
    flex: 1,
  },
  jumpToBottomButton: {
    position: "absolute",
    right: spacing.lg,
    bottom: spacing.md,
    minWidth: 44,
    minHeight: 44,
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  transcriptContent: {
    flexGrow: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    gap: spacing.md,
  },
  emptyTranscript: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.xxl * 2,
    gap: spacing.sm,
  },
  emptyIconWell: {
    width: 46,
    height: 46,
    borderRadius: radius.full,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.xs,
  },
  emptyTitle: {
    ...MOBILE_TYPOGRAPHY.headline,
  },
  emptyBody: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    maxWidth: 280,
    textAlign: "center",
  },
  historyHeader: {
    alignItems: "center",
    gap: spacing.xs,
    paddingBottom: spacing.xs,
  },
  historyButton: {
    minHeight: 34,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  historyButtonText: {
    ...MOBILE_TYPOGRAPHY.label,
  },
  historyError: {
    ...MOBILE_TYPOGRAPHY.caption,
    textAlign: "center",
  },
  userRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingLeft: spacing.xxl,
  },
  userContent: {
    maxWidth: "88%",
    alignItems: "flex-end",
    gap: spacing.xs,
  },
  attachmentImageGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: spacing.xs,
  },
  attachmentImageFrame: {
    width: 150,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  attachmentImage: {
    width: 150,
    height: 110,
  },
  attachmentCaption: {
    ...MOBILE_TYPOGRAPHY.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  attachmentFileList: {
    alignSelf: "stretch",
    gap: spacing.xs,
  },
  attachmentFileRow: {
    minHeight: 44,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  attachmentFileText: {
    flexShrink: 1,
    minWidth: 0,
  },
  attachmentFileName: {
    ...MOBILE_TYPOGRAPHY.footnote,
    fontWeight: "600",
  },
  attachmentFileMeta: {
    ...MOBILE_TYPOGRAPHY.caption,
  },
  userBubble: {
    maxWidth: "100%",
    borderRadius: radius.xl,
    borderBottomRightRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md + 1,
    paddingVertical: spacing.sm + 3,
  },
  userText: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
  },
  assistantRow: {
    gap: spacing.xs,
    paddingRight: spacing.xs,
  },
  interruptedEntry: {
    gap: spacing.xs,
  },
  interruptedRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  interruptedPill: {
    minHeight: 30,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  interruptedText: {
    ...MOBILE_TYPOGRAPHY.label,
    fontStyle: "italic",
  },
  streamingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  streamingText: {
    ...MOBILE_TYPOGRAPHY.caption,
  },
  thinkingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  thinkingText: {
    ...MOBILE_TYPOGRAPHY.label,
  },
  workLogRowWrap: {
    marginVertical: -spacing.xs,
  },
  workLogPressable: {
    borderRadius: radius.base,
    marginHorizontal: -spacing.sm,
  },
  workLogRow: {
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: spacing.sm,
  },
  workLogIconSlot: {
    width: 22,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  workLogChevron: {
    width: 14,
  },
  workLogText: {
    ...MOBILE_TYPOGRAPHY.footnote,
    minWidth: 0,
    flex: 1,
  },
  toolDetailFrame: {
    marginLeft: spacing.xl + spacing.sm,
    marginBottom: spacing.xs,
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  toolDetailScroll: {
    maxHeight: 220,
  },
  toolDetail: {
    ...MOBILE_TYPOGRAPHY.caption,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    padding: spacing.md,
  },
  resultErrorBox: {
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 1,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
  },
  resultError: {
    ...MOBILE_TYPOGRAPHY.footnote,
    flex: 1,
  },
  memoryItemList: {
    gap: spacing.xs,
  },
  memoryItemRow: {
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: 2,
  },
  memoryScopeBadge: {
    ...MOBILE_TYPOGRAPHY.caption,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  memoryItemContent: {
    ...MOBILE_TYPOGRAPHY.footnote,
  },
  memoryScanningCard: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  memoryScanningText: {
    ...MOBILE_TYPOGRAPHY.footnote,
    flex: 1,
  },
  answerBody: {
    gap: spacing.md,
  },
  executionApprovalPrompt: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    fontWeight: "600",
  },
  executionArgsScroll: {
    maxHeight: 220,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.base,
  },
  executionArgsText: {
    ...MOBILE_TYPOGRAPHY.caption,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    padding: spacing.md,
  },
  answerInput: {
    minHeight: 72,
    maxHeight: 130,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.base,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: MOBILE_TYPOGRAPHY.bodySmall.fontSize,
    lineHeight: MOBILE_TYPOGRAPHY.bodySmall.lineHeight,
    textAlignVertical: "top",
  },
  composerRegion: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs,
    gap: spacing.sm,
  },
  queueScroll: {
    // About three rows. Long queues remain reachable through their own scroll
    // view instead of consuming the transcript viewport or pushing Stop and
    // the composer off-screen.
    maxHeight: 128,
    flexGrow: 0,
  },
  queueList: {
    gap: spacing.xs,
  },
  queueRow: {
    minHeight: 38,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  queueText: {
    ...MOBILE_TYPOGRAPHY.label,
    flex: 1,
  },
  queueActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
  },
  queueRemove: {
    ...MOBILE_TYPOGRAPHY.label,
    fontWeight: "500",
  },
  sendErrorBox: {
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  reconcileBox: {
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  restoredCommandBox: {
    borderRadius: radius.base,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  restoredCommandTitle: {
    ...MOBILE_TYPOGRAPHY.label,
    fontWeight: "500",
  },
  restoredCommandActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.md,
  },
  restoredCommandAction: {
    ...MOBILE_TYPOGRAPHY.label,
    fontWeight: "600",
  },
  reconcileText: {
    ...MOBILE_TYPOGRAPHY.label,
    flex: 1,
  },
  sendErrorText: {
    ...MOBILE_TYPOGRAPHY.label,
    flex: 1,
  },
  composerCard: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    shadowColor: "#3f362f",
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 1,
  },
  composerInput: {
    minHeight: 48,
    maxHeight: 132,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    fontSize: MOBILE_TYPOGRAPHY.body.fontSize,
    lineHeight: 22,
  },
  composerToolbar: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingLeft: spacing.sm,
    paddingRight: spacing.sm,
    paddingBottom: spacing.xs,
  },
  composerSpacer: {
    flex: 1,
  },
  stopButton: {
    marginRight: spacing.xs,
  },
})
