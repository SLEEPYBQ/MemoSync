import type { ChildProcess } from "node:child_process"
import { killProcessTree } from "./process-utils"

type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}
const text = (value: unknown) => typeof value === "string" ? value : ""

interface PendingRequest {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error, receivedReply?: boolean) => void
}

const EXIT_GRACE_MS = 200

/** Newline-delimited JSON-RPC (ACP) transport over an owned stdio child. */
export class AcpConnection {
  private nextId = 1
  private buffered = ""
  private readonly pending = new Map<string, PendingRequest>()
  private failed: Error | undefined
  exited = false
  readonly closedPromise: Promise<void>
  onNotification?: (method: string, params: JsonObject) => void
  onServerRequest?: (id: string | number, method: string, params: JsonObject) => void
  onProtocolError?: (error: Error) => void
  onClose?: (error: Error) => void
  constructor(readonly child: ChildProcess, private readonly label = "Agent") {
    let resolveClosed!: () => void
    this.closedPromise = new Promise<void>(resolve => { resolveClosed = resolve })
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => this.read(chunk))
    child.stdout?.once("end", () => {
      if (!this.failed && this.buffered.trim()) this.read("\n")
    })
    child.stdout?.on("error", error => this.fail(error))
    const close = (error: Error) => {
      this.exited = true
      resolveClosed()
      this.fail(error)
    }
    child.once("exit", () => { this.exited = true })
    child.once("error", error => close(error))
    child.once("close", () => close(new Error(`${this.label} ACP process exited`)))
    child.stdin?.on("error", () => this.fail(new Error(`${this.label} ACP stdin closed`)))
  }
  get isClosed() { return Boolean(this.failed) || this.exited || this.child.exitCode != null || this.child.signalCode != null }
  private read(chunk: string) {
    if (this.failed) return
    this.buffered += chunk
    for (let end = this.buffered.indexOf("\n"); end >= 0; end = this.buffered.indexOf("\n")) {
      if (this.failed) return
      const line = this.buffered.slice(0, end).trim()
      this.buffered = this.buffered.slice(end + 1)
      if (!line) continue
      let message: JsonObject
      try { message = record(JSON.parse(line)) } catch { continue }
      const method = text(message.method)
      const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined
      if (method && id !== undefined) {
        this.dispatchServerRequest(id, method, record(message.params))
      } else if (method && message.id === null) {
        try { this.respondError(null, -32600, `Invalid Request: ${method}`) } catch {}
      } else if (method) {
        this.dispatchNotification(method, record(message.params))
      } else if (id !== undefined) {
        const pending = this.pending.get(String(id))
        if (!pending) continue
        this.pending.delete(String(id))
        if (message.error != null) {
          const error = record(message.error)
          pending.reject(new Error(text(error.message) || `${this.label} ${pending.method} failed`), true)
        } else pending.resolve(message.result)
      } else if (message.error != null) {
        const error = record(message.error)
        const protocolError = new Error(text(error.message) || `${this.label} ACP protocol error`)
        if (this.pending.size > 0) {
          for (const pending of Array.from(this.pending.values())) pending.reject(protocolError)
          this.pending.clear()
        } else {
          this.onProtocolError?.(protocolError)
        }
      }
    }
    if (this.buffered.length > 4 * 1024 * 1024) {
      this.fail(new Error(`${this.label} ACP message buffer limit`))
    }
  }
  write(message: JsonObject) {
    if (this.failed) throw this.failed
    if (!this.child.stdin || this.child.stdin.destroyed) throw new Error(`${this.label} ACP stdin closed`)
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }
  request(method: string, params: JsonObject, timeoutMs = 15_000, signal?: AbortSignal): Promise<JsonObject> {
    return this.requestOnWire(method, params, timeoutMs, signal)
  }
  // Settlement hook stays internal: session-aware subclasses correlate the
  // reply boundary, plain callers never see it. Once the child has exited,
  // new requests fail fast while in-flight responses may still drain.
  protected requestOnWire(method: string, params: JsonObject, timeoutMs: number, signal?: AbortSignal, onSettled?: (receivedReply: boolean) => void): Promise<JsonObject> {
    if (this.isClosed) { onSettled?.(false); return Promise.reject(this.failed ?? new Error(`${this.label} ACP process exited`)) }
    if (signal?.aborted) {
      onSettled?.(false)
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(`${this.label} request aborted`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const cleanup = (receivedReply = false) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        onSettled?.(receivedReply)
      }
      const onAbort = () => {
        this.pending.delete(String(id))
        cleanup()
        reject(signal?.reason instanceof Error ? signal.reason : new Error(`${this.label} ${method} cancelled`))
      }
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        cleanup()
        reject(new Error(`${this.label} ${method} timed out`))
      }, timeoutMs)
      signal?.addEventListener("abort", onAbort, { once: true })
      this.pending.set(String(id), {
        method,
        resolve: result => { cleanup(true); resolve(record(result)) },
        reject: (error, receivedReply) => { cleanup(receivedReply); reject(error) },
      })
      try { this.write({ jsonrpc: "2.0", id, method, params }) }
      catch (error) { this.pending.delete(String(id)); cleanup(); reject(error) }
    })
  }
  // Overridden by session-aware subclasses so they can merge tracked call
  // context into permission requests without changing the wire parser.
  protected dispatchServerRequest(id: string | number, method: string, params: JsonObject) {
    if (this.onServerRequest) this.onServerRequest(id, method, params)
    else try { this.respondError(id, -32601, `Method not found: ${method}`) } catch {}
  }
  protected dispatchNotification(method: string, params: JsonObject) {
    this.onNotification?.(method, params)
  }
  // Subclasses advertise form elicitation only when a form handler exists;
  // the plain transport and passive probes never enable it.
  protected get supportsFormElicitation() { return false }
  async initialize(signal?: AbortSignal) {
    const result = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        session: { configOptions: { boolean: {} }, notices: {} }, plan: {},
        ...(this.supportsFormElicitation ? { elicitation: { form: {} } } : {}),
      },
      clientInfo: { name: "memosync", title: "MemoSync", version: "0" },
    }, 10_000, signal)
    if (result.protocolVersion !== 1) throw new Error(`${this.label} ACP protocol version unsupported`)
    const agentCapabilities = record(result.agentCapabilities)
    return { protocolVersion: 1 as const, agentCapabilities, capabilities: acpV1Capabilities(agentCapabilities) }
  }
  respond(id: string | number, result: JsonObject) {
    this.write({ jsonrpc: "2.0", id, result })
  }
  respondError(id: string | number | null, code: number, message: string) {
    this.write({ jsonrpc: "2.0", id, error: { code, message } })
  }
  notify(method: string, params: JsonObject) {
    this.write({ jsonrpc: "2.0", method, params })
  }
  fail(error: Error) {
    if (!this.failed) {
      this.failed = error
      this.buffered = ""
      for (const pending of Array.from(this.pending.values())) pending.reject(error)
      this.pending.clear()
      this.onClose?.(error)
    }
  }
}

