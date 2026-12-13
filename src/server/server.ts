import { getModelAccessService, ModelAccessService, setModelAccessService } from "./model-access/service"
import { readEngineModels } from "./model-access/engine-models"
import { stopGateway } from "./model-access/gateway"
import { resolveEngineRuntime } from "./model-access/runtime"
import { renderStandalonePreviewError } from "../shared/standalone-ui-copy"
import { uiJson } from "../shared/ui-copy"
import { open, stat, type FileHandle } from "node:fs/promises"
import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { homedir, networkInterfaces } from "node:os"
import type { ServerWebSocket } from "bun"
import path from "node:path"
import { APP_NAME, APP_VERSION, LOG_PREFIX, getDataDir, getRuntimeProfile, SELF_UPDATE_ENABLED } from "../shared/branding"
import {
  isolatedPreviewTarget,
  isPreviewHostForm,
  isPreviewNavigationRequest,
  PREVIEW_CALLBACK_PATH,
  PREVIEW_GRANT_PATH,
  PREVIEW_TICKETS_PATH,
  stripPreviewPathPrefix,
} from "../shared/preview-proxy"
import type { ShareMode } from "../shared/share"
import type { AgentProvider, ChatAttachment, LocalAcpProvider } from "../shared/types"
import { isAgentProvider, isLocalAcpProvider } from "../shared/types"
import { AgentCoordinator } from "./agent"
import { HarnessPolicyService } from "./harness-policy"
import { AppSettingsManager } from "./app-settings"
import { createAuthManager, validateRequestOrigin } from "./auth"
import type { UpdateInstallAttemptResult } from "./cli-runtime"
import { acquireDataDirectoryLock, acquireDataRootBootstrapLock } from "./data-directory-lock"
import { DeviceStore, DeviceStoreError, type Device } from "./devices"
import { DiffStore } from "./diff-store"
import { discoverProjects, type DiscoveredProject } from "./discovery"
import { EventStore } from "./event-store"
import { resolveInstallId } from "./install-id"
import { KeybindingsManager } from "./keybindings"
import { readLlmProviderSnapshot, validateLlmProviderCredentials, writeLlmProviderSettings } from "./llm-provider"
import { getMachineDisplayName } from "./machine-name"
import { MemoryService } from "./memory"
import { createBranchJsonCaller, memoryRequestContext } from "./memory/branch-caller"
import { isolatedAnalysisFor } from "./memory/isolated-analysis"
import { createCaptureService } from "./memory/capture"
import { createCheckupService } from "./memory/checkup"
import { createRevisionService } from "./memory/evolution"
import { createMaintenanceService } from "./memory/maintenance"
import { createRelevanceService } from "./memory/relevance"
import { createReviseInjectionService } from "./memory/revise-injection"
import { handleMemoryRequest } from "./memory/routes"
import { NativeMemoryDiscovery } from "./memory/native-discovery"
import { NativeMemoryImportService } from "./memory/native-import"
import { createSanitizeService } from "./memory/sanitize"
import { createTraceService } from "./memory/trace"
import { createTraceCorrectionTransport, startTraceCorrectionDelivery } from "./memory/trace-correction-outbox"
import { createTransferService } from "./memory/transfer"
import { createTransferDetectService } from "./memory/transfer-detect"
import { createUsePlanService } from "./memory/use-plan"
import { isDefaultDataDirectory, prepareDefaultDataRoot } from "./migrate-data-root"
import { resolveExistingPathWithinRoot } from "./paths"
import { resolvePiConnection } from "./pi-agent"
import { previewProxyTarget, proxyPreviewRequest } from "./preview-proxy"
import { inheritShellPath } from "./process-utils"
import { deployedProviders, getServerProviderCatalog } from "./provider-catalog"
import { loadRegistryModels } from "./registry-models"
import { TerminalManager } from "./terminal-manager"
import { UpdateManager } from "./update-manager"
import { ReleaseNotice } from "./release-notice"
import { deleteProjectUpload, DraftUploadReceipts, inferAttachmentContentType, inferProjectFileContentType, persistProjectUpload, resolveExistingProjectUpload, type UploadTracking } from "./uploads"
import { UsageLogger } from "./usage/logger"
import { listWorkspaceDirectories } from "./workspace-dirs"
import { handleWorkspaceRequest } from "./workspace-routes"
import { createWsRouter, type ClientState } from "./ws-router"
import { HostActionService, hostActionToolSpecs } from "./host-actions"
import { toCodexDynamicTools } from "./memory/codex-adapter"
import { realpathSync, type BigIntStats } from "node:fs"

const MAX_UPLOAD_FILES = 50
const MAX_UPLOAD_SIZE_BYTES = 100 * 1024 * 1024
const MAX_UPLOAD_TOTAL_SIZE_BYTES = 200 * 1024 * 1024
const MAX_EDITOR_SAVE_BYTES = 10 * 1024 * 1024
const UTF8_BOM = Buffer.from("\uFEFF")
const MAX_REQUEST_BODY_SIZE_BYTES = MAX_UPLOAD_TOTAL_SIZE_BYTES + 1024 * 1024
const STALE_EMPTY_CHAT_PRUNE_INTERVAL_MS = 60 * 1000
const editorWrites = new Map<string, Promise<void>>()

async function editorSnapshot(handle: FileHandle): Promise<Buffer | null> {
  const info = await handle.stat()
  if (!info.isFile()) throw new Error("File not found")
  if (info.size > MAX_EDITOR_SAVE_BYTES) return null
  const chunks: Buffer[] = []
  const scratch = Buffer.allocUnsafe(64 * 1024)
  let offset = 0
  while (offset <= MAX_EDITOR_SAVE_BYTES) {
    const length = Math.min(scratch.length, MAX_EDITOR_SAVE_BYTES + 1 - offset)
    const { bytesRead } = await handle.read(scratch, 0, length, offset)
    if (!bytesRead) break
    offset += bytesRead
    if (offset > MAX_EDITOR_SAVE_BYTES) return null
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
  }
  return Buffer.concat(chunks, offset)
}

function editorEtag(bytes: Uint8Array): string {
  return `"${createHash("sha256").update(bytes).digest("hex")}"`
}

function editorEncodingError(bytes: Buffer): Response | null {
  if (isUtf8(bytes) && !bytes.includes(0)) return null
  return uiJson({ error: "The editor requires UTF-8 text without NUL bytes" }, { status: 415 })
}

function startsWithBom(bytes: Buffer): boolean {
  return bytes.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)
}

async function serializeEditorWrite<T>(identity: BigIntStats, write: () => Promise<T>): Promise<T> {
  // Separate directory entries (including hard links) can name the same bytes.
  const key = `${identity.dev}:${identity.ino}`
  const previous = editorWrites.get(key)
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const tail = previous ? previous.then(() => current) : current
  editorWrites.set(key, tail)
  if (previous) await previous
  try {
    return await write()
  } finally {
    release()
    if (editorWrites.get(key) === tail) editorWrites.delete(key)
  }
}

export async function persistUploadedFiles(args: {
  projectId: string
  localPath: string
  files: File[]
  persistUpload?: typeof persistProjectUpload
  tracking?: UploadTracking
}): Promise<ChatAttachment[]> {
  const persistUpload = args.persistUpload ?? persistProjectUpload
  const attachments: ChatAttachment[] = []

  try {
    for (const file of args.files) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const attachment = await persistUpload({
        projectId: args.projectId,
        localPath: args.localPath,
        fileName: file.name || "upload",
        bytes,
        fallbackMimeType: file.type || undefined,
        tracking: args.tracking,
      })
      attachments.push(attachment)
    }
  } catch (error) {
    const tracking = args.tracking
    await Promise.allSettled(tracking?.draftWrites
      ? tracking.draftWrites.map(write => tracking.receipts.discard(write))
      : attachments.map((attachment) => deleteProjectUpload({
        localPath: args.localPath,
        storedName: path.basename(attachment.absolutePath),
      }))
    )
    throw error
  }

  return attachments
}

export function validateUploadFiles(files: Array<{ name: string; size: number }>) {
  if (files.length > MAX_UPLOAD_FILES) {
    return { status: 400, error: `You can upload up to ${MAX_UPLOAD_FILES} files at a time.` }
  }
  for (const file of files) {
    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      return {
        status: 413,
        error: `File "${file.name}" exceeds the ${Math.floor(MAX_UPLOAD_SIZE_BYTES / (1024 * 1024))} MB limit.`,
      }
    }
  }
  const totalSize = files.reduce((sum, file) => sum + file.size, 0)
  if (totalSize > MAX_UPLOAD_TOTAL_SIZE_BYTES) {
    return {
      status: 413,
      error: `Combined uploads exceed the ${Math.floor(MAX_UPLOAD_TOTAL_SIZE_BYTES / (1024 * 1024))} MB limit.`,
    }
  }
  return null
}

