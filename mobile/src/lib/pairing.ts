import type {
  PairingRequestResponse,
  PairingStatusResponse,
} from "../types"

/**
 * Pairing REST client for the frozen pairing contract:
 *
 *   POST /api/pairing/requests {deviceName} → 201 {requestId, code}
 *   GET  /api/pairing/requests/:id/status?code=<code> → {status, token?}
 *
 * The pairing-code UX (12 chars grouped XXXX-XXXX-XXXX, shown large on the
 * device while the host approves) was inspired by pingdotgg/t3code (MIT);
 * the implementation here is original.
 */

const FETCH_TIMEOUT_MS = 8_000

interface PairingTarget {
  host: string
  port: number
  secure: boolean
}

export function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function hostAuthority(host: string, port: number, secure: boolean): string {
  const formatted = formatHostForUrl(host)
  return port === (secure ? 443 : 80) ? formatted : `${formatted}:${port}`
}

export function hostBaseUrl(host: string, port: number, secure = false): string {
  return `${secure ? "https" : "http"}://${hostAuthority(host, port, secure)}`
}

export function hostWsUrl(host: string, port: number, secure = false): string {
  return `${secure ? "wss" : "ws"}://${hostAuthority(host, port, secure)}`
}

function isValidIpv4(host: string, allowLeadingZeros = true): boolean {
  const parts = host.split(".")
  return parts.length === 4 && parts.every((part) =>
    /^\d{1,3}$/.test(part) && Number(part) <= 255 &&
    (allowLeadingZeros || part === "0" || !part.startsWith("0")),
  )
}

function isValidIpv6(host: string): boolean {
  if (!/^[\da-f:.]+$/i.test(host)) return false
  // A dotted IPv4 tail occupies two IPv6 words and can only appear last.
  if (host.includes(".")) {
    const tail = host.lastIndexOf(":") + 1
    if (!isValidIpv4(host.slice(tail), false)) return false
    host = `${host.slice(0, tail)}0:0`
  }
  const halves = host.split("::")
  if (halves.length > 2) return false
  let words = 0
  for (const half of halves) {
    if (!half) continue
    const parts = half.split(":")
    if (!parts.every((word) => /^[\da-f]{1,4}$/i.test(word))) return false
    words += parts.length
  }
  return halves.length === 2 ? words < 8 : words === 8
}

function unbracketHost(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host
}

/** Strict host allowlist so paths, userinfo and other URL delimiters cannot
 * enter the authority. IPv6 is validated without relying on Hermes' URL API. */
export function isValidHost(host: string): boolean {
  if (!host || host.length > 253 || /[^\x21-\x7e]/.test(host)) return false
  if (host.startsWith("[") && host.endsWith("]")) return isValidIpv6(unbracketHost(host))
  if (host.includes(":")) return isValidIpv6(host)
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false
  if (!/^[a-zA-Z0-9._-]+$/.test(host)) return false
  return !/^\d+(?:\.\d+)*$/.test(host) || isValidIpv4(host)
}

function parsePortString(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? ""
  if (!/^\d+$/.test(trimmed)) return NaN
  const port = Number.parseInt(trimmed, 10)
  return port >= 1 && port <= 65535 ? port : NaN
}

/** Parse the host's pairing QR, optionally carrying `scheme=https`. Query
 * parsing is manual because Hermes' URLSearchParams coverage has lagged. */
