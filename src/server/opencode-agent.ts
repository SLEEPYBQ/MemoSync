import type { PrepareNativeContext, PreparedNativeContext } from "./context-compiler"
import { realpath } from 'node:fs/promises'
import { createOpencodeCommandRuntime } from './native-command-drivers'
import type { NativeCommandRuntime } from './command-registry'
import { createHash } from 'node:crypto'
import type { OpencodeClient, Event, Part, PermissionRequest } from '@opencode-ai/sdk/v2/client'
import type { TranscriptEntry } from '../shared/types'
import { normalizeToolCall } from '../shared/tools'
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from './harness-types'
import { resolveEngineRuntime, type EngineRuntime } from './model-access/runtime'
import { startOpencodeServer, OPENCODE_BRANCH_AGENT, type OpencodeServer } from './opencode-server'
import { createOpencodeMemoryMcp, type OpencodeMemoryDispatch } from './memory/opencode-adapter'
import type { MemoryToolSpec } from './memory/tools'
import type { OpencodeParentLaunch } from './memory/parent-launch'
import { createOpencodeHostPlugin } from './opencode-host-actions'
import { OpencodeV2Client, usesOpencodeV2, type OpencodeV2Model } from './opencode-v2'
import { readOpencodeEvents } from './opencode-events'
import { isHostActionTool } from './host-actions'
import type { HostNativeToolContext } from '../shared/host-actions'

let sdk: Promise<typeof import('@opencode-ai/sdk/v2/client')> | undefined
const loadSdk = () => sdk ??= import('@opencode-ai/sdk/v2/client')
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
type EntryInput = TranscriptEntry extends infer T ? T extends TranscriptEntry ? Omit<T, '_id' | 'createdAt'> : never : never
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

/** Claude-style names/inputs preserve the engine's callID as the audit toolId. */
export function translateOpencodeTool(rawName: string, args: Record<string, unknown>): { toolName: string; input: Record<string, unknown> } {
  if (rawName.startsWith('memosync_')) return { toolName: `mcp__memory__${rawName.slice(9)}`, input: args }
  switch (rawName) {
    case 'read': return { toolName: 'Read', input: { file_path: args.filePath ?? '', offset: args.offset, limit: args.limit } }
    case 'bash': return { toolName: 'Bash', input: { ...args, command: args.command ?? '', timeout: args.timeout } }
    case 'edit': return { toolName: 'Edit', input: { file_path: args.filePath ?? '', old_string: args.oldString ?? '', new_string: args.newString ?? '', replace_all: args.replaceAll } }
    case 'write': return { toolName: 'Write', input: { file_path: args.filePath ?? '', content: args.content ?? '' } }
    case 'grep': return { toolName: 'Grep', input: { ...args, glob: args.include } }
    case 'glob': return { toolName: 'Glob', input: args }
    case 'list': return { toolName: 'Glob', input: { ...args, pattern: `${String(args.path || '.').replace(/\/$/, '')}/*` } }
    case 'webfetch': return { toolName: 'WebFetch', input: args }
    case 'websearch': return { toolName: 'WebSearch', input: args }
    case 'todowrite': return { toolName: 'TodoWrite', input: args }
    case 'task': return { toolName: 'Task', input: { ...args, subagent_type: args.subagent_type ?? 'general' } }
    case 'question': return { toolName: 'AskUserQuestion', input: { questions: Array.isArray(args.questions) ? args.questions.map(q => ({ ...record(q), multiSelect: record(q).multiple === true })) : [] } }
    default: return { toolName: rawName, input: args }
  }
}

/** Stable across turns; selected memories belong to the current prompt parts. */
export const OPENCODE_SYSTEM_PROMPT = "Use the memory context supplied with the current user message for that turn. Earlier memory blocks are historical snapshots and may have been updated."

export interface StartOpencodeTurnArgs {
  prepareContext?: PrepareNativeContext
  chatId: string
  cwd: string
  content: string
  model: string
  runtime?: EngineRuntime
  /** Stable host instructions, also retained by memory-analysis forks. */
  systemPrompt?: string
  /** Current memory selection/reminders; appended to native conversation history. */
  memoryContext?: string
  sessionToken?: string | null
  forkSession?: boolean
  signal?: AbortSignal
  memorySpecs?: MemoryToolSpec[]
  memoryDispatch?: OpencodeMemoryDispatch
  executionPolicy?: Extract<import('../shared/harness-capabilities').NativeExecutionPolicy, { engine: 'opencode' }>
  isPolicyCurrent?: () => boolean
  onExecutionPolicyApplied?: (nativeSessionId?: string) => Promise<void>
  onToolRequest?: (request: HarnessToolRequest) => Promise<unknown>
  onPermissionRequest?: (request: PermissionRequest, tool?: { name: string; input: Record<string, unknown> }) => Promise<boolean>
  agent?: 'memosync-branch'
  onLaunch?: (launch: OpencodeParentLaunch) => void
}