export function createAuditAdmission(args: {
  store: { getChat(chatId: string): { provider: AgentProvider | null } | null }
  isMemoryVisible: (chatId: string, memoryId: string) => boolean
  hasAnalysisGrant?: (provider: LocalAcpProvider) => boolean
}): ((input: { chatId: string; memoryId: string }) => string | null) | undefined {
  // Validate the target against the current chat and visible pool.
  return ({ chatId, memoryId }) => {
    const chat = args.store.getChat(chatId)
    if (!chat) return "This is not an active chat."

    if (!isAgentProvider(chat.provider)) return "Audit actions are only available in a supported MemoSync chat."
    if (isLocalAcpProvider(chat.provider) && !args.hasAnalysisGrant?.(chat.provider)) {
      return "Enable memory analysis for this engine before using audit actions."
    }
    if (!args.isMemoryVisible(chatId, memoryId)) {
      return "This memory is not in the current chat's Visible Memory Pool."
    }
    return null
  }
}

function ipv4Octets(address: string) {
  const parts = address.split(".")
  if (parts.length !== 4) return null
  const octets = parts.map((part) => Number(part))
  if (parts.some((part) => !/^\d+$/.test(part)) || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null
  }
  return octets
}

/** True for IPv4/IPv6 loopback addresses reported by server.requestIP(). */
export function isLoopbackClientAddress(address: string | null | undefined) {
  if (!address) return false
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%", 1)[0]
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1" || normalized === "0000:0000:0000:0000:0000:0000:0000:0001") {
    return true
  }
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized
  const octets = ipv4Octets(ipv4)
  return octets?.[0] === 127
}

/**
 * The single /api and /ws authorization rule. Loopback is trusted only when
 * no password exists; every non-loopback client needs a session or device token.
 */
export function authorizeMemoSyncRequest(args: {
  isLoopbackClient: boolean
  passwordAuthEnabled: boolean
  sessionAuthenticated: boolean
  deviceAuthenticated: boolean
}) {
  return args.deviceAuthenticated
    || (args.passwordAuthEnabled && args.sessionAuthenticated)
    || (!args.passwordAuthEnabled && args.isLoopbackClient)
}

// Deliberately self-contained: a passwordless LAN browser must receive a
// usable explanation without fetching any asset that would itself be gated.
// The 403 status is intentional — this is an authorization interstitial, not
// the application shell.
const REMOTE_ACCESS_INTERSTITIAL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MemoSync access approval required</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{
margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
background:#faf9f7;color:#302d29;
font:14px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;
}
.card{
width:min(100%,420px);padding:28px;border:1px solid rgba(70,60,45,.1);
border-radius:18px;background:#fffefb;box-shadow:0 12px 34px rgba(74,64,51,.08);
}
.brand{margin-bottom:18px;color:#8a8176;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase}
h1{margin:0 0 10px;font-size:20px;font-weight:600;letter-spacing:-.01em}
p{margin:0;color:#6f6961}
</style>
</head>
<body>
<main class="card" data-memosync-access-interstitial>
<div class="brand">MemoSync</div>
<h1>Access approval required</h1>
<p>This MemoSync host requires access approval. Pair the mobile app using the pairing flow on the host, or ask the host to set an access password.</p>
</main>
</body>
</html>`

function remoteAccessInterstitialResponse() {
  return new Response(REMOTE_ACCESS_INTERSTITIAL_HTML, {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  })
}

/** Browser document navigations carry text/html in Accept. API/WebSocket
 * paths and extension-bearing static assets are never treated as documents;
 * extensionless paths remain SPA routes because the client router uses them. */
function isHtmlDocumentNavigationRequest(req: Request, url: URL) {
  if (req.method !== "GET" && req.method !== "HEAD") return false
  if (!req.headers.get("accept")?.toLowerCase().includes("text/html")) return false
  if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) return false
  const finalSegment = url.pathname.split("/").at(-1) ?? ""
  return !/\.[a-z0-9]+$/i.test(finalSegment)
}

// Device bearer tokens are replayable by an attacker on the network path;
// LAN pairing is intentionally limited to trusted networks until token-bound
// transport hardening lands.
function readDeviceBearerToken(req: Request) {
  const header = req.headers.get("authorization")
  const match = header?.match(/^Bearer\s+(\S+)\s*$/i)
  return match?.[1] ?? null
}

export function isLoopbackBindHost(host: string) {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "")
  return normalized === "localhost" || isLoopbackClientAddress(normalized)
}

function usableLanIpv4(address: string) {
  const octets = ipv4Octets(address)
  if (!octets || octets.every((part) => part === 0)) return false
  // Automatic link-local addresses are not useful pairing targets in the UI.
  return !(octets[0] === 169 && octets[1] === 254)
}

/** Lower ranks are better pairing URLs. RFC1918 space is a real LAN far more
 * often than carrier-grade, benchmarking, or VPN fake-IP ranges. */
export function remoteAccessLanAddressRank(address: string) {
  const octets = ipv4Octets(address)
  if (!octets) return 2
  const [first, second] = octets
  if (first === 10) return 0
  if (first === 172 && second >= 16 && second <= 31) return 0
  if (first === 192 && second === 168) return 0
  return 1
}

/** First usable non-internal IPv4 URL per interface, resolved on every read.
 * Interfaces keep one entry each, but real RFC1918 LAN addresses sort before
 * other ranges (notably VPN fake-IP space such as 198.18/15). */
export function listRemoteAccessLanUrls(
  port: number,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
) {
  const urls: Array<{ url: string; rank: number; interfaceIndex: number }> = []
  let interfaceIndex = 0
  for (const entries of Object.values(interfaces)) {
    const address = entries?.find((entry) => entry.family === "IPv4" && !entry.internal && usableLanIpv4(entry.address))?.address
    if (address) {
      urls.push({
        url: `http://${address}:${port}`,
        rank: remoteAccessLanAddressRank(address),
        interfaceIndex,
      })
    }
    interfaceIndex += 1
  }
  urls.sort((left, right) => left.rank - right.rank || left.interfaceIndex - right.interfaceIndex)
  return urls.map((entry) => entry.url)
}

function deviceStoreErrorResponse(error: unknown) {
  if (!(error instanceof DeviceStoreError)) return null
  if (error.code === "invalid_device_name") {
    return uiJson({ error: error.message }, { status: 400 })
  }
  if (error.code === "rate_limited") {
    return uiJson({ error: error.message }, { status: 429, headers: { "Retry-After": "60" } })
  }
  if (error.code === "request_not_found") {
    return uiJson({ error: error.message }, { status: 404 })
  }
  return uiJson({ error: error.message }, { status: 409 })
}

// The public pairing endpoints are unauthenticated, so their bodies stay
// tiny: a device name and nothing else. Anything beyond a few KB is abuse.
const PAIRING_BODY_LIMIT_BYTES = 4 * 1024

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large")
    this.name = "RequestBodyTooLargeError"
  }
}

/** Early rejection from the declared length alone, before any byte is read. */
function declaredBodySizeExceeds(req: Request, maxBytes: number) {
  const declaredSize = Number(req.headers.get("content-length"))
  return Number.isFinite(declaredSize) && declaredSize > maxBytes
}

/** Reads the body stream with a hard cap: a missing or lying content-length
 * (chunked encoding, garbage header) cannot smuggle an unbounded body into
 * memory, because the running total is enforced chunk by chunk. */
async function readCappedBodyText(req: Request, maxBytes: number) {
  if (!req.body) return ""
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new RequestBodyTooLargeError()
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

async function readCappedJsonObject(req: Request, maxBytes: number): Promise<{
  payload: Record<string, unknown> | null
  tooLarge: boolean
}> {
  if (declaredBodySizeExceeds(req, maxBytes)) {
    return { payload: null, tooLarge: true }
  }
  let text: string
  try {
    text = await readCappedBodyText(req, maxBytes)
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return { payload: null, tooLarge: true }
    return { payload: null, tooLarge: false }
  }
  try {
    const payload = JSON.parse(text) as unknown
    return {
      payload: payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : null,
      tooLarge: false,
    }
  } catch {
    return { payload: null, tooLarge: false }
  }
}

function decodedPathSegment(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

async function handlePublicPairingEndpoint(args: {
  req: Request
  url: URL
  deviceStore: DeviceStore
  clientIp: string
  remoteAccessEnabled: () => boolean
}) {
  const { req, url, deviceStore } = args
  if (url.pathname === "/api/pairing/requests") {
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }
    if (!args.remoteAccessEnabled()) {
      return uiJson({ error: "Remote access is disabled" }, { status: 403 })
    }
    const body = await readCappedJsonObject(req, PAIRING_BODY_LIMIT_BYTES)
    if (body.tooLarge) {
      return uiJson({ error: "Pairing request body is too large" }, { status: 413 })
    }
    const deviceName = typeof body.payload?.deviceName === "string" ? body.payload.deviceName : ""
    try {
      const request = await deviceStore.createRequest(deviceName, args.clientIp)
      return uiJson({ requestId: request.id, code: request.code }, { status: 201 })
    } catch (error) {
      const response = deviceStoreErrorResponse(error)
      if (response) return response
      throw error
    }
  }

  const statusMatch = url.pathname.match(/^\/api\/pairing\/requests\/([^/]+)\/status$/)
  if (statusMatch) {
    if (req.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } })
    }
    if (!args.remoteAccessEnabled()) {
      return uiJson({ error: "Remote access is disabled" }, { status: 403 })
    }
    // Status polling never reads a body; refuse a declared oversized one
    // instead of letting an unauthenticated client stream it pointlessly.
    if (declaredBodySizeExceeds(req, PAIRING_BODY_LIMIT_BYTES)) {
      return uiJson({ error: "Pairing request body is too large" }, { status: 413 })
    }
    const code = url.searchParams.get("code")
    if (!code) {
      return uiJson({ error: "Pairing code is required" }, { status: 400 })
    }
    const status = deviceStore.getRequestStatus(decodedPathSegment(statusMatch[1]), code)
    if (!status) {
      return uiJson({ error: "Pairing request not found" }, { status: 404 })
    }
    return uiJson(status)
  }

  return null
}

