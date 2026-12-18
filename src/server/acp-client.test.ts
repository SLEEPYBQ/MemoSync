import { afterEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { AcpConnection, acpV1Capabilities } from "./acp-client"
import { probeAcp } from "../../scripts/smoke-acp"

type JsonObject = Record<string, unknown>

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
