import type { PrepareNativeContext } from "./context-compiler"
import { codexBranchGuardCommand } from './memory/codex-branch-command'
import { createHash } from 'node:crypto'
import { resolveEngineRuntime, runtimeForEnv, type EngineRuntime } from "./model-access/runtime"
import { discoverCodexCommands } from "./native-command-drivers"
import type { NativeCommandRuntime } from "./command-registry"
import type { CodexReviewTarget } from "../shared/runtime-commands"
import { spawn } from "node:child_process"
import { killProcessTree } from "./process-utils"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import type {
  AskUserQuestionItem,
  CodexReasoningEffort,
  ContextWindowUsageSnapshot,
  ServiceTier,
  TodoItem,
  TranscriptEntry,
} from "../shared/types"
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from "./harness-types"
import { prepareCodexRuntime, resolveCodexRuntimeModel } from "./provider-runtime"
import {
  type CollabAgentToolCallItem,
  type ContextCompactedNotification,
  type ConfigReadParams,
  type ConfigReadResponse,
  type CodexRequestId,
  type CommandExecutionApprovalDecision,
  type CommandExecutionRequestApprovalParams,
  type CommandExecutionRequestApprovalResponse,
  type DynamicToolCallOutputContentItem,
  type DynamicToolCallResponse,
  type FileChangeApprovalDecision,
  type FileChangeRequestApprovalParams,
  type FileChangeRequestApprovalResponse,
  type InitializeParams,
  type ItemCompletedNotification,
  type ItemStartedNotification,
  type JsonRpcResponse,
  type McpToolCallItem,
  type PlanDeltaNotification,
  type ServerNotification,
  type ServerRequest,
  type ThreadItem,
  type ThreadInjectItemsParams,
  type ThreadResumeParams,
  type ThreadResumeResponse,
  type ThreadForkParams,
  type ThreadForkResponse,
  type ThreadStartParams,
  type DynamicToolFunctionSpec,
  type ThreadStartResponse,
  type ThreadTokenUsageUpdatedNotification,
  type ToolRequestUserInputParams,
  type ToolRequestUserInputQuestion,
  type ToolRequestUserInputResponse,
  type TurnPlanStep,
  type TurnPlanUpdatedNotification,
  type TurnCompletedNotification,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnStartResponse,
  isJsonRpcResponse,
  isServerNotification,
  isServerRequest,
} from "./codex-app-server-protocol"

interface CodexAppServerProcess {
  pid?: number
  exitCode?: number | null
  signalCode?: NodeJS.Signals | null
  stdin: Writable
  stdout: Readable
  stderr: Readable
  killed?: boolean
  kill(signal?: NodeJS.Signals | number): boolean | void
  on(event: "close", listener: (code: number | null) => void): this
  on(event: "error", listener: (error: Error) => void): this
  once(event: "close", listener: (code: number | null) => void): this
  once(event: "error", listener: (error: Error) => void): this
}

type SpawnCodexAppServer = (cwd: string, env?: Record<string, string | undefined>, runtime?: EngineRuntime) => CodexAppServerProcess

interface PendingRequest<TResult> {
  method: string
  resolve: (value: TResult) => void
  reject: (error: Error) => void
}

interface PendingTurn {
  turnId: string | null
  model: string
  planMode: boolean
  queue: AsyncQueue<HarnessEvent>
  startedToolIds: Set<string>
  handledDynamicToolIds: Set<string>
  latestPlanExplanation: string | null
  latestPlanSteps: TurnPlanStep[]
  latestPlanText: string | null
  planTextByItemId: Map<string, string>
  todoSequence: number
  pendingWebSearchResultToolId: string | null
  resolved: boolean
  completionInProgress: boolean
  bufferedNotifications: ServerNotification[]
  bufferedRequests: ServerRequest[]
  ready: boolean
  onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  isPolicyCurrent?: () => boolean
  onApprovalRequest?: (
    request:
      | {
          requestId: CodexRequestId
          kind: "command_execution"
          params: CommandExecutionRequestApprovalParams
        }
      | {
          requestId: CodexRequestId
          kind: "file_change"
          params: FileChangeRequestApprovalParams
        }
  ) => Promise<CommandExecutionApprovalDecision | FileChangeApprovalDecision>
  /** Execute a client-declared dynamic tool (e.g. memory tools) by name. */
  onDynamicToolCall?: (
    name: string,
    args: Record<string, unknown>,
    native?: import("../shared/host-actions").HostNativeToolContext,
  ) => Promise<{ text: string; isError?: boolean }>
}

interface SessionContext {
  hostEngineInstanceId: string
  runtime?: EngineRuntime
  commandRuntime?: NativeCommandRuntime
  commandListeners?: Set<() => void>
  compactControl?: { turnId: string | null; boundary: boolean; completed: boolean; resolve(): void; reject(error: Error): void }
  chatId: string
  cwd: string
  child: CodexAppServerProcess
  pendingRequests: Map<CodexRequestId, PendingRequest<unknown>>
  pendingTurn: PendingTurn | null
  sessionToken: string | null
  lastStderrLine: string | null
  closed: boolean
  subprocessEnv?: Record<string, string | undefined>
  externalToolsDisabled?: boolean
  toolsDisabled?: boolean
  executionPolicyKey?: string
  nativeVersion?: string
  contextAppend?: Promise<void>
  launchKey: string
  developerInjectionUnsupported?: boolean
}

export interface StartCodexSessionArgs {
  runtime?: EngineRuntime
  connectionId?: string
  signal?: AbortSignal
  chatId: string
  cwd: string
  model: string
  serviceTier?: ServiceTier
  sessionToken: string | null
  pendingForkSessionToken?: string | null
  /** An explicit Clear & Approve must not reuse the live thread even with the same launch. */
  forceNewThread?: boolean
  /** Client-declared dynamic tools (e.g. memory tools) to register on the thread. */
  dynamicTools?: DynamicToolFunctionSpec[]
  /** Memory branches inspect the shared workspace without changing it. */
  sandbox?: "read-only" | "workspace-write" | "danger-full-access"
  executionPolicy?: Extract<import("../shared/harness-capabilities").NativeExecutionPolicy, { engine: "codex" }>
  subprocessEnv?: Record<string, string | undefined>
  /** A memory retry or plan continuation must not lose its history if resume fails. */
  allowResumeFallback?: boolean
  /** Branch-only: disable configured MCP servers, native subagents, and web search. */
  disableExternalTools?: boolean
  /** Structured helpers must not execute instructions embedded in their input. */
  disableTools?: boolean
}

export interface StartCodexTurnArgs {
  chatId: string
  model: string
  signal?: AbortSignal
  effort?: CodexReasoningEffort
  serviceTier?: ServiceTier
  content: string
  planMode: boolean
  onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  onApprovalRequest?: PendingTurn["onApprovalRequest"]
  executionPolicy?: StartCodexSessionArgs["executionPolicy"]
  isPolicyCurrent?: () => boolean
  onExecutionPolicyApplied?: (nativeSessionId?: string) => Promise<void>
  /** Append host/memory context as a native developer item before starting this turn. */
  nativeSkill?: { name: string; path: string }
  /** Uses review/start on the current thread and the same correlated turn event stream. */
  reviewTarget?: CodexReviewTarget
  prepareContext?: PrepareNativeContext
  developerInstructions?: string | null
  onDynamicToolCall?: PendingTurn["onDynamicToolCall"]
  outputSchema?: Record<string, unknown>
}

export interface GenerateStructuredArgs {
  cwd: string
  prompt: string
  model?: string
  effort?: CodexReasoningEffort
  serviceTier?: ServiceTier
}

function timestamped<T extends Omit<TranscriptEntry, "_id" | "createdAt">>(
  entry: T,
  createdAt = Date.now()
): TranscriptEntry {
  return {
    _id: randomUUID(),
    createdAt,
    ...entry,
  } as TranscriptEntry
}

/**
 * CODEX_MODEL overrides the per-chat model when set — this is how the Codex
 * engine runs against a custom model_provider (e.g. DeepSeek in Docker, with
 * the provider defined in CODEX_HOME/config.toml). Mirrors ANTHROPIC_MODEL
 * for the Claude engine (agent.ts).
 */
function resolveCodexModel(model: string, env?: Record<string, string | undefined>): string {
  return runtimeForEnv(env)?.model ?? resolveCodexRuntimeModel(model, env)
}

