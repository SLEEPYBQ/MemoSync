import { afterEach, describe, expect, it } from "bun:test"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { AcpConnection, acpV1Capabilities } from "./acp-client"
import { AcpSessionConnection } from "./acp-session"
import { createOmpAcpConnection } from "./omp-acp"
import { probeAcp } from "../../scripts/smoke-acp"

type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}
const text = (value: unknown) => typeof value === "string" ? value : ""
const sessionUpdate = (sessionId: string, update: JsonObject) => ({
  jsonrpc: "2.0", method: "session/update", params: { sessionId, update },
})

const roots: string[] = []
const waitFor = async (condition: () => boolean, timeout = 5_000) => {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function fakeChild() {
  const child = new EventEmitter() as any
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  child.stdin = stdin
  child.stdout = stdout
  child.stderr = stderr
  child.pid = undefined
  child.kill = () => { child.emit("close", 0); return true }
  const sent: JsonObject[] = []
  let buf = ""
  stdin.setEncoding("utf8")
  stdin.on("data", (chunk: string) => {
    buf += chunk
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line) sent.push(JSON.parse(line))
    }
  })
  const respond = (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`)
  return { child, sent, respond, stdout, stdin }
}

describe("AcpConnection stdio", () => {
  it("sends exactly one ACP v1 initialize and decodes split multibyte and interleaved frames", async () => {
    const { child, sent, stdout } = fakeChild()
    const connection = new AcpConnection(child)
    const notifications: string[] = []
    const serverRequests: Array<{ id: string | number; method: string }> = []
    connection.onNotification = (method, params) => notifications.push(`${method}:${params.text ?? ""}`)
    connection.onServerRequest = (id, method) => { serverRequests.push({ id, method }); connection.respond(id, { ok: true }) }
    const pending = connection.initialize()
    await waitFor(() => sent.length === 1)
    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe("initialize")
    expect(sent[0].params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        session: { configOptions: { boolean: {} }, notices: {} }, plan: {},
      },
      clientInfo: { name: "memosync", title: "MemoSync", version: "0" },
    })
    const initializeId = sent[0].id as number
    // A multibyte notification split across two writes inside a codepoint.
    const notice = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", text: "partial→世界" } })}\n`)
    const splitAt = notice.indexOf(0xE4) // first byte of 世 (U+4E16)
    expect(splitAt).toBeGreaterThan(0)
    stdout.write(notice.subarray(0, splitAt + 1))
    stdout.write(notice.subarray(splitAt + 1))
    // Peer request with a string ID interleaved with the initialize response in one chunk.
    stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: "peer-9", method: "session/request_permission", params: { toolCall: {} } })}\n`
      + `${JSON.stringify({ jsonrpc: "2.0", id: initializeId, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } })}\n`,
    )
    const result = await pending
    expect(notifications).toEqual(["session/update:partial→世界"])
    expect(serverRequests).toEqual([{ id: "peer-9", method: "session/request_permission" }])
    await waitFor(() => sent.length === 2)
    expect(sent[1]).toEqual({ jsonrpc: "2.0", id: "peer-9", result: { ok: true } })
    expect(result.protocolVersion).toBe(1)
    expect(result.agentCapabilities).toEqual({ loadSession: true, sessionCapabilities: { list: {} } })
    expect(result.capabilities).toEqual({
      load: true, resume: false, fork: false, list: true, close: false,
      image: false, audio: false, embeddedContext: false, mcpHttp: false, mcpSse: false,
    })
    connection.fail(new Error("done"))
  })

  it("normalizes only well-formed advertised capabilities", async () => {
    const cases: Array<{ name: string; agentCapabilities: unknown; expected: ReturnType<typeof acpV1Capabilities> }> = [
      {
        name: "load only",
        agentCapabilities: { loadSession: true },
        expected: { load: true, resume: false, fork: false, list: false, close: false, image: false, audio: false, embeddedContext: false, mcpHttp: false, mcpSse: false },
      },
      {
        name: "session.list advertised, no fork or resume",
        agentCapabilities: { sessionCapabilities: { list: {} } },
        expected: { load: false, resume: false, fork: false, list: true, close: false, image: false, audio: false, embeddedContext: false, mcpHttp: false, mcpSse: false },
      },
      {
        name: "all session, prompt and mcp capabilities",
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {}, list: {}, close: {} },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
        },
        expected: { load: true, resume: true, fork: true, list: true, close: true, image: true, audio: true, embeddedContext: true, mcpHttp: true, mcpSse: true },
      },
      {
        name: "malformed strings, nulls, arrays and false never become capabilities",
        agentCapabilities: {
          loadSession: "true",
          sessionCapabilities: { resume: "yes", fork: [], list: null, close: false },
          promptCapabilities: { image: "true", audio: 1, embeddedContext: {} },
          mcpCapabilities: { http: "true", sse: 0 },
        },
        expected: { load: false, resume: false, fork: false, list: false, close: false, image: false, audio: false, embeddedContext: false, mcpHttp: false, mcpSse: false },
      },
    ]
    for (const { name, agentCapabilities, expected } of cases) {
      const { child, sent, respond } = fakeChild()
      const connection = new AcpConnection(child)
      const pending = connection.initialize()
      await waitFor(() => sent.length === 1)
      respond({ jsonrpc: "2.0", id: sent[0].id, result: { protocolVersion: 1, agentCapabilities } })
      expect((await pending).capabilities, name).toEqual(expected)
      connection.fail(new Error("done"))
    }
    expect(acpV1Capabilities({ sessionCapabilities: { resume: [] } }).resume).toBe(false)
    expect(acpV1Capabilities({ sessionCapabilities: { fork: null } }).fork).toBe(false)
  })

  it("rejects protocolVersion other than 1 with the agent label in the error", async () => {
    const { child, sent, respond } = fakeChild()
    const connection = new AcpConnection(child, "Probe")
    const pending = connection.initialize()
    await waitFor(() => sent.length === 1)
    respond({ jsonrpc: "2.0", id: sent[0].id, result: { protocolVersion: 2, agentCapabilities: {} } })
    await expect(pending).rejects.toThrow("Probe ACP protocol version unsupported")
    connection.fail(new Error("done"))
  })

  it("drops stale responses for aborted requests and resolves only the fresh request", async () => {
    const { child, sent, respond } = fakeChild()
    const connection = new AcpConnection(child)
    const controller = new AbortController()
    const first = connection.request("session/new", { a: 1 }, 5_000, controller.signal)
    await waitFor(() => sent.length === 1)
    controller.abort()
    await expect(first).rejects.toThrow()
    // A late response for the aborted id must not resolve or poison anything.
    respond({ jsonrpc: "2.0", id: sent[0].id, result: { sessionId: "stale" } })
    const second = connection.request("session/new", { b: 2 }, 5_000)
    await waitFor(() => sent.length === 2)
    respond({ jsonrpc: "2.0", id: sent[1].id, result: { sessionId: "fresh" } })
    await expect(second).resolves.toEqual({ sessionId: "fresh" })
    connection.fail(new Error("done"))
  })

  it.each(["close", "stdout error"])("rejects every in-flight request on %s and fires onClose once", async failure => {
    const { child, sent } = fakeChild()
    const connection = new AcpConnection(child)
    const one = connection.request("session/new", { a: 1 }, 30_000)
    const two = connection.request("session/load", { b: 2 }, 30_000)
    await waitFor(() => sent.length === 2)
    let closes = 0
    connection.onClose = () => { closes += 1 }
    const expected = failure === "close" ? "Agent ACP process exited" : "fixture pipe error"
    if (failure === "stdout error") child.stdout.emit("error", new Error(expected))
    child.emit("close")
    await expect(one).rejects.toThrow(expected)
    await expect(two).rejects.toThrow(expected)
    await connection.closedPromise
    expect(closes).toBe(1)
    expect(connection.isClosed).toBe(true)
    await expect(connection.request("session/new", {}, 5_000)).rejects.toThrow(expected)
  })

  it("times out requests that never receive a response", async () => {
    const { child, sent, respond } = fakeChild()
    const connection = new AcpConnection(child)
    const pending = connection.request("session/new", {}, 50)
    await waitFor(() => sent.length === 1)
    await expect(pending).rejects.toThrow("Agent session/new timed out")
    // A stale response arriving after the timeout is ignored.
    respond({ jsonrpc: "2.0", id: sent[0].id, result: { sessionId: "stale" } })
    const fresh = connection.request("session/new", {}, 5_000)
    await waitFor(() => sent.length === 2)
    respond({ jsonrpc: "2.0", id: sent[1].id, result: { sessionId: "fresh" } })
    await expect(fresh).resolves.toEqual({ sessionId: "fresh" })
    connection.fail(new Error("done"))
  })
})

describe("AcpSessionConnection", () => {
  it("advertises elicitation.form only when a form handler is installed", async () => {
    const initCaps = async (make: (child: ChildProcess) => AcpConnection) => {
      const fixture = fakeChild()
      const connection = make(fixture.child)
      const pending = connection.initialize()
      await waitFor(() => fixture.sent.length === 1)
      const capabilities = record(record(fixture.sent[0].params).clientCapabilities)
      fixture.respond({ jsonrpc: "2.0", id: fixture.sent[0].id, result: { protocolVersion: 1 } })
      await pending
      connection.fail(new Error("done"))
      return capabilities
    }
    expect((await initCaps(child => new AcpConnection(child))).elicitation).toBeUndefined()
    expect((await initCaps(child => new AcpSessionConnection(child))).elicitation).toBeUndefined()
    expect((await initCaps(child => createOmpAcpConnection(child, async () => false))).elicitation).toEqual({ form: {} })
  })

  it("routes restoreSession by advertised capabilities and rejects missing ones without writing", async () => {
    const loadOnly = fakeChild()
    const conn = new AcpSessionConnection(loadOnly.child, "Test")
    const restoring = conn.restoreSession({ loadSession: true }, { sessionId: "A", cwd: tmpdir(), mcpServers: [] })
    await waitFor(() => loadOnly.sent.length === 1)
    expect(loadOnly.sent[0].method).toBe("session/load")
    loadOnly.respond({ jsonrpc: "2.0", id: loadOnly.sent[0].id, result: {} })
    await restoring
    conn.fail(new Error("done"))

    const both = fakeChild()
    const conn2 = new AcpSessionConnection(both.child, "Test")
    const resuming = conn2.restoreSession(
      { loadSession: true, sessionCapabilities: { resume: {} } },
      { sessionId: "B", cwd: tmpdir(), mcpServers: [] },
    )
    await waitFor(() => both.sent.length === 1)
    expect(both.sent[0].method).toBe("session/resume")
    both.respond({ jsonrpc: "2.0", id: both.sent[0].id, result: {} })
    await resuming
    conn2.fail(new Error("done"))

    const none = fakeChild()
    const conn3 = new AcpSessionConnection(none.child, "Test")
    await expect(conn3.restoreSession({}, { sessionId: "C", cwd: tmpdir(), mcpServers: [] })).rejects.toThrow("ACP session recovery not supported")
    expect(none.sent.filter(message => typeof message.method === "string")).toHaveLength(0)
    conn3.fail(new Error("done"))

    await expect(conn.request("session/prompt", { prompt: [] }, 5_000)).rejects.toThrow("ACP session id required")
  })

  it("quarantines replayed history during a load restore and keeps live traffic", async () => {
    const { child, sent, respond, stdout } = fakeChild()
    const connection = new AcpSessionConnection(child, "Test")
    const notifications: JsonObject[] = []
    let hostRequests = 0
    connection.onNotification = (_method, params) => notifications.push(params)
    connection.onServerRequest = () => { hostRequests += 1 }
    const restoring = connection.restoreSession({ loadSession: true }, { sessionId: "A", cwd: tmpdir(), mcpServers: [] })
    await waitFor(() => sent.length === 1)
    expect(sent[0].method).toBe("session/load")
    const loadId = sent[0].id as number
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old agent" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old user" } },
      { sessionUpdate: "tool_call", toolCallId: "t-old", status: "completed", name: "run_command" },
      { sessionUpdate: "plan", entries: [{ content: "old step", status: "completed" }] },
      { sessionUpdate: "usage_update", used: 123 },
      { sessionUpdate: "available_commands_update", availableCommands: [{ name: "help" }] },
      { sessionUpdate: "config_option_update", configOptions: [] },
    ]) respond(sessionUpdate("A", update))
    respond({ jsonrpc: "2.0", id: "stale-perm", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t-old" }, options: [] } })
    respond(sessionUpdate("B", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live B" } }))
    stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: loadId, result: {} }) + "\n"
      + JSON.stringify(sessionUpdate("A", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh A" } })) + "\n",
    )
    await restoring
    await waitFor(() => sent.length === 2)
    expect(sent[1]).toEqual({ jsonrpc: "2.0", id: "stale-perm", result: { outcome: { outcome: "cancelled" } } })
    expect(hostRequests).toBe(0)
    const delivered = notifications.map(params => record(params.update))
    expect(delivered.filter(update => text(update.sessionUpdate) === "agent_message_chunk")
      .map(update => text(record(update.content).text))).toEqual(["live B", "fresh A"])
    const kinds = delivered.map(update => text(update.sessionUpdate))
    expect(kinds.filter(kind => kind === "available_commands_update" || kind === "config_option_update")).toHaveLength(2)
    expect(notifications.filter(params => params.sessionId === "A")).toHaveLength(3)
    connection.fail(new Error("done"))
  })

  it("rejects a failed restore without falling back and quarantines aborted restores", async () => {
    const { child, sent, respond } = fakeChild()
    const connection = new AcpSessionConnection(child, "Test")
    const notifications: JsonObject[] = []
    connection.onNotification = (_method, params) => notifications.push(params)

    const failed = connection.restoreSession({ loadSession: true }, { sessionId: "gone", cwd: tmpdir(), mcpServers: [] })
    await waitFor(() => sent.length === 1)
    respond({ jsonrpc: "2.0", id: sent[0].id, error: { code: -32000, message: "Session not found" } })
    await expect(failed).rejects.toThrow("Session not found")
    expect(sent.filter(message => message.method === "session/new")).toHaveLength(0)
    // The correlated error reply clears the quarantine; a retry may proceed.
    const retry = connection.restoreSession({ loadSession: true }, { sessionId: "gone", cwd: tmpdir(), mcpServers: [] })
    await waitFor(() => sent.length === 2)
    respond({ jsonrpc: "2.0", id: sent[1].id, result: {} })
    await retry

    const controller = new AbortController()
    const aborted = connection.restoreSession({ loadSession: true }, { sessionId: "A", cwd: tmpdir(), mcpServers: [] }, controller.signal)
    await waitFor(() => sent.length === 3)
    controller.abort()
    await expect(aborted).rejects.toThrow()
    expect(connection.requiresReconnect("A")).toBe(true)
    respond(sessionUpdate("A", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late history" } }))
    respond(sessionUpdate("B", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live B" } }))
    expect(notifications.map(params => text(record(record(params.update).content).text))).toEqual(["live B"])
    await expect(connection.restoreSession({ loadSession: true }, { sessionId: "A", cwd: tmpdir(), mcpServers: [] })).rejects.toThrow("ACP session busy or requires reconnect")
    await expect(connection.request("session/prompt", { sessionId: "A", prompt: [] }, 5_000)).rejects.toThrow("ACP session busy or requires reconnect")
    const live = connection.request("session/prompt", { sessionId: "B", prompt: [] }, 5_000)
    await waitFor(() => sent.length === 4)
    respond({ jsonrpc: "2.0", id: sent[3].id, result: { stopReason: "end_turn" } })
    await live
    connection.fail(new Error("done"))
  })

  it("merges per-session tool_call context into sparse permission requests", async () => {
    const { child, sent, respond } = fakeChild()
    const connection = new AcpSessionConnection(child, "Test")
    const permissions: Array<{ id: string | number; params: JsonObject }> = []
    connection.onServerRequest = (id, method, params) => {
      if (method === "session/request_permission") {
        permissions.push({ id, params })
        connection.respond(id, { outcome: { outcome: "cancelled" } })
      } else connection.respondError(id, -32601, `Method not found: ${method}`)
    }
    const promptA = connection.request("session/prompt", { sessionId: "A", prompt: [] }, 60_000)
    const promptB = connection.request("session/prompt", { sessionId: "B", prompt: [] }, 60_000)
    await waitFor(() => sent.length === 2)
    respond(sessionUpdate("A", { sessionUpdate: "tool_call", toolCallId: "t1", status: "pending", name: "run_command", kind: "execute", rawInput: { command: "printf A", workdir: "fixture" } }))
    respond(sessionUpdate("B", { sessionUpdate: "tool_call", toolCallId: "t1", status: "pending", name: "run_command", rawInput: { command: "printf B", workdir: "other" } }))
    respond({ jsonrpc: "2.0", id: "permA", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t1" }, options: [] } })
    respond({ jsonrpc: "2.0", id: "permB", method: "session/request_permission", params: { sessionId: "B", toolCall: { toolCallId: "t1" }, options: [] } })
    await waitFor(() => permissions.length === 2)
    const mergedA = record(permissions.find(entry => entry.id === "permA")!.params.toolCall)
    const mergedB = record(permissions.find(entry => entry.id === "permB")!.params.toolCall)
    expect(record(mergedA.rawInput)).toEqual({ command: "printf A", workdir: "fixture" })
    expect(record(mergedB.rawInput)).toEqual({ command: "printf B", workdir: "other" })
    for (const key of ["status", "rawOutput", "content", "sessionUpdate"]) {
      expect(mergedA[key], key).toBeUndefined()
    }
    expect(mergedA.name).toBe("run_command")
    expect(mergedA.kind).toBe("execute")
    // A later update overlays fields; an explicit permission `input` alias
    // wins over history, and replayed output/content never reach the request.
    respond(sessionUpdate("A", { sessionUpdate: "tool_call_update", toolCallId: "t1", rawInput: { workdir: "fixture-2" }, rawOutput: "secret output", content: [{ type: "text", text: "done" }] }))
    respond({ jsonrpc: "2.0", id: "permA2", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t1", input: { workdir: "override" } }, options: [] } })
    await waitFor(() => permissions.length === 3)
    const mergedA2 = record(permissions.find(entry => entry.id === "permA2")!.params.toolCall)
    expect(record(mergedA2.rawInput)).toEqual({ command: "printf A", workdir: "override" })
    expect(mergedA2.rawOutput).toBeUndefined()
    expect(mergedA2.content).toBeUndefined()
    // A terminal update tombstones the tracked call; a later permission is
    // declined synchronously without reaching the host callback.
    respond(sessionUpdate("A", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }))
    respond({ jsonrpc: "2.0", id: "permA3", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t1" }, options: [] } })
    await waitFor(() => sent.some(message => message.id === "permA3"))
    expect(sent.find(message => message.id === "permA3")).toEqual({ jsonrpc: "2.0", id: "permA3", result: { outcome: { outcome: "cancelled" } } })
    expect(permissions).toHaveLength(3)
    // A nonterminal update after the tombstone cannot reopen the call.
    respond(sessionUpdate("A", { sessionUpdate: "tool_call_update", toolCallId: "t1", rawInput: { workdir: "zombie" } }))
    respond({ jsonrpc: "2.0", id: "permA4", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t1" }, options: [] } })
    await waitFor(() => sent.some(message => message.id === "permA4"))
    expect(sent.find(message => message.id === "permA4")).toEqual({ jsonrpc: "2.0", id: "permA4", result: { outcome: { outcome: "cancelled" } } })
    expect(permissions).toHaveLength(3)
    // A cancelled turn cannot approve anything; the permission is auto-cancelled.
    connection.notify("session/cancel", { sessionId: "B" })
    respond({ jsonrpc: "2.0", id: "permB2", method: "session/request_permission", params: { sessionId: "B", toolCall: { toolCallId: "t1" }, options: [] } })
    await waitFor(() => sent.some(message => message.id === "permB2"))
    expect(sent.find(message => message.id === "permB2")).toEqual({ jsonrpc: "2.0", id: "permB2", result: { outcome: { outcome: "cancelled" } } })
    expect(permissions).toHaveLength(3)
    respond({ jsonrpc: "2.0", id: sent[0].id, result: { stopReason: "end_turn" } })
    respond({ jsonrpc: "2.0", id: sent[1].id, result: { stopReason: "end_turn" } })
    await Promise.all([promptA, promptB])
    // The next turn on the same session reuses the tool id with no former input.
    const nextA = connection.request("session/prompt", { sessionId: "A", prompt: [] }, 60_000)
    await waitFor(() => sent.filter(message => message.method === "session/prompt").length === 3)
    const nextPromptId = sent.filter(message => message.method === "session/prompt")[2]!.id as number
    respond({ jsonrpc: "2.0", id: "permA5", method: "session/request_permission", params: { sessionId: "A", toolCall: { toolCallId: "t1" }, options: [] } })
    await waitFor(() => permissions.length === 4)
    expect(record(permissions.find(entry => entry.id === "permA5")!.params.toolCall)).toEqual({ toolCallId: "t1" })
    respond({ jsonrpc: "2.0", id: nextPromptId, result: { stopReason: "end_turn" } })
    await nextA
    connection.fail(new Error("done"))
  })

  it("quarantines a sid whose prompt reply was lost and cancels its pending form once", async () => {
    const { child, sent, respond } = fakeChild()
    let pendingAsk: ((value: boolean) => void) | undefined
    const connection = createOmpAcpConnection(child, () => new Promise<boolean>(resolve => { pendingAsk = resolve }))
    const notifications: JsonObject[] = []
    connection.onNotification = (_method, params) => notifications.push(params)
    const controller = new AbortController()
    const promptA = connection.request("session/prompt", { sessionId: "A", prompt: [] }, 60_000, controller.signal)
    await waitFor(() => sent.length === 1)
    respond({ jsonrpc: "2.0", id: "f1", method: "elicitation/create", params: {
      mode: "form", sessionId: "A",
      message: "Allow tool: write\npath: /tmp/x",
      requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] } }, required: ["value"] },
    } })
    await waitFor(() => Boolean(pendingAsk))
    // Losing the prompt reply quarantines the sid: the pending form is
    // cancelled exactly once, late updates are dropped and the sid is unusable.
    controller.abort()
    await expect(promptA).rejects.toThrow()
    await waitFor(() => sent.some(message => message.id === "f1"))
    expect(record(sent.find(message => message.id === "f1")!.result)).toEqual({ action: "cancel" })
    expect(sent.filter(message => message.id === "f1")).toHaveLength(1)
    expect(connection.requiresReconnect("A")).toBe(true)
    respond(sessionUpdate("A", { sessionUpdate: "tool_call", toolCallId: "t1", status: "pending", rawInput: { command: "late" } }))
    respond(sessionUpdate("A", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } }))
    await expect(connection.request("session/prompt", { sessionId: "A", prompt: [] }, 5_000)).rejects.toThrow("ACP session busy or requires reconnect")
    await expect(connection.restoreSession({ loadSession: true }, { sessionId: "A", cwd: tmpdir(), mcpServers: [] })).rejects.toThrow("ACP session busy or requires reconnect")
    // An unrelated session keeps working, and a clean prompt end also cancels
    // a deferred form answer.
    const promptB = connection.request("session/prompt", { sessionId: "B", prompt: [] }, 60_000)
    await waitFor(() => sent.filter(message => message.method === "session/prompt").length === 2)
    const promptBId = sent.filter(message => message.method === "session/prompt")[1]!.id
    pendingAsk = undefined
    respond({ jsonrpc: "2.0", id: "f2", method: "elicitation/create", params: {
      mode: "form", sessionId: "B",
      message: "Allow tool: write\npath: /tmp/y",
      requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] } }, required: ["value"] },
    } })
    await waitFor(() => Boolean(pendingAsk))
    respond({ jsonrpc: "2.0", id: promptBId, result: { stopReason: "end_turn" } })
    await promptB
    await waitFor(() => sent.some(message => message.id === "f2"))
    expect(record(sent.find(message => message.id === "f2")!.result)).toEqual({ action: "cancel" })
    expect(notifications.filter(params => params.sessionId === "A")).toHaveLength(0)
    connection.fail(new Error("done"))
  })
})

describe("createOmpAcpConnection", () => {
  const ompForm = (overrides: JsonObject = {}): JsonObject => ({
    mode: "form", sessionId: "S",
    message: "Allow tool: write\npath: /tmp/workspace/file.txt\n",
    requestedSchema: {
      type: "object",
      properties: { value: { type: "string", enum: ["Approve", "Approve write for this session", "Deny"] } },
      required: ["value"],
    },
    ...overrides,
  })

  it("accepts only OMP's exact one-shot write-approval form", async () => {
    const { child, sent, respond } = fakeChild()
    const asks: Array<{ sessionId: string; message: string }> = []
    let decision: () => Promise<boolean> = async () => true
    const connection = createOmpAcpConnection(child, async request => { asks.push({ sessionId: request.sessionId, message: request.message }); return decision() })
    const prompt = connection.request("session/prompt", { sessionId: "S", prompt: [] }, 60_000)
    await waitFor(() => sent.length === 1)

    const replyTo = async (formId: string, params: JsonObject) => {
      respond({ jsonrpc: "2.0", id: formId, method: "elicitation/create", params })
      await waitFor(() => sent.some(message => message.id === formId))
      return record(sent.find(message => message.id === formId)!.result)
    }
    expect(await replyTo("f1", ompForm())).toEqual({ action: "accept", content: { value: "Approve" } })
    expect(asks).toHaveLength(1)
    expect(asks[0].sessionId).toBe("S")
    expect(asks[0].message).toContain("Allow tool: write")

    // Two-choice enum variant is accepted; decline returns decline.
    decision = async () => false
    expect(await replyTo("f2", ompForm({
      requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] } }, required: ["value"] },
    }))).toEqual({ action: "decline" })

    // A foreign session is cancelled without asking.
    expect(await replyTo("f3", ompForm({ sessionId: "other" }))).toEqual({ action: "cancel" })
    // Malformed enum, multi-field schemas, URL mode and non-write messages
    // are cancelled without asking.
    for (const [index, params] of [
      ompForm({ requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Yes", "No"] } }, required: ["value"] } }),
      // A session grant without a plain one-shot Approve is never selectable.
      ompForm({ requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve write for this session", "Deny"] } }, required: ["value"] } }),
      ompForm({ requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] }, extra: { type: "string" } }, required: ["value"] } }),
      ompForm({ mode: "url", url: "https://example.test" }),
      ompForm({ message: "Allow tool: write" }),
      ompForm({ sessionId: 42 }),
    ].entries()) {
      const before = asks.length
      expect(await replyTo(`bad-${index}`, params)).toEqual({ action: "cancel" })
      expect(asks).toHaveLength(before)
    }
    expect(asks).toHaveLength(2)

    respond({ jsonrpc: "2.0", id: sent[0].id, result: { stopReason: "end_turn" } })
    await prompt
    connection.fail(new Error("done"))
  })

  it("cancels a deferred form answer on session/cancel and never double-replies", async () => {
    const { child, sent, respond } = fakeChild()
    let pendingAsk: ((value: boolean) => void) | undefined
    const connection = createOmpAcpConnection(child, () => new Promise<boolean>(resolve => { pendingAsk = resolve }))
    const prompt = connection.request("session/prompt", { sessionId: "S", prompt: [] }, 60_000)
    await waitFor(() => sent.length === 1)
    respond({ jsonrpc: "2.0", id: "f1", method: "elicitation/create", params: {
      mode: "form", sessionId: "S",
      message: "Allow tool: write\npath: /tmp/x",
      requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] } }, required: ["value"] },
    } })
    await waitFor(() => Boolean(pendingAsk))
    const oldResolve = pendingAsk!
    connection.notify("session/cancel", { sessionId: "S" })
    await waitFor(() => sent.some(message => message.id === "f1"))
    expect(record(sent.find(message => message.id === "f1")!.result)).toEqual({ action: "cancel" })

    respond({ jsonrpc: "2.0", id: sent[0].id, result: { stopReason: "end_turn" } })
    await prompt
    const next = connection.request("session/prompt", { sessionId: "S", prompt: [] }, 60_000)
    await waitFor(() => sent.filter(message => message.method === "session/prompt").length === 2)
    pendingAsk = undefined
    // The peer reuses the same request id in the new turn.
    respond({ jsonrpc: "2.0", id: "f1", method: "elicitation/create", params: {
      mode: "form", sessionId: "S",
      message: "Allow tool: write\npath: /tmp/y",
      requestedSchema: { type: "object", properties: { value: { type: "string", enum: ["Approve", "Deny"] } }, required: ["value"] },
    } })
    await waitFor(() => Boolean(pendingAsk))
    oldResolve(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sent.filter(message => message.id === "f1")).toHaveLength(1)
    pendingAsk!(false)
    await waitFor(() => sent.filter(message => message.id === "f1").length === 2)
    expect(record(sent.filter(message => message.id === "f1")[1]!.result)).toEqual({ action: "decline" })
    respond({ jsonrpc: "2.0", id: record(sent.filter(message => message.method === "session/prompt")[1]).id as number, result: { stopReason: "end_turn" } })
    await next
    connection.fail(new Error("done"))
  })
})

describe("probeAcp", () => {
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
  const writeFixture = (root: string, result: JsonObject, logPath: string) => {
    const fixture = join(root, "synthetic agent.cjs")
    writeFileSync(fixture, `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")
