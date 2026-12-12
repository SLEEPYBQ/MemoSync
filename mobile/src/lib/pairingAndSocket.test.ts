import { afterEach, beforeEach, describe, expect, mock, spyOn, test, vi } from "bun:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import type { AppStateStatus } from "react-native"
import type { ClientEnvelope, ServerEnvelope } from "../types"
import {
  createPairingRequest,
  fetchPairingStatus,
  formatHostForUrl,
  hostBaseUrl,
  hostWsUrl,
  normalizeHostInput,
  parsePairingUri,
  stripEmbeddedPortFromHostInput,
} from "./pairing"

const appStateListeners = new Set<(state: AppStateStatus) => void>()
const appState = {
  currentState: "active" as AppStateStatus,
  addEventListener(_event: "change", listener: (state: AppStateStatus) => void) {
    appStateListeners.add(listener)
    return { remove: () => appStateListeners.delete(listener) }
  },
}

mock.module("react-native", () => ({ AppState: appState }))
// Import after mocking so Bun never evaluates React Native's Flow sources.
const { ensureSocket, teardownSocket } = await import("./socket")

function changeAppState(state: AppStateStatus) {
  appState.currentState = state
  for (const listener of appStateListeners) listener(state)
}

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly instances: FakeWebSocket[] = []

  readyState: number = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  closeCalls = 0
  readonly sent: ClientEnvelope[] = []

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  failConnection() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code: 1006 })
  }

  close() {
    this.closeCalls++
    this.readyState = FakeWebSocket.CLOSED
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as ClientEnvelope)
  }

  receive(envelope: ServerEnvelope) {
    this.onmessage?.({ data: JSON.stringify(envelope) })
  }
}

const browserWebSocket = globalThis.WebSocket
const token = "fixture-token"