/**
 * CODEX_PROTOCOL_COMPAT=0.9x adapts the app-server protocol for the PINNED
 * codex 0.92–0.94 window — the only versions that speak BOTH wire_api="chat"
 * (needed for DeepSeek, which has no /v1/responses) AND dynamicTools. Two
 * skews vs the vendored (newer) protocol:
 *   - collaborationMode.mode: "default" does not exist yet → "code"
 *   - item/tool/call response: { output, success } instead of { contentItems, success }
 */
function codexProtocolCompat09x(): boolean {
  return process.env.CODEX_PROTOCOL_COMPAT === "0.9x"
}

function dynamicToolCallResult(text: string, success: boolean): Record<string, unknown> {
  return codexProtocolCompat09x()
    ? { output: text, success }
    : ({ contentItems: text ? [{ type: "inputText", text }] : [], success } satisfies DynamicToolCallResponse)
}

function codexSystemInitEntry(model: string): TranscriptEntry {
  return timestamped({
    kind: "system_init",
    provider: "codex",
    model,
    tools: ["Bash", "Write", "Edit", "WebSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"],
    agents: ["spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent"],
    slashCommands: [],
    mcpServers: [],
  })
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message
  return String(value)
}

function parseJsonLine(line: string): unknown | null {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

class CodexRpcError extends Error {
  constructor(method: string, error: NonNullable<JsonRpcResponse["error"]>) {
    super(`${method} failed: ${error.message ?? "Unknown error"}`)
    this.code = error.code
  }
  readonly code?: number
}

function isUnsupportedDeveloperInjection(error: unknown): boolean {
  // Only an explicit missing-method response permits the compatibility path.
  // Busy threads, invalid items and transport failures must never start a turn.
  return error instanceof CodexRpcError && (error.code === -32601
    || /unknown (?:method|variant).*thread\/inject_items|method.*thread\/inject_items.*not found/i.test(error.message))
}

function isRecoverableResumeError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase()
  if (!message.includes("thread/resume")) return false
  // A thread that never ran a turn has no rollout on disk yet, so it has no
  // history to lose. This happens when a draft chat changes permission mode.
  return ["not found", "no rollout found", "missing thread", "no such thread", "unknown thread", "does not exist"].some((snippet) =>
    message.includes(snippet)
  )
}

const MULTI_SELECT_HINT_PATTERN = /\b(all that apply|select all|choose all|pick all|select multiple|choose multiple|pick multiple|multiple selections?|multiple choice|more than one|one or more)\b/i

function inferQuestionAllowsMultiple(question: ToolRequestUserInputQuestion): boolean {
  const combinedText = [question.header, question.question].filter(Boolean).join(" ")
  return MULTI_SELECT_HINT_PATTERN.test(combinedText)
}

function toAskUserQuestionItems(params: ToolRequestUserInputParams): AskUserQuestionItem[] {
  return params.questions.map((question) => ({
    id: question.id,
    question: question.question,
    header: question.header || undefined,
    options: question.options?.map((option) => ({
      label: option.label,
      description: option.description ?? undefined,
    })),
    multiSelect: inferQuestionAllowsMultiple(question),
  }))
}

function toToolRequestUserInputResponse(raw: unknown, questions: ToolRequestUserInputParams["questions"]): ToolRequestUserInputResponse {
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  const answersValue = record.answers
  const value = answersValue && typeof answersValue === "object" && !Array.isArray(answersValue)
    ? answersValue as Record<string, unknown>
    : record
  const answers = Object.fromEntries(
    questions.map((question) => {
      const rawAnswer = value[question.id] ?? value[question.question]
      if (Array.isArray(rawAnswer)) {
        return [question.id, { answers: rawAnswer.map((entry) => String(entry)) }]
      }
      if (typeof rawAnswer === "string") {
        return [question.id, { answers: [rawAnswer] }]
      }
      if (rawAnswer && typeof rawAnswer === "object" && Array.isArray((rawAnswer as { answers?: unknown }).answers)) {
        return [question.id, { answers: ((rawAnswer as { answers: unknown[] }).answers).map((entry) => String(entry)) }]
      }
      return [question.id, { answers: [] }]
    })
  )
  return { answers }
}

function contentFromMcpResult(item: McpToolCallItem): unknown {
  if (item.error?.message) {
    return { error: item.error.message }
  }
  return item.result?.structuredContent ?? item.result?.content ?? null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function normalizeCodexTokenUsage(
  notification: ThreadTokenUsageUpdatedNotification,
): ContextWindowUsageSnapshot | null {
  const usage = notification.tokenUsage
  const totalUsage = usage.total_token_usage ?? usage.total
  const lastUsage = usage.last_token_usage ?? usage.last

  const totalProcessedTokens = asNumber(totalUsage?.total_tokens) ?? asNumber(totalUsage?.totalTokens)
  const usedTokens = asNumber(lastUsage?.total_tokens) ?? asNumber(lastUsage?.totalTokens) ?? totalProcessedTokens
  if (usedTokens === undefined || usedTokens <= 0) {
    return null
  }

  const inputTokens = asNumber(lastUsage?.input_tokens) ?? asNumber(lastUsage?.inputTokens)
  const cachedInputTokens = asNumber(lastUsage?.cached_input_tokens) ?? asNumber(lastUsage?.cachedInputTokens)
  const outputTokens = asNumber(lastUsage?.output_tokens) ?? asNumber(lastUsage?.outputTokens)
  const reasoningOutputTokens =
    asNumber(lastUsage?.reasoning_output_tokens) ?? asNumber(lastUsage?.reasoningOutputTokens)
  const maxTokens = asNumber(usage.model_context_window) ?? asNumber(usage.modelContextWindow)

  return {
    usedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens ? { totalProcessedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { lastCachedInputTokens: cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { lastOutputTokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { lastReasoningOutputTokens: reasoningOutputTokens } : {}),
    lastUsedTokens: usedTokens,
    compactsAutomatically: true,
  }
}

function todoStatus(status: TurnPlanStep["status"]): TodoItem["status"] {
  if (status === "completed") return "completed"
  if (status === "inProgress") return "in_progress"
  return "pending"
}

function planStepsToTodos(steps: TurnPlanStep[]): TodoItem[] {
  return steps.map((step) => ({
    content: step.step,
    status: todoStatus(step.status),
    activeForm: step.step,
  }))
}

function renderPlanMarkdownFromSteps(steps: TurnPlanStep[]): string {
  return steps.map((step) => {
    const checkbox = step.status === "completed" ? "[x]" : "[ ]"
    return `- ${checkbox} ${step.step}`
  }).join("\n")
}

function dynamicContentToText(contentItems: DynamicToolCallOutputContentItem[] | null | undefined): string {
  if (!contentItems?.length) return ""
  return contentItems
    .map((item) => item.type === "inputText" ? item.text ?? "" : item.imageUrl ?? "")
    .filter(Boolean)
    .join("\n")
}

function dynamicToolPayload(value: Record<string, unknown> | unknown[] | string | number | boolean | null | undefined): Record<string, unknown> {
  const record = asRecord(value)
  if (record) return record
  return { value }
}

function webSearchQuery(item: Extract<ThreadItem, { type: "webSearch" }>): string {
  return item.query || item.action?.query || item.action?.queries?.find((query) => typeof query === "string") || ""
}

function genericDynamicToolCall(toolId: string, toolName: string, input: Record<string, unknown>): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "unknown_tool",
      toolName,
      toolId,
      input: {
        payload: input,
      },
      rawInput: input,
    },
  })
}

function collabToolCall(item: CollabAgentToolCallItem): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "subagent_task",
      toolName: "Task",
      toolId: item.id,
      input: {
        subagentType: item.tool,
      },
      rawInput: item as unknown as Record<string, unknown>,
    },
  })
}

function todoToolCall(toolId: string, steps: TurnPlanStep[]): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "todo_write",
      toolName: "TodoWrite",
      toolId,
      input: {
        todos: planStepsToTodos(steps),
      },
      rawInput: {
        plan: steps,
      },
    },
  })
}

function fileChangeKind(
  kind: "add" | "delete" | "update" | { type: "add" | "delete" | "update"; move_path?: string | null }
): { type: "add" | "delete" | "update"; movePath?: string | null } {
  if (typeof kind === "string") {
    return { type: kind }
  }
  return {
    type: kind.type,
    movePath: kind.move_path ?? null,
  }
}

function fileChangeToolId(itemId: string, index: number, totalChanges: number): string {
  if (totalChanges === 1) {
    return itemId
  }
  return `${itemId}:change:${index}`
}