async function handleAuthenticatedRemoteAccessEndpoint(args: {
  req: Request
  url: URL
  deviceStore: DeviceStore
  port: number
  bindHost: string
  bindControlledExternally: boolean
  remoteAccessEnabled: () => boolean
  /**
   * True only for host-level credentials: a password session, or a loopback
   * client while no password is configured. A device bearer token never
   * qualifies — otherwise one compromised device could approve more devices
   * or revoke the others and escalate to permanent host control.
   */
  hostAuthenticated: boolean
}) {
  const { req, url, deviceStore } = args

  // The status read stays device-accessible: the mobile app needs it to
  // reach and understand its host, and it reveals nothing a paired device
  // does not already know.
  if (url.pathname === "/api/remote-access/status") {
    if (req.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } })
    }
    const enabled = args.remoteAccessEnabled()
    return uiJson({
      enabled,
      // active is the immutable bind state for this process, not the desired
      // setting. The UI compares the two to explain restart-pending changes.
      active: !isLoopbackBindHost(args.bindHost),
      bindHost: args.bindHost,
      // An explicit --host/HOST value wins over the setting again after every
      // restart, so that mismatch needs different copy from restart-pending.
      bindControlledExternally: args.bindControlledExternally,
      port: args.port,
      lanUrls: listRemoteAccessLanUrls(args.port),
    })
  }

  const decisionMatch = url.pathname.match(/^\/api\/pairing\/requests\/([^/]+)\/(approve|deny)$/)
  const revokeMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/revoke$/)
  const adminRoute = url.pathname === "/api/pairing/pending"
    || decisionMatch !== null
    || url.pathname === "/api/devices"
    || revokeMatch !== null
  if (!adminRoute) return null
  // Pairing administration and device management are host-only. The check
  // runs before any method or existence handling so a device token cannot
  // even probe the shape of these endpoints.
  if (!args.hostAuthenticated) {
    return uiJson({ error: "Pairing and device management require host access" }, { status: 403 })
  }

  if (url.pathname === "/api/pairing/pending") {
    if (req.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } })
    }
    return uiJson({ requests: deviceStore.listPendingRequests() })
  }

  if (decisionMatch) {
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }
    const id = decodedPathSegment(decisionMatch[1])
    try {
      if (decisionMatch[2] === "approve") {
        // The host never needs the bearer secret; the paired device reads it
        // once it presents its pairing code at the status endpoint.
        const { device } = await deviceStore.approveRequest(id)
        return uiJson({ device })
      }
      await deviceStore.denyRequest(id)
      return uiJson({ ok: true })
    } catch (error) {
      const response = deviceStoreErrorResponse(error)
      if (response) return response
      throw error
    }
  }

  if (url.pathname === "/api/devices") {
    if (req.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } })
    }
    return uiJson({ devices: deviceStore.listDevices() })
  }

  if (revokeMatch) {
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }
    const revoked = await deviceStore.revokeDevice(decodedPathSegment(revokeMatch[1]))
    if (!revoked) {
      return uiJson({ error: "Device not found" }, { status: 404 })
    }
    return uiJson({ ok: true })
  }

  return null
}

export interface StartMemoSyncServerOptions {
  port?: number
  host?: string
  /**
   * Overrides the persisted remote-access setting when present. Enabled remote
   * access binds 0.0.0.0 at startup unless host was explicitly configured.
   */
  remoteAccess?: boolean
  openBrowser?: boolean
  share?: ShareMode
  dataDir?: string
  password?: string | null
  strictPort?: boolean
  allowSignOut?: boolean
  /**
   * When true, the auth layer trusts X-Forwarded-Proto for CSRF origin
   * checks, redirect URLs, and the Secure cookie flag. The hostname still
   * comes from the request URL / Host header. Only enable when the server is
   * reachable solely through a trusted reverse proxy such as cloudflared.
   */
  trustProxy?: boolean
  /** Isolated HTTPS (or loopback) origin that also reaches this server and
   * may execute preview content; defaults to MEMOSYNC_PREVIEW_ORIGIN. */
  previewOrigin?: string
  /** Public app origin used to bootstrap preview credentials from the preview
   * origin; defaults to MEMOSYNC_APP_ORIGIN. */
  appOrigin?: string
  /** Extra browser origins allowed to access the development API and WebSocket. */
  allowedOrigins?: string[]
  /**
   * Inject (or disable) filesystem project discovery. Discovery scans the
   * HOME of whatever machine the server process runs on (~/.claude,
   * ~/.codex) — tests and QA harnesses pass () => [] so a server boot never
   * walks the developer's real home directory.
   */
  discoverProjects?: () => DiscoveredProject[] | Promise<DiscoveredProject[]>
  onMigrationProgress?: (message: string) => void
  update?: {
    version: string
    fetchLatestVersion: (packageName: string) => Promise<string>
    installVersion: (packageName: string, version: string) => UpdateInstallAttemptResult
  }
  /** Check GitHub for a newer release and notify the UI. Off by default so
   * tests and embedded servers never reach the network. */
  releaseCheck?: boolean
}

export async function cleanupFailedMemoSyncStartup(args: {
  error: unknown
  cleanups: Array<() => void | Promise<void>>
  releaseLock: () => void
}): Promise<unknown> {
  const failures = [args.error]
  for (const cleanup of args.cleanups.reverse()) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  try {
    args.releaseLock()
  } catch (error) {
    failures.push(error)
  }
  return failures.length > 1
    ? new AggregateError(failures, "MemoSync startup and cleanup failed")
    : args.error
}

export async function startMemoSyncServer(options: StartMemoSyncServerOptions = {}) {
  const homeDir = homedir()
  const usesDefaultDataDir = !options.dataDir || isDefaultDataDirectory(options.dataDir, homeDir)
  const bootstrapLock = usesDefaultDataDir ? acquireDataRootBootstrapLock(homeDir) : null
  const startupCleanups: Array<() => void | Promise<void>> = []
  let lock: ReturnType<typeof acquireDataDirectoryLock> | undefined
  try {
    if (usesDefaultDataDir) prepareDefaultDataRoot(homeDir)
    lock = acquireDataDirectoryLock(options.dataDir ?? getDataDir(homeDir))
    const dataLock = lock
    const runtime = await startLockedMemoSyncServer(
      { ...options, dataDir: dataLock.dataDir },
      (cleanup) => startupCleanups.push(cleanup),
    )
    let stopping: Promise<void> | undefined
    return {
      ...runtime,
      stop: () => stopping ??= (async () => {
        const stopErrors: unknown[] = []
        try {
          await runtime.stop()
        } catch (error) {
          stopErrors.push(error)
        }
        try {
          dataLock.release()
        } catch (error) {
          stopErrors.push(error)
        }
        if (stopErrors.length === 1) throw stopErrors[0]
        if (stopErrors.length > 1) {
          throw new AggregateError(stopErrors, "MemoSync shutdown and lock release failed")
        }
      })(),
    }
  } catch (error) {
    throw await cleanupFailedMemoSyncStartup({
      error,
      cleanups: startupCleanups,
      releaseLock: () => lock?.release(),
    })
  } finally {
    bootstrapLock?.release()
  }
}