export function parsePairingUri(uri: string): PairingTarget | null {
  const match = uri.trim().match(/^memosync:\/\/pair\/?\?([^\s#]+)$/i)
  if (!match) return null
  const query = match[1] ?? ""
  const params = new Map<string, string>()
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=")
    if (eq <= 0) continue
    try {
      params.set(decodeURIComponent(pair.slice(0, eq)), decodeURIComponent(pair.slice(eq + 1)))
    } catch {
      // Malformed percent-encoding — ignore that pair.
    }
  }
  const host = params.get("host")
  const port = parsePortString(params.get("port"))
  if (!host || !isValidHost(host) || !Number.isFinite(port)) return null
  return { host: unbracketHost(host), port, secure: params.get("scheme") === "https" }
}

/** Accept `host`, `host:port`, `http(s)://host(:port)` (copied from desktop
 * "Other addresses"), or a full pairing URI; returns null when invalid. */
export function normalizeHostInput(hostInput: string, portInput: string): PairingTarget | null {
  if (/[\x00-\x1f\x7f]/.test(hostInput)) return null
  const fromUri = parsePairingUri(hostInput)
  if (fromUri) return fromUri
  let host = hostInput.trim()
  const schemeMatch = host.match(/^(https?):\/\//i)
  const secure = schemeMatch?.[1]?.toLowerCase() === "https"
  const defaultSchemePort = secure ? 443 : 80
  if (schemeMatch) {
    host = host.slice(schemeMatch[0].length)
    // Allow a trailing root slash on copied origin URLs (`http://192.168.1.20:4040/`),
    // while keeping non-root paths/queries invalid via `isValidHost`.
    if (host.endsWith("/")) host = host.slice(0, -1)
  }
  if (/[^\x21-\x7e]/.test(host)) return null
  let port = portInput.trim() ? parsePortString(portInput) : (schemeMatch ? defaultSchemePort : NaN)
  if (host.startsWith("[")) {
    const close = host.indexOf("]")
    if (close < 0) return null
    const suffix = host.slice(close + 1)
    if (suffix) {
      if (!suffix.startsWith(":")) return null
      port = parsePortString(suffix.slice(1))
    }
    host = host.slice(0, close + 1)
  } else {
    const colon = host.indexOf(":")
    if (colon >= 0 && colon === host.lastIndexOf(":")) {
      port = parsePortString(host.slice(colon + 1))
      host = host.slice(0, colon)
    } else if (colon >= 0 && schemeMatch) {
      return null // A URL authority must bracket an IPv6 literal.
    }
  }
  if (!isValidHost(host) || !Number.isFinite(port)) return null
  return { host: unbracketHost(host), port, secure }
}

/** Leave bare IPv6 and invalid inputs alone; only remove a validated port. */
export function stripEmbeddedPortFromHostInput(hostInput: string): string {
  // Match only the shape of a port delimiter. In particular, a bare IPv6
  // literal cannot match; normalizeHostInput validates the entire authority.
  const authority = hostInput.trim().match(/^(https?:\/\/)?(?:\[[^\]]+\]|[^:/]+):\d+\/?$/i)
  if (!authority) return hostInput
  const target = normalizeHostInput(hostInput, "")
  if (!target) return hostInput
  const scheme = authority[1]
  return scheme ? `${scheme}${formatHostForUrl(target.host)}` : target.host
}

/** 12-char codes display grouped `XXXX-XXXX-XXXX`. */
export function formatPairingCode(code: string): string {
  const clean = code.replace(/[\s-]/g, "").toUpperCase()
  return clean.replace(/(.{4})(?=.)/g, "$1-")
}

async function fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort)
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

/**
 * Validate a persisted bearer token against the device-accessible remote-access
 * status route. Network and unexpected statuses are deliberately "unknown":
 * an offline host must not erase a usable pairing.
 */
export async function validateDeviceToken(
  host: string,
  port: number,
  token: string,
  secure = false,
): Promise<"valid" | "invalid" | "unknown"> {
  try {
    const response = await fetchWithTimeout(`${hostBaseUrl(host, port, secure)}/api/remote-access/status`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    })
    if (response.status === 401) return "invalid"
    if (!response.ok) return "unknown"
    return "valid"
  } catch {
    return "unknown"
  }
}

async function readServerErrorMessage(response: Response): Promise<string | null> {
  try {
    const payload = (await response.json()) as { error?: unknown }
    return typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : null
  } catch {
    return null
  }
}

export async function createPairingRequest(
  host: string,
  port: number,
  deviceName: string,
  secure = false,
  signal?: AbortSignal,
): Promise<PairingRequestResponse> {
  const response = await fetchWithTimeout(`${hostBaseUrl(host, port, secure)}/api/pairing/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ deviceName }),
  }, signal)
  if (response.status !== 201) {
    const serverMessage = await readServerErrorMessage(response)
    if (response.status === 404 || response.status === 403) {
      throw new Error("This MemoSync host is not accepting pairing requests. Enable remote access in its settings.")
    }
    if (response.status === 429) {
      throw new Error(
        serverMessage?.toLowerCase().includes("pending")
          ? `${serverMessage}. Approve or deny the open request in MemoSync settings on your computer before starting another.`
          : `${serverMessage ?? "Too many pairing requests"}. Approve or deny pending requests on your computer, or wait a moment and try again.`,
      )
    }
    throw new Error(serverMessage ?? `Pairing request failed (HTTP ${response.status})`)
  }
  return (await response.json()) as PairingRequestResponse
}

export class PairingStatusRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly serverMessage?: string | null,
  ) {
    super(message)
    this.name = "PairingStatusRequestError"
  }
}

export async function fetchPairingStatus(
  host: string,
  port: number,
  requestId: string,
  code: string,
  secure = false,
  signal?: AbortSignal,
): Promise<PairingStatusResponse> {
  const url = `${hostBaseUrl(host, port, secure)}/api/pairing/requests/${encodeURIComponent(requestId)}/status?code=${encodeURIComponent(code)}`
  const response = await fetchWithTimeout(url, {
    headers: { Accept: "application/json" },
  }, signal)
  if (!response.ok) {
    const serverMessage = await readServerErrorMessage(response)
    throw new PairingStatusRequestError(
      response.status,
      serverMessage ?? `Could not read pairing status (HTTP ${response.status})`,
      serverMessage,
    )
  }
  return (await response.json()) as PairingStatusResponse
}