function fileChangePayload(
  item: Extract<ThreadItem, { type: "fileChange" }>,
  change: Extract<ThreadItem, { type: "fileChange" }>["changes"][number]
): Record<string, unknown> {
  return {
    ...item,
    changes: [change],
  } as unknown as Record<string, unknown>
}

function parseUnifiedDiff(diff: string): { oldString: string; newString: string } {
  const oldLines: string[] = []
  const newLines: string[] = []

  for (const line of diff.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith("@@") || line.startsWith("---") || line.startsWith("+++")) continue
    if (line === "\\ No newline at end of file") continue

    const prefix = line[0]
    const content = line.slice(1)

    if (prefix === " ") {
      oldLines.push(content)
      newLines.push(content)
      continue
    }
    if (prefix === "-") {
      oldLines.push(content)
      continue
    }
    if (prefix === "+") {
      newLines.push(content)
    }
  }

  return {
    oldString: oldLines.join("\n"),
    newString: newLines.join("\n"),
  }
}

function isUnifiedDiff(diff: string) {
  return diff.includes("@@")
    || diff.startsWith("---")
    || diff.startsWith("+++")
    || diff.split(/\r?\n/).some((line) => (
      line.startsWith("+")
      || line.startsWith("-")
      || line.startsWith(" ")
      || line === "\\ No newline at end of file"
    ))
}

function fileChangeToToolCalls(item: Extract<ThreadItem, { type: "fileChange" }>): TranscriptEntry[] {
  return item.changes.map((change, index) => {
    const payload = fileChangePayload(item, change)
    const toolId = fileChangeToolId(item.id, index, item.changes.length)
    const normalizedKind = fileChangeKind(change.kind)

    if (normalizedKind.movePath) {
      return timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "unknown_tool",
          toolName: "FileChange",
          toolId,
          input: {
            payload,
          },
          rawInput: payload,
        },
      })
    }

    if (typeof change.diff === "string") {
      const diffIsUnified = isUnifiedDiff(change.diff)
      const { oldString, newString } = diffIsUnified
        ? parseUnifiedDiff(change.diff)
        : { oldString: change.diff, newString: change.diff }

      if (normalizedKind.type === "add") {
        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "write_file",
            toolName: "Write",
            toolId,
            input: {
              filePath: change.path,
              content: newString,
            },
            rawInput: payload,
          },
        })
      }

      if (normalizedKind.type === "update") {
        if (!diffIsUnified) {
          return timestamped({
            kind: "tool_call",
            tool: {
              kind: "tool",
              toolKind: "unknown_tool",
              toolName: "FileChange",
              toolId,
              input: {
                payload,
              },
              rawInput: payload,
            },
          })
        }

        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "edit_file",
            toolName: "Edit",
            toolId,
            input: {
              filePath: change.path,
              oldString,
              newString,
            },
            rawInput: payload,
          },
        })
      }

      if (normalizedKind.type === "delete") {
        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "delete_file",
            toolName: "Delete",
            toolId,
            input: {
              filePath: change.path,
              content: oldString,
            },
            rawInput: payload,
          },
        })
      }
    }

    return timestamped({
      kind: "tool_call",
      tool: {
        kind: "tool",
        toolKind: "unknown_tool",
        toolName: "FileChange",
        toolId,
        input: {
          payload,
        },
        rawInput: payload,
      },
    })
  })
}

function fileChangeToToolResults(item: Extract<ThreadItem, { type: "fileChange" }>): TranscriptEntry[] {
  return item.changes.map((change, index) => timestamped({
    kind: "tool_result",
    toolId: fileChangeToolId(item.id, index, item.changes.length),
    content: fileChangePayload(item, change),
    isError: item.status === "failed" || item.status === "declined",
  }))
}

function itemToToolCalls(item: ThreadItem): TranscriptEntry[] {
  switch (item.type) {
    case "dynamicToolCall":
      return [genericDynamicToolCall(item.id, item.tool, dynamicToolPayload(item.arguments))]
    case "collabAgentToolCall":
      return [collabToolCall(item)]
    case "commandExecution":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "bash",
          toolName: "Bash",
          toolId: item.id,
          input: {
            command: item.command,
          },
          rawInput: item,
        },
      })]
    case "webSearch":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "web_search",
          toolName: "WebSearch",
          toolId: item.id,
          input: {
            query: webSearchQuery(item),
          },
          rawInput: item,
        },
      })]
    case "mcpToolCall":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "mcp_generic",
          toolName: `mcp__${item.server}__${item.tool}`,
          toolId: item.id,
          input: {
            server: item.server,
            tool: item.tool,
            payload: item.arguments ?? {},
          },
          rawInput: item.arguments ?? {},
        },
      })]
    case "fileChange":
      return fileChangeToToolCalls(item)
    case "plan":
      return []
    case "error":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "unknown_tool",
          toolName: "Error",
          toolId: item.id,
          input: {
            payload: item as unknown as Record<string, unknown>,
          },
          rawInput: item as unknown as Record<string, unknown>,
        },
      })]
    default:
      return []
  }
}

function itemToToolResults(item: ThreadItem): TranscriptEntry[] {
  switch (item.type) {
    case "dynamicToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: dynamicContentToText(item.contentItems) || item,
        isError: item.status === "failed" || item.success === false,
      })]
    case "collabAgentToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item,
        isError: item.status === "failed",
      })]
    case "commandExecution":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item.aggregatedOutput ?? item,
        isError: (typeof item.exitCode === "number" && item.exitCode !== 0) || item.status === "failed" || item.status === "declined",
      })]
    case "webSearch":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item,
      })]
    case "mcpToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: contentFromMcpResult(item),
        isError: item.status === "failed",
      })]
    case "fileChange":
      return fileChangeToToolResults(item)
    case "plan":
      return []
    case "error":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item.message,
        isError: true,
      })]
    default:
      return []
  }
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private resolvers: Array<(value: IteratorResult<T>) => void> = []
  private done = false

  push(value: T) {
    if (this.done) return
    const resolver = this.resolvers.shift()
    if (resolver) {
      resolver({ value, done: false })
      return
    }
    this.values.push(value)
  }

  finish() {
    if (this.done) return
    this.done = true
    while (this.resolvers.length > 0) {
      const resolver = this.resolvers.shift()
      resolver?.({ value: undefined as T, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.values.length > 0) {
          return Promise.resolve({ value: this.values.shift() as T, done: false })
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolvers.push(resolve)
        })
      },
    }
  }
}

const runtimeStarts = new Map<string, Promise<unknown>>()

/** A fresh CODEX_HOME has one SQLite migration owner. Model turns remain concurrent. */
export async function serializeCodexRuntimeStart<T>(profile: string, start: () => Promise<T>): Promise<T> {
  const previous = runtimeStarts.get(profile) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(start)
  runtimeStarts.set(profile, current)
  try { return await current }
  finally { if (runtimeStarts.get(profile) === current) runtimeStarts.delete(profile) }
}

export class CodexAppServerManager {
  private readonly sessions = new Map<string, SessionContext>()
  private readonly pendingRuntimeStarts = new Map<string, { cancelled: boolean }>()
  private readonly pendingCleanups = new Map<string, Promise<void>>()
  private readonly spawnProcess: SpawnCodexAppServer
  private readonly serializeStarts: boolean

  constructor(args: { spawnProcess?: SpawnCodexAppServer; serializeStarts?: boolean } = {}) {
    this.serializeStarts = args.serializeStarts ?? !args.spawnProcess
    this.spawnProcess = args.spawnProcess ?? ((cwd, _env, runtime) => {
      if (!runtime) throw new Error("engine-runtime-missing")
      const prepared = prepareCodexRuntime(runtime.env)
      const command = runtime.launcher?.command ?? runtime.executable.path ?? "codex"
      return spawn(command, [...(runtime.launcher?.args ?? []), ...prepared.args], {
        cwd,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: runtime.env,
      }) as unknown as CodexAppServerProcess
    })
  }