async function startLockedMemoSyncServer(
  options: StartMemoSyncServerOptions,
  onStartupCleanup: (cleanup: () => void | Promise<void>) => void,
) {
  const port = options.port ?? 3210
  const strictPort = options.strictPort ?? false
  const runtimeProfile = getRuntimeProfile()
  // Resolve the login environment alongside store setup, before any agent can resume.
  const shellPathReady = inheritShellPath()
  const trustProxy = options.trustProxy ?? false
  // Isolated origins for executable preview content (see preview-proxy.ts).
  // An HTTPS MEMOSYNC_PREVIEW_ORIGIN is required when the app is reached
  // through a non-loopback public origin; MEMOSYNC_APP_ORIGIN lets the preview origin
  // find its way back to the grant endpoint.
  const previewOrigin = (options.previewOrigin ?? process.env.MEMOSYNC_PREVIEW_ORIGIN ?? "").trim()
  const appPublicOrigin = (options.appOrigin ?? process.env.MEMOSYNC_APP_ORIGIN ?? "").trim()
  const previewOriginHost = previewOrigin ? new URL(previewOrigin).host : null
  const auth = options.password
    ? createAuthManager(options.password, {
      trustProxy,
      previewOrigin,
      appOrigin: appPublicOrigin,
      allowSignOut: options.allowSignOut,
    })
    : null
  const allowedOrigins = options.allowedOrigins ?? (process.env.MEMOSYNC_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
  const store = new EventStore(options.dataDir)
  const uploadReceipts = new DraftUploadReceipts()
  // initialize() resolves executables and creates the first Settings snapshot.
  // Gate both that work and the HTTP/WebSocket server on the imported PATH.
  await shellPathReady
  const modelAccess = await new ModelAccessService({ dataDir: store.dataDir, readEngineModels }).initialize()
  setModelAccessService(modelAccess)
  const disposeModelAccess = () => { if (getModelAccessService() === modelAccess) setModelAccessService(undefined) }
  onStartupCleanup(disposeModelAccess)
  const diffStore = new DiffStore(store.dataDir)
  const machineDisplayName = getMachineDisplayName()
  await store.initialize()
  await diffStore.initialize()
  const deviceStore = new DeviceStore(store.dataDir)
  await deviceStore.initialize()
  await store.migrateLegacyTranscripts(options.onMigrationProgress)
  // Memory layer (MemoSync): SQLite store + Markdown projection, rooted in the
  // same data dir as the event store. Engine-agnostic; consumed by the memory
  // HTTP routes and (P2+) the per-engine injection/tool adapters. Markdown
  // write-back (startup ingest of hand edits) is part of normal MemoSync.
  const usageEventsPath = path.join(store.dataDir, "experiments", "events.jsonl")
  const memory = new MemoryService({
    dbPath: path.join(store.dataDir, "memory.sqlite"),
    dataDir: path.join(store.dataDir, "memories"),
    logger: new UsageLogger({
      filePath: usageEventsPath,
      installId: resolveInstallId(store.dataDir),
    }),
  })
  onStartupCleanup(() => memory.close())
  let discoveredProjects: DiscoveredProject[] = []

  async function refreshDiscovery() {
    discoveredProjects = await (options.discoverProjects ?? discoverProjects)()
    return discoveredProjects
  }

  await refreshDiscovery()

  let server: ReturnType<typeof Bun.serve<ClientState>>
  let router: ReturnType<typeof createWsRouter>
  const terminals = new TerminalManager()
  onStartupCleanup(() => terminals.closeAll())
  const keybindings = new KeybindingsManager()
  onStartupCleanup(() => keybindings.dispose())
  const appSettings = new AppSettingsManager(path.join(store.dataDir, "settings.json"))
  onStartupCleanup(() => appSettings.dispose())
  await appSettings.initialize()
  // The setting is read live by the routes, but the bind host itself is fixed
  // for the lifetime of this Bun server and changes only on the next start.
  const remoteAccessEnabled = () => options.remoteAccess ?? appSettings.getSnapshot().remoteAccess.enabled
  // Callers turn their host env vars into this explicit option (scripts/serve
  // uses HOST); an explicit value always wins over the remote-access default.
  const hostname = options.host ?? (remoteAccessEnabled() ? "0.0.0.0" : "127.0.0.1")
  let actualBindHost = hostname
  // Pairing and device-token access follow the exposure that actually exists:
  // either the user-enabled setting, or a process already bound beyond
  // loopback through --remote/--host/desktop startup. Turning the setting off
  // cannot retract access while that non-loopback socket is still bound.
  const remoteAccessEffective = () => remoteAccessEnabled() || !isLoopbackBindHost(actualBindHost)
  const authenticateDeviceRequest = async (req: Request) => {
    if (!remoteAccessEffective()) return null
    const bearerToken = readDeviceBearerToken(req)
    return bearerToken ? deviceStore.authenticateToken(bearerToken) : null
  }
  let prevMemoryPreviewSettings = JSON.stringify(appSettings.getSnapshot().memoryPreview)
  appSettings.onChange((snapshot) => {
    const next = JSON.stringify(snapshot.memoryPreview)
    if (next === prevMemoryPreviewSettings) return
    prevMemoryPreviewSettings = next
    memory.logger.event({
      type: "memory.setting",
      section: "memoryPreview",
      value: { ...snapshot.memoryPreview },
    })
  })
  await keybindings.initialize()
  const updateManager = SELF_UPDATE_ENABLED && options.update
    ? new UpdateManager({
      currentVersion: options.update.version,
      fetchLatestVersion: options.update.fetchLatestVersion,
      installVersion: options.update.installVersion,
      devMode: runtimeProfile === "dev",
      })
    : null
  const releaseNotice = options.releaseCheck
    ? new ReleaseNotice({ currentVersion: APP_VERSION, dataDir: store.dataDir })
    : null
  // Post-turn memory passes run on the selected CLI runtime when available.
  const branchMemory = createBranchJsonCaller({ resolve: async context => {
    const chat = context.sessionId ? store.getChat(context.sessionId) : undefined
    const project = store.getProject(context.projectId ?? chat?.projectId ?? "")
    const current = context.sessionId ? agent?.memoryRuntimeChoice(context.sessionId) : undefined
    const provider = current?.provider ?? chat?.provider ?? "claude"
    const messages = chat ? store.getMessages(chat.id) : []
    const lastInit = messages.filter(message => message.kind === "system_init").at(-1)
    const model = current?.model ?? lastInit?.model ?? appSettings.getSnapshot().providerDefaults[provider].model
      ?? getServerProviderCatalog(provider).defaultModel
    const localPath = project?.localPath ?? process.cwd()
    // Local ACP engines never expose their native session to a Board branch;
    // the user's explicit isolated-analysis grant is the only route, and an
    // unconfigured local gets no fallback.
    if (isLocalAcpProvider(provider)) {
      return { provider, localPath, model, parentSessionToken: null, isolatedAnalysis: isolatedAnalysisFor(provider) }
    }
    const runtime = current?.runtime ?? await resolveEngineRuntime({ engine: provider, model })
    return { provider, localPath, model: runtime.model, parentSessionToken: chat?.sessionToken ?? null, subprocessEnv: runtime.env, runtime }
  } })
  const memoryLlm = branchMemory.callJson
  const nativeMemoryHome = homedir()
  const nativeMemory = new NativeMemoryImportService({
    memory,
    discovery: new NativeMemoryDiscovery(nativeMemoryHome, () => [
      { id: "personal", label: "Personal engine memory", path: nativeMemoryHome, owner: { scope: "personal" } },
      ...store.listProjects().map(project => ({
        id: `project:${project.id}`, label: project.title, path: project.localPath,
        owner: { scope: "project" as const, projectId: project.id },
      })),
    ], { claudeConfigDir: process.env.CLAUDE_CONFIG_DIR, codexHome: process.env.CODEX_HOME }),
    projectHomes: {
      open: async (localPath, label) => {
        const existing = store.listProjects().find(project => path.resolve(project.localPath) === path.resolve(localPath))
        const project = await store.openProject(localPath, label === localPath ? undefined : label)
        return { projectId: project.id, created: !existing }
      },
      remove: projectId => store.removeProject(projectId),
    },
    isClaimSuppressed: (content, exactOwner) => memory.store.wasMemorySuppressed(content, exactOwner),
  })
  onStartupCleanup(() => nativeMemory.close())
  // Cross-context transfer judgment (as-is / rewrite / context-bound) — the
  // route degrades to a verbatim proposal without it.
  const memoryTransfer = createTransferService({ callJson: memoryLlm })
  // Sensitive-candidate redaction (DG1 "confirm" branch) — the route REFUSES
  // without it (a failed redaction must never look like a clean one).
  const memorySanitize = createSanitizeService({ callJson: memoryLlm })
  // Revision drafting (DG4 "propose fixes"): after a repeat-violation streak
  // the system drafts a replacement that lands on the review lane. Exists only
  // where there IS a review lane and a trace pass to trigger it.
  const memoryRevision =
    createRevisionService({ memory, callJson: memoryLlm })
  if (memoryRevision) {
    const scan = memoryRevision.scanAndPropose.bind(memoryRevision)
    memoryRevision.scanAndPropose = input => branchMemory.run({ sessionId: input.sessionId }, () => scan(input))
    // Drafting follows the chat that passed audit admission, not an unrelated route hint.
    const draft = memoryRevision.draftFor.bind(memoryRevision)
    memoryRevision.draftFor = (id, meta) => branchMemory.run({ sessionId: meta.sessionId }, () => draft(id, meta))
  }
  // Applies user-reviewed Checkup actions. Detection belongs to the
  // Checkup service; this service only validates and commits those actions.
  // The session clock shared by Checkup and Transfer: prior sessions of
  // the project that actually RAN a turn (lastTurnOutcome is replayed from
  // turn events) — a fork that only copied a transcript sets hasMessages
  // without ever running, and an archived chat still happened; neither must
  // skew 过期.
  const listRecentSessions = (projectId: string | undefined, excludeSessionId?: string) => {
    if (!projectId) return []
    return store
      .listChats()
      .filter((c) => c.projectId === projectId && c.id !== excludeSessionId && c.lastTurnOutcome !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((c) => ({ id: c.id, startedAt: new Date(c.createdAt).toISOString() }))
  }
  const memoryMaintenance = createMaintenanceService({
        memory,
        // Enables the redundant-pair merge action (LLM-drafted merge proposals).
        callJson: memoryLlm,
      })
  // Library checkup: three parallel LLM queries + merge, cached by library content.
  const memoryCheckup =
    createCheckupService({ memory, callJson: memoryLlm, listRecentSessions })
  // Transfer detection: turn end prepares source-side rules from other
  // contexts; each next prompt reruns relevance and task-bound Decode/landing.
  // Requires the transfer service to prepare and land rules.
  const memoryTransferDetect =
    memoryTransfer
      ? createTransferDetectService({
          memory,
          callJson: memoryLlm,
          transfer: memoryTransfer,
          listRecentSessions,
          listProjects: () => store.listProjects().map((p) => ({ id: p.id, title: p.title })),
        })
      : null
  // "Ask agent to revise" on the Step 2 gate — natural-language adjustment of
  // the injected set. Same availability as the gate itself.
  const memoryReviseInjection =
    createReviseInjectionService({ callJson: memoryLlm })
  const memoryUsePlan =
    createUsePlanService({ callJson: memoryLlm })
  let agent: AgentCoordinator | null = null
  const auditAdmission = createAuditAdmission({
    store,
    hasAnalysisGrant: provider => Boolean(isolatedAnalysisFor(provider)),
    isMemoryVisible: (chatId, memoryId) => {
      const chat = store.getChat(chatId)
      return Boolean(chat && memory.injectedFor(chat.projectId, chatId).some((item) => item.id === memoryId))
    },
  })
  const memoryCapture = createCaptureService({
    memory, callJson: memoryLlm,
  })
  if (memoryCapture) {
    const route = memoryCapture.routeProposal.bind(memoryCapture)
    memoryCapture.routeProposal = (raw, input) => branchMemory.run(input, () => route(raw, input))
  }
  const harnessPolicies = new HarnessPolicyService()
  const hostActions = new HostActionService({
    dataDir: store.dataDir,
    policy: harnessPolicies,
    workspaceStillCurrent: lease => {
      const chat = store.getChat(lease.chatId)
      const project = store.getProject(lease.workspaceRef)
      try { return Boolean(chat && chat.projectId === lease.workspaceRef && project && realpathSync(project.localPath) === lease.workspaceRoot) }
      catch { return false }
    },
  })
  onStartupCleanup(() => hostActions.close())
  const activeAgent = new AgentCoordinator({
    harnessPolicies,
    hostActions,
    stableToolSchemas: () => toCodexDynamicTools(hostActionToolSpecs()).map(tool => ({ name: tool.name, description: tool.description, schema: tool.inputSchema })),
    store,
    memory,
    memoryBranches: true,
    getMemorySettings: () => appSettings.getSnapshot().memory,
    getMemoryPreviewSettings: () => appSettings.getSnapshot().memoryPreview,
    capture: memoryCapture,
    // No logger: the coordinator CAS-validates trace verdicts against live
    // memory state and emits memory.trace itself.
    memoryTrace: createTraceService({ callJson: memoryLlm }),
    memoryRevision,
    memoryCheckup,
    memoryTransferDetect,
    // Sidecar relevance prediction on the receipt (REDESIGN D6): the receipt
    // itself stays a pure plan readout; the prediction arrives as its own
    // entry, visually marked as a guess.
    memoryRelevance: createRelevanceService({ callJson: memoryLlm }),
    memoryUsePlan,
    memoryPreview: true,
    onStateChange: (chatId?: string, options?: { immediate?: boolean }) => {
      if (chatId) {
        if (options?.immediate) {
          void router.broadcastChatStateImmediately(chatId)
          return
        }
        router.scheduleChatStateBroadcast(chatId)
        return
      }
      router.scheduleBroadcast()
    },
  })
  agent = activeAgent
  appSettings.onChange(() => activeAgent.memorySettingsChanged())
  onStartupCleanup(() => activeAgent.shutdownRuntime())
  router = createWsRouter({
    hostActions,
    modelAccess,
    store,
    diffStore,
    agent: activeAgent,
    terminals,
    keybindings,
    appSettings,
    llmProvider: {
      read: readLlmProviderSnapshot,
      write: writeLlmProviderSettings,
      validate: validateLlmProviderCredentials,
    },
    refreshDiscovery,
    getDiscoveredProjects: () => discoveredProjects,
    machineDisplayName,
    updateManager,
    releaseNotice,
    // Thunk: actualPort is assigned when Bun.serve binds, later in this fn.
    getSelfPort: () => actualPort,
  })
  onStartupCleanup(() => router.dispose())
  const traceCorrection = createTraceCorrectionTransport(store, chatId => router.broadcastChatStateImmediately(chatId))

  const deviceSockets = new Map<string, Set<ServerWebSocket<ClientState>>>()
  const trackDeviceSocket = (ws: ServerWebSocket<ClientState>) => {
    const deviceId = ws.data.deviceId
    if (!deviceId) return
    const sockets = deviceSockets.get(deviceId) ?? new Set<ServerWebSocket<ClientState>>()
    sockets.add(ws)
    deviceSockets.set(deviceId, sockets)
  }
  const untrackDeviceSocket = (ws: ServerWebSocket<ClientState>) => {
    const deviceId = ws.data.deviceId
    if (!deviceId) return
    const sockets = deviceSockets.get(deviceId)
    if (!sockets) return
    sockets.delete(ws)
    if (!sockets.size) deviceSockets.delete(deviceId)
  }
  let serverInitiatedWsClose = false
  const closeRevokedDeviceSocket = (socket: ServerWebSocket<ClientState>) => {
    try {
      serverInitiatedWsClose = true
      socket.close(4001, "Device revoked")
    } catch {
      // Already-closing sockets do not need another close frame.
    }
  }
  const removeDeviceRevokeListener = deviceStore.onRevoke((deviceId) => {
    for (const socket of [...(deviceSockets.get(deviceId) ?? [])]) {
      closeRevokedDeviceSocket(socket)
    }
  })
  onStartupCleanup(removeDeviceRevokeListener)

  const distDir = path.join(import.meta.dir, "..", "..", "dist", "client")

  const MAX_PORT_ATTEMPTS = 20
  let actualPort = port

  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    try {
      server = Bun.serve<ClientState>({
        port: actualPort,
        hostname,
        idleTimeout: 60,
        error(err) {
          console.error(`${LOG_PREFIX} http handler error:`, err)
          return uiJson({ error: "Internal server error" }, { status: 500 })
        },
        maxRequestBodySize: MAX_REQUEST_BODY_SIZE_BYTES,
        async fetch(req, serverInstance) {
          const url = new URL(req.url)
          const clientAddress = serverInstance.requestIP(req)?.address ?? null
          const isLoopbackClient = isLoopbackClientAddress(clientAddress)
          const sessionAuthenticated = auth?.isAuthenticated(req) ?? false
          // Host-level evidence is a password session or the
          // loopback-no-password exemption — never a device bearer token.
          const hostAuthenticated = sessionAuthenticated || (auth === null && isLoopbackClient)
          const htmlDocumentNavigation = isHtmlDocumentNavigationRequest(req, url)

          // Dev-server preview requests encode the target port in either a
          // localhost subdomain or /__memosync/preview/<port> path, then proxy
          // inside this process's network namespace (see preview-proxy.ts).
          // Executable preview content must live on an ISOLATED origin
          // (<port>.localhost locally, or MEMOSYNC_PREVIEW_ORIGIN when the app
          // is reached through a public gateway) so it can never read the
          // host-only app session cookie or call authenticated /api routes.
          const previewPort = previewProxyTarget(req, actualPort)
          const onPreviewOrigin = previewOriginHost !== null && url.host === previewOriginHost
          if (previewPort !== null || onPreviewOrigin) {
            // The preview branch intentionally runs before the /api gate below,
            // so proxied upstream traffic must repeat the same network exposure
            // decision here. The preview cookie counts as session evidence only
            // for this decision; the stricter preview-cookie check below still
            // prevents an app session cookie alone from unlocking this origin.
            const proxiesPreviewUpstream = previewPort !== null && (isPreviewHostForm(url.host) || onPreviewOrigin)
            const authenticatedPreviewDevice = proxiesPreviewUpstream ? await authenticateDeviceRequest(req) : null
            const previewCredentialAuthenticated = proxiesPreviewUpstream && auth !== null && previewPort !== null
              ? auth.isPreviewAuthenticated(req, previewPort)
              : false
            const previewUpstreamAuthorized = proxiesPreviewUpstream && authorizeMemoSyncRequest({
              isLoopbackClient,
              passwordAuthEnabled: auth !== null,
              sessionAuthenticated: sessionAuthenticated || previewCredentialAuthenticated,
              deviceAuthenticated: authenticatedPreviewDevice !== null,
            })
            if (auth && url.pathname === PREVIEW_CALLBACK_PATH) {
              return auth.handlePreviewCallback(req)
            }
            if (previewPort === null) {
              return new Response("Not found", { status: 404 })
            }
            if (!isPreviewHostForm(url.host) && !onPreviewOrigin) {
              // Path form on the app origin: redirect navigations to the
              // isolated origin and explicitly block everything else —
              // upstream content never executes here.
              if (!isPreviewNavigationRequest(req)) {
                return new Response("Forbidden", { status: 403 })
              }
              if (auth && auth.isAuthenticated(req)) {
                return auth.previewTicketRedirect(req, previewPort)
              }
              const isolated = isolatedPreviewTarget(
                req,
                previewPort,
                previewOrigin,
                stripPreviewPathPrefix(url.pathname, previewPort),
              )
              if (isolated) {
                return Response.redirect(`${isolated.origin}${isolated.path}${url.search}`, 302)
              }
              return new Response(
                renderStandalonePreviewError("origin"),
                { status: 403, headers: { "content-type": "text/html; charset=utf-8" } },
              )
            }
            if (!validateRequestOrigin(req, {
              trustProxy,
              allowedOrigins,
            })) {
              return new Response("Forbidden", { status: 403 })
            }
            if (auth && !previewCredentialAuthenticated) {
              const bootstrap = auth.previewBootstrapRedirect(req, previewPort)
              if (bootstrap) return bootstrap
              return new Response("Unauthorized", { status: 401 })
            }
            if (!previewUpstreamAuthorized) {
              return new Response("Unauthorized", { status: 401 })
            }
            return proxyPreviewRequest(req, url, previewPort)
          }

          if (url.pathname === "/auth/status") {
            return auth
              ? auth.handleStatus(req)
              : uiJson({ enabled: false, authenticated: true })
          }

          if (url.pathname === "/auth/logout") {
            if (req.method !== "POST") {
              return new Response(null, { status: 405, headers: { Allow: "POST" } })
            }

            return auth
              ? auth.handleLogout(req)
              : uiJson({ ok: true })
          }

          if ((url.pathname === "/ws" || url.pathname.startsWith("/api/")) && !validateRequestOrigin(req, {
            trustProxy: options.trustProxy ?? false,
            allowedOrigins,
          })) {
            return new Response("Forbidden", { status: 403 })
          }

          let authenticatedDevice: Device | null = null
          if (url.pathname === "/ws" || url.pathname.startsWith("/api/") || htmlDocumentNavigation) {
            authenticatedDevice = await authenticateDeviceRequest(req)
          }

          // Pairing creation and status polling are the only unauthenticated
          // /api routes. The code is the proof of possession for status reads;
          // both exist only while remote access is effectively exposed.
          const publicPairingResponse = await handlePublicPairingEndpoint({
            req,
            url,
            deviceStore,
            clientIp: clientAddress ?? "unknown",
            remoteAccessEnabled: remoteAccessEffective,
          })
          if (publicPairingResponse) {
            return publicPairingResponse
          }

          if (auth) {
            if (url.pathname === PREVIEW_GRANT_PATH) {
              if (req.method !== "GET") {
                return new Response(null, { status: 405, headers: { Allow: "GET" } })
              }
              return auth.handlePreviewGrant(req)
            }

            if (url.pathname === PREVIEW_TICKETS_PATH) {
              if (req.method !== "POST") {
                return new Response(null, { status: 405, headers: { Allow: "POST" } })
              }
              return auth.handlePreviewTicketMint(req)
            }

            if (url.pathname === "/auth/login") {
              if (req.method === "GET") {
                return auth.redirectToApp(req)
              }
              if (req.method === "POST") {
                return auth.handleLogin(req, "/")
              }
              return new Response(null, { status: 405, headers: { Allow: "GET, POST" } })
            }
          }

          if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) {
            const authorized = authorizeMemoSyncRequest({
              isLoopbackClient,
              passwordAuthEnabled: auth !== null,
              sessionAuthenticated,
              deviceAuthenticated: authenticatedDevice !== null,
            })
            if (!authorized) {
              return url.pathname === "/ws"
                ? new Response("Unauthorized", { status: 401 })
                : uiJson({ error: "Unauthorized" }, { status: 401 })
            }

            const remoteAccessResponse = await handleAuthenticatedRemoteAccessEndpoint({
              req,
              url,
              deviceStore,
              port: actualPort,
              bindHost: actualBindHost,
              bindControlledExternally: options.host !== undefined,
              remoteAccessEnabled,
              hostAuthenticated,
            })
            if (remoteAccessResponse) {
              return remoteAccessResponse
            }
          }

          if (url.pathname === "/ws") {
            const upgraded = serverInstance.upgrade(req, {
              data: {
                subscriptions: new Map(),
                snapshotSignatures: new Map(),
                hostAuthenticated,
                ...(authenticatedDevice ? { deviceId: authenticatedDevice.id } : {}),
              },
            })
            return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 })
          }

          if (url.pathname === "/health") {
            return uiJson({ ok: true, port: actualPort })
          }

          const uploadResponse = await handleProjectUpload(req, url, store, uploadReceipts)
          if (uploadResponse) {
            return uploadResponse
          }

          const deleteUploadResponse = await handleProjectUploadDelete(req, url, store, uploadReceipts)
          if (deleteUploadResponse) {
            return deleteUploadResponse
          }

          const attachmentContentResponse = await handleAttachmentContent(req, url, store)
          if (attachmentContentResponse) {
            return attachmentContentResponse
          }

          const projectFileContentResponse = await handleProjectFileContent(req, url, store)
          if (projectFileContentResponse) {
            return projectFileContentResponse
          }

          const workspaceResponse = await handleWorkspaceRequest(req, url, store, {
          })
          if (workspaceResponse) {
            return workspaceResponse
          }

          const memoryResponse = await branchMemory.run(
            url.pathname.startsWith("/api/memories") ? await memoryRequestContext(req, url) : {},
            () => handleMemoryRequest(req, url, memory, {
            resolveProjectPath: projectId => store.getProject(projectId)?.localPath,
            listProjectIds: () => store.listProjects().map(project => project.id),
            nativeMemory,
            transfer: memoryTransfer,
            sanitize: memorySanitize,
            maintenance: memoryMaintenance,
            reviseInjection: memoryReviseInjection,
            usePlan: memoryUsePlan,
            revision: memoryRevision,
            auditAdmission: auditAdmission,
            traceCorrection,
            workingMemoryUsePlan: (input) => activeAgent.planMemoryPreviewUses(input),
            workingMemoryRevise: input => activeAgent.reviseMemoryPreview(input),
            workingMemoryPool: ({ chatId, previewId }) => {
              const pending = activeAgent.pendingPreviews.get(chatId)
              if (!pending?.published || pending.previewId !== previewId) return null
              const chat = store.getChat(chatId)
              if (!chat) return null
              const previewPool = new Set(pending.memoryIds)
              return memory.injectedFor(chat.projectId, chatId)
                .filter((item) => previewPool.has(item.id))
                .map((item) => item.id)
            },
          }))
          if (memoryResponse) {
            return memoryResponse
          }

          if (url.pathname === "/api/model-registry/models" && req.method === "GET") {

            const connection = await resolvePiConnection()
            return uiJson({ models: connection ? await loadRegistryModels(connection, url.searchParams.get("model") ?? undefined) : [] })
          }

          if (url.pathname === "/api/providers") {
            return uiJson({ data: deployedProviders() })
          }

          // Add Project's path picker browses the WORKSPACE machine's
          // filesystem so users can select a path where the agent runs.
          if (url.pathname === "/api/workspace/dirs") {
            return uiJson({ data: listWorkspaceDirectories(url.searchParams.get("path") ?? undefined) })
          }

          // Without a password there is no sign-in wall for a LAN browser to
          // discover. Do not hand it an app shell whose every API and socket
          // call then fails; explain pairing/password approval instead. When
          // a password exists the app's own auth wall remains the correct UX.
          if (
            htmlDocumentNavigation
            && !isLoopbackClient
            && remoteAccessEffective()
            && auth === null
            && !sessionAuthenticated
            && authenticatedDevice === null
          ) {
            return remoteAccessInterstitialResponse()
          }

          return serveStatic(distDir, url.pathname)
        },
        websocket: {
          open(ws) {
            const deviceId = ws.data.deviceId
            if (deviceId && !deviceStore.isDeviceActive(deviceId)) {
              // The token can be revoked after upgrade authentication but before
              // this open callback; do not register or send snapshots to it.
              closeRevokedDeviceSocket(ws)
              return
            }
            trackDeviceSocket(ws)
            router.handleOpen(ws)
          },
          message(ws, raw) {
            router.handleMessage(ws, raw)
          },
          drain(ws) {
            void router.handleDrain(ws)
          },
          close(ws) {
            untrackDeviceSocket(ws)
            router.handleClose(ws)
          },
        },
      })
      // port 0 = ephemeral: adopt whatever the OS actually bound.
      actualPort = server.port ?? actualPort
      actualBindHost = server.hostname ?? hostname
      break
    } catch (err: unknown) {
      const isAddrInUse =
        err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EADDRINUSE"
      if (!isAddrInUse || strictPort || attempt === MAX_PORT_ATTEMPTS - 1) {
        throw err
      }
      console.log(`Port ${actualPort} is in use, trying ${actualPort + 1}...`)
      actualPort++
    }
  }

  const stopServer = server!.stop.bind(server!)
  server!.stop = (closeActiveConnections?: boolean) => { disposeModelAccess(); return stopServer(closeActiveConnections) }
  onStartupCleanup(() => server.stop(true))
  const stopTraceCorrectionDelivery = startTraceCorrectionDelivery(memory, traceCorrection)
  onStartupCleanup(stopTraceCorrectionDelivery)
  // Do not launch writers until startup can no longer fail to bind, and not
  // before agents can find their CLIs on the login shell's PATH.
  const staleEmptyChatPruneInterval = setInterval(() => {
    void router.pruneStaleEmptyChats()
      .then(() => router.broadcastSnapshots())
  }, STALE_EMPTY_CHAT_PRUNE_INTERVAL_MS)
  onStartupCleanup(() => clearInterval(staleEmptyChatPruneInterval))
  releaseNotice?.start()
  onStartupCleanup(() => releaseNotice?.stop())
  activeAgent.recoverAutomaticCaptures()
  void activeAgent.drainOrphanedQueues()

  const shutdown = async () => {
    clearInterval(staleEmptyChatPruneInterval)
    releaseNotice?.stop()
    const shutdownErrors: unknown[] = []
    const attempt = async (action: () => void | Promise<void>) => {
      try {
        await action()
      } catch (error) {
        shutdownErrors.push(error)
      }
    }
    // Bun's stop promise can remain pending after a server-initiated WebSocket
    // close even though the socket is gone (observed with device revocation).
    // Only that case gets a bounded wait; stop(true) has already initiated
    // teardown synchronously, so the rest of shutdown need not block on it.
    const stopHttpServer = async () => {
      const stopped = server.stop(true).then(() => "stopped" as const)
      if (!serverInitiatedWsClose) {
        await stopped
        return
      }
      let timeout: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<"timed-out">((resolve) => {
        timeout = setTimeout(() => resolve("timed-out"), 250)
      })
      try {
        if (await Promise.race([stopped, timedOut]) === "timed-out") {
          void stopped.catch((error: unknown) => console.warn(`${LOG_PREFIX} http server stop failed after shutdown continued:`, error))
        }
      } finally {
        if (timeout) clearTimeout(timeout)
      }
    }
    await attempt(stopHttpServer)
    await attempt(stopTraceCorrectionDelivery)
    for (const chatId of [...activeAgent.activeTurns.keys()]) {
      await attempt(() => activeAgent.cancel(chatId))
    }
    await attempt(() => activeAgent.shutdownRuntime())
    await attempt(() => activeAgent.forceStopAllTurns())
    await attempt(() => stopGateway())
    await attempt(() => router.dispose())
    await attempt(() => removeDeviceRevokeListener())
    await attempt(() => hostActions.close())
    await attempt(() => appSettings.dispose())
    await attempt(() => keybindings.dispose())
    await attempt(() => terminals.closeAll())
    await attempt(() => nativeMemory.close())
    await attempt(() => memory.close())
    await attempt(() => store.compact())
    if (shutdownErrors.length === 1) throw shutdownErrors[0]
    if (shutdownErrors.length > 1) {
      throw new AggregateError(shutdownErrors, "MemoSync shutdown failed")
    }
  }

  return {
    port: actualPort,
    host: actualBindHost,
    store,
    diffStore,
    updateManager,
    stop: shutdown,
  }
}

