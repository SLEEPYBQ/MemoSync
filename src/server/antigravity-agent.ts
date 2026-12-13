import { spawn, type ChildProcess } from "node:child_process"
import { realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import type { LocalAcpProvider, TranscriptEntry } from "../shared/types"
import { isLocalAcpProvider } from "../shared/types"
import type { RuntimeCommand, RuntimeSourceProof } from "../shared/runtime-commands"
import { normalizeToolCall } from "../shared/tools"
import { discovery, type NativeCommandRuntime } from "./command-registry"
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from "./harness-types"
import { resolveEngineRuntime, type EngineRuntime } from "./model-access/runtime"
import { localAcpCatalog } from "./model-access/local-acp"
import { executableLauncher } from "./model-access/launcher"
import { acpV1Capabilities, boundedWait, terminateAcpProcess } from "./acp-client"
import { AcpSessionConnection } from "./acp-session"
import { createOmpAcpConnection } from "./omp-acp"
import type { NativeExecutionPolicy } from "../shared/harness-capabilities"
import type { AntigravityParentLaunch } from "./memory/parent-launch"

type JsonObject = Record<string, unknown>
export type AcpEngineId = "antigravity" | LocalAcpProvider
type AcpPolicy = Extract<NativeExecutionPolicy, { engine: AcpEngineId }>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}
const array = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(record) : []
const text = (value: unknown) => typeof value === "string" ? value : ""
type EntryInput = TranscriptEntry extends infer T ? T extends TranscriptEntry ? Omit<T, "_id" | "createdAt"> : never : never
function entry(value: EntryInput): TranscriptEntry {
  return { ...value, _id: crypto.randomUUID(), createdAt: Date.now() } as TranscriptEntry
}
class Queue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiting: Array<(value: IteratorResult<T>) => void> = []
  private done = false
  push(value: T) { if (!this.done) { const next = this.waiting.shift(); if (next) next({ value, done: false }); else this.values.push(value) } }
  finish() { this.done = true; for (const next of this.waiting.splice(0)) next({ value: undefined as T, done: true }) }
  [Symbol.asyncIterator](): AsyncIterator<T> { return { next: () => this.values.length ? Promise.resolve({ value: this.values.shift()!, done: false }) : this.done ? Promise.resolve({ value: undefined as T, done: true }) : new Promise(resolve => this.waiting.push(resolve)) } }
}

export interface AntigravityAcpToolHints {
  kind?: string
  title?: string
  locations?: JsonObject[]
  content?: JsonObject[]
}

/** Map Antigravity's snake_case tool wire names and ACP metadata into MemoSync's normalized Claude-shaped catalog. */
export function translateAntigravityTool(
  rawName: string,
  args: JsonObject,
  acp?: AntigravityAcpToolHints,
): { toolName: string; input: JsonObject } {
  const first = (...values: unknown[]) => values.find(value => typeof value === "string" && value) as string | undefined
  const locations = acp?.locations?.length ? acp.locations : array(args.locations)
  const contentBlocks = acp?.content?.length ? acp.content : array(args.content)
  const firstLocation = locations[0]
  const locationPath = firstLocation ? first(firstLocation.path, firstLocation.filePath, firstLocation.uri) : undefined
  const locationLine = firstLocation && typeof firstLocation.line === "number" ? firstLocation.line : undefined
  const diffBlock = contentBlocks.find(block => text(block.type) === "diff") ?? (text(record(args.diff).path) ? record(args.diff) : undefined)
  const diffPath = diffBlock ? first(diffBlock.path, diffBlock.filePath) : undefined
  const diffOld = diffBlock && typeof diffBlock.oldText === "string" ? diffBlock.oldText : diffBlock ? first(diffBlock.old_text) : undefined
  const diffNew = diffBlock && typeof diffBlock.newText === "string" ? diffBlock.newText : diffBlock ? first(diffBlock.new_text) : undefined
  const firstChunk = array(args.ReplacementChunks)[0] ?? array(args.replacement_chunks)[0]
  const kind = acp?.kind || text(args.kind)

  switch (rawName) {
    case "run_command":
      return { toolName: "Bash", input: { ...args, command: first(args.CommandLine, args.command_line, args.commandLine, args.command, acp?.title) ?? "" } }
    case "read_file":
    case "view_file":
      return {
        toolName: "Read",
        input: {
          file_path: first(args.Path, args.AbsolutePath, args.absolute_path, args.path, args.file_path, locationPath) ?? "",
          offset: args.StartLine ?? args.offset ?? locationLine,
          limit: args.EndLine ?? args.limit,
        },
      }
    case "write_file":
    case "write_to_file":
      return {
        toolName: "Write",
        input: {
          file_path: first(args.Path, args.TargetFile, args.target_file, args.path, args.file_path, diffPath, locationPath) ?? "",
          content: (
            typeof args.Content === "string" ? args.Content
            : typeof args.CodeContent === "string" ? args.CodeContent
            : typeof args.code_content === "string" ? args.code_content
            : typeof args.content === "string" ? args.content
            : diffNew
          ) ?? "",
        },
      }
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "sed_file":
      return {
        toolName: "Edit",
        input: {
          file_path: first(args.Path, args.TargetFile, args.target_file, args.path, args.file_path, diffPath, locationPath) ?? "",
          old_string: (
            typeof args.Target === "string" ? args.Target
            : typeof args.TargetContent === "string" ? args.TargetContent
            : typeof args.target_content === "string" ? args.target_content
            : first(args.OldString, args.old_string, args.oldString, args.target, firstChunk?.TargetContent, firstChunk?.target_content) ?? diffOld
          ) ?? "",
          new_string: (
            typeof args.Replacement === "string" ? args.Replacement
            : typeof args.ReplacementContent === "string" ? args.ReplacementContent
            : typeof args.replacement_content === "string" ? args.replacement_content
            : first(args.NewString, args.new_string, args.newString, args.replacement, firstChunk?.ReplacementContent, firstChunk?.replacement_content) ?? diffNew
          ) ?? "",
        },
      }
    case "grep_search":
      return { toolName: "Grep", input: { ...args, pattern: first(args.Pattern, args.pattern, args.Query, args.query) ?? "" } }
    case "find_by_name":
      return { toolName: "Glob", input: { ...args, pattern: first(args.Pattern, args.pattern, args.Name, args.name) ?? "" } }
    case "list_dir":
      return { toolName: "Glob", input: { pattern: `${String(first(args.Path, args.DirectoryPath, args.directory_path, args.Directory, args.directory, args.path, locationPath) || ".").replace(/[\\/]+$/, "")}/*` } }
    case "search_web":
      return { toolName: "WebSearch", input: { query: first(args.Query, args.query) ?? "" } }
    case "ask_question":
      return {
        toolName: "AskUserQuestion",
        input: {
          questions: Array.isArray(args.questions)
            ? args.questions.map(item => {
                const q = record(item)
                const rawOptions = Array.isArray(q.options) ? q.options : []
                return {
                  ...(text(q.id) ? { id: text(q.id) } : {}),
                  question: text(q.question),
                  ...(text(q.header) ? { header: text(q.header) } : {}),
                  multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : q.is_multi_select === true,
                  options: rawOptions.map(opt => typeof opt === "string"
                    ? { label: opt }
                    : {
                        label: text(record(opt).label) || text(record(opt).name) || text(record(opt).optionId),
                        ...(text(record(opt).description) ? { description: text(record(opt).description) } : {}),
                      }).filter(opt => opt.label),
                }
              })
            : [],
        },
      }
    case "invoke_subagent":
      return { toolName: "Task", input: { ...args, subagent_type: first(args.TypeName, args.type_name, args.subagent_type, args.Role, args.role) ?? "general" } }
    default: {
      if (!rawName || rawName === "unknown") {
        if (diffBlock) {
          if (diffBlock.oldText === null) {
            return { toolName: "Write", input: { file_path: diffPath ?? locationPath ?? "", content: diffNew ?? "" } }
          }
          return { toolName: "Edit", input: { file_path: diffPath ?? locationPath ?? "", old_string: diffOld ?? "", new_string: diffNew ?? "" } }
        }
        if (kind === "read") {
          return { toolName: "Read", input: { file_path: first(args.Path, args.AbsolutePath, args.absolute_path, args.path, args.file_path, locationPath) ?? "", offset: args.StartLine ?? args.offset ?? locationLine, limit: args.EndLine ?? args.limit } }
        }
        if (kind === "edit") {
          return { toolName: "Edit", input: { file_path: first(args.Path, args.TargetFile, args.path, args.file_path, locationPath) ?? "", old_string: first(args.Target, args.OldString, args.old_string, args.oldString, args.target) ?? "", new_string: first(args.Replacement, args.NewString, args.new_string, args.newString, args.replacement) ?? "" } }
        }
        if (kind === "execute") {
          return { toolName: "Bash", input: { ...args, command: first(args.CommandLine, args.command_line, args.commandLine, args.command, acp?.title) ?? "" } }
        }
        if (kind === "search") {
          return { toolName: "Grep", input: { ...args, pattern: first(args.Pattern, args.pattern, args.Query, args.query, acp?.title) ?? "" } }
        }
        if (kind === "fetch") {
          return { toolName: "WebSearch", input: { query: first(args.Query, args.query, args.url, acp?.title) ?? "" } }
        }
      }
      return { toolName: rawName || "unknown", input: args }
    }
  }
}