  async startSession(args: StartCodexSessionArgs) {
    args.signal?.throwIfAborted()
    const pending = { cancelled: false }
    this.pendingRuntimeStarts.set(args.chatId, pending)
    try {
      const runtime = args.runtime ?? await resolveEngineRuntime({ engine: "codex", model: args.model, connectionId: args.connectionId, env: args.subprocessEnv })
      if (pending.cancelled) throw new Error("Codex session stopped")
      args.signal?.throwIfAborted()
      args = { ...args, runtime, subprocessEnv: runtime.env }
      if (!this.serializeStarts) return await this.startSessionUnlocked(args, pending)
      const profile = runtime.env.CODEX_HOME || join(homedir(), ".codex")
      return await serializeCodexRuntimeStart(profile, () => {
        if (pending.cancelled) throw new Error("Codex session stopped")
        return this.startSessionUnlocked(args, pending)
      })
    } finally {
      if (this.pendingRuntimeStarts.get(args.chatId) === pending) this.pendingRuntimeStarts.delete(args.chatId)
    }
  }

  private async startSessionUnlocked(args: StartCodexSessionArgs, pending?: { cancelled: boolean }) {
    args.signal?.throwIfAborted()
    const priorCleanup = this.pendingCleanups.get(args.chatId)
    if (priorCleanup) {
      await priorCleanup
      if (pending?.cancelled) throw new Error("Codex session stopped")
      args.signal?.throwIfAborted()
    }
    // Reuse only the same native runtime and capability surface. The digest
    // includes credential/profile identity without exposing it in diagnostics.
    const launchKey = createHash('sha256').update(JSON.stringify({
      cwd: args.cwd, runtime: args.runtime, env: args.subprocessEnv,
      model: resolveCodexModel(args.model, args.subprocessEnv), serviceTier: args.serviceTier, dynamicTools: args.dynamicTools ?? [],
      sandbox: args.sandbox, policy: args.executionPolicy,
      externalToolsDisabled: Boolean(args.disableExternalTools), toolsDisabled: Boolean(args.disableTools),
    })).digest('hex')
    const existing = this.sessions.get(args.chatId)
    if (existing && !existing.closed && !args.forceNewThread && !args.pendingForkSessionToken
      && (!args.sessionToken || args.sessionToken === existing.sessionToken)
      && existing.launchKey === launchKey) {
      return existing.sessionToken
    }

    if (existing) {
      await this.retireSession(args.chatId)
      if (pending?.cancelled) throw new Error("Codex session stopped")
      args.signal?.throwIfAborted()
    }

    const child = this.spawnProcess(args.cwd, args.subprocessEnv, args.runtime)
    const context: SessionContext = {
      hostEngineInstanceId: randomUUID(),
      chatId: args.chatId,
      cwd: args.cwd,
      child,
      runtime: args.runtime,
      pendingRequests: new Map(),
      pendingTurn: null,
      sessionToken: null,
      lastStderrLine: null,
      closed: false,
      subprocessEnv: args.subprocessEnv,
      launchKey,
    }
    this.sessions.set(args.chatId, context)
    this.attachListeners(context)
    const stopForAbort = () => {
      if (this.sessions.get(args.chatId) === context) this.stopSession(args.chatId)
    }
    args.signal?.addEventListener("abort", stopForAbort, { once: true })
    if (args.signal?.aborted) stopForAbort()

    try {
      return await this.initializeSession(args, context)
    } catch (error) {
      // A rejected handshake must not remain reusable with a null thread ID.
      // Do not stop a replacement session if an older request fails late.
      if (this.sessions.get(args.chatId) === context) await this.stopSession(args.chatId)
      throw error
    } finally {
      args.signal?.removeEventListener("abort", stopForAbort)
    }
  }