export async function handleProjectUpload(
  req: Request,
  url: URL,
  store: EventStore,
  receipts: DraftUploadReceipts,
) {
  if (req.method !== "POST") {
    return null
  }

  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads$/)
  if (!match) {
    return null
  }

  const project = store.getProject(match[1])
  if (!project) {
    return uiJson({ error: "Project not found" }, { status: 404 })
  }
  const tracking: UploadTracking = { receipts, draftWrites: project.draftOnly ? [] : undefined }

  const declaredSize = Number(req.headers.get("content-length"))
  if (Number.isFinite(declaredSize) && declaredSize > MAX_REQUEST_BODY_SIZE_BYTES) {
    return uiJson({ error: "Upload request is too large." }, { status: 413 })
  }

  let formData: FormData
  try {
    formData = await req.formData()
  } catch {
    return uiJson({ error: "Could not read the upload request. Please try again." }, { status: 400 })
  }
  const files = formData
    .getAll("files")
    .filter((value): value is File => value instanceof File)

  if (files.length === 0) {
    return uiJson({ error: "No files uploaded" }, { status: 400 })
  }

  const validationError = validateUploadFiles(files)
  if (validationError) {
    return uiJson({ error: validationError.error }, { status: validationError.status })
  }

  const clientSizes = formData.getAll("clientFileSizes")
  if (clientSizes.length > 0) {
    if (clientSizes.length !== files.length || clientSizes.some((value) =>
      typeof value !== "string" || !value.trim() || !Number.isSafeInteger(Number(value)) || Number(value) < 0
    )) {
      return uiJson({ error: "Invalid upload size metadata." }, { status: 400 })
    }
    if (files.some((file, index) => file.size !== Number(clientSizes[index]))) {
      return uiJson({ error: "The uploaded file size does not match. Please try again." }, { status: 400 })
    }
  }

  try {
    const attachments = await persistUploadedFiles({
      projectId: project.id,
      localPath: project.localPath,
      files,
      tracking,
    })
    if (tracking.draftWrites) {
      if (!store.getProject(project.id)) {
        // No response has left this handler; these writes were never delivered.
        await Promise.all(tracking.draftWrites.map(write => receipts.discard(write)))
        return uiJson({ error: "Project not found" }, { status: 404 })
      }
      // Sideband only: don't persist delete authority in attachment drafts or sent messages.
      const cleanupReceipts = Object.fromEntries(tracking.draftWrites.map((write, i) => [attachments[i]!.id, receipts.publish(write)]))
      return uiJson({ attachments, cleanupReceipts })
    }
    return uiJson({ attachments })
  } catch (error) {
    console.error("[uploads] Upload failed:", error)
    return uiJson({ error: "Upload failed" }, { status: 500 })
  }
}

