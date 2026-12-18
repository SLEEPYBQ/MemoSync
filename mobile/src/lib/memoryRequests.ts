import type { PairingCredentials } from "../types"
import { hostBaseUrl } from "./pairing"
import { createClientRequestId } from "./chatState"

export type Scope = "personal" | "project" | "session"
export interface Item {
  id: string
  version: number
  status: "candidate" | "active" | "archived" | "discarded"
  content: string
  detail?: string
  sensitive?: boolean
  scope: Scope
  sessionId?: string
  projectId?: string
  topic?: string
  team?: { id: string }
  expiresAt?: string | null
  revisionOf?: { id: string; content: string }
  usageCount: number
  updatedAt: string
}
export interface ItemEvent {
  seq: number
  ts: string
  kind: string
  turn?: number
  sessionId?: string
  snapshot?: Pick<Item, "scope" | "content" | "detail" | "status">
}
export const stamp = (item: Item) => `${item.version}:${item.status}`
export function isPastExpiry(expiresAt?: string | null, now = Date.now()) {
  if (!expiresAt) return false
  const parsed = Date.parse(expiresAt)
  return Number.isFinite(parsed) && parsed <= now
}
export function restoreMemoryPatch(
  item: Pick<Item, "expiresAt">,
  mode: "extend" | "forever" = "extend",
  now = Date.now(),
): { status: "active"; expiresAt?: string | null } {
  if (!isPastExpiry(item.expiresAt, now)) return { status: "active" }
  return mode === "forever"
    ? { status: "active", expiresAt: null }
    : { status: "active", expiresAt: new Date(now + 7 * 86_400_000).toISOString() }
}
export function destination(scope: Scope, projectId: string, chatId: string) {
  return {
    scope,
    projectId: scope === "project" ? projectId : undefined,
    sessionId: scope === "session" ? chatId : undefined,
  }
}
export type Change =
  | { action: "create"; data: object }
  | { action: "edit"; item: Item; data: object }
  | { action: "dismiss"; item: Item }
  | { action: "revert"; item: Item; toSeq: number }
  | {
      action: "attention"
      item: Item
      other?: Item
      kind: "conflict" | "stale" | "redundant"
      decision: "archive" | "keep" | "merge"
    }
  | { action: "transfer" | "transfer-decline"; sourceId: string; data: object }

export function changeRequest(change: Change, chatId: string, surface: "chat_gate" | "board") {
  let path = ""
  let method: "POST" | "PATCH" | "DELETE" = "POST"
  let data: object = {}
  const operationId = `control:mobile-${change.action}:${createClientRequestId()}`
  const item = "item" in change ? change.item : undefined
  const id = encodeURIComponent(item?.id ?? "")
  switch (change.action) {
    case "create":
      data = change.data
      break
    case "dismiss":
      if (change.item.status !== "candidate") throw Error("Only a pending candidate can be dismissed.")
      method = "DELETE"
      path = `/${id}?surface=${surface}&operationId=${encodeURIComponent(operationId)}`
      break
    case "edit":
      method = "PATCH"
      path = `/${id}`
      data = change.data
      break
    case "revert":
      path = `/${id}/revert`
      data = { toSeq: change.toSeq }
      break
    case "attention":
      path = "/attention-resolve"
      data = {
        id: change.item.id,
        otherId: change.other?.id,
        otherReview: change.other && stamp(change.other),
        sessionId: chatId,
        kind: change.kind,
        action: change.decision,
      }
      break
    default:
      path = `/${encodeURIComponent(change.sourceId)}/${change.action}`
      data = change.data
  }
  return {
    path,
    method,
    review: item && stamp(item),
    body: method === "DELETE" ? undefined : { ...data, operationId, surface },
  }
}
export async function memoryRequest<T>(
  host: PairingCredentials,
  controller: AbortController,
  request: { path: string; method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: object; review?: string },
): Promise<T> {
  const timer = setTimeout(() => controller.abort(), 90000)
  try {
    const res = await fetch(`${hostBaseUrl(host.host, host.port, host.secure)}/api/memories${request.path}`, {
      method: request.method ?? "GET",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${host.token}`,
        ...(request.review ? { "X-MemoSync-Review": request.review } : {}),
      },
      body: request.body ? JSON.stringify(request.body) : undefined,
    })
    const body = (await res.json()) as { data?: T; error?: { message?: string } }
    if (!res.ok || body.error || body.data == null)
      throw Error(body.error?.message || "The host could not complete this request.")
    return body.data
  } finally {
    clearTimeout(timer)
  }
}

/**
 * POSTs a paired memory action to the paired host only. Fixed endpoint
 * allowlist, bearer token in the header (never in the URL), and the request
 * body is never logged since it may quote memory content. `hostBaseUrl`
 * keeps IPv6 bracket formatting and the TLS flag intact. The caller owns the
 * AbortController; the timeout only aborts, and a malformed success envelope
 * is rejected rather than applied.
 */
export function postMemory<T>(
  host: PairingCredentials,
  path:
    | "plan-injection-uses"
    | "revise-injection"
    | "pay-attention"
    | `${string}/trace-correction`
    | `${string}/draft-revision`,
  input: object,
  controller: AbortController,
) {
  return memoryRequest<T>(host, controller, { path: `/${path}`, method: "POST", body: input })
}