const CANCEL_GRACE_MS = 300
const CLOSE_REQUEST_TIMEOUT_MS = 300

function isRecoverableAntigravityResumeError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (message.includes("different project directory")) return false
  return ["not found", "no rollout", "missing session", "no such session", "unknown session", "does not exist", "enoent"].some(
    snippet => message.includes(snippet),
  )
}

function unwrapAcpContentBlocks(blocks: unknown[]): unknown[] {
  return blocks.map(raw => {
    const block = record(raw)
    if (text(block.type) === "content") {
      const inner = record(block.content)
      if (text(inner.type) === "text" || text(inner.type) === "image") return inner
    }
    return raw
  })
}

export class AntigravityAcpConnection extends AcpSessionConnection {
  constructor(child: ChildProcess) { super(child, "Antigravity") }
}

interface AdvertisedCommand {
  name: string
  description: string
  hint?: string
}

interface ChatAcp {
  instance: string
  key: string
  cwd: string
  connection: AcpSessionConnection
  runtime: EngineRuntime
  agentCapabilities?: JsonObject
  sessionId?: string
  initializingSessionId?: string
  systemPrompt?: string
  /** configOptions reported by the session/new or restore that opened sessionId. */
  configOptions?: JsonObject[]
  commands: Map<string, AdvertisedCommand>
  commandListeners: Set<() => void>
  commandRuntime?: NativeCommandRuntime
  initializing?: { controller: AbortController; done: Promise<void> }
  closed: boolean
  turn?: {
    sessionId: string
    promptSettled: Promise<void>
    notification(method: string, params: JsonObject): void
    serverRequest(id: string | number, method: string, params: JsonObject): void
    /** OMP one-shot write-approval form; live turn closure, never the first args. */
    form?: (request: { id: string | number; sessionId: string; message: string; signal: AbortSignal }) => Promise<boolean>
    fail(message: string): void
    cancel(): void
  }
}

export interface StartAntigravityTurnArgs {
  chatId: string
  cwd: string
  content: string
  model: string
  runtime?: EngineRuntime
  systemPrompt?: string
  memoryContext?: string
  nativeCommand?: boolean
  sessionToken?: string | null
  forkSession?: boolean
  allowResumeFallback?: boolean
  planMode?: boolean
  signal?: AbortSignal
  executionPolicy?: AcpPolicy
  isPolicyCurrent?: () => boolean
  onExecutionPolicyApplied?: (nativeSessionId?: string) => Promise<void>
  onToolRequest?: (request: HarnessToolRequest) => Promise<unknown>
  onPermissionRequest?: (request: JsonObject, tool?: { name: string; input: JsonObject }) => Promise<boolean>
  onLaunch?: (launch: AntigravityParentLaunch) => void
}

const DEFAULT_SYSTEM_PROMPT = "Use the memory context supplied with the current user message for that turn. Earlier memory blocks are historical snapshots and may have been updated."
// Only manager-owned errors and fixed codes may reach the local chat transcript.
class AcpSessionValidationError extends Error {}
const SAFE_LOCAL_STARTUP_ERRORS = new Set([
  "model-unavailable",
  "Stale execution policy acknowledgement",
  "ACP session recovery not supported",
  "ACP session id required",
  "ACP session busy or requires reconnect",
])
const MAX_TRACKED_SESSION_CWDS = 1024
const sameCwd = (left: string, right: string) =>
  process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right

export class AcpAgentManager {
  private readonly chats = new Map<string, ChatAcp>()
  private readonly pending = new Map<string, { promise: Promise<ChatAcp>; controller: AbortController }>()
  private readonly generations = new Map<string, number>()
  private readonly interruptions = new Map<string, Promise<void>>()
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly sessionCwds = new Map<string, string>()
  private disposed = false
  constructor(readonly engine: AcpEngineId, private readonly spawnProcess: typeof spawn = spawn) {}
  private get label() { return this.engine === "devin" ? "Devin Local" : this.engine === "omp" ? "OMP" : "Antigravity" }