async function handleAttachmentContent(req: Request, url: URL, store: EventStore) {
  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads\/([^/]+)\/content$/)
  if (!match) {
    return null
  }

  if (req.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: {
        Allow: "GET",
      },
    })
  }

  const project = store.getProject(match[1])
  if (!project) {
    return uiJson({ error: "Project not found" }, { status: 404 })
  }

  const storedName = decodeURIComponent(match[2])
  if (!storedName || storedName.includes("/") || storedName.includes("\\") || storedName === "." || storedName === "..") {
    return uiJson({ error: "Invalid attachment path" }, { status: 400 })
  }

  const resolved = await resolveExistingProjectUpload(project.localPath, storedName)
  if (!resolved.ok) {
    return uiJson(
      { error: resolved.reason === "outside" ? "Invalid attachment path" : "Attachment not found" },
      { status: resolved.reason === "outside" ? 400 : 404 }
    )
  }
  const filePath = resolved.path
  const file = Bun.file(filePath)
  try {
    const info = await stat(filePath)
    if (!info.isFile()) {
      return uiJson({ error: "Attachment not found" }, { status: 404 })
    }
  } catch {
    return uiJson({ error: "Attachment not found" }, { status: 404 })
  }

  return new Response(file, {
    headers: {
      "Content-Type": inferAttachmentContentType(storedName, file.type),
      "X-Content-Type-Options": "nosniff",
    },
  })
}