describe("pairing targets", () => {
  test("embedded ports win, otherwise schemed hosts honor the Port field before using the default", () => {
    expect(normalizeHostInput("http://host.test", "4040")).toEqual({ host: "host.test", port: 4040, secure: false })
    expect(normalizeHostInput("https://host.test", "9443")).toEqual({ host: "host.test", port: 9443, secure: true })
    expect(normalizeHostInput("http://host.test/", "")).toEqual({ host: "host.test", port: 80, secure: false })
    expect(normalizeHostInput("https://host.test", "")).toEqual({ host: "host.test", port: 443, secure: true })
    expect(normalizeHostInput("https://host.test", "65536")).toBeNull()
    expect(normalizeHostInput("https://host.test:8443/", "65536")).toEqual({ host: "host.test", port: 8443, secure: true })
    expect(normalizeHostInput("https://host.test:8443/", "4040")).toEqual({ host: "host.test", port: 8443, secure: true })
    expect(normalizeHostInput("host.test", "4040")).toEqual({ host: "host.test", port: 4040, secure: false })
  })

  test.each([
    ["https://host.test:8443", "https://host.test"],
    ["http://host.test:8080/", "http://host.test"],
    ["http://host.test/", "http://host.test/"],
    ["https://host.test", "https://host.test"],
    ["192.0.2.20:4040", "192.0.2.20"],
    ["[::1]:4040", "::1"],
    ["https://[::1]:8443", "https://[::1]"],
    ["::1", "::1"],
    ["2001:db8::4040", "2001:db8::4040"],
    ["https://user@host.test:8443", "https://user@host.test:8443"],
    ["https://host.test:65536", "https://host.test:65536"],
    ["not a host", "not a host"],
  ])("strips only a valid embedded port from %s", (input, expected) => {
    expect(stripEmbeddedPortFromHostInput(input)).toBe(expected)
  })

  test("only the default port of the selected transport is omitted", () => {
    expect(hostBaseUrl("host.test", 80)).toBe("http://host.test")
    expect(hostWsUrl("host.test", 80)).toBe("ws://host.test")
    expect(hostBaseUrl("host.test", 443, true)).toBe("https://host.test")
    expect(hostWsUrl("host.test", 443, true)).toBe("wss://host.test")
    expect(hostBaseUrl("host.test", 443)).toBe("http://host.test:443")
    expect(hostWsUrl("host.test", 80, true)).toBe("wss://host.test:80")
  })

  test("IPv6 literals become bare target hosts and bracketed URL authorities", () => {
    const target = { host: "::1", port: 4040, secure: false }
    expect(normalizeHostInput("::1", "4040")).toEqual(target)
    expect(normalizeHostInput("http://[::1]:4040", "80")).toEqual(target)
    expect(normalizeHostInput("[::1]:4040", "80")).toEqual(target)
    expect(normalizeHostInput("::ffff:192.0.2.1", "4040")).toEqual({ ...target, host: "::ffff:192.0.2.1" })
    expect(normalizeHostInput("2001:db8:0:0:0:0:0:42", "4040")).toEqual({ ...target, host: "2001:db8:0:0:0:0:0:42" })
    expect(formatHostForUrl("::1")).toBe("[::1]")
    expect(formatHostForUrl("[::1]")).toBe("[::1]")
    expect(hostBaseUrl(target.host, target.port, target.secure)).toBe("http://[::1]:4040")
    expect(hostWsUrl(target.host, 443, true)).toBe("wss://[::1]")
  })

  test("pairing links preserve HTTPS opt-in and default to HTTP", () => {
    expect(parsePairingUri("memosync://pair?host=host.test&port=80")).toEqual({ host: "host.test", port: 80, secure: false })
    expect(parsePairingUri("memosync://pair?host=%5B2001%3Adb8%3A%3A1%5D&port=443&scheme=https")).toEqual({
      host: "2001:db8::1", port: 443, secure: true,
    })
    expect(parsePairingUri("memosync://pair?host=host.test&port=443&scheme=HTTPS")?.secure).toBe(true)
    for (const query of ["scheme=ftp", "scheme=", "scheme=%GG", "scheme=https&scheme=http", "scheme=https&host=other.test"]) {
      expect(parsePairingUri(`memosync://pair?host=host.test&port=443&${query}`)).toBeNull()
    }
    expect(parsePairingUri("memosync://pair?host=host.test&port=80#fragment")).toBeNull()
  })

  test.each([
    "2001:::1", "2001::db8::1", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8::", "::ffff:192.0.2.256",
    "[host.test]", "fe80::1%en0", "fe80::1%25en0", "host.test@other.test", "[::1]/path", "[::1]?query", "host.test#fragment",
    "host .test", "2001:db8::\t1", "[::1]\u0000", "host.test\\other.test",
  ])("rejects malformed or unsafe authority %j", (host) => {
    expect(normalizeHostInput(host, "4040")).toBeNull()
    expect(parsePairingUri(`memosync://pair?host=${encodeURIComponent(host)}&port=4040`)).toBeNull()
  })

  test("the caller can cancel both the HTTPS pairing POST and status GET", async () => {
    const requests: Array<{ url: string; signal: AbortSignal }> = []
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(((url: URL | RequestInfo, init?: RequestInit) => {
      const signal = init?.signal!
      requests.push({ url: String(url), signal })
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(new Error("aborted"))
        else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })
    }) as unknown as typeof fetch)
    try {
      const controller = new AbortController()
      const create = createPairingRequest("host.test", 443, "Fixture", true, controller.signal)
      const status = fetchPairingStatus("::1", 443, "request/1", "code", true, controller.signal)
      const settled = Promise.allSettled([create, status])
      controller.abort()
      expect(requests.map(({ url }) => url)).toEqual([
        "https://host.test/api/pairing/requests",
        "https://[::1]/api/pairing/requests/request%2F1/status?code=code",
      ])
      expect(requests.every(({ signal }) => signal.aborted)).toBe(true)
      expect((await settled).map(({ status }) => status)).toEqual(["rejected", "rejected"])
    } finally {
      fetchMock.mockRestore()
    }
  })
})