export function boundedWait(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise.then(() => {}, () => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, ms) }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

// For owned child spawned detached on POSIX only. Same teardown code as before, no session RPC.
export async function terminateAcpProcess(connection: AcpConnection) {
  const { child } = connection
  const pid = child.pid
  const validPid = typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid !== process.pid
  if (process.platform === "win32") {
    // Kill the tree before closing stdin so a parent exiting on EOF cannot
    // bypass taskkill /T /F (process-utils skips already-exited children).
    if (!connection.exited && child.exitCode == null && child.signalCode == null) {
      await killProcessTree(child).catch(() => {})
    }
    try { child.stdin?.end() } catch {}
    await boundedWait(connection.closedPromise, EXIT_GRACE_MS)
    return
  }
  const signalGroup = (signal: NodeJS.Signals | 0) => {
    if (!validPid) return false
    try { process.kill(-pid, signal); return true } catch { return false }
  }
  try { child.stdin?.end() } catch {}
  // Signal the detached process group so descendants receive SIGTERM even if
  // the root CLI already exited during session/close or stdin EOF.
  const signalledGroup = signalGroup("SIGTERM")
  if (!signalledGroup && !connection.exited && child.exitCode == null && child.signalCode == null) {
    try { child.kill("SIGTERM") } catch {}
  }
  const graceDeadline = Date.now() + EXIT_GRACE_MS
  if (!connection.exited && child.exitCode == null && child.signalCode == null) {
    await boundedWait(connection.closedPromise, EXIT_GRACE_MS)
  }
  if (signalledGroup) {
    while (signalGroup(0) && Date.now() < graceDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  if (!connection.exited && child.exitCode == null && child.signalCode == null) {
    await killProcessTree(child).catch(() => {})
  }
  if (signalGroup(0)) {
    signalGroup("SIGKILL")
    const killDeadline = Date.now() + EXIT_GRACE_MS
    while (signalGroup(0) && Date.now() < killDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  await boundedWait(connection.closedPromise, EXIT_GRACE_MS)
}

const advertised = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
export function acpV1Capabilities(agent: JsonObject) {
  const session = record(agent.sessionCapabilities)
  const prompt = record(agent.promptCapabilities)
  const mcp = record(agent.mcpCapabilities)
  return {
    load: agent.loadSession === true, resume: advertised(session.resume), fork: advertised(session.fork),
    list: advertised(session.list), close: advertised(session.close),
    image: prompt.image === true, audio: prompt.audio === true, embeddedContext: prompt.embeddedContext === true,
    mcpHttp: mcp.http === true, mcpSse: mcp.sse === true,
  }
}