  private async stop(chat: ChatAcp) {
    if (chat.closed) return
    chat.closed = true
    chat.initializing?.controller.abort()
    const activeTurn = chat.turn
    if (activeTurn) {
      if (!chat.connection.isClosed) {
        try { chat.connection.notify("session/cancel", { sessionId: activeTurn.sessionId }) } catch {}
      }
      activeTurn.cancel()
      if (!chat.connection.exited) {
        await boundedWait(Promise.race([activeTurn.promptSettled, chat.connection.closedPromise]), CANCEL_GRACE_MS)
      }
    }
    await chat.initializing?.done.catch(() => {})
    // OMP treats session/close as discarding a never-prompted thread. A stop
    // can race the first prompt after MemoSync has already stored its handle,
    // so the connection retirement alone reaps it.
    if (this.engine !== "omp" && !chat.connection.isClosed && chat.sessionId) {
      await chat.connection.request("session/close", { sessionId: chat.sessionId }, CLOSE_REQUEST_TIMEOUT_MS).catch(() => {})
    }
    chat.connection.fail(new Error(`${this.label} session closed`))
    chat.commandListeners.clear()
    await terminateAcpProcess(chat.connection)
  }
  hasSession(chatId: string) { return Boolean(this.chats.get(chatId) && !this.chats.get(chatId)!.closed) }
  getCommandRuntime(chatId: string): NativeCommandRuntime | undefined {
    const chat = this.chats.get(chatId)
    if (!chat?.sessionId || chat.closed) return undefined
    const version = chat.runtime.executable.version ?? "unknown"
    const label = this.label
    const commandSource: RuntimeSourceProof = { api: "ACP session/update available_commands_update", version, evidence: "native-response" }
    const unsupportedSource: RuntimeSourceProof = { api: "ACP session/new", version, evidence: "public-api" }
    return chat.commandRuntime ??= {
      instance: chat.instance,
      get session() { return chat.sessionId! },
      version,
      alive: () => !chat.closed && this.chats.get(chatId) === chat,
      onChanged: listener => {
        chat.commandListeners.add(listener)
        return () => { chat.commandListeners.delete(listener) }
      },
      async discover() {
        const items: RuntimeCommand[] = [...chat.commands.values()].map(cmd => ({
          id: `native:${cmd.name}`,
          name: cmd.name,
          description: cmd.description,
          namespace: "native",
          owner: "native-engine",
          arguments: { type: "string", ...(cmd.hint ? { hint: cmd.hint } : {}) },
          requiresIdle: true,
          sideEffect: "model-turn",
          route: "native-prompt",
          source: commandSource,
          requiredRuntimeVersion: version,
        }))
        return {
          commands: discovery("ready", items, commandSource),
          skills: discovery("unsupported", [], unsupportedSource, `${label} ACP does not expose skill inventory`),
          connectors: discovery("unsupported", [], unsupportedSource, `${label} ACP does not expose MCP connector status`),
        }
      },
    }
  }
  hasPendingWork(chatId: string) {
    const chat = this.chats.get(chatId)
    return this.pending.has(chatId) || this.interruptions.has(chatId) || this.stopping.has(chatId) || Boolean(chat?.turn || chat?.initializing)
  }
  private retire(chatId: string, chat: ChatAcp) {
    if (this.chats.get(chatId) !== chat) return this.stopping.get(chatId)
    this.chats.delete(chatId)
    let tracked!: Promise<void>
    tracked = this.stop(chat).finally(() => {
      if (this.stopping.get(chatId) === tracked) this.stopping.delete(chatId)
    })
    this.stopping.set(chatId, tracked)
    void tracked.catch(() => {})
    return tracked
  }
  async closeChat(chatId: string): Promise<void> {
    this.generations.set(chatId, (this.generations.get(chatId) ?? 0) + 1)
    const pending = this.pending.get(chatId)
    pending?.controller.abort()
    const chat = this.chats.get(chatId)
    await Promise.all([
      pending?.promise.catch(() => {}),
      this.interruptions.get(chatId),
      chat ? this.retire(chatId, chat) : this.stopping.get(chatId),
    ])
  }
  async dispose() {
    this.disposed = true
    await Promise.allSettled([...new Set([...this.chats.keys(), ...this.pending.keys(), ...this.interruptions.keys(), ...this.stopping.keys()])].map(id => this.closeChat(id)))
  }

  private rememberSessionCwd(sessionId: string, cwd: string) {
    if (!this.sessionCwds.has(sessionId) && this.sessionCwds.size >= MAX_TRACKED_SESSION_CWDS) {
      const oldest = this.sessionCwds.keys().next().value
      if (oldest !== undefined) this.sessionCwds.delete(oldest)
    }
    this.sessionCwds.set(sessionId, cwd)
  }

  // A set_config_option reply may carry only the option it changed — merge by
  // id so e.g. a mode-only ack never drops the tracked model config.
  private trackConfigOptions(chat: ChatAcp, options: JsonObject[]) {
    if (!options.length) return
    const merged = new Map<string, JsonObject>()
    for (const option of array(chat.configOptions)) {
      const id = text(option.id)
      if (id) merged.set(id, option)
    }
    for (const option of options) {
      const id = text(option.id)
      if (id) merged.set(id, { ...merged.get(id), ...option })
    }
    chat.configOptions = [...merged.values()]
  }

  private async verifySessionCwdOwnership(chat: ChatAcp, sessionId: string, cwd: string, signal: AbortSignal) {
    const known = this.sessionCwds.get(sessionId)
    if (known && !sameCwd(known, cwd)) {
      throw new AcpSessionValidationError(`${this.label} session belongs to a different project directory`)
    }
    if (known && sameCwd(known, cwd)) return
    const listCap = record(record(chat.agentCapabilities).sessionCapabilities).list
    if (listCap === undefined) return
    let listedInCwd = false
    let cursor: string | undefined
    try {
      for (let page = 0; page < 5; page++) {
        const listed = await chat.connection.request("session/list", { cwd, ...(cursor ? { cursor } : {}) }, 5_000, signal)
        for (const item of array(listed.sessions)) {
          const id = text(item.sessionId)
          const itemCwd = text(item.cwd)
          if (id && itemCwd) {
            const resolvedItemCwd = await realpath(itemCwd).catch(() => itemCwd)
            this.rememberSessionCwd(id, resolvedItemCwd)
            if (id === sessionId && !sameCwd(resolvedItemCwd, cwd)) {
              throw new AcpSessionValidationError(`${this.label} session belongs to a different project directory`)
            }
          }
          if (id === sessionId) listedInCwd = true
        }
        cursor = text(listed.nextCursor) || undefined
        if (listedInCwd || !cursor) break
      }
      if (!listedInCwd) {
        let allCursor: string | undefined
        for (let page = 0; page < 5; page++) {
          const allListed = await chat.connection.request("session/list", allCursor ? { cursor: allCursor } : {}, 5_000, signal)
          for (const item of array(allListed.sessions)) {
            const id = text(item.sessionId)
            const itemCwd = text(item.cwd)
            if (!id || !itemCwd) continue
            const resolvedItemCwd = await realpath(itemCwd).catch(() => itemCwd)
            this.rememberSessionCwd(id, resolvedItemCwd)
            if (id === sessionId && !sameCwd(resolvedItemCwd, cwd)) {
              throw new AcpSessionValidationError(`${this.label} session belongs to a different project directory`)
            }
          }
          allCursor = text(allListed.nextCursor) || undefined
          if (this.sessionCwds.has(sessionId) || !allCursor) break
        }
      }
    } catch (error) {
      if (error instanceof AcpSessionValidationError) throw error
      signal.throwIfAborted()
      // Ignore optional session/list errors (-32601 etc.) on servers that do not implement listing.
    }
  }