interface ChatServer {
  commandRuntime?: NativeCommandRuntime
  sessionID?: string
  key: string
  runtime: EngineRuntime
  server: OpencodeServer
  client: OpencodeClient | OpencodeV2Client
  memorySpecs?: MemoryToolSpec[]
  mcp?: ReturnType<typeof createOpencodeMemoryMcp>
  hostPlugin?: Awaited<ReturnType<typeof createOpencodeHostPlugin>>
  instance: string
  controller: AbortController
  turn?: { sessionID: string; handle(event: Event): void; fail(message: string): void; cancel(): void }
  initializing?: { controller: AbortController; done: Promise<void> }
  retiredMessages: Set<string>
  closed: boolean
}

function opencodeModel(runtime: EngineRuntime): OpencodeV2Model | undefined {
  if (runtime.connectionId) return { providerID: 'memosync', modelID: runtime.model }
  const slash = runtime.model.indexOf('/')
  return slash > 0 ? { providerID: runtime.model.slice(0, slash), modelID: runtime.model.slice(slash + 1) } : undefined
}

function errorMessage(error: unknown): string {
  const value = record(error), data = record(value.data)
  // Never stringify provider errors: responseHeaders/body may contain credentials.
  return [typeof value.name === 'string' ? value.name : 'OpenCodeError', typeof data.message === 'string' ? data.message : 'OpenCode turn failed'].join(': ')
}

export class OpencodeAgentManager {
  private chats = new Map<string, ChatServer>()
  private pending = new Map<string, { promise: Promise<ChatServer>; controller: AbortController }>()
  private generations = new Map<string, number>()
  private interruptions = new Map<string, Promise<void>>()
  private stopping = new Map<string, Promise<void>>()
  private disposed = false

  constructor(private readonly startServer = startOpencodeServer) {}

  private async stop(chat: ChatServer) {
    if (chat.closed) return
    chat.closed = true
    chat.turn?.cancel(); chat.initializing?.controller.abort(); chat.controller.abort(); chat.mcp?.close()
    // An analysis session may already exist without having reached its caller.
    // Keep the server alive until initialization has deleted that orphan.
    await chat.initializing?.done
    try { await chat.server.close() } finally { await chat.hostPlugin?.close() }
  }
  getCommandRuntime(chatId: string): NativeCommandRuntime | undefined {
    const chat = this.chats.get(chatId)
    if (!chat?.sessionID || chat.closed) return undefined
    return chat.commandRuntime ??= createOpencodeCommandRuntime({ client: chat.client, session: () => chat.sessionID!,
      version: chat.runtime.executable.version ?? 'unknown', alive: () => !chat.closed && this.chats.get(chatId) === chat,
      model: () => opencodeModel(chat.runtime) })
  }
  hasSession(chatId: string) { return Boolean(this.chats.get(chatId) && !this.chats.get(chatId)!.closed) }
  hasPendingWork(chatId: string) { const chat = this.chats.get(chatId); return this.pending.has(chatId) || Boolean(chat?.turn || chat?.initializing) }
  private retireServer(chatId: string, chat: ChatServer) {
    if (this.chats.get(chatId) !== chat) return this.stopping.get(chatId)
    this.chats.delete(chatId)
    const stopping = this.stop(chat)
    this.stopping.set(chatId, stopping)
    void stopping.finally(() => { if (this.stopping.get(chatId) === stopping) this.stopping.delete(chatId) }).catch(() => {})
    return stopping
  }
  async closeChat(chatId: string): Promise<void> {
    this.generations.set(chatId, (this.generations.get(chatId) ?? 0) + 1)
    const pending = this.pending.get(chatId)
    pending?.controller.abort()
    const chat = this.chats.get(chatId)
    // An aborted launch rejects only AFTER its process cleanup. A transport
    // already detached by an exit/interrupt still belongs to this chat too.
    await Promise.all([pending?.promise.catch(() => {}), this.interruptions.get(chatId),
      chat ? this.retireServer(chatId, chat) : this.stopping.get(chatId)])
  }
  async dispose(): Promise<void> {
    this.disposed = true
    const ids = new Set([...this.chats.keys(), ...this.pending.keys(), ...this.interruptions.keys(), ...this.stopping.keys()])
    await Promise.allSettled([...ids].map(id => this.closeChat(id)))
  }
  /** Analysis-only cleanup is awaited before its process group is closed. */
  async deleteSession(chatId: string, sessionToken: string, launch?: Pick<StartOpencodeTurnArgs, 'cwd' | 'runtime' | 'model' | 'agent'>): Promise<void> {
    await Promise.all([this.interruptions.get(chatId), this.stopping.get(chatId)])
    let chat = this.chats.get(chatId)
    if ((!chat || chat.closed) && launch?.runtime) {
      chat = await this.ensureServer({ ...launch, chatId, content: '' }, launch.runtime)
    }
    if (!chat || chat.closed) throw new Error('OpenCode analysis session cleanup unavailable')
    if (chat && !chat.closed) {
      const result = await chat.client.session.delete({ sessionID: sessionToken }, { signal: AbortSignal.timeout(3000) })
      if (result.error) throw new Error('Unable to delete OpenCode analysis session')
    }
  }