  private async initializeSession(args: StartCodexSessionArgs, context: SessionContext) {
    await this.sendRequest(context, "initialize", {
      clientInfo: {
        name: "memosync_desktop",
        title: "MemoSync",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    } satisfies InitializeParams)
    context.nativeVersion = args.runtime?.executable.version
    this.writeMessage(context, {
      method: "initialized",
    })

    let branchConfig: Record<string, unknown> | undefined
    if (args.disableExternalTools || args.disableTools) {
      // Sandbox policy covers local commands, not an MCP server's external
      // side effects. Inspect names only, then override each server on this
      // thread; never write config.toml or forward its credentials as config.
      let effective: ConfigReadResponse
      try {
        effective = await this.sendRequest<ConfigReadResponse>(context, "config/read", {
          includeLayers: false,
          cwd: args.cwd,
        } satisfies ConfigReadParams)
      } catch {
        throw new Error("Cannot establish read-only memory branch: Codex configuration could not be read")
      }
      const config = asRecord(effective?.config)
      if (!config) throw new Error("Cannot establish read-only memory branch: invalid Codex configuration response")
      const servers = config.mcp_servers === undefined ? {} : asRecord(config.mcp_servers)
      if (!servers) throw new Error("Cannot establish read-only memory branch: invalid MCP configuration")
      const command = codexBranchGuardCommand(args.cwd, Boolean(args.disableTools))
      // Codex normalizes hook identity to sorted JSON before hashing. Session
      // flags are not implicitly trusted; keep trust local to this declaration.
      // scripts/smoke-branch-prefix.ts proves the hook denies on the installed CLI.
      const identity = JSON.stringify({ event_name: "pre_tool_use", hooks: [{ async: false, command, timeout: 10, type: "command" }] })
      const hash = `sha256:${createHash("sha256").update(identity).digest("hex")}`
      branchConfig = {
        "hooks.state": { "/<session-flags>/config.toml:pre_tool_use:0:0": { enabled: true, trusted_hash: hash } },
        // Web search stays as the parent has it: it is a server-side, read-only
        // tool the hook cannot gate, and removing it would change the tool list
        // and lose the parent's prompt cache. The branch contract forbids using it.
        // Codex picks the mode per turn from the permission profile: the
        // parent's full access upgrades anything but disabled/indexed to live,
        // while this read-only branch would keep cached. Pin the parent's.
        ...(args.disableTools ? { web_search: "disabled", "features.shell_tool": false } : config.web_search === "disabled" || config.web_search === "indexed" ? {} : { web_search: "live" }),
        "features.multi_agent": false,
        "hooks.PreToolUse": [{ hooks: [{ type: "command", command, timeout: 10 }] }],
      }
      for (const name of Object.keys(servers)) {
        // Config overrides use dotted paths. Ambiguous names must not disable
        // the wrong server and silently leave the intended one available.
        if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Cannot establish read-only memory branch: unsupported MCP server identifier")
        branchConfig[`mcp_servers.${name}.enabled`] = false
      }
    }

    // An omitted tier inherits Codex configuration; null explicitly selects Standard.
    const serviceTier = args.serviceTier ?? null
    const threadParams = {
      config: branchConfig,
      model: resolveCodexModel(args.model, args.subprocessEnv),
      cwd: args.cwd,
      serviceTier,
      approvalPolicy: args.executionPolicy?.approvalPolicy ?? "never",
      ...(args.executionPolicy ? { approvalsReviewer: args.executionPolicy.approvalsReviewer } : {}),
      sandbox: args.executionPolicy?.sandbox ?? args.sandbox ?? "danger-full-access",
      experimentalRawEvents: false,
      persistExtendedHistory: false,
      dynamicTools: args.dynamicTools ?? [],
    } satisfies ThreadStartParams

    let response: ThreadStartResponse | ThreadResumeResponse | ThreadForkResponse
    if (args.pendingForkSessionToken) {
      response = await this.sendRequest<ThreadForkResponse>(context, "thread/fork", {
        config: branchConfig,
        threadId: args.pendingForkSessionToken,
        model: resolveCodexModel(args.model, args.subprocessEnv),
        cwd: args.cwd,
        serviceTier,
        approvalPolicy: args.executionPolicy?.approvalPolicy ?? "never",
        ...(args.executionPolicy ? { approvalsReviewer: args.executionPolicy.approvalsReviewer } : {}),
        sandbox: args.executionPolicy?.sandbox ?? args.sandbox ?? "danger-full-access",
        persistExtendedHistory: false,
        dynamicTools: args.dynamicTools ?? [],
      } satisfies ThreadForkParams)
    } else if (args.sessionToken) {
      try {
        response = await this.sendRequest<ThreadResumeResponse>(context, "thread/resume", {
          config: branchConfig,
          threadId: args.sessionToken,
          model: resolveCodexModel(args.model, args.subprocessEnv),
          cwd: args.cwd,
          serviceTier,
          approvalPolicy: args.executionPolicy?.approvalPolicy ?? "never",
          ...(args.executionPolicy ? { approvalsReviewer: args.executionPolicy.approvalsReviewer } : {}),
          sandbox: args.executionPolicy?.sandbox ?? args.sandbox ?? "danger-full-access",
          persistExtendedHistory: false,
          dynamicTools: args.dynamicTools ?? [],
        } satisfies ThreadResumeParams)
      } catch (error) {
        if (args.allowResumeFallback === false || !isRecoverableResumeError(error)) {
          this.stopSession(args.chatId)
          throw error
        }
        response = await this.sendRequest<ThreadStartResponse>(context, "thread/start", threadParams)
      }
    } else {
      response = await this.sendRequest<ThreadStartResponse>(context, "thread/start", threadParams)
    }

    context.sessionToken = response.thread.id
    return context.sessionToken
  }

  async startTurn(args: StartCodexTurnArgs): Promise<HarnessTurn> {
    const context = this.requireSession(args.chatId)
    if (context.pendingTurn || context.contextAppend || context.compactControl) {
      throw new Error("Codex turn is already running")
    }

    const queue = new AsyncQueue<HarnessEvent>()
    if (context.sessionToken) {
      queue.push({ type: "session_token", sessionToken: context.sessionToken })
    }
    queue.push({ type: "transcript", entry: codexSystemInitEntry(resolveCodexModel(args.model, context.subprocessEnv)) })

    const pendingTurn: PendingTurn = {
      turnId: null,
      model: resolveCodexModel(args.model, context.subprocessEnv),
      planMode: args.reviewTarget ? false : args.planMode,
      queue,
      startedToolIds: new Set(),
      handledDynamicToolIds: new Set(),
      latestPlanExplanation: null,
      latestPlanSteps: [],
      latestPlanText: null,
      planTextByItemId: new Map(),
      todoSequence: 0,
      pendingWebSearchResultToolId: null,
      resolved: false,
      completionInProgress: false,
      bufferedNotifications: [],
      bufferedRequests: [],
      ready: false,
      onToolRequest: args.onToolRequest,
      onApprovalRequest: args.onApprovalRequest,
      isPolicyCurrent: args.isPolicyCurrent,
      onDynamicToolCall: args.onDynamicToolCall,
    }
    context.pendingTurn = pendingTurn

    const stopForAbort = () => {
      if (this.sessions.get(args.chatId) === context) this.stopSession(args.chatId)
    }
    args.signal?.addEventListener("abort", stopForAbort, { once: true })

    try {
      if (args.signal?.aborted) {
        stopForAbort()
        args.signal.throwIfAborted()
      }
      // pendingTurn reserves the idle boundary across both RPCs. A second
      // startTurn cannot inject into this thread while either request is pending.
      let content = args.content
      const native = this.getCommandRuntime(args.chatId)!
      const prepared = args.prepareContext?.({ nativeSession: native.session, nativeInstance: native.instance, version: native.version })
      const developerInstructions = [prepared?.text, args.developerInstructions].filter(Boolean).join("\n\n")
      let contextInjected = false
      if (developerInstructions) {
        if (!context.developerInjectionUnsupported && !codexProtocolCompat09x()) {
          try {
            await this.sendRequest(context, "thread/inject_items", {
              threadId: context.sessionToken ?? "",
              items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: developerInstructions }] }],
            } satisfies ThreadInjectItemsParams)
            contextInjected = true
            prepared?.accepted()
          } catch (error) {
            if (!isUnsupportedDeveloperInjection(error)) throw error
            context.developerInjectionUnsupported = true
          }
        }
        if (context.developerInjectionUnsupported || codexProtocolCompat09x()) {
          if (args.reviewTarget) throw new Error('This Codex runtime cannot append the current context before review/start; upgrade Codex to review with this context')
          // 0.92–0.94 and servers explicitly missing inject_items retain native
          // instructions/history. User text is a visible priority downgrade;
          // collaboration settings are not a reliable developer channel.
          content = `${developerInstructions}\n\n${args.content}`
          queue.push({ type: "transcript", entry: timestamped({
            kind: "status",
            status: "This Codex version does not support native developer injection. Memory context is included in user input for this turn without developer priority. Upgrade Codex to enable developer injection.",
          }) })
        }
      }
      args.signal?.throwIfAborted()
      if (args.isPolicyCurrent?.() === false) throw new Error("Stale execution policy turn")
      const response = args.reviewTarget
        ? await this.sendRequest<TurnStartResponse & { reviewThreadId: string }>(context, "review/start", {
          threadId: context.sessionToken ?? "", target: args.reviewTarget, delivery: "inline",
        })
        : await this.sendRequest<TurnStartResponse>(context, "turn/start", {
        threadId: context.sessionToken ?? "",
        input: [
          {
            type: "text",
            text: content,
            text_elements: [],
          },
          ...(args.nativeSkill ? [{ type: "skill" as const, ...args.nativeSkill }] : []),
        ],
        approvalPolicy: args.executionPolicy?.approvalPolicy ?? "never",
        ...(args.executionPolicy ? { approvalsReviewer: args.executionPolicy.approvalsReviewer } : {}),
        model: resolveCodexModel(args.model, context.subprocessEnv),
        effort: args.effort,
        serviceTier: args.serviceTier ?? null,
        outputSchema: args.outputSchema,
        collaborationMode: {
          mode: args.planMode ? "plan" : codexProtocolCompat09x() ? "code" : "default",
          settings: {
            model: resolveCodexModel(args.model, context.subprocessEnv),
            reasoning_effort: null,
            // Preserve native mode instructions, including model-catalog overrides.
            developer_instructions: null,
          },
        },
      } satisfies TurnStartParams)
      if (args.reviewTarget && (!('reviewThreadId' in response) || response.reviewThreadId !== context.sessionToken)) {
        await this.stopSession(args.chatId)
        throw new Error('Codex returned a different review thread for an inline review')
      }
      if (prepared && !contextInjected) prepared.accepted()
      pendingTurn.turnId = response.turn.id
      if (args.isPolicyCurrent?.() === false) throw new Error("Stale execution policy turn")
      // review/start inherits the acknowledged thread policy; it carries no policy update fields.
      if (!args.reviewTarget && args.onExecutionPolicyApplied) await args.onExecutionPolicyApplied(context.sessionToken ?? undefined)
      pendingTurn.ready = true
      for (const request of pendingTurn.bufferedRequests.splice(0)) void this.handleServerRequest(context, request)
      if (context.pendingTurn === pendingTurn && !pendingTurn.resolved) {
        const buffered = pendingTurn.bufferedNotifications.splice(0)
        for (const notification of buffered) {
          if (this.notificationTurnId(notification) && this.notificationTurnId(notification) !== pendingTurn.turnId) continue
          void this.handleNotification(context, notification)
          if (context.pendingTurn !== pendingTurn || pendingTurn.resolved) break
        }
      }
    } catch (error) {
      if (context.pendingTurn === pendingTurn) context.pendingTurn = null
      pendingTurn.resolved = true
      queue.finish()
      throw error
    } finally {
      args.signal?.removeEventListener("abort", stopForAbort)
    }

    return {
      provider: "codex",
      stream: queue,
      interrupt: async () => {
        if (pendingTurn.resolved) return
        if (context.pendingTurn === pendingTurn) context.pendingTurn = null
        pendingTurn.resolved = true
        pendingTurn.queue.finish()

        if (pendingTurn.turnId && context.sessionToken) {
          void this.sendRequest(context, "turn/interrupt", {
            threadId: context.sessionToken,
            turnId: pendingTurn.turnId,
          } satisfies TurnInterruptParams).catch(() => {})
        }
        // The protocol acknowledgement does not guarantee tool processes stopped.
        // The next turn resumes the persisted thread in a fresh app-server.
        if (this.sessions.get(args.chatId) === context) await this.stopSession(args.chatId)
      },
      close: () => {},
    }
  }

  async generateStructured(args: GenerateStructuredArgs): Promise<string | null> {
    const chatId = `quick-${randomUUID()}`
    let turn: HarnessTurn | null = null
    let assistantText = ""
    let resultText = ""

    try {
      await this.startSession({
        chatId,
        cwd: args.cwd,
        model: args.model ?? "gpt-5.5",
        serviceTier: args.serviceTier,
        sessionToken: null,
        sandbox: "read-only",
        disableTools: true,
      })

      turn = await this.startTurn({
        chatId,
        model: args.model ?? "gpt-5.5",
        effort: args.effort,
        serviceTier: args.serviceTier,
        content: args.prompt,
        planMode: false,
        onToolRequest: async () => ({}),
      })

      for await (const event of turn.stream) {
        if (event.type !== "transcript" || !event.entry) continue
        if (event.entry.kind === "assistant_text") {
          assistantText += assistantText ? `\n${event.entry.text}` : event.entry.text
        }
        if (event.entry.kind === "result" && !event.entry.isError && event.entry.result.trim()) {
          resultText = event.entry.result
        }
      }

      const candidate = assistantText.trim() || resultText.trim()
      return candidate || null
    } finally {
      turn?.close()
      await this.stopSession(chatId)
    }
  }

  hasSession(chatId: string): boolean {
    const context = this.sessions.get(chatId)
    return Boolean(context && !context.closed)
  }

  hasPendingWork(chatId: string): boolean {
    const context = this.sessions.get(chatId)
    return Boolean(context && (context.pendingTurn || context.pendingRequests.size > 0 || context.compactControl))
  }

  /** Serialized public developer append; completion is the inject_items RPC acknowledgement. */
  async appendDeveloperContext(chatId: string, text: string, signal: AbortSignal): Promise<void> {
    const context = this.requireSession(chatId)
    if (context.pendingTurn || context.compactControl) throw new Error("Codex session is busy")
    const prior = context.contextAppend
    const pending = (async () => {
      await prior
      signal.throwIfAborted()
      if (context.closed || this.sessions.get(chatId) !== context) throw new Error("Codex session retired")
      if (context.developerInjectionUnsupported || codexProtocolCompat09x()) throw new Error("Native developer append unsupported")
      const abort = () => { void this.stopSession(chatId) }
      signal.addEventListener("abort", abort, { once: true })
      try {
        await this.sendRequest(context, "thread/inject_items", {
          threadId: context.sessionToken!,
          items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }],
        } satisfies ThreadInjectItemsParams)
        signal.throwIfAborted()
      } catch (error) {
        if (isUnsupportedDeveloperInjection(error)) context.developerInjectionUnsupported = true
        throw error
      } finally { signal.removeEventListener("abort", abort) }
    })()
    context.contextAppend = pending
    try { await pending } finally { if (context.contextAppend === pending) context.contextAppend = undefined }
  }

  /** Bind the host restoration path to the same serialized native developer channel. */
  private commandContextRestorer?: (chatId: string, text: string, signal: AbortSignal) => Promise<void>
  setCommandContextRestorer(restore: (chatId: string, text: string, signal: AbortSignal) => Promise<void>) {
    this.commandContextRestorer = restore
  }
  getCommandRuntime(chatId: string): NativeCommandRuntime | undefined {
    const context = this.sessions.get(chatId)
    if (!context?.sessionToken || context.closed) return undefined
    if (context.commandRuntime) return context.commandRuntime
    const version = context.nativeVersion ?? context.runtime?.executable.version ?? runtimeForEnv(context.subprocessEnv)?.executable.version ?? 'unreported'
    const manager = this
    const listeners = context.commandListeners ??= new Set()
    return context.commandRuntime = {
      instance: crypto.randomUUID(), get session() { return context.sessionToken! }, version,
      alive: () => !context.closed && this.sessions.get(chatId) === context,
      discover: () => discoverCodexCommands((method, params) => this.sendRequest(context, method, params), context.cwd, version),
      onChanged(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      compactSource: { api: 'thread/compact/start + compaction boundary + matching turn/completed', version, evidence: 'public-api' },
      // Versioned API evidence: the research baseline, the installed alpha.6 loopback
      // compact probe, and the offline compact verification against codex-cli 0.177.3.
      // Injection or a similar version alone is not evidence of the compact completion boundary.
      compact: /(?:^|\s)(?:0\.166\.0-alpha\.(?:5\.1|6)|0\.177\.3)(?:$|\s)/.test(version) ? async signal => {
        signal.throwIfAborted()
        if (context.pendingTurn || context.contextAppend || context.compactControl) throw new Error('Codex session is busy')
        let resolve!: () => void, reject!: (error: Error) => void
        const done = new Promise<void>((yes, no) => { resolve = yes; reject = no })
        const control = { resolve, reject, turnId: null as string | null, boundary: false, completed: false }
        context.compactControl = control
        const abort = () => reject(new Error('Codex compact cancelled'))
        const timer = setTimeout(() => reject(new Error('Codex compact completion timed out')), 120_000)
        signal.addEventListener('abort', abort, { once: true })
        try {
          // Install the completion observer before request dispatch; the completion may precede its JSON-RPC ACK.
          await Promise.all([this.sendRequest(context, 'thread/compact/start', { threadId: context.sessionToken }), done])
        } catch (error) {
          // A timeout/failed ACK does not prove the native control loop stopped.
          await this.stopSession(chatId)
          throw error
        } finally {
          clearTimeout(timer); signal.removeEventListener('abort', abort)
          if (context.compactControl === control) context.compactControl = undefined
        }
      } : undefined,
      get restore() { return !context.developerInjectionUnsupported && !codexProtocolCompat09x() && manager.commandContextRestorer ? async (text: string, signal: AbortSignal) => {
        await manager.commandContextRestorer!(chatId, text, signal)
        return { delivery: 'native-accepted' as const }
      } : undefined },
      cancel: () => this.stopSession(chatId),
    }
  }

  private trackCleanup(chatId: string, child: CodexAppServerProcess): Promise<void> {
    const cleanup = killProcessTree(child)
    const previous = this.pendingCleanups.get(chatId)
    const tracked = previous ? Promise.all([previous, cleanup]).then(() => {}) : cleanup
    this.pendingCleanups.set(chatId, tracked)
    void tracked.then(
      () => { if (this.pendingCleanups.get(chatId) === tracked) this.pendingCleanups.delete(chatId) },
      () => { if (this.pendingCleanups.get(chatId) === tracked) this.pendingCleanups.delete(chatId) },
    )
    return tracked
  }

  private retireSession(chatId: string): Promise<void> {
    const context = this.sessions.get(chatId)
    if (!context) return this.pendingCleanups.get(chatId) ?? Promise.resolve()
    context.closed = true
    context.compactControl?.reject(new Error('Codex session stopped'))
    context.pendingTurn?.queue.finish()
    for (const pending of context.pendingRequests.values()) {
      pending.reject(new Error("Codex session stopped"))
    }
    context.pendingRequests.clear()
    this.sessions.delete(chatId)
    return this.trackCleanup(chatId, context.child)
  }

  stopSession(chatId: string): Promise<void> {
    const pending = this.pendingRuntimeStarts.get(chatId)
    if (pending) pending.cancelled = true
    return this.retireSession(chatId)
  }

  stopAll(): Promise<void> {
    for (const pending of this.pendingRuntimeStarts.values()) pending.cancelled = true
    for (const chatId of this.sessions.keys()) {
      this.stopSession(chatId)
    }
    return (async () => {
      while (this.pendingCleanups.size > 0) {
        await Promise.all([...this.pendingCleanups.values()])
      }
    })()
  }

  private requireSession(chatId: string) {
    const context = this.sessions.get(chatId)
    if (!context || context.closed) {
      throw new Error("Codex session not started")
    }
    return context
  }

  private attachListeners(context: SessionContext) {
    const lines = createInterface({ input: context.child.stdout })
    void (async () => {
      for await (const line of lines) {
        const parsed = parseJsonLine(line)
        if (!parsed) continue

        if (isJsonRpcResponse(parsed)) {
          this.handleResponse(context, parsed)
          continue
        }

        if (isServerRequest(parsed)) {
          void this.handleServerRequest(context, parsed)
          continue
        }

        if ((parsed as { method?: string }).method === 'skills/changed') {
          for (const listener of context.commandListeners ?? []) listener()
        }
        if (isServerNotification(parsed)) {
          void this.handleNotification(context, parsed)
        }
      }
    })()

    const stderr = createInterface({ input: context.child.stderr })
    void (async () => {
      for await (const line of stderr) {
        if (line.trim()) {
          context.lastStderrLine = line.trim().slice(-4096)
        }
      }
    })()

    context.child.on("error", (error) => {
      this.failContext(context, error.message)
    })

    context.child.on("close", (code) => {
      if (context.closed) return
      queueMicrotask(() => {
        if (context.closed) return
        const message = context.lastStderrLine || `Codex app-server exited with code ${code ?? 1}`
        this.failContext(context, message)
      })
    })
  }

  private handleResponse(context: SessionContext, response: JsonRpcResponse) {
    const pending = context.pendingRequests.get(response.id)
    if (!pending) return
    context.pendingRequests.delete(response.id)
    if (response.error) {
      pending.reject(new CodexRpcError(pending.method, response.error))
      return
    }
    pending.resolve(response.result)
  }

  private async handleServerRequest(context: SessionContext, request: ServerRequest) {
    const pendingTurn = context.pendingTurn
    if (!pendingTurn) {
      this.writeMessage(context, {
        id: request.id,
        error: {
          message: "No active turn",
        },
      })
      return
    }

    if (!pendingTurn.ready && !pendingTurn.resolved) {
      pendingTurn.bufferedRequests.push(request)
      return
    }
    if (pendingTurn.isPolicyCurrent?.() === false || ("threadId" in request.params && request.params.threadId !== context.sessionToken) || ("turnId" in request.params && request.params.turnId !== pendingTurn.turnId)) {
      this.writeMessage(context, { id: request.id, error: { message: "Stale native request" } })
      return
    }
    const isCurrent = () => context.pendingTurn === pendingTurn && !pendingTurn.resolved && !context.closed && pendingTurn.isPolicyCurrent?.() !== false

    if (request.method === "item/tool/requestUserInput") {
      const questions = toAskUserQuestionItems(request.params)
      const toolId = request.params.itemId
      const toolRequest: HarnessToolRequest = {
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId,
          input: { questions },
          rawInput: {
            questions: request.params.questions,
          },
        },
      }
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "tool_call",
          tool: toolRequest.tool,
        }),
      })

      const result = await pendingTurn.onToolRequest(toolRequest)
      this.writeMessage(context, {
        id: request.id,
        result: toToolRequestUserInputResponse(isCurrent() ? result : {}, request.params.questions),
      })
      return
    }

    if (request.method === "item/tool/call") {
      pendingTurn.handledDynamicToolIds.add(request.params.callId)
      if (request.params.tool === "update_plan") {
        const args = asRecord(request.params.arguments)
        const plan = Array.isArray(args?.plan) ? args.plan : []
        const steps: TurnPlanStep[] = plan
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .map((entry) => {
            const status: TurnPlanStep["status"] =
              entry.status === "completed"
                ? "completed"
                : entry.status === "inProgress" || entry.status === "in_progress"
                  ? "inProgress"
                  : "pending"
            return {
              step: typeof entry.step === "string" ? entry.step : "",
              status,
            }
          })
          .filter((step) => step.step.length > 0)

        if (steps.length > 0) {
          pendingTurn.latestPlanSteps = steps
          pendingTurn.latestPlanExplanation = typeof args?.explanation === "string" ? args.explanation : pendingTurn.latestPlanExplanation
          pendingTurn.queue.push({
            type: "transcript",
            entry: todoToolCall(request.params.callId, steps),
          })
          pendingTurn.queue.push({
            type: "transcript",
            entry: timestamped({
              kind: "tool_result",
              toolId: request.params.callId,
              content: "",
            }),
          })
        }

        this.writeMessage(context, {
          id: request.id,
          result: dynamicToolCallResult("", true),
        })
        return
      }

      const payload = dynamicToolPayload(request.params.arguments)
      if (!pendingTurn.startedToolIds.has(request.params.callId)) {
        pendingTurn.startedToolIds.add(request.params.callId)
        pendingTurn.queue.push({
          type: "transcript",
          entry: genericDynamicToolCall(request.params.callId, request.params.tool, payload),
        })
      }

      // Client-declared dynamic tools (e.g. MemoSync memory tools): dispatch to
      // the registered handler instead of rejecting. (Kanna's default is the
      // rejection below when no handler is wired.)
      if (pendingTurn.onDynamicToolCall) {
        const toolArgs = asRecord(request.params.arguments) ?? {}
        let text: string
        let isError = false
        try {
          // The callback captures the actual process/thread/turn/call before awaiting.
          // Missing or mismatched provenance stays undefined; host tools fail closed.
          const native = !context.closed && !pendingTurn.resolved && request.params.threadId === context.sessionToken
            && request.params.turnId === pendingTurn.turnId && request.params.callId
            ? Object.freeze({ engineInstanceId: context.hostEngineInstanceId, nativeSessionId: request.params.threadId,
              nativeTurnId: request.params.turnId, nativeToolCallId: request.params.callId }) : undefined
          const result = await pendingTurn.onDynamicToolCall(request.params.tool, toolArgs, native)
          text = result.text
          isError = Boolean(result.isError)
        } catch (error) {
          text = `Tool error: ${error instanceof Error ? error.message : String(error)}`
          isError = true
        }
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({
            kind: "tool_result",
            toolId: request.params.callId,
            content: text,
            isError,
          }),
        })
        this.writeMessage(context, {
          id: request.id,
          result: dynamicToolCallResult(text, !isError),
        })
        return
      }

      const errorMessage = `Unsupported dynamic tool call: ${request.params.tool}`
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "tool_result",
          toolId: request.params.callId,
          content: errorMessage,
          isError: true,
        }),
      })
      this.writeMessage(context, {
        id: request.id,
        result: dynamicToolCallResult(errorMessage, false),
      })
      return
    }

    if (request.method === "item/commandExecution/requestApproval") {
      const decision = await pendingTurn.onApprovalRequest?.({
        requestId: request.id,
        kind: "command_execution",
        params: request.params,
      }) ?? "decline"
      this.writeMessage(context, {
        id: request.id,
        result: {
          decision: isCurrent() ? decision : "decline",
        } satisfies CommandExecutionRequestApprovalResponse,
      })
      return
    }

    const decision = await pendingTurn.onApprovalRequest?.({
      requestId: request.id,
      kind: "file_change",
      params: request.params,
    }) ?? "decline"
    this.writeMessage(context, {
      id: request.id,
      result: {
        decision: isCurrent() ? decision : "decline",
      } satisfies FileChangeRequestApprovalResponse,
    })
  }

  private notificationTurnId(notification: ServerNotification) {
    switch (notification.method) {
      case "turn/started":
      case "turn/completed":
        return notification.params.turn.id
      case "thread/started":
        return null
      default:
        return "turnId" in notification.params ? notification.params.turnId : null
    }
  }

  private notificationThreadId(notification: ServerNotification) {
    return "threadId" in notification.params ? notification.params.threadId : null
  }

  private async handleNotification(context: SessionContext, notification: ServerNotification) {
    if (notification.method === "thread/started") {
      context.sessionToken = notification.params.thread.id
      if (context.pendingTurn) {
        context.pendingTurn.queue.push({
          type: "session_token",
          sessionToken: notification.params.thread.id,
        })
      }
      return
    }

    if (context.compactControl) {
      const control = context.compactControl
      const threadId = this.notificationThreadId(notification)
      const turnId = this.notificationTurnId(notification)
      if (threadId === context.sessionToken) {
        if (notification.method === 'turn/started' && control.turnId === null) control.turnId = notification.params.turn.id
        if (notification.method === 'error' && !notification.params.willRetry && (!turnId || turnId === control.turnId)) control.reject(new Error('Codex compaction failed'))
        if (turnId && turnId === control.turnId) {
          if (notification.method === 'thread/compacted') control.boundary = true
          if (notification.method === 'item/completed' && notification.params.item.type === 'contextCompaction') control.boundary = true
          if (notification.method === 'turn/completed') {
            if (notification.params.turn.status !== 'completed') control.reject(new Error('Codex compaction did not complete'))
            else control.completed = true
          }
          if (control.boundary && control.completed) control.resolve()
        }
      }
    }
    const pendingTurn = context.pendingTurn
    if (!pendingTurn) return
    const notificationThreadId = this.notificationThreadId(notification)
    if (notificationThreadId && context.sessionToken && notificationThreadId !== context.sessionToken) return
    const notificationTurnId = this.notificationTurnId(notification)
    if (!pendingTurn.ready) {
      pendingTurn.bufferedNotifications.push(notification)
      return
    }
    if (notificationTurnId) {
      if (pendingTurn.turnId === null) {
        pendingTurn.bufferedNotifications.push(notification)
        return
      }
      if (pendingTurn.turnId !== notificationTurnId || pendingTurn.resolved) return
    }

    switch (notification.method) {
      case "thread/tokenUsage/updated":
        this.handleTokenUsageUpdated(pendingTurn, notification.params)
        return
      case "turn/plan/updated":
        this.handlePlanUpdated(pendingTurn, notification.params)
        return
      case "item/started":
        this.handleItemStarted(pendingTurn, notification.params)
        return
      case "item/completed":
        this.handleItemCompleted(pendingTurn, notification.params)
        return
      case "item/plan/delta":
        this.handlePlanDelta(pendingTurn, notification.params)
        return
      case "item/agentMessage/delta":
        pendingTurn.queue.push({
          type: "assistant_delta",
          itemId: notification.params.itemId,
          delta: notification.params.delta,
        })
        return
      case "turn/completed":
        await this.handleTurnCompleted(context, pendingTurn, notification.params)
        return
      case "thread/compacted":
        this.handleContextCompacted(pendingTurn, notification.params)
        return
      case "error":
        if (notification.params.willRetry) return
        this.failContext(context, notification.params.error.message)
        return
      default:
        return
    }
  }

  private handleItemStarted(pendingTurn: PendingTurn, notification: ItemStartedNotification) {
    if (notification.item.type === "plan") {
      pendingTurn.planTextByItemId.set(notification.item.id, notification.item.text)
      pendingTurn.latestPlanText = notification.item.text
      return
    }

    if (
      notification.item.type === "commandExecution"
      || notification.item.type === "webSearch"
      || notification.item.type === "mcpToolCall"
      || notification.item.type === "dynamicToolCall"
      || notification.item.type === "collabAgentToolCall"
      || notification.item.type === "fileChange"
      || notification.item.type === "error"
    ) {
      if (pendingTurn.handledDynamicToolIds.has(notification.item.id)) {
        return
      }
      if (notification.item.type === "webSearch" && !webSearchQuery(notification.item)) {
        return
      }
    }

    const entries = itemToToolCalls(notification.item)
    for (const entry of entries) {
      if (entry.kind === "tool_call") {
        pendingTurn.startedToolIds.add(entry.tool.toolId)
      }
      pendingTurn.queue.push({ type: "transcript", entry })
    }
  }

  private handleItemCompleted(pendingTurn: PendingTurn, notification: Omit<ItemCompletedNotification, 'item'> & {
    item: ThreadItem | { type: 'enteredReviewMode'; id: string; review: string } | { type: 'exitedReviewMode'; id: string; review: string }
  }) {
    // Public review items can carry the final report without any agentMessage item.
    if (notification.item.type === 'enteredReviewMode' || notification.item.type === 'exitedReviewMode') {
      const item = notification.item
      pendingTurn.queue.push({ type: 'transcript', entry: item.type === 'enteredReviewMode'
        ? timestamped({ kind: 'status', status: `Review started: ${item.review}` })
        : timestamped({ kind: 'assistant_text', text: item.review }) })
      return
    }
    if (notification.item.type === "agentMessage") {
      pendingTurn.queue.push({
        type: "transcript",
        itemId: notification.item.id,
        entry: timestamped({
          kind: "assistant_text",
          text: notification.item.text,
        }),
      })
      if (pendingTurn.pendingWebSearchResultToolId && notification.item.text.trim()) {
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({
            kind: "tool_result",
            toolId: pendingTurn.pendingWebSearchResultToolId,
            content: notification.item.text,
          }),
        })
        pendingTurn.pendingWebSearchResultToolId = null
      }
      return
    }

    if (notification.item.type === "plan") {
      pendingTurn.planTextByItemId.set(notification.item.id, notification.item.text)
      pendingTurn.latestPlanText = notification.item.text
      return
    }

    if (pendingTurn.handledDynamicToolIds.has(notification.item.id)) {
      return
    }

    const startedEntries = itemToToolCalls(notification.item)
    for (const entry of startedEntries) {
      if (entry.kind !== "tool_call") {
        continue
      }
      if (pendingTurn.startedToolIds.has(entry.tool.toolId)) {
        continue
      }
      pendingTurn.startedToolIds.add(entry.tool.toolId)
      pendingTurn.queue.push({ type: "transcript", entry })
    }

    const resultEntries = itemToToolResults(notification.item)
    for (const entry of resultEntries) {
      pendingTurn.queue.push({ type: "transcript", entry })
      if (notification.item.type === "webSearch" && entry.kind === "tool_result" && !entry.isError) {
        pendingTurn.pendingWebSearchResultToolId = notification.item.id
      }
    }
  }

  private handlePlanUpdated(pendingTurn: PendingTurn, notification: TurnPlanUpdatedNotification) {
    pendingTurn.latestPlanExplanation = notification.explanation ?? null
    pendingTurn.latestPlanSteps = notification.plan
    if (notification.plan.length === 0) {
      return
    }
    pendingTurn.todoSequence += 1
    pendingTurn.queue.push({
      type: "transcript",
      entry: todoToolCall(
        `${notification.turnId}:todo-${pendingTurn.todoSequence}`,
        notification.plan
      ),
    })
  }

  private handlePlanDelta(pendingTurn: PendingTurn, notification: PlanDeltaNotification) {
    const current = pendingTurn.planTextByItemId.get(notification.itemId) ?? ""
    const next = `${current}${notification.delta}`
    pendingTurn.planTextByItemId.set(notification.itemId, next)
    pendingTurn.latestPlanText = next
  }

  private handleContextCompacted(pendingTurn: PendingTurn, _notification: ContextCompactedNotification) {
    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({ kind: "compact_boundary" }),
    })
  }

  private handleTokenUsageUpdated(
    pendingTurn: PendingTurn,
    notification: ThreadTokenUsageUpdatedNotification,
  ) {
    const usage = normalizeCodexTokenUsage(notification)
    if (!usage) {
      return
    }

    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({
        kind: "context_window_updated",
        usage,
      }),
    })
  }

  private async handleTurnCompleted(context: SessionContext, pendingTurn: PendingTurn, notification: TurnCompletedNotification) {
    if (context.pendingTurn !== pendingTurn || pendingTurn.resolved || pendingTurn.completionInProgress) return
    const status = notification.turn.status
    const isCancelled = status === "interrupted"
    const isError = status === "failed"
    pendingTurn.pendingWebSearchResultToolId = null

    if (!isCancelled && !isError && pendingTurn.planMode) {
      const planText = pendingTurn.latestPlanText?.trim()
        || renderPlanMarkdownFromSteps(pendingTurn.latestPlanSteps).trim()

      if (planText) {
        pendingTurn.completionInProgress = true
        pendingTurn.turnId = null
        const tool = {
          kind: "tool" as const,
          toolKind: "exit_plan_mode" as const,
          toolName: "ExitPlanMode",
          toolId: `${notification.turn.id}:exit-plan`,
          input: {
            plan: planText,
            summary: pendingTurn.latestPlanExplanation ?? undefined,
          },
          rawInput: {
            plan: planText,
            summary: pendingTurn.latestPlanExplanation ?? undefined,
          },
        }
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({
            kind: "tool_call",
            tool,
          }),
        })
        await pendingTurn.onToolRequest({ tool })
        if (context.pendingTurn !== pendingTurn || pendingTurn.resolved) return
        pendingTurn.resolved = true
        pendingTurn.queue.finish()
        if (context.pendingTurn === pendingTurn) context.pendingTurn = null
        return
      }
    }

    pendingTurn.resolved = true
    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({
        kind: "result",
        subtype: isCancelled ? "cancelled" : isError ? "error" : "success",
        isError,
        durationMs: 0,
        result: notification.turn.error?.message ?? "",
      }),
    })
    pendingTurn.queue.finish()
    if (context.pendingTurn === pendingTurn) context.pendingTurn = null
  }

  private failContext(context: SessionContext, message: string) {
    if (context.closed) return
    context.compactControl?.reject(new Error('Codex native process exited'))
    context.closed = true
    const pendingTurn = context.pendingTurn
    if (pendingTurn && !pendingTurn.resolved) {
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "result",
          subtype: "error",
          isError: true,
          durationMs: 0,
          result: message,
        }),
      })
      pendingTurn.queue.finish()
      pendingTurn.resolved = true
      if (context.pendingTurn === pendingTurn) context.pendingTurn = null
    }

    for (const pending of context.pendingRequests.values()) {
      pending.reject(new Error(message))
    }
    context.pendingRequests.clear()
    if (this.sessions.get(context.chatId) === context) {
      this.sessions.delete(context.chatId)
    }
    this.trackCleanup(context.chatId, context.child)
  }

  private async sendRequest<TResult>(context: SessionContext, method: string, params: unknown): Promise<TResult> {
    const id = randomUUID()
    const promise = new Promise<TResult>((resolve, reject) => {
      context.pendingRequests.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      })
    })
    this.writeMessage(context, {
      id,
      method,
      params,
    })
    return await promise
  }

  private writeMessage(context: SessionContext, message: Record<string, unknown>) {
    context.child.stdin.write(`${JSON.stringify(message)}\n`)
  }
}