describe("MemoSyncSocket", () => {
  beforeEach(() => {
    FakeWebSocket.instances.length = 0
    appState.currentState = "active"
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    teardownSocket()
    globalThis.WebSocket = browserWebSocket
  })

  test("use the correct default origin and replace the socket when switching security", () => {
    const clear = ensureSocket("host.test", 80, token)
    const secure = ensureSocket("host.test", 80, token, undefined, true)
    expect(secure).not.toBe(clear)
    ensureSocket("::1", 443, token, undefined, true)
    expect(FakeWebSocket.instances.map(({ url }) => url)).toEqual([
      "ws://host.test/ws", "wss://host.test:80/ws", "wss://[::1]/ws",
    ])
  })

  test("detaching a backgrounded CONNECTING socket closes its late Android open once", async () => {
    const socket = ensureSocket("host.test", 80, token)
    const [abandoned] = FakeWebSocket.instances
    changeAppState("background")
    expect(socket.getStatus()).toBe("disconnected")
    expect(abandoned.closeCalls).toBe(1)
    await socket.ensureHealthyConnection()
    expect(FakeWebSocket.instances).toHaveLength(1)
    changeAppState("active")
    FakeWebSocket.instances[1].open()
    abandoned.open()
    expect(abandoned.closeCalls).toBe(2)
    expect(abandoned.readyState).toBe(FakeWebSocket.CLOSED)
    expect(abandoned.onopen).toBeNull()
    expect(socket.getStatus()).toBe("connected")
  })

  test("a previously scheduled retry and a background disconnect stay idle until foreground", async () => {
    vi.useFakeTimers()
    const probe = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }))
    try {
      const socket = ensureSocket("host.test", 80, token)
      FakeWebSocket.instances[0].failConnection()
      expect(probe).toHaveBeenCalledTimes(1)
      changeAppState("background")
      await Promise.resolve() // Let the foreground authorization probe settle.
      vi.advanceTimersByTime(800)
      expect(FakeWebSocket.instances).toHaveLength(1)
      changeAppState("active")
      const foreground = FakeWebSocket.instances[1]
      foreground.open()
      changeAppState("background")
      foreground.failConnection()
      expect(probe).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(800)
      expect(FakeWebSocket.instances).toHaveLength(2)
      changeAppState("active")
      expect(FakeWebSocket.instances).toHaveLength(3)
      expect(socket.getStatus()).toBe("connecting")
    } finally {
      probe.mockRestore()
      teardownSocket()
      vi.useRealTimers()
    }
  })

  test("failed manual keychain removal retains drafts, but a concurrent revocation still disconnects", async () => {
    const deletion = Promise.withResolvers<void>()
    const remove = mock(async (key: string) => {
      if (key === "memosync.pairing") throw new Error("Keychain locked")
    })
    mock.module("expo-secure-store", () => ({
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
      getItemAsync: async () => null,
      setItemAsync: async () => {},
      deleteItemAsync: remove,
    }))
    mock.module("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }))
    // Load the stores only after installing Expo's native module doubles.
    const { useHostStore } = await import("./hostStore")
    const drafts = await import("./draftStore")
    const credentials = { host: "host.test", port: 80, token, deviceName: "Phone" }
    const { pair, forget } = useHostStore.getState()
    try {
      await pair(credentials)
      const [ws] = FakeWebSocket.instances
      ws.open()
      drafts.updatePersistedDraftState("chat", state => ({ ...state, draft: "unsent" }), { immediate: false })
      await expect(forget()).rejects.toThrow("Keychain locked")
      expect(useHostStore.getState().credentials).toEqual(credentials)
      expect(drafts.getCachedDraftState("chat")?.draft).toBe("unsent")
      expect(ws.readyState).toBe(FakeWebSocket.OPEN)

      remove.mockReturnValueOnce(deletion.promise)
      const pending = forget()
      ws.onclose?.({ code: 4001 })
      expect(useHostStore.getState().credentials).toBeNull()
      expect(drafts.getCachedDraftState("chat")).toBeNull()
      deletion.reject(new Error("Keychain locked"))
      await pending
      await pair(credentials)
      remove.mockResolvedValueOnce(undefined)
      await forget()
      expect(useHostStore.getState().credentials).toBeNull()
      expect(FakeWebSocket.instances[1].closeCalls).toBe(1)
    } finally {
      useHostStore.setState({ credentials: null })
      drafts.setDraftStorageBackendForTesting()
    }
  })

  test("a late unauthorized probe cannot erase a pairing after a successful reconnect", async () => {
    const response = Promise.withResolvers<Response>()
    const probe = spyOn(globalThis, "fetch").mockReturnValue(response.promise)
    const unauthorized = mock(() => {})
    try {
      const socket = ensureSocket("host.test", 443, token, unauthorized, true)
      FakeWebSocket.instances[0].failConnection()
      expect(probe).toHaveBeenCalledTimes(1)
      await socket.ensureHealthyConnection()
      FakeWebSocket.instances[1].open()
      response.resolve(Response.json({ error: "Unauthorized" }, { status: 401 }))
      await nextTurn()
      expect(socket.getStatus()).toBe("connected")
      expect(unauthorized).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
  })

  test("only a host rejection, not a proxy login page, forgets the device", async () => {
    const probe = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("<html>Log in</html>", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const unauthorized = mock(() => {})
    try {
      const socket = ensureSocket("host.test", 443, token, unauthorized, true)
      FakeWebSocket.instances[0].failConnection()
      await nextTurn()
      expect(unauthorized).not.toHaveBeenCalled()
      await socket.ensureHealthyConnection()
      FakeWebSocket.instances[1].failConnection()
      await nextTurn()
      expect(unauthorized).toHaveBeenCalledTimes(1)
      await socket.ensureHealthyConnection()
      expect(FakeWebSocket.instances).toHaveLength(2)
    } finally {
      probe.mockRestore()
    }
  })

  test("foregrounding after native close rejects in-flight sends without waiting for the late close event", async () => {
    const socket = ensureSocket("host.test", 80, token)
    const [ws] = FakeWebSocket.instances
    ws.open()
    const send = socket.command({ type: "chat.send", chatId: "chat", content: "queued text" })
    changeAppState("background")
    ws.readyState = FakeWebSocket.CLOSED
    changeAppState("active")
    await expect(send).rejects.toThrow("Disconnected from the MemoSync host")
    FakeWebSocket.instances[1].open()
    expect(FakeWebSocket.instances[1].sent).toEqual([])
  })

  test("settling an old ping does not clear the newer foreground ping", async () => {
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    try {
      const socket = ensureSocket("host.test", 80, token)
      const [ws] = FakeWebSocket.instances
      ws.open()
      now += 16_000
      const oldPing = socket.ensureHealthyConnection()
      changeAppState("background")
      changeAppState("active")
      const currentPing = socket.ensureHealthyConnection()
      expect(ws.sent).toHaveLength(2)
      ws.receive({ v: 1, type: "ack", id: ws.sent[0].id })
      await oldPing
      now += 16_000
      expect(socket.ensureHealthyConnection()).toBe(currentPing)
      expect(ws.sent).toHaveLength(2)
      ws.receive({ v: 1, type: "ack", id: ws.sent[1].id })
      await currentPing
    } finally {
      clock.mockRestore()
    }
  })

  test("a rejected ping cannot reconnect while backgrounded", async () => {
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    try {
      const socket = ensureSocket("host.test", 80, token)
      const [ws] = FakeWebSocket.instances
      ws.open()
      now += 16_000
      const ping = socket.ensureHealthyConnection()
      changeAppState("background")
      ws.receive({ v: 1, type: "error", id: ws.sent[0].id, message: "Fixture pong failure" })
      await ping
      expect(socket.getStatus()).toBe("connected")
      expect(ws.closeCalls).toBe(0)
      expect(FakeWebSocket.instances).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })
})