  private async ensureConnection(args: StartAntigravityTurnArgs, runtime: EngineRuntime): Promise<ChatAcp> {
    const key = createHash("sha256").update(JSON.stringify([args.cwd, runtime.executable.path, runtime.env, runtime.args])).digest("hex")
    const previous = this.chats.get(args.chatId)
    if (previous?.key === key && !previous.closed) return previous
    const generation = this.generations.get(args.chatId) ?? 0
    if (previous) await this.retire(args.chatId, previous)
    args.signal?.throwIfAborted()
    if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) throw new Error(`${this.label} start cancelled`)
    const launcher = runtime.launcher ?? await executableLauncher(runtime.executable.path!, runtime.env)
    args.signal?.throwIfAborted()
    if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) throw new Error(`${this.label} start cancelled`)
    const child = this.spawnProcess(launcher.command, [...launcher.args, ...(runtime.args.length ? runtime.args : ["acp"])], {
      cwd: args.cwd, env: runtime.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", windowsHide: true,
    })
    // OMP installs the live-turn approval-form closure, never the first args;
    // it cannot be used until initialize completes (chat.turn is set per turn).
    let chat!: ChatAcp
    const connection: AcpSessionConnection = this.engine === "omp"
      ? createOmpAcpConnection(child, request => chat?.turn?.form?.(request) ?? Promise.resolve(false))
      : this.engine === "devin"
        ? new AcpSessionConnection(child, this.label)
        : new AntigravityAcpConnection(child)
    let stderr = ""
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-8_000) })
    chat = {
      instance: crypto.randomUUID(),
      key,
      cwd: args.cwd,
      connection,
      runtime,
      commands: new Map(),
      commandListeners: new Set(),
      closed: false,
    }
    connection.onClose = error => { if (!chat.closed) { chat.turn?.fail(error.message); void this.retire(args.chatId, chat) } }
    connection.onProtocolError = error => { if (!chat.closed) chat.turn?.fail(error.message) }
    connection.onNotification = (method, params) => {
      const activeSessionId = chat.initializingSessionId !== undefined ? chat.initializingSessionId : chat.sessionId
      if (method === "session/update" && (!activeSessionId || text(params.sessionId) === activeSessionId)) {
        const update = record(params.update)
        if (text(update.sessionUpdate) === "available_commands_update") {
          chat.commands.clear()
          for (const item of array(update.availableCommands)) {
            const name = text(item.name).replace(/^\//, "").trim()
            if (!name) continue
            const hint = text(record(item.input).hint) || undefined
            chat.commands.set(name, { name, description: text(item.description), ...(hint ? { hint } : {}) })
          }
          for (const listener of chat.commandListeners) listener()
        }
      }
      chat.turn?.notification(method, params)
    }
    connection.onServerRequest = (id, method, params) => {
      if (chat.turn) chat.turn.serverRequest(id, method, params)
      else try { connection.respondError(id, -32601, `Method not found: ${method}`) } catch {}
    }
    try {
      chat.agentCapabilities = (await connection.initialize(args.signal)).agentCapabilities
      args.signal?.throwIfAborted()
      if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) throw new Error(`${this.label} start cancelled`)
      this.chats.set(args.chatId, chat)
      return chat
    } catch (error) {
      await terminateAcpProcess(connection).catch(() => {})
      // Startup stderr is Antigravity diagnostics only; local engine failures
      // never echo peer output into the transcript.
      const detail = this.engine === "antigravity" ? stderr.trim() : ""
      throw error instanceof Error && detail ? new Error(`${error.message}${error.message.includes(detail) ? "" : `: ${detail}`}`) : error
    }
  }

  async prepareSession(args: Omit<StartAntigravityTurnArgs, "content">): Promise<string> {
    const prepared = await this.initializeSession({ ...args, content: "" })
    return prepared.sessionId
  }

  private async initializeSession(args: StartAntigravityTurnArgs) {
    const generation = this.generations.get(args.chatId) ?? 0
    const assertCurrent = () => {
      args.signal?.throwIfAborted()
      if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) {
        throw new Error(`${this.label} start cancelled`)
      }
    }
    assertCurrent()
    if (args.forkSession) throw new Error(`${this.label} ACP does not support session fork`)
    if (isLocalAcpProvider(this.engine) && args.planMode) throw new Error(`${this.label} ACP does not support plan mode`)
    if (args.executionPolicy?.permission === "deny") {
      throw new Error(`${this.label} ACP cannot enforce a deny-all execution policy because actions allowed by ${this.label} rules bypass session/request_permission`)
    }
    args = { ...args, cwd: await realpath(args.cwd) }
    assertCurrent()
    const runtime = args.runtime ?? await resolveEngineRuntime({ engine: this.engine, model: args.model })
    if (runtime.engine !== this.engine) throw new Error("engine-runtime-mismatch")
    assertCurrent()
    await Promise.all([this.interruptions.get(args.chatId), this.stopping.get(args.chatId)])
    assertCurrent()
    if (this.pending.has(args.chatId)) throw new Error(`${this.label} chat is starting`)
    const startController = new AbortController()
    const signalForStart = args.signal ? AbortSignal.any([args.signal, startController.signal]) : startController.signal
    const pending = { controller: startController, promise: this.ensureConnection({ ...args, signal: signalForStart }, runtime) }
    this.pending.set(args.chatId, pending)
    let chat: ChatAcp
    try { chat = await pending.promise } catch (error) {
      args.signal?.throwIfAborted()
      throw this.sanitizedLocalStartupError(error)
    } finally { if (this.pending.get(args.chatId) === pending) this.pending.delete(args.chatId) }
    startController.signal.throwIfAborted()
    assertCurrent()
    if (chat.closed) throw new Error(`${this.label} start cancelled`)
    if (chat.turn || chat.initializing) throw new Error(`${this.label} chat is already running`)
    // AG's systemPrompt _meta is Antigravity dialect; local ACP engines get none.
    const systemPrompt = this.engine === "antigravity" ? (args.systemPrompt ?? DEFAULT_SYSTEM_PROMPT) : undefined
    if (this.engine === "antigravity") args.onLaunch?.({ provider: "antigravity", options: { model: runtime.model || args.model, runtime, systemPrompt } })
    let initialized!: () => void
    const initialization = { controller: new AbortController(), done: new Promise<void>(resolve => { initialized = resolve }) }
    chat.initializing = initialization
    const initSignal = args.signal ? AbortSignal.any([args.signal, initialization.controller.signal]) : initialization.controller.signal
    let sessionId = ""
    let confirmedModel = ""
    try {
      try {
        sessionId = args.sessionToken === null ? "" : (args.sessionToken || chat.sessionId || "")
        if (args.sessionToken === null && chat.sessionId) {
          const previousSessionId = chat.sessionId
          chat.sessionId = undefined
          chat.systemPrompt = undefined
          chat.commandRuntime = undefined
          chat.configOptions = undefined
          chat.commands.clear()
          for (const listener of chat.commandListeners) listener()
          await chat.connection.request("session/close", { sessionId: previousSessionId }, CLOSE_REQUEST_TIMEOUT_MS, initSignal).catch(() => {})
        }
        const createNewSession = async () => {
          chat.initializingSessionId = ""
          if (chat.commands.size) {
            chat.commands.clear()
            for (const listener of chat.commandListeners) listener()
          }
          const created = await chat.connection.request("session/new", {
            cwd: args.cwd,
            mcpServers: [],
            ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
          }, 20_000, initSignal)
          chat.configOptions = array(created.configOptions)
          const createdId = text(created.sessionId)
          if (createdId) chat.initializingSessionId = createdId
          return createdId
        }
        const creatingSession = !sessionId
        if (sessionId) {
          await this.verifySessionCwdOwnership(chat, sessionId, args.cwd, initSignal)
          if (sessionId !== chat.sessionId || chat.systemPrompt !== systemPrompt) {
            const switchingSession = sessionId !== chat.sessionId
            chat.initializingSessionId = sessionId
            if (switchingSession && chat.commands.size) {
              chat.commands.clear()
              for (const listener of chat.commandListeners) listener()
            }
            const capabilities = record(chat.agentCapabilities)
            const { load, resume } = acpV1Capabilities(capabilities)
            const restoreParams = {
              sessionId,
              cwd: args.cwd,
              mcpServers: [],
              ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
            }
            try {
              // Capability-gated shared restore quarantines replayed history;
              // legacy peers advertising neither still accept the adapter's
              // historical session/resume. Local peers never receive an
              // unadvertised resume — restore goes through capabilities only.
              const resumed = isLocalAcpProvider(this.engine) || load || resume
                ? await chat.connection.restoreSession(capabilities, restoreParams, initSignal)
                : await chat.connection.request("session/resume", restoreParams, 15_000, initSignal)
              const resumedCwd = text(resumed.cwd) || text(record(resumed._meta).cwd)
              if (resumedCwd) {
                const resolvedResumedCwd = await realpath(resumedCwd).catch(() => resumedCwd)
                if (!sameCwd(resolvedResumedCwd, args.cwd)) {
                  const foreignId = text(resumed.sessionId) || sessionId
                  this.rememberSessionCwd(foreignId, resolvedResumedCwd)
                  // Never close a foreign OMP thread — it may be live in
                  // another client; dropping the connection releases it.
                  if (this.engine !== "omp") await chat.connection.request("session/close", { sessionId: foreignId }, CLOSE_REQUEST_TIMEOUT_MS).catch(() => {})
                  throw new AcpSessionValidationError(`${this.label} session belongs to a different project directory`)
                }
              }
              const restoredId = text(resumed.sessionId)
              // A restore may never land on a different session for local engines.
              if ((isLocalAcpProvider(this.engine) || args.allowResumeFallback === false) && restoredId && restoredId !== sessionId) {
                if (this.engine !== "omp") await chat.connection.request("session/close", { sessionId: restoredId }, CLOSE_REQUEST_TIMEOUT_MS).catch(() => {})
                throw new AcpSessionValidationError(`${this.label} returned a different session identifier`)
              }
              // The restored session's own options replace — never merge with —
              // what a different session announced.
              chat.configOptions = array(resumed.configOptions)
              if (isLocalAcpProvider(this.engine)) {
                // A restored session reporting a restrictive mode is never
                // silently widened to an editing mode.
                const reportedMode = text(chat.configOptions.find(option => text(option.id) === "mode")?.currentValue)
                const restrictive = reportedMode === "plan" || (this.engine === "devin" && reportedMode === "ask")
                if (restrictive) throw new AcpSessionValidationError(`${this.label} session is in ${reportedMode} mode; a restrictive mode is never widened`)
              }
              sessionId = restoredId || sessionId
              chat.initializingSessionId = sessionId
            } catch (error) {
              initSignal.throwIfAborted()
              assertCurrent()
              // Only the legacy, unadvertised resume path retains missing-draft
              // fallback; any advertised restore must fail rather than silently
              // substitute a new session for the persisted conversation. Local
              // engines never fall back to unadvertised resume or session/new.
              if (isLocalAcpProvider(this.engine)) {
                throw this.sanitizedLocalStartupError(error, `${this.label} could not restore the saved session. Check the CLI account and project.`)
              }
              if (load || resume || args.allowResumeFallback === false || !isRecoverableAntigravityResumeError(error)) {
                throw error
              }
              sessionId = await createNewSession()
            }
          }
        } else {
          sessionId = await createNewSession()
        }
        initSignal.throwIfAborted()
        assertCurrent()
        if (!sessionId) throw new AcpSessionValidationError(`${this.label} did not return a session identifier`)
        this.rememberSessionCwd(sessionId, args.cwd)
        // Devin runs accept-edits (native Code), OMP default — a restrictive
        // user choice is never silently switched to a broader mode.
        const desiredMode = isLocalAcpProvider(this.engine) ? (this.engine === "devin" ? "accept-edits" : "default") : args.planMode ? "plan" : "default"
        confirmedModel = args.model || runtime.model
        if (isLocalAcpProvider(this.engine)) {
          // The catalog this session announced governs — the global account
          // service may describe a different account or executable. A restored
          // session that omitted its listing relies on the native ack alone.
          const catalog = localAcpCatalog({ configOptions: chat.configOptions ?? [] })
          const requested = confirmedModel || catalog.accountDefaultModel || ""
          if (!requested || (creatingSession && !catalog.accountDefaultModel)) throw new Error("model-unavailable")
          if (catalog.accountModels.length && !catalog.accountModels.some(m => m.id === requested)) throw new Error("model-unavailable")
          const result = await chat.connection.request("session/set_config_option", { sessionId, configId: "model", value: requested }, 10_000, initSignal)
          initSignal.throwIfAborted()
          assertCurrent()
          this.trackConfigOptions(chat, array(result.configOptions))
          if (!array(result.configOptions).some(option => option.id === "model" && option.currentValue === requested)) throw new Error("model-unavailable")
          confirmedModel = requested
        } else if (confirmedModel) {
          await chat.connection.request("session/set_config_option", { sessionId, configId: "model", value: confirmedModel }, 10_000, initSignal)
          initSignal.throwIfAborted()
          assertCurrent()
        }
        const modeResult = await chat.connection.request("session/set_config_option", { sessionId, configId: "mode", value: desiredMode }, 10_000, initSignal)
        initSignal.throwIfAborted()
        assertCurrent()
        const options = array(modeResult.configOptions)
        this.trackConfigOptions(chat, options)
        const mode = options.find(option => option.id === "mode")
        if (!mode || mode.currentValue !== desiredMode) throw new AcpSessionValidationError(`${this.label} did not confirm the requested session mode`)
        if (isLocalAcpProvider(this.engine)) {
          const echoed = options.find(option => option.id === "model")
          if (echoed && text(echoed.currentValue) && text(echoed.currentValue) !== confirmedModel) throw new Error("model-unavailable")
        }
        if (args.executionPolicy) {
          if (args.isPolicyCurrent?.() === false) throw new Error("Stale execution policy acknowledgement")
          await args.onExecutionPolicyApplied?.(sessionId)
          initSignal.throwIfAborted()
          assertCurrent()
        }
        if (chat.sessionId !== sessionId) chat.commandRuntime = undefined
        chat.sessionId = sessionId
        chat.systemPrompt = systemPrompt
      } finally {
        chat.initializingSessionId = undefined
        if (chat.initializing === initialization) chat.initializing = undefined
        initialized()
      }
      return { chat, runtime, sessionId, model: confirmedModel }
    } catch (error) {
      // An uncorrelated restore or prompt boundary quarantines the session on
      // this connection, so the chat is retired and a retry opens a fresh one.
      // A failed local startup can never leave a half-configured child running.
      if (isLocalAcpProvider(this.engine) || initSignal.aborted || this.disposed || generation !== (this.generations.get(args.chatId) ?? 0) || chat.connection.requiresReconnect(sessionId)) {
        await this.retire(args.chatId, chat)
      }
      throw this.sanitizedLocalStartupError(error)
    }
  }

  // Peer error text can carry account details — only this manager's own
  // messages reach the transcript for local engines.
  private sanitizedLocalStartupError(error: unknown, fallback?: string): unknown {
    if (!isLocalAcpProvider(this.engine)) return error
    if (error instanceof AcpSessionValidationError || (error instanceof Error && SAFE_LOCAL_STARTUP_ERRORS.has(error.message))) return error
    return new AcpSessionValidationError(fallback ?? `${this.label} session startup failed`)
  }

  async startTurn(args: StartAntigravityTurnArgs): Promise<HarnessTurn> {
    const { chat, sessionId, model: confirmedModel } = await this.initializeSession(args)
    const queue = new Queue<HarnessEvent>()
    const started = Date.now()
    let finished = false, cancelRequested = false, assistant = "", segment = 0
    let currentItemId = `agent-message-${++segment}`
    interface TrackedTool {
      name: string
      input: JsonObject
      acp: AntigravityAcpToolHints
      emitted: boolean
      result: boolean
    }
    const tools = new Map<string, TrackedTool>()
    const questions = new Set<string>()
    let questionQueue = Promise.resolve()
    let planSequence = 0
    const planMarkdown = new Map<string, string>()
    let contextUsage: { usedTokens: number; maxTokens?: number } | undefined
    const renderPlan = (entries: JsonObject[]) => entries.map(item => {
      const status = text(item.status)
      return `- ${status === "completed" ? "[x]" : "[ ]"} ${text(item.content)}`
    }).filter(Boolean).join("\n")
    let resolvePromptSettled!: () => void
    const promptSettled = new Promise<void>(resolve => { resolvePromptSettled = resolve })
    const transcript = (value: Parameters<typeof entry>[0], itemId?: string) => queue.push({ type: "transcript", entry: entry(value), itemId })
    const flushAssistant = () => {
      if (!assistant) return
      const textSegment = assistant
      const itemId = currentItemId
      assistant = ""
      currentItemId = `agent-message-${++segment}`
      transcript({ kind: "assistant_text", text: textSegment }, itemId)
    }
    let aborting: Promise<void> | undefined
    const finalize = (message = "", isError = false, cancelled = false) => {
      if (finished) return
      finished = true
      args.signal?.removeEventListener("abort", onAbort)
      if (!cancelled) flushAssistant()
      for (const [toolId, tracked] of tools) {
        if (tracked.emitted && !tracked.result) {
          tracked.result = true
          transcript({
            kind: "tool_result",
            toolId,
            isError: true,
            content: cancelled ? "Tool call cancelled" : (message || "Tool call interrupted"),
          })
        }
      }
      if (chat.turn?.sessionId === sessionId) chat.turn = undefined
      transcript({ kind: "result", subtype: cancelled ? "cancelled" : isError ? "error" : "success", isError, durationMs: Date.now() - started, result: message })
      queue.finish()
    }
    const toolPayload = (update: JsonObject): JsonObject => record(update.rawInput ?? update.args ?? update.input)
    const extractAcpHints = (source: JsonObject, base?: AntigravityAcpToolHints): AntigravityAcpToolHints => {
      const kind = text(source.kind) || base?.kind
      const title = text(source.title) || base?.title
      const locations = Array.isArray(source.locations) ? array(source.locations) : base?.locations
      const content = Array.isArray(source.content) ? array(source.content) : base?.content
      return {
        ...(kind ? { kind } : {}),
        ...(title ? { title } : {}),
        ...(locations?.length ? { locations } : {}),
        ...(content?.length ? { content } : {}),
      }
    }
    const mergeTrackedTool = (id: string, source: JsonObject): TrackedTool => {
      const existing = tools.get(id)
      const input = toolPayload(source)
      const meta = record(source._meta)
      const candidateName = text(source.name) || text(record(source.toolCall).name) || text(meta.toolName) || text(meta.name)
      const reportedName = candidateName && candidateName !== "unknown" ? candidateName : ""
      const acp = extractAcpHints(source, existing?.acp)
      const current: TrackedTool = existing ?? {
        name: reportedName || "unknown",
        input,
        acp,
        emitted: false,
        result: false,
      }
      if (reportedName) current.name = reportedName
      if (Object.keys(input).length) current.input = { ...current.input, ...input }
      current.acp = acp
      tools.set(id, current)
      return current
    }
    const emitTrackedCall = (id: string, current: TrackedTool) => {
      if (current.emitted) return
      flushAssistant()
      current.emitted = true
      const translated = translateAntigravityTool(current.name, current.input, current.acp)
      transcript({ kind: "tool_call", tool: normalizeToolCall({ ...translated, toolId: id }) })
    }
    const emitTool = (update: JsonObject) => {
      const id = text(update.toolCallId)
      if (!id) return
      // Interactive questions publish through their permission request so options
      // and answer controls correlate with bindPolicyQuestion. interaction_/
      // ask_question is Antigravity's dialect — a local tool id must not be
      // dropped just because it happens to start with the same prefix.
      if (this.engine === "antigravity" && id.startsWith("interaction_")) return
      const status = text(update.status)
      const isTerminal = status === "completed" || status === "failed" || status === "cancelled" || status === "error" || status === "rejected"
      const current = mergeTrackedTool(id, update)
      if (this.engine === "antigravity" && current.name === "ask_question" && !isTerminal) return
      // Flush preceding assistant prose as soon as a tool step begins, even if
      // the tool card itself waits for non-empty arguments to arrive.
      flushAssistant()
      const hasAcpDetails = Boolean(current.acp.locations?.length || current.acp.content?.some(b => text(b.type) === "diff"))
      if (!current.emitted && (status !== "pending" || Object.keys(current.input).length > 0 || hasAcpDetails)) {
        emitTrackedCall(id, current)
      }
      if (isTerminal && !current.result) {
        emitTrackedCall(id, current)
        current.result = true
        const isFailure = status === "failed" || status === "cancelled" || status === "error" || status === "rejected"
        const rawOut = update.rawOutput
        const errorText = text(update.error)
        const hasNonEmptyRawOut = rawOut !== undefined && rawOut !== null && (
          typeof rawOut === "string"
            ? (rawOut.length > 0 || (!isFailure && !Array.isArray(update.content)))
            : typeof rawOut !== "object" || Array.isArray(rawOut) || Object.keys(rawOut as JsonObject).length > 0
        )
        const content = hasNonEmptyRawOut
          ? rawOut
          : Array.isArray(update.content) && update.content.length > 0
            ? unwrapAcpContentBlocks(update.content)
            : errorText || (status === "cancelled" || status === "rejected" ? "Tool call cancelled" : isFailure ? "Tool call failed" : (rawOut === "" ? "" : record(rawOut)))
        transcript({ kind: "tool_result", toolId: id, content, isError: isFailure })
      }
    }
    const permissionOutcome = async (id: string | number, request: JsonObject, tracked?: TrackedTool) => {
      // Local engines only know ask: never allow/deny-all or a broad grant.
      const permission = isLocalAcpProvider(this.engine) ? "ask" : args.executionPolicy?.permission ?? "ask"
      if (permission === "allow") return true
      if (permission === "deny") return false
      const call = record(request.toolCall)
      const input = tracked ? { ...tracked.input } : toolPayload(call)
      const rawName = text(call.name) || text(record(call._meta).toolName)
      const name = tracked && tracked.name !== "unknown" ? tracked.name : (rawName || text(call.title) || "permission")
      return args.onPermissionRequest ? await args.onPermissionRequest({ ...request, id }, { name, input }) : false
    }
    const respondCancelled = (id: string | number) => {
      try { chat.connection.respond(id, { outcome: { outcome: "cancelled" } }) } catch {}
    }
    const answerPermission = async (id: string | number, request: JsonObject) => {
      const options = array(request.options)
      const call = record(request.toolCall)
      const toolId = text(call.toolCallId)
      // A permission for a tool that already finished (or was rejected) is
      // stale: never merge or ask again, just decline it.
      if (toolId && tools.get(toolId)?.result) {
        respondCancelled(id)
        return
      }
      const trackedBefore = toolId ? mergeTrackedTool(toolId, call) : undefined
      const callName = trackedBefore && trackedBefore.name !== "unknown"
        ? trackedBefore.name
        : (text(call.name) || text(record(call._meta).toolName))
      try {
        // interaction_/ask_question is Antigravity's question dialect; local
        // engines answer permissions through the generic ask path instead.
        if (this.engine === "antigravity" && (toolId.startsWith("interaction_") || callName === "ask_question")) {
          const effectiveToolId = toolId || `interaction_${String(id)}`
          const requestKey = `${String(id)}:${effectiveToolId}`
          if (questions.has(requestKey)) return
          questions.add(requestKey)
          const embeddedQuestion = text(array(trackedBefore?.input.questions)[0]?.question)
          const question = text(call.title) || embeddedQuestion || "Choose an option."
          const selectable = options
            .map(option => {
              const optionId = text(option.optionId)
              const label = text(option.name) || optionId
              return optionId && label ? { optionId, label } : null
            })
            .filter((item): item is { optionId: string; label: string } => item !== null)
          const tool = normalizeToolCall({
            toolName: "AskUserQuestion",
            toolId: effectiveToolId,
            input: {
              questions: [{
                id: effectiveToolId,
                question,
                header: "Question",
                allowCustomAnswer: false,
                multiSelect: false,
                options: selectable.map(option => ({ label: option.label })),
              }],
            },
          }) as HarnessToolRequest["tool"]
          questionQueue = questionQueue.then(async () => {
            if (finished) {
              respondCancelled(id)
              return
            }
            if (!selectable.length || !args.onToolRequest) {
              if (!tools.get(effectiveToolId)?.emitted) {
                flushAssistant()
                tools.set(effectiveToolId, { name: "AskUserQuestion", input: tool.input as unknown as JsonObject, acp: {}, emitted: true, result: true })
                transcript({ kind: "tool_call", tool })
                transcript({
                  kind: "tool_result",
                  toolId: effectiveToolId,
                  isError: true,
                  content: !selectable.length
                    ? `Interactive question dismissed: ${this.label} provided no selectable options.`
                    : "Interactive question dismissed: user input is unavailable for this turn.",
                })
              }
              try { chat.connection.respond(id, { outcome: { outcome: "cancelled" } }) } catch { finalize(`${this.label} permission reply failed`, true) }
              return
            }
            let trackedQuestion = tools.get(effectiveToolId)
            if (!trackedQuestion?.emitted) {
              flushAssistant()
              trackedQuestion = { name: "AskUserQuestion", input: tool.input as unknown as JsonObject, acp: {}, emitted: true, result: false }
              tools.set(effectiveToolId, trackedQuestion)
              transcript({ kind: "tool_call", tool })
            }
            const emitQuestionError = (message: string) => {
              if (trackedQuestion && !trackedQuestion.result && !finished) {
                trackedQuestion.result = true
                transcript({ kind: "tool_result", toolId: effectiveToolId, isError: true, content: message })
              }
            }
            try {
              const response = record(await args.onToolRequest({ tool }))
              if (finished) {
                respondCancelled(id)
                return
              }
              if (response.discarded === true) {
                if (trackedQuestion) trackedQuestion.result = true
                chat.connection.respond(id, { outcome: { outcome: "cancelled" } })
                return
              }
              if (response.error || response.cancelled) {
                emitQuestionError(text(response.error) || "Interactive question cancelled")
                chat.connection.respond(id, { outcome: { outcome: "cancelled" } })
                return
              }
              // Coordinator respondTool already persisted tool_result for answered prompts.
              if (trackedQuestion) trackedQuestion.result = true
              const raw = record(response.answers ?? response)
              const firstEntry = Object.values(raw)[0]
              const candidateAnswer = record(raw[effectiveToolId]).answers ?? raw[effectiveToolId] ?? record(raw[question]).answers ?? raw[question] ?? record(firstEntry).answers ?? firstEntry
              const value = Array.isArray(candidateAnswer) ? text(candidateAnswer[0]) : text(candidateAnswer)
              const chosen = selectable.find(candidate => candidate.label === value) ?? selectable.find(candidate => candidate.optionId === value)
              if (!chosen || args.isPolicyCurrent?.() === false) {
                chat.connection.respond(id, { outcome: { outcome: "cancelled" } })
                return
              }
              chat.connection.respond(id, { outcome: { outcome: "selected", optionId: chosen.optionId } })
            } catch (error) {
              emitQuestionError(error instanceof Error ? error.message : "Interactive question failed")
              if (!finished) {
                try { chat.connection.respond(id, { outcome: { outcome: "cancelled" } }) } catch { finalize(`${this.label} permission reply failed`, true) }
              } else {
                respondCancelled(id)
              }
            }
          })
          return
        }
        flushAssistant()
        if (toolId && trackedBefore) {
          if (trackedBefore.name !== "ask_question" && (Object.keys(trackedBefore.input).length > 0 || trackedBefore.name !== "unknown")) {
            emitTrackedCall(toolId, trackedBefore)
          }
        }
        const allowed = await permissionOutcome(id, request, trackedBefore)
        // The tracked call may have reached a terminal state or the turn may
        // have been aborted while the host was deciding; a late approval must
        // not resurrect it.
        if (finished || args.signal?.aborted || trackedBefore?.result) {
          respondCancelled(id)
          return
        }
        const current = args.isPolicyCurrent?.() ?? true
        const approve = allowed && current
        // Never escalate a one-time approval to persistent allow_always scope.
        // When no allow_once option exists, deny/cancel the request instead.
        const option = approve
          ? options.find(candidate => candidate.kind === "allow_once" && text(candidate.optionId))
            ?? options.find(candidate => candidate.kind === "reject_once" && text(candidate.optionId))
          : options.find(candidate => candidate.kind === "reject_once" && text(candidate.optionId))
        if ((!approve || option?.kind !== "allow_once") && toolId) {
          const tracked = tools.get(toolId)
          if (tracked && !tracked.result) {
            emitTrackedCall(toolId, tracked)
            tracked.result = true
            transcript({ kind: "tool_result", toolId, isError: true, content: `${this.label} permission rejected` })
          }
        }
        if (option) chat.connection.respond(id, { outcome: { outcome: "selected", optionId: text(option.optionId) } })
        else chat.connection.respond(id, { outcome: { outcome: "cancelled" } })
      } catch {
        try { chat.connection.respond(id, { outcome: { outcome: "cancelled" } }) } catch { finalize(`${this.label} permission reply failed`, true) }
      }
    }
    const notification = (method: string, params: JsonObject) => {
      if (finished || method !== "session/update" || text(params.sessionId) !== sessionId) return
      const update = record(params.update)
      switch (text(update.sessionUpdate)) {
        case "agent_message_chunk": {
          const delta = text(record(update.content).text)
          if (delta) {
            assistant += delta
            queue.push({ type: "assistant_delta", itemId: currentItemId, delta })
          }
          break
        }
        case "tool_call":
        case "tool_call_update": emitTool(update); break
        case "plan":
        case "plan_update": {
          const payload = record(update.plan ?? update)
          const planId = text(payload.planId) || text(update.planId) || "plan"
          const entries = array(payload.entries ?? update.entries)
          const markdown = text(payload.content ?? update.content) || renderPlan(entries)
          // ACP replaces the entire plan, including empty checklists. Keep the
          // remaining plans in update order, not original creation order.
          planMarkdown.delete(planId)
          if (markdown.trim()) planMarkdown.set(planId, markdown)
          if (entries.length) {
            const todos = entries.map(item => ({
              content: text(item.content),
              status: text(item.status) === "completed" ? "completed" : text(item.status) === "in_progress" ? "in_progress" : "pending",
              activeForm: text(item.content),
            })).filter(item => item.content)
            if (todos.length) {
              flushAssistant()
              const toolId = `antigravity-plan-${planId}-${++planSequence}`
              transcript({ kind: "tool_call", tool: normalizeToolCall({ toolName: "TodoWrite", toolId, input: { todos } }) })
            }
          }
          break
        }
        case "plan_removed": {
          const planId = text(update.planId) || "plan"
          planMarkdown.delete(planId)
          break
        }
        case "usage_update": {
          const used = typeof update.used === "number" ? update.used : 0
          const size = typeof update.size === "number" ? update.size : undefined
          if (used > 0) {
            contextUsage = { usedTokens: used, maxTokens: size }
            transcript({ kind: "context_window_updated", usage: { ...contextUsage, compactsAutomatically: true } })
          }
          break
        }
      }
    }
    const abort = (): Promise<void> => {
      if (aborting) return aborting
      if (finished) return this.interruptions.get(args.chatId) ?? this.stopping.get(args.chatId) ?? Promise.resolve()
      cancelRequested = true
      finalize("", false, true)
      let tracked!: Promise<void>
      tracked = (async () => {
        if (!chat.connection.isClosed) {
          try { chat.connection.notify("session/cancel", { sessionId }) } catch {}
          if (!chat.connection.exited) {
            await boundedWait(Promise.race([promptSettled, chat.connection.closedPromise]), CANCEL_GRACE_MS)
          }
        }
        await this.retire(args.chatId, chat)
      })().finally(() => {
        if (this.interruptions.get(args.chatId) === tracked) this.interruptions.delete(args.chatId)
      })
      aborting = tracked
      this.interruptions.set(args.chatId, tracked)
      void tracked.catch(() => {})
      return tracked
    }
    const onAbort = () => { void abort() }
    chat.turn = {
      sessionId,
      promptSettled,
      notification,
      form: async ({ id, sessionId: sid, message, signal }) => {
        if (sid !== sessionId || finished || signal.aborted || args.isPolicyCurrent?.() === false || !args.onPermissionRequest) return false
        const approved = await args.onPermissionRequest({ id, sessionId: sid }, { name: "OMP file write", input: { message } })
        return approved === true && !finished && !signal.aborted && args.isPolicyCurrent?.() !== false
      },
      serverRequest: (id, method, params) => {
        if (method === "session/request_permission") {
          if (params.sessionId !== sessionId) respondCancelled(id)
          else void answerPermission(id, params)
        } else try { chat.connection.respondError(id, -32601, `Method not found: ${method}`) } catch {}
      },
      fail: message => finalize(isLocalAcpProvider(this.engine) ? `${this.label} connection failed` : message, true),
      cancel: () => finalize("", false, true),
    }
    args.signal?.addEventListener("abort", onAbort, { once: true })
    if (args.signal?.aborted || this.disposed || chat.closed || cancelRequested || finished) {
      resolvePromptSettled()
      await abort()
      args.signal?.throwIfAborted()
      throw new Error(`${this.label} start cancelled`)
    }
    if (args.isPolicyCurrent?.() === false) {
      resolvePromptSettled()
      await abort()
      throw new Error("Stale execution policy turn")
    }
    queue.push({ type: "session_token", sessionToken: sessionId })
    transcript({ kind: "system_init", provider: this.engine, model: confirmedModel || "default", tools: this.engine === "antigravity" ? ["Read", "Bash", "Edit", "Write", "Grep", "Glob"] : [], agents: [], slashCommands: [...chat.commands.keys()], mcpServers: [] })
    const trimmedContent = args.content.trimStart()
    const isSlashCommand = Boolean(args.nativeCommand) || /^\/[A-Za-z][\w:.-]*(?:\s|$)/.test(trimmedContent)
    // ACP slash commands must lead the prompt; keep the command in its own
    // leading text block and deliver working memory after it instead of prefixing.
    const promptBlocks = args.memoryContext
      ? isSlashCommand
        ? [{ type: "text", text: trimmedContent }, { type: "text", text: args.memoryContext }]
        : [{ type: "text", text: `${args.memoryContext}\n\n${args.content}` }]
      : [{ type: "text", text: isSlashCommand ? trimmedContent : args.content }]
    if (!finished && !cancelRequested && !args.signal?.aborted) {
      void chat.connection.request("session/prompt", { sessionId, prompt: promptBlocks }, 24 * 60 * 60_000)
        .then(async result => {
          resolvePromptSettled()
          if (finished) return
          flushAssistant()
          const stop = text(result.stopReason)
          const cancelled = stop === "cancelled" || cancelRequested
          const usage = record(result.usage)
          const total = typeof usage.totalTokens === "number" ? usage.totalTokens : 0
          if (total > 0) {
            // Per-prompt accounting can span several model calls. It must not
            // replace the agent's measurement of the live context window.
            const usedTokens = contextUsage?.usedTokens ?? total
            transcript({ kind: "context_window_updated", usage: {
              usedTokens, maxTokens: contextUsage?.maxTokens, totalProcessedTokens: total,
              inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : undefined,
              outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : undefined,
              cachedInputTokens: typeof usage.cachedReadTokens === "number" ? usage.cachedReadTokens : undefined,
              reasoningOutputTokens: typeof usage.thoughtTokens === "number" ? usage.thoughtTokens : undefined,
              lastUsedTokens: usedTokens, compactsAutomatically: true,
            } })
          }
          if (cancelled) return finalize("", false, true)
          if (stop !== "end_turn") {
            const reason = stop === "max_tokens" ? "reached the token limit"
              : stop === "max_turn_requests" ? "reached the model request limit"
              : stop === "refusal" ? "refused to continue"
              : isLocalAcpProvider(this.engine) ? "stopped unexpectedly"
              : `stopped unexpectedly (${stop || "missing stop reason"})`
            return finalize(`${this.label} ${reason}.`, true)
          }
          let latestPlanText = ""
          if (args.planMode) for (const markdown of planMarkdown.values()) latestPlanText = markdown
          if (latestPlanText && args.onToolRequest) {
            const tool = normalizeToolCall({
              toolName: "ExitPlanMode",
              toolId: `${sessionId}:exit-plan:${crypto.randomUUID().slice(0, 8)}`,
              input: { plan: latestPlanText },
            }) as HarnessToolRequest["tool"]
            transcript({ kind: "tool_call", tool })
            const response = record(await args.onToolRequest({ tool }).catch(error => ({
              cancelled: true,
              error: error instanceof Error ? error.message : String(error),
            })))
            if (finished) return
            if (!response.cancelled && !response.error && !response.discarded) {
              // Handoff to coordinator postToolFollowUp without emitting a premature
              // terminal result entry (matches codex-app-server.ts ExitPlanMode contract).
              finished = true
              args.signal?.removeEventListener("abort", onAbort)
              if (chat.turn?.sessionId === sessionId) chat.turn = undefined
              queue.finish()
              return
            }
            finalize(text(response.error), Boolean(response.error), Boolean(response.cancelled || response.discarded))
            return
          }
          finalize()
        })
        .catch(error => {
          resolvePromptSettled()
          finalize(!isLocalAcpProvider(this.engine) && error instanceof Error ? error.message : `${this.label} prompt failed`, true)
          // A prompt whose reply boundary was lost (timeout, abort) leaves the
          // session quarantined; retire so a retry opens a fresh connection.
          if (chat.connection.requiresReconnect(sessionId)) void this.retire(args.chatId, chat)
        })
    } else {
      resolvePromptSettled()
    }
    return { provider: this.engine, stream: queue, interrupt: abort, close: () => { if (!finished) void abort() } }
  }
}

/** The Antigravity dialect of the shared ACP session manager. */
export class AntigravityAgentManager extends AcpAgentManager {
  constructor(spawnProcess: typeof spawn = spawn) { super("antigravity", spawnProcess) }
}