  private async ensureServer(args: StartOpencodeTurnArgs, runtime: EngineRuntime): Promise<ChatServer> {
    const v2 = usesOpencodeV2(runtime.executable.version)
    // The 2.5.1 transport has no host-plugin channel; host-action tools stay off its inventory.
    const specs = v2 ? args.memorySpecs?.filter(spec => !isHostActionTool(spec.name)) : args.memorySpecs
    const key = createHash('sha256').update(JSON.stringify([args.cwd, runtime, args.agent, args.executionPolicy, (specs ?? []).map(s => [s.name, s.description, s.schema]), v2 ? (args.systemPrompt ?? OPENCODE_SYSTEM_PROMPT) : ''])).digest('hex')
    const previous = this.chats.get(args.chatId)
    if (previous?.key === key && !previous.closed) return previous
    const generation = this.generations.get(args.chatId) ?? 0
    if (previous) await this.retireServer(args.chatId, previous)
    const mcp = !args.agent && specs?.length ? createOpencodeMemoryMcp(specs) : undefined
    let server: OpencodeServer | undefined
    let registered: ChatServer | undefined
    let hostPlugin: ChatServer['hostPlugin']
    try {
      if (mcp && !v2 && specs?.some(spec => isHostActionTool(spec.name))) hostPlugin = await createOpencodeHostPlugin(mcp.nativeConfig)
      const { createOpencodeClient } = await loadSdk()
      server = await this.startServer({ executable: runtime.executable.path!, cwd: args.cwd, env: runtime.env, signal: args.signal,
        version: runtime.executable.version, systemPrompt: args.systemPrompt ?? OPENCODE_SYSTEM_PROMPT,
        config: { ...runtime.opencodeConfig, permission: { '*': args.executionPolicy?.permission ?? 'allow' },
          agent: { 'memosync-branch': OPENCODE_BRANCH_AGENT }, ...(mcp ? { mcp: { memosync: mcp.config } } : {}),
          ...(hostPlugin ? { plugin: [...Array.isArray(runtime.opencodeConfig?.plugin) ? runtime.opencodeConfig.plugin : [], hostPlugin.url] } : {}),
        },
      })
      const controller = new AbortController()
      const client = server.v2
        ? new OpencodeV2Client(server, args.cwd, controller.signal)
        : createOpencodeClient({ baseUrl: server.url, directory: args.cwd, headers: { Authorization: server.authorization } })
      const chat: ChatServer = { key, runtime, server, client, memorySpecs: specs, mcp, hostPlugin, instance: crypto.randomUUID(), controller, retiredMessages: new Set(), closed: false }
      if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) throw new Error('OpenCode start cancelled')
      this.chats.set(args.chatId, chat)
      registered = chat
      server.child.once('exit', () => {
        if (!chat.closed) { chat.turn?.fail('OpenCode server exited during the turn'); this.retireServer(args.chatId, chat) }
      })
      // SDK streams are lazy: wait for the server.connected event before prompting.
      let readyResolve!: () => void, readyReject!: (error: Error) => void
      const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
      // Attach before subscribing: cancellation can arrive while native plugin
      // initialization is still holding the first event-stream response.
      const abortStartup = () => { readyReject(new Error('OpenCode start cancelled')); controller.abort() }
      args.signal?.addEventListener('abort', abortStartup, { once: true })
      void ready.catch(() => {})
      const fail = () => {
        if (chat.closed) return
        readyReject(new Error('OpenCode event stream disconnected'))
        chat.turn?.fail('OpenCode event stream disconnected')
        this.retireServer(args.chatId, chat)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        if (args.signal?.aborted) abortStartup()
        void (async () => {
          try {
            for await (const event of readOpencodeEvents(server!.url, args.cwd, server!.authorization, controller.signal, client instanceof OpencodeV2Client ? client.events : undefined)) {
              if (event.type === 'server.connected') readyResolve()
              chat.turn?.handle(event)
            }
          }
          catch { /* transport details cannot escape */ }
          finally { fail() }
        })()
        // The first native plugin load may install OpenCode's own plugin API.
        await Promise.race([ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('OpenCode event stream unavailable')), hostPlugin ? 60_000 : 5_000) })])
      } finally { clearTimeout(timer); args.signal?.removeEventListener('abort', abortStartup) }
      // 2.5.1 registers configured agents only after its plugins settle.
      if (client instanceof OpencodeV2Client) await client.ready(args.signal)
      return chat
    } catch (error) {
      if (registered) await this.retireServer(args.chatId, registered)
      else {
        mcp?.close()
        try { await server?.close() } finally { await hostPlugin?.close() }
      }
      throw error
    }
  }

  /** Create/resume the native session and its tools without submitting model work. */
  async prepareSession(args: Omit<StartOpencodeTurnArgs, 'content'>): Promise<string> {
    const prepared = await this.initializeSession({ ...args, content: '' }, true)
    return prepared.sessionID
  }

  private async initializeSession(args: StartOpencodeTurnArgs, prepareOnly = false) {
    const generation = this.generations.get(args.chatId) ?? 0
    args = { ...args, cwd: await realpath(args.cwd) }
    args.signal?.throwIfAborted()
    if (this.disposed) throw new Error('OpenCode manager disposed')
    const runtime = args.runtime ?? await resolveEngineRuntime({ engine: 'opencode', model: args.model })
    if (runtime.engine !== 'opencode') throw new Error('engine-runtime-mismatch')
    await Promise.all([this.interruptions.get(args.chatId), this.stopping.get(args.chatId)])
    args.signal?.throwIfAborted()
    if (this.disposed || generation !== (this.generations.get(args.chatId) ?? 0)) throw new Error('OpenCode start cancelled')
    if (this.pending.has(args.chatId)) throw new Error('OpenCode chat is starting')
    const controller = new AbortController()
    const signalForStart = args.signal ? AbortSignal.any([args.signal, controller.signal]) : controller.signal
    const pending = { controller, promise: this.ensureServer({ ...args, signal: signalForStart }, runtime) }
    this.pending.set(args.chatId, pending)
    let chat: ChatServer
    try { chat = await pending.promise } finally { this.pending.delete(args.chatId) }
    controller.signal.throwIfAborted()
    args.signal?.throwIfAborted()
    if (this.disposed || chat.closed) throw new Error('OpenCode start cancelled')
    if (chat.turn || chat.initializing) throw new Error('OpenCode chat is already running')
    chat.mcp?.setDispatch()
    const systemPrompt = args.systemPrompt ?? OPENCODE_SYSTEM_PROMPT
    args.onLaunch?.({ provider: 'opencode', options: { model: runtime.model, runtime, systemPrompt, memorySpecs: chat.memorySpecs } })
    let initialized!: () => void
    const initialization = { controller: new AbortController(), done: new Promise<void>(resolve => { initialized = resolve }) }
    chat.initializing = initialization
    const signal = AbortSignal.any([initialization.controller.signal, AbortSignal.timeout(10_000), ...(args.signal ? [args.signal] : [])])
    const options = { signal }
    let sessionID = args.sessionToken || (args.forkSession ? '' : chat.sessionID) || '', unclaimedAnalysisSession = ''
    let prepared: PreparedNativeContext | undefined, syntheticId: string | undefined
    const nativeCommand = args.content.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
    try {
      if (args.forkSession && sessionID) {
        const response = await chat.client.session.fork({ sessionID }, options)
        sessionID = response.data?.id || ''
        if (chat.client instanceof OpencodeV2Client && sessionID === args.sessionToken) throw new Error('OpenCode fork returned the parent session')
        if ((args.agent || prepareOnly) && sessionID !== args.sessionToken) unclaimedAnalysisSession = sessionID
      } else if (!sessionID) {
        const response = await chat.client.session.create({ title: args.agent ? 'MemoSync memory analysis' : 'MemoSync' }, options)
        sessionID = response.data?.id || ''
        if (args.agent || prepareOnly) unclaimedAnalysisSession = sessionID
      }
      if (!sessionID) throw new Error('OpenCode did not return a session identifier')
      if (chat.client instanceof OpencodeV2Client) {
        // Model, agent and permissions must be confirmed before any prompt is
        // admitted, especially after a fork inherited the parent's policy.
        if (args.isPolicyCurrent?.() === false) throw new Error('Stale execution policy turn')
        await chat.client.configure(sessionID, opencodeModel(runtime), Boolean(args.agent), args.executionPolicy?.permission, options)
        signal.throwIfAborted()
        if (args.isPolicyCurrent?.() === false) throw new Error('Stale execution policy acknowledgement')
        if (args.executionPolicy) await args.onExecutionPolicyApplied?.(sessionID)
      } else if (args.executionPolicy) {
        const action = args.executionPolicy.permission
        const read = await chat.client.session.get({ sessionID }, { ...options, throwOnError: true })
        if (read.data?.id !== sessionID) throw new Error('OpenCode did not confirm the requested session')
        // 1.19.5 appends rather than replacing. Only identical wildcards are
        // unambiguous; never infer which of conflicting rules takes precedence.
        const confirmed = (session: typeof read.data) => session?.id === sessionID
          && Array.isArray(session.permission) && session.permission.length > 0
          && session.permission.every(rule => rule.permission === '*' && rule.pattern === '*' && rule.action === action)
        if (!confirmed(read.data)) {
          // A failed switch must leave the previous policy usable. This release
          // can append a wildcard but cannot replace existing session rules.
          if (runtime.executable.version === '1.19.5' && read.data.permission?.length) {
            throw new Error('OpenCode did not confirm the requested permission change. Use the previous policy for this session or start a new chat.')
          }
          if (args.isPolicyCurrent?.() === false) throw new Error('Stale execution policy turn')
          const updated = await chat.client.session.update({ sessionID, permission: [{ permission: '*', pattern: '*', action }] }, { ...options, throwOnError: true })
          if (!confirmed(updated.data)) throw new Error('OpenCode did not confirm the requested session permission rules')
        }
        signal.throwIfAborted()
        if (args.isPolicyCurrent?.() === false) throw new Error('Stale execution policy acknowledgement')
        await args.onExecutionPolicyApplied?.(sessionID)
      }
      chat.sessionID = sessionID
      const native = this.getCommandRuntime(args.chatId)!
      prepared = prepareOnly ? undefined : args.prepareContext?.({ nativeSession: native.session, nativeInstance: native.instance, version: native.version })
      if (!(chat.client instanceof OpencodeV2Client)) {
        if (prepared?.text) {
          await chat.client.session.prompt({ sessionID, noReply: true, parts: [{ type: 'text', text: prepared.text }] }, { ...options, throwOnError: true })
          signal.throwIfAborted()
        }
        // Commands have no prompt parts; admit this turn's memory through the native noReply API first.
        if (args.memoryContext && nativeCommand) {
          await chat.client.session.prompt({ sessionID, noReply: true, parts: [{ type: 'text', text: args.memoryContext }] }, { ...options, throwOnError: true })
        }
      }
      // Fork copies can emit old message events after the fork HTTP response.
      // Snapshot their IDs before prompting, so inherited text cannot become this
      // turn's answer when a denied read ends the prompt without new text.
      const history = await chat.client.session.messages({ sessionID }, options)
      if (history.error) throw new Error('Unable to read OpenCode session history')
      for (const message of history.data ?? []) chat.retiredMessages.add(message.info.id)
      signal.throwIfAborted()
      if (this.disposed || chat.closed) throw new Error('OpenCode start cancelled')
      if (chat.client instanceof OpencodeV2Client && nativeCommand) {
        // Prompt turns fold everything into the admitted user text; commands
        // have no parts, so their context goes through one discardable
        // synthetic, queued only after the history read has succeeded.
        if (args.isPolicyCurrent?.() === false) throw new Error('Stale execution policy turn')
        const text = [prepared?.text, args.memoryContext].filter((v): v is string => Boolean(v)).join('\n\n')
        if (text) {
          syntheticId = 'msg_' + crypto.randomUUID().replaceAll('-', '')
          await chat.client.session.prompt({ sessionID, noReply: true, messageID: syntheticId, parts: [{ type: 'text', text }] }, { ...options, throwOnError: true })
        }
        signal.throwIfAborted()
      }
    } catch (error) {
      // A failed v2 command leaves only its own pending inbox item to remove.
      if (syntheticId && chat.client instanceof OpencodeV2Client) await chat.client.discardPending(sessionID, syntheticId)
      if (unclaimedAnalysisSession) {
        try {
          await chat.client.session.delete({ sessionID: unclaimedAnalysisSession }, { signal: AbortSignal.timeout(3000), throwOnError: true })
        } catch { throw new Error('Unable to delete uninitialized OpenCode analysis session', { cause: error }) }
      }
      throw error
    } finally {
      if (chat.initializing === initialization) chat.initializing = undefined
      initialized()
    }
    return { chat, runtime, sessionID, systemPrompt, prepared, nativeCommand, syntheticId }
  }

  async startTurn(args: StartOpencodeTurnArgs): Promise<HarnessTurn> {
    const { chat, runtime, sessionID, systemPrompt, prepared, nativeCommand, syntheticId } = await this.initializeSession(args)
    const queue = new Queue<HarnessEvent>()
    const started = Date.now()
    const promptID = `msg_${Date.now().toString(16)}${crypto.randomUUID().replaceAll('-', '')}`
    let finished = false, cancelled = false, output = false, lastError = '', cost = 0
    // For prompt_async, an SSE echo (even idle) can precede an HTTP rejection.
    // Only the blocking command API needs the correlated input echo as a receipt.
    // 2.5.1 acknowledges /prompt by HTTP and /command by 204 plus inbox delivery.
    let dispatchPending = !nativeCommand || chat.client instanceof OpencodeV2Client
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined
    let idlePending = false
    let acknowledged = false
    const acknowledge = () => {
      if (acknowledged || finished || cancelled || chat.closed || args.signal?.aborted || args.isPolicyCurrent?.() === false) return
      acknowledged = true
      prepared?.accepted()
    }
    const messages = new Map<string, string>()
    const parents = new Map<string, string>()
    const nativeWaiters = new Set<() => void>()
    const parts = new Map<string, Part>()
    const pendingDeltas = new Map<string, string[]>()
    const calls = new Set<string>(), results = new Set<string>(), completedParts = new Set<string>(), usages = new Set<string>()
    const questions = new Set<string>(), permissions = new Set<string>()
    let questionQueue = Promise.resolve()
    const transcript = (value: Parameters<typeof entry>[0], itemId?: string) => queue.push({ type: 'transcript', entry: entry(value), itemId })
    const finalize = (message = '', isError = false, cancel = false) => {
      if (finished) return
      finished = true
      clearTimeout(deliveryTimer)
      if (chat.client instanceof OpencodeV2Client) chat.client.events.end()
      chat.mcp?.setDispatch()
      for (const notify of nativeWaiters) notify()
      args.signal?.removeEventListener('abort', onAbort)
      for (const id of messages.keys()) chat.retiredMessages.add(id)
      if (chat.retiredMessages.size > 4096) chat.retiredMessages = new Set([...chat.retiredMessages].slice(-2048))
      if (chat.turn?.sessionID === sessionID) chat.turn = undefined
      transcript({ kind: 'result', subtype: cancel ? 'cancelled' : isError ? 'error' : 'success', isError, durationMs: Date.now() - started, result: message, ...(cost > 0 ? { costUsd: cost } : {}) })
      queue.finish()
    }
    let interrupting: Promise<void> | undefined
    const abort = (failure?: string): Promise<void> => {
      if (interrupting) return interrupting
      if (finished) return Promise.resolve()
      // Capture before finalize resets the event translator's state.
      const undeliveredPrompt = chat.client instanceof OpencodeV2Client && !nativeCommand && !chat.client.events.inputDelivered
      cancelled = true
      // Finish locally first; retire the transport before any resumed prompt.
      finalize(failure || '', Boolean(failure), !failure)
      interrupting = (async () => {
        // A rejected/aborted 2.5.1 command leaves our own synthetic inbox item
        // undelivered; remove it so a resumed prompt cannot pick it up.
        if (syntheticId && chat.client instanceof OpencodeV2Client) await chat.client.discardPending(sessionID, syntheticId)
        try { await chat.client.session.abort({ sessionID }, { signal: AbortSignal.timeout(3000), throwOnError: true }) }
        catch { /* Process teardown is the fallback for a failed abort. */ }
        // An admitted user prompt that never delivered is still pending inbox state.
        if (undeliveredPrompt && chat.client instanceof OpencodeV2Client) await chat.client.discardPending(sessionID, promptID)
        await this.retireServer(args.chatId, chat)
      })()
      this.interruptions.set(args.chatId, interrupting)
      void interrupting.finally(() => { if (this.interruptions.get(args.chatId) === interrupting) this.interruptions.delete(args.chatId) }).catch(() => {})
      return interrupting
    }
    const onAbort = () => { void abort() }
    const emitDelta = (partID: string, delta: string) => { output = true; queue.push({ type: 'assistant_delta', itemId: partID, delta }) }
    const flushDelta = (part: Part) => {
      if (part.type === 'text' && messages.get(part.messageID) === 'assistant') {
        for (const delta of pendingDeltas.get(part.id) ?? []) emitDelta(part.id, delta)
        pendingDeltas.delete(part.id)
      }
    }
    const call = (part: Extract<Part, { type: 'tool' }>) => {
      if (calls.has(part.callID)) return
      calls.add(part.callID); output = true
      const translated = translateOpencodeTool(part.tool, record(part.state.input))
      transcript({ kind: 'tool_call', tool: normalizeToolCall({ ...translated, toolId: part.callID }) })
    }
    const emitTool = (part: Part) => {
      if (part.type !== 'tool' || part.state.status === 'pending') return
      // A question becomes interactive when its queued question.asked handler
      // runs. Publishing another running question would disable that active UI.
      if (part.tool === 'question' && part.state.status === 'running') return
      call(part)
      if ((part.state.status === 'completed' || part.state.status === 'error') && !results.has(part.callID)) {
        results.add(part.callID)
        transcript({ kind: 'tool_result', toolId: part.callID, content: part.state.status === 'completed' ? part.state.output : part.state.error, isError: part.state.status === 'error' })
      }
    }
    const completeText = (part: Part) => {
      if (completedParts.has(part.id) || messages.get(part.messageID) !== 'assistant') return
      // Reasoning stays out of the transcript, as it does for Codex and Pi.
      if (part.type !== 'text' || !part.text) return
      completedParts.add(part.id); output = true
      transcript({ kind: 'assistant_text', text: part.text }, part.id)
    }
    const finishIdle = () => {
      if (finished) return
      for (const part of parts.values()) completeText(part)
      finalize(lastError || (!output ? 'OpenCode ended without assistant output' : ''), Boolean(lastError) || !output)
    }
    const handle = (event: Event) => {
      if (finished) return
      const p = record(event.properties)
      const sid = p.sessionID ?? record(p.info).sessionID ?? record(p.part).sessionID
      if (sid !== sessionID) return
      const eventMessageID = p.messageID ?? record(p.info).id ?? record(p.part).messageID ?? record(p.tool).messageID
      const messageID = typeof eventMessageID === 'string' ? eventMessageID : undefined
      if (messageID && chat.retiredMessages.has(messageID)) return
      switch (event.type) {
        case 'message.updated': {
          const info = event.properties.info
          if (nativeCommand && !(chat.client instanceof OpencodeV2Client) && (info.role === 'user' ? info.id === promptID : info.parentID === promptID)) acknowledge()
          messages.set(info.id, info.role)
          if (info.role === 'assistant') parents.set(info.id, info.parentID)
          for (const notify of nativeWaiters) notify()
          for (const part of parts.values()) if (part.messageID === info.id) { flushDelta(part); if (info.role === 'assistant') emitTool(part) }
          if (info.role === 'assistant' && info.time.completed) {
            if (info.error) lastError = errorMessage(info.error)
            if (!usages.has(info.id)) {
              usages.add(info.id); cost += info.cost || 0
              const tokens = info.tokens
              if (tokens) {
                const cacheRead = tokens.cache?.read ?? 0
                const cacheWrite = tokens.cache?.write ?? 0
                const reasoning = tokens.reasoning ?? 0
                const inputTokens = (tokens.input ?? 0) + cacheRead + cacheWrite
                const outputTokens = (tokens.output ?? 0) + reasoning
                const usedTokens = inputTokens + outputTokens
                if (usedTokens > 0) transcript({ kind: 'context_window_updated', usage: { usedTokens, inputTokens, outputTokens, cachedInputTokens: cacheRead, reasoningOutputTokens: reasoning, lastUsedTokens: usedTokens, lastInputTokens: inputTokens, lastOutputTokens: outputTokens, compactsAutomatically: true } })
              }
            }
            for (const part of parts.values()) if (part.messageID === info.id) completeText(part)
          }
          break
        }
        case 'message.part.delta': {
          const { partID, field, delta } = event.properties
          if (field !== 'text') break
          const part = parts.get(partID)
          if (part && messages.get(part.messageID) === 'assistant' && part.type === 'text') emitDelta(partID, delta)
          else if (!part || !messages.has(part.messageID)) pendingDeltas.set(partID, [...pendingDeltas.get(partID) ?? [], delta])
          break
        }
        case 'message.part.updated': {
          const part = event.properties.part
          parts.set(part.id, part); flushDelta(part)
          for (const notify of nativeWaiters) notify()
          if (messages.get(part.messageID) !== 'assistant') break
          emitTool(part)
          if (part.type === 'text' && part.time?.end) completeText(part)
          break
        }
        case 'session.error': lastError = errorMessage(event.properties.error); void abort(lastError); break
        case 'session.idle': if (dispatchPending) idlePending = true; else finishIdle(); break
        case 'session.status': {
          const status = event.properties.status
          if (status.type === 'retry' && status.attempt >= 4) {
            void abort(`OpenCode retry limit reached (${status.attempt}): ${status.message}`)
          }
          break
        }
        case 'permission.asked': {
          if (permissions.has(event.properties.id)) break
          permissions.add(event.properties.id)
          void (async () => {
            const part = [...parts.values()].find(part => part.type === 'tool' && part.callID === event.properties.tool?.callID)
            const tool = part?.type === 'tool' ? { name: part.tool, input: record(part.state.input) } : undefined
            const allowed = args.onPermissionRequest ? await args.onPermissionRequest(event.properties, tool) : false
            if (finished) return
            const current = args.isPolicyCurrent?.() ?? true
            if (!allowed && !args.agent) {
              const toolId = event.properties.tool?.callID ?? event.properties.id
              if (!results.has(toolId)) {
                results.add(toolId)
                transcript({ kind: 'tool_result', toolId, isError: true, content: `OpenCode permission rejected: ${event.properties.permission}` })
              }
            }
            const reject = !(allowed && current)
            // 2.5.1 needs the denial as corrective feedback; a bare reject interrupts the turn.
            const message = reject && chat.client instanceof OpencodeV2Client ? `OpenCode permission rejected: ${event.properties.permission}` : undefined
            await chat.client.permission.reply({ requestID: event.properties.id, reply: reject ? 'reject' : 'once', ...(message ? { message } : {}) }, { throwOnError: true, signal: AbortSignal.timeout(3000) })
          })().catch(() => { void abort('OpenCode permission reply failed') })
          break
        }
        case 'question.asked': {
          const request = event.properties, toolId = request.tool?.callID ?? request.id
          if (questions.has(request.id)) break
          questions.add(request.id)
          const translated = translateOpencodeTool('question', { questions: request.questions })
          const tool = normalizeToolCall({ ...translated, toolId }) as HarnessToolRequest['tool']
          // The host has one pending user question. Serialize through the HTTP
          // reply/reject, without blocking SSE cancellation or error events.
          questionQueue = questionQueue.then(async () => {
            if (finished) return
            if (!calls.has(toolId)) { calls.add(toolId); output = true; transcript({ kind: 'tool_call', tool }) }
            try {
              const response = args.onToolRequest ? record(await args.onToolRequest({ tool })) : {}
              if (finished) return
              const raw = response.answers ?? response
              const answers = request.questions.map((q, index) => {
                const answer = Array.isArray(raw) ? raw[index] : record(raw)[q.question] ?? record(raw)[q.header] ?? record(raw)[String(index)]
                const value = record(answer).answers ?? answer
                return Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
              })
              if (args.isPolicyCurrent?.() === false || response.error || response.cancelled || !answers.some(a => a.length)) await chat.client.question.reject({ requestID: request.id }, { throwOnError: true, signal: AbortSignal.timeout(3000) })
              else await chat.client.question.reply({ requestID: request.id, answers }, { throwOnError: true, signal: AbortSignal.timeout(3000) })
            } catch {
              if (!finished) {
                try { await chat.client.question.reject({ requestID: request.id }, { throwOnError: true, signal: AbortSignal.timeout(3000) }) }
                catch { void abort('OpenCode question reply failed') }
              }
            }
          })
          break
        }
      }
    }
    chat.sessionID = sessionID
    chat.turn = { sessionID, handle, fail: message => finalize(message, true), cancel: () => finalize('', false, true) }
    chat.mcp?.setDispatch(args.memoryDispatch, async (name, input, signal) => {
      if (input.sessionID !== sessionID || typeof input.callID !== 'string' || !input.callID) return undefined
      const find = () => [...parts.values()].find(part => part.type === 'tool' && part.callID === input.callID
        && part.tool === `memosync_${name}` && messages.get(part.messageID) === 'assistant' && parents.get(part.messageID) === promptID)
      const current = () => !finished && !chat.closed && !signal.aborted && args.isPolicyCurrent?.() !== false
      if (!find() && current()) await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); nativeWaiters.delete(check); signal.removeEventListener('abort', done); resolve() }
        const check = () => { if (!current() || find()) done() }
        const timer = setTimeout(done, 2_000)
        nativeWaiters.add(check); signal.addEventListener('abort', done, { once: true }); check()
      })
      if (!current() || !find()) return undefined
      return Object.freeze({ engineInstanceId: chat.instance, nativeSessionId: sessionID, nativeTurnId: promptID, nativeToolCallId: input.callID }) satisfies HostNativeToolContext
    })
    queue.push({ type: 'session_token', sessionToken: sessionID })
    // The 2.5.1 branch agent is permissioned down to read-only tools only.
    const inventory = chat.client instanceof OpencodeV2Client && args.agent ? ['Read', 'Grep', 'Glob']
      : ['Read', 'Bash', 'Edit', 'Write', 'Grep', 'Glob', ...(chat.memorySpecs ?? []).map(s => `mcp__memory__${s.name}`)]
    transcript({ kind: 'system_init', provider: 'opencode', model: runtime.model, tools: inventory, agents: [], slashCommands: [], mcpServers: chat.mcp ? [{ name: 'memory', status: 'connected' }] : [] })
    args.signal?.addEventListener('abort', onAbort, { once: true })
    if (args.signal?.aborted) void abort()
    const model = opencodeModel(runtime)
    if (args.isPolicyCurrent?.() === false) { await abort(); throw new Error('Stale execution policy turn') }
    const promptParts: Array<{ type: 'text'; text: string }> = []
    if (chat.client instanceof OpencodeV2Client) {
      // 2.5.1 admits manifest, memory and content as a single user text so a
      // rejected prompt never leaves an orphan synthetic behind.
      promptParts.push({ type: 'text', text: [prepared?.text, args.memoryContext, args.content].filter((v): v is string => Boolean(v)).join('\n\n') })
    } else {
      if (args.memoryContext) promptParts.push({ type: 'text', text: args.memoryContext })
      promptParts.push({ type: 'text', text: args.content })
    }
    // Correlate this turn's own admitted input before dispatching it.
    if (!cancelled && chat.client instanceof OpencodeV2Client) chat.client.events.begin(sessionID, nativeCommand ? undefined : promptID, () => {
      clearTimeout(deliveryTimer)
      if (nativeCommand && !dispatchPending) acknowledge()
    })
    if (!cancelled) void (nativeCommand
      ? chat.client.session.command({ sessionID, messageID: promptID, command: nativeCommand[1], arguments: nativeCommand[2] ?? '', agent: args.agent,
          ...(model ? { model: `${model.providerID}/${model.modelID}` } : {}) }, { signal: AbortSignal.timeout(120_000) })
      : chat.client.session.promptAsync({ sessionID, messageID: promptID, model, system: systemPrompt, agent: args.agent, parts: promptParts }, { signal: AbortSignal.timeout(10_000) }))
      .then(response => {
        if (response.error || !response.response.ok) { void abort('OpenCode prompt request failed'); return }
        dispatchPending = false
        if (chat.client instanceof OpencodeV2Client && !chat.client.events.inputDelivered && !finished) {
          // HTTP accepted a specific /prompt item, but /command has no such receipt.
          if (!nativeCommand) acknowledge()
          deliveryTimer = setTimeout(() => { void abort('OpenCode did not deliver the submitted input') }, 10_000)
        } else acknowledge()
        if (idlePending) finishIdle()
      })
      .catch(() => { void abort('OpenCode prompt request failed') })
    return { provider: 'opencode', stream: queue, interrupt: abort, close: () => { if (!finished) void abort() } }
  }
}