// Exported for tests (project-file-content.test.ts) — not part of the public API.
export async function handleProjectFileContent(
  req: Request,
  url: URL,
  store: EventStore,
) {
  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/files\/([^/]+)\/content$/)
  if (!match) {
    return null
  }

  if (req.method !== "GET" && req.method !== "PUT") {
    return new Response(null, {
      status: 405,
      headers: {
        Allow: "GET, PUT",
      },
    })
  }

  if (req.method === "PUT") {
  }

  try {
    const project = store.getProject(match[1])
    if (!project) {
      return uiJson({ error: "Project not found" }, { status: 404 })
    }

    const requestedRelativePath = decodeURIComponent(match[2])
    const relativePath = path.posix.normalize(requestedRelativePath.replaceAll("\\", "/"))
    if (!relativePath || relativePath === "." || relativePath.startsWith("../") || relativePath.includes("/../") || path.posix.isAbsolute(relativePath)) {
      return uiJson({ error: "Invalid project file path" }, { status: 400 })
    }
    const resolved = await resolveExistingPathWithinRoot(project.localPath, relativePath)
    if (!resolved.ok) {
      return uiJson(
        { error: resolved.reason === "outside" ? "Invalid project file path" : "File not found" },
        { status: resolved.reason === "outside" ? 400 : 404 }
      )
    }
    const filePath = resolved.path

    const file = Bun.file(filePath)
    let initialInfo: BigIntStats
    try {
      initialInfo = await stat(filePath, { bigint: true })
      if (!initialInfo.isFile()) {
        return uiJson({ error: "File not found" }, { status: 404 })
      }
    } catch {
      return uiJson({ error: "File not found" }, { status: 404 })
    }

    if (req.method === "PUT") {
      // Save from the Files editor. Existing files only (resolve above already
      // 404s otherwise), so the panel can't create paths the tree doesn't show.
      const declaredSize = Number(req.headers.get("content-length"))
      const editor = url.searchParams.get("editor") === "1"
      const expected = req.headers.get("if-match")
      if (editor && !expected) return uiJson({ error: "If-Match is required" }, { status: 428 })
      if (Number.isFinite(declaredSize) && declaredSize > MAX_EDITOR_SAVE_BYTES) {
        return uiJson({ error: "File too large to save" }, { status: 413 })
      }
      const body = editor ? Buffer.from(await req.arrayBuffer()) : await req.text()
      if (Buffer.byteLength(body, "utf8") > MAX_EDITOR_SAVE_BYTES) {
        return uiJson({ error: "File too large to save" }, { status: 413 })
      }
      if (Buffer.isBuffer(body)) {
        return await serializeEditorWrite(initialInfo, async () => {
          try {
            const handle = await open(filePath, "r+")
            try {
              const handleInfo = await handle.stat({ bigint: true })
              if (!handleInfo.isFile()) return uiJson({ error: "File not found" }, { status: 404 })
              if (handleInfo.dev !== initialInfo.dev || handleInfo.ino !== initialInfo.ino) {
                return uiJson({ error: "File changed" }, { status: 412 })
              }
              const current = await editorSnapshot(handle)
              if (!current || editorEtag(current) !== expected) return uiJson({ error: "File changed" }, { status: 412 })
              const encodingError = editorEncodingError(current) ?? editorEncodingError(body)
              if (encodingError) return encodingError
              const currentPath = await resolveExistingPathWithinRoot(project.localPath, relativePath)
              if (!currentPath.ok) return uiJson({ error: "File not found" }, { status: 404 })
              if (currentPath.path !== filePath) return uiJson({ error: "File changed" }, { status: 412 })
              const currentInfo = await stat(currentPath.path, { bigint: true })
              if (!currentInfo.isFile()) return uiJson({ error: "File not found" }, { status: 404 })
              if (currentInfo.dev !== handleInfo.dev || currentInfo.ino !== handleInfo.ino) {
                return uiJson({ error: "File changed" }, { status: 412 })
              }
              // GET's Response.text() consumes one BOM. Keep a metadata BOM ahead of the draft
              // if the file had one or if a newly leading content U+FEFF would otherwise be lost.
              const bytes = startsWithBom(current) || startsWithBom(body) ? Buffer.concat([UTF8_BOM, body]) : body
              if (bytes.length > MAX_EDITOR_SAVE_BYTES) return uiJson({ error: "File too large to save" }, { status: 413 })
              let offset = 0
              while (offset < bytes.length) {
                const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset)
                if (!bytesWritten) throw new Error("Failed to write file")
                offset += bytesWritten
              }
              await handle.truncate(bytes.length)
              return uiJson({ data: { saved: true, size: bytes.length } }, { headers: { ETag: editorEtag(bytes) } })
            } finally {
              await handle.close()
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return uiJson({ error: "File not found" }, { status: 404 })
            return uiJson({ error: "Failed to write file" }, { status: 500 })
          }
        })
      }
      try {
        await Bun.write(filePath, body)
        const written = await stat(filePath)
        if (!written.isFile()) throw new Error("File save target is not a file")
      } catch (error) {
        const status = error !== null && typeof error === "object" && "status" in error && error.status === 409 ? 409 : 500
        return uiJson(
          { error: "Failed to write file" },
          { status },
        )
      }
      return uiJson({ data: { saved: true, size: Buffer.byteLength(body, "utf8") } })
    }

    if (url.searchParams.get("editor") === "1") {
      try {
        const handle = await open(filePath, "r")
        try {
          const bytes = await editorSnapshot(handle)
          if (!bytes) return uiJson({ error: "File too large to open" }, { status: 413 })
          const encodingError = editorEncodingError(bytes)
          if (encodingError) return encodingError
          return new Response(bytes, { headers: {
            "Content-Type": inferProjectFileContentType(relativePath, file.type),
            "Content-Length": String(bytes.byteLength),
            "X-Content-Type-Options": "nosniff",
            ETag: editorEtag(bytes),
          } })
        } finally {
          await handle.close()
        }
      } catch {
        return uiJson({ error: "File not found" }, { status: 404 })
      }
    }
    return new Response(file, {
      headers: {
        "Content-Type": inferProjectFileContentType(relativePath, file.type),
        "X-Content-Type-Options": "nosniff",
      },
    })
  } finally {
  }
}