const methods = []
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  methods.push(method)
  fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    methods,
    argvAcp: process.argv[2] === "acp",
    homeIsCwd: fs.realpathSync(process.env.HOME) === fs.realpathSync(process.cwd()),
    leakedMarker: process.env.MEMOSYNC_ACP_TEST_MARKER ?? null,
    independentRoot: path.basename(process.env.HOME).startsWith("memosync-acp-"),
    home: process.env.HOME,
  }))
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: ${JSON.stringify(result)} }) + "\\n")
})
setInterval(() => {}, 60000)
`)
    return fixture
  }

  it("initializes a synthetic CLI in an isolated scratch root and returns normalized booleans", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync acp probe-")); roots.push(root)
    const previousMarker = process.env.MEMOSYNC_ACP_TEST_MARKER
    process.env.MEMOSYNC_ACP_TEST_MARKER = "do-not-leak"
    try {
      const logPath = join(root, "fixture-log.json")
      const fixture = writeFixture(root, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, list: {} },
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true },
        },
        _meta: { vendorTrace: "arbitrary", internal: { secret: "not-forwarded" } },
      }, logPath)
      const result = await probeAcp(fixture)
      expect(result).toEqual({
        protocolVersion: 1,
        capabilities: {
          load: true, resume: true, fork: false, list: true, close: false,
          image: true, audio: false, embeddedContext: false, mcpHttp: true, mcpSse: false,
        },
      })
      const observed = JSON.parse(readFileSync(logPath, "utf8"))
      expect(observed.methods).toEqual(["initialize"])
      expect(observed.argvAcp).toBe(true)
      expect(observed.homeIsCwd).toBe(true)
      expect(observed.leakedMarker).toBeNull()
      expect(observed.independentRoot).toBe(true)
      expect(existsSync(observed.home)).toBe(false)
    } finally {
      if (previousMarker === undefined) delete process.env.MEMOSYNC_ACP_TEST_MARKER
      else process.env.MEMOSYNC_ACP_TEST_MARKER = previousMarker
    }
  })

  it("rejects an unsupported protocol version and still cleans the scratch root", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync acp probe-")); roots.push(root)
    const logPath = join(root, "fixture-log.json")
    const fixture = writeFixture(root, { protocolVersion: 2, agentCapabilities: {} }, logPath)
    await expect(probeAcp(fixture)).rejects.toThrow("Agent ACP protocol version unsupported")
    const observed = JSON.parse(readFileSync(logPath, "utf8"))
    expect(observed.methods).toEqual(["initialize"])
    expect(existsSync(observed.home)).toBe(false)
  })

  it("requires an absolute executable path", async () => {
    await expect(probeAcp("relative/agent")).rejects.toThrow("absolute executable path")
  })
})
