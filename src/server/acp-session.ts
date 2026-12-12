import type { ChildProcess } from "node:child_process"
import { AcpConnection, acpV1Capabilities } from "./acp-client"

type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}
const text = (value: unknown) => typeof value === "string" ? value : ""

export type AcpFormHandler = (id: string | number, params: JsonObject, signal: AbortSignal) => Promise<JsonObject>

// calls holds request-safe tool context for the live turn; a null tombstone
// marks a completed call so stale permissions are cancelled, not re-asked.
interface LiveTurn { controller: AbortController; calls: Map<string, JsonObject | null> }

// Only request-safe fields a permission request may inherit from the tool_call
// it references; output, status, content and update metadata are never replayed.
const SAFE_CALL_FIELDS = new Set(["toolCallId", "name", "kind", "title", "locations", "rawInput"])
function mergeCall(previous: JsonObject | undefined, update: JsonObject): JsonObject {
  const merged: JsonObject = {}
  for (const key of SAFE_CALL_FIELDS) {
    const value = update[key] ?? previous?.[key]
    if (value !== undefined) merged[key] = value
  }
  // rawInput is the canonical field; args/input aliases merge the same way.
  const input = update.rawInput ?? update.args ?? update.input
  if (input != null) merged.rawInput = typeof input === "object" && !Array.isArray(input)
    ? { ...record(previous?.rawInput), ...record(input) } : input
  return merged
}

const TERMINAL_CALL_STATUS = new Set(["completed", "failed", "cancelled", "rejected", "error"])

/**
 * Session-aware ACP transport: quarantines history replayed by session/load and
 * session/resume, tracks request-safe tool_call context per live prompt for
 * sparse permission requests, and routes form elicitations to an optional
 * handler. No state is shared across sessions, prompts or peer instances.
 */
export class AcpSessionConnection extends AcpConnection {
  private readonly turns = new Map<string, LiveTurn>()
  private readonly restoring = new Set<string>()
  private readonly interrupted = new Set<string>()
  constructor(child: ChildProcess, label = "Agent", private readonly form?: AcpFormHandler) {
    super(child, label)
  }
  protected override get supportsFormElicitation() { return Boolean(this.form) }

  /** Sessions whose prompt or restore reply boundary was lost; late traffic is untrusted. */
  requiresReconnect(sessionId: string) { return this.interrupted.has(sessionId) }

  restoreSession(agentCapabilities: JsonObject, params: JsonObject & { sessionId: string; cwd: string; mcpServers: unknown[] }, signal?: AbortSignal) {
    const { resume, load } = acpV1Capabilities(agentCapabilities)
    if (!resume && !load) return Promise.reject(new Error("ACP session recovery not supported"))
    return this.request(resume ? "session/resume" : "session/load", params, 15_000, signal)
  }

  // Guards at the exact wire boundary so cleanup is synchronous even when a
  // response and the next update share one stdout chunk.
  override request(method: string, params: JsonObject, timeoutMs = 15_000, signal?: AbortSignal): Promise<JsonObject> {
    const sid = text(params.sessionId)
    const restore = method === "session/load" || method === "session/resume"
    if (!restore && method !== "session/prompt") {
      // session/close invalidates a pending form for its own session only.
      if (method === "session/close") this.turns.get(sid)?.controller.abort()
      return super.request(method, params, timeoutMs, signal)
    }
    if (!sid) return Promise.reject(new Error("ACP session id required"))
    if (this.interrupted.has(sid) || this.restoring.has(sid) || this.turns.has(sid)) return Promise.reject(new Error("ACP session busy or requires reconnect"))
    if (signal?.aborted || this.isClosed) return super.request(method, params, timeoutMs, signal)
    if (restore) {
      this.restoring.add(sid)
      return this.requestOnWire(method, params, timeoutMs, signal, receivedReply => {
        this.restoring.delete(sid)
        // Missing the response boundary means late replay cannot safely be
        // treated as live; require a fresh connection for this session only.
        if (!receivedReply) this.interrupted.add(sid)
      })
    }
    const turn: LiveTurn = { controller: new AbortController(), calls: new Map() }
    this.turns.set(sid, turn)
    return this.requestOnWire(method, params, timeoutMs, signal, receivedReply => {
      this.turns.delete(sid)
      if (!receivedReply) this.interrupted.add(sid)
      turn.controller.abort()
    })
  }

  // session/cancel immediately invalidates any in-flight form answer without
  // waiting for the prompt response; the turn stays busy until its reply.
  override notify(method: string, params: JsonObject) {
    if (method === "session/cancel") this.turns.get(text(params.sessionId))?.controller.abort()
    super.notify(method, params)
  }

  protected override dispatchNotification(method: string, params: JsonObject) {
    if (method === "session/update") {
      const sid = text(params.sessionId)
      const update = record(params.update)
      const kind = text(update.sessionUpdate)
      // Nothing from an interrupted session is trusted; during a pending
      // restore only catalog/config metadata may bootstrap.
      if (this.interrupted.has(sid)) return
      if (this.restoring.has(sid) && kind !== "available_commands_update" && kind !== "config_option_update") return
      const turn = this.turns.get(sid)
      if (turn?.controller.signal.aborted) return
      const callId = text(update.toolCallId)
      if (turn && callId && (kind === "tool_call" || kind === "tool_call_update")) {
        const previous = turn.calls.get(callId)
        // A tombstoned call stays closed; later updates for it are ignored.
        if (previous !== null) {
          turn.calls.set(callId, TERMINAL_CALL_STATUS.has(text(update.status)) ? null : mergeCall(kind === "tool_call" ? undefined : previous ?? undefined, update))
        }
      }
    }
    super.dispatchNotification(method, params)
  }

  protected override dispatchServerRequest(id: string | number, method: string, params: JsonObject) {
    const sid = text(params.sessionId)
    const turn = this.turns.get(sid)
    if (method === "session/request_permission") {
      if (!turn || turn.controller.signal.aborted) {
        this.reply(id, { outcome: { outcome: "cancelled" } })
        return
      }
      const call = record(params.toolCall)
      const previous = turn.calls.get(text(call.toolCallId))
      // A permission for an already-terminal tool is declined synchronously.
      if (previous === null) {
        this.reply(id, { outcome: { outcome: "cancelled" } })
        return
      }
      if (previous) params = { ...params, toolCall: { ...call, ...mergeCall(previous, call) } }
    }
    if (this.form && method === "elicitation/create") {
      if (!turn || turn.controller.signal.aborted) {
        this.reply(id, { action: "cancel" })
        return
      }
      void this.answerForm(id, params, turn)
      return
    }
    super.dispatchServerRequest(id, method, params)
  }

  private reply(id: string | number, result: JsonObject) {
    try { this.respond(id, result) } catch {}
  }

  // Cancel an unanswered form immediately on turn end or abort; the settle
  // guard also prevents late or duplicate replies when an id is reused.
  private async answerForm(id: string | number, params: JsonObject, turn: LiveTurn) {
    let settled = false
    const settle = (result: JsonObject) => {
      if (settled) return
      settled = true
      turn.controller.signal.removeEventListener("abort", onAbort)
      this.reply(id, result)
    }
    const onAbort = () => settle({ action: "cancel" })
    turn.controller.signal.addEventListener("abort", onAbort, { once: true })
    try { settle(await this.form!(id, params, turn.controller.signal)) }
    catch { settle({ action: "cancel" }) }
  }
}