export async function handleProjectUploadDelete(
  req: Request,
  url: URL,
  store: EventStore,
  receipts: DraftUploadReceipts,
) {
  if (req.method !== "DELETE") {
    return null
  }

  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads\/([^/]+)$/)
  if (!match) {
    return null
  }

  const storedName = decodeURIComponent(match[2])
  if (!storedName || storedName.includes("/") || storedName.includes("\\") || storedName === "." || storedName === "..") {
    return uiJson({ error: "Invalid attachment path" }, { status: 400 })
  }

  const receipt = req.headers.get("X-MemoSync-Upload-Receipt")
  if (receipt !== null) {
    const write = receipts.take(match[1], storedName, receipt)
    return uiJson({ ok: !!write && await receipts.discard(write) })
  }
  const project = store.getProject(match[1])
  if (!project) {
    return uiJson({ error: "Project not found" }, { status: 404 })
  }
  // Without a receipt the caller proves which bytes it means to remove. A
  // rebound or restored chip can name a file that has since been replaced;
  // deleting by stored name alone could unlink somebody else's content.
  const sha256 = req.headers.get("X-MemoSync-Upload-Sha256")
  if (!sha256) return uiJson({ ok: false })
  const deleted = await deleteProjectUpload({
    localPath: project.localPath,
    storedName,
    expectedSha256: sha256,
  })

  return uiJson({ ok: deleted })
}

async function serveStatic(distDir: string, pathname: string) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname
  const filePath = path.join(distDir, requestedPath)
  const indexPath = path.join(distDir, "index.html")

  const file = Bun.file(filePath)
  if (await file.exists()) {
    return new Response(file, {
      headers: getStaticHeaders(requestedPath),
    })
  }

  const indexFile = Bun.file(indexPath)
  if (await indexFile.exists()) {
    return new Response(indexFile, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    })
  }

  return new Response(
    `${APP_NAME} client bundle not found. Run \`bun run build\` inside workbench/ first.`,
    { status: 503 }
  )
}

function getStaticHeaders(requestedPath: string) {
  if (requestedPath.endsWith(".html")) {
    return {
      "Cache-Control": "no-store",
    }
  }

  return undefined
}
