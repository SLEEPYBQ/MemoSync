import type { ChildProcess } from "node:child_process"
import { AcpSessionConnection } from "./acp-session"

type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}

// Only the observed one-shot OMP write-approval form qualifies: a single
// `value` string enum that is either [Approve, Deny] or additionally offers
// the "for this session" grant we never select. Anything else fails closed.
function isWriteApproval(params: JsonObject): params is JsonObject & { sessionId: string; message: string } {
  const schema = record(params.requestedSchema)
  const properties = record(schema.properties)
  const field = record(properties.value)
  const choices = field.enum
  const validField = schema.type === "object" && Object.keys(properties).length === 1 && field.type === "string"
    && Array.isArray(schema.required) && schema.required.length === 1 && schema.required[0] === "value"
  const validChoices = Array.isArray(choices) && (
    (choices.length === 2 && choices[0] === "Approve" && choices[1] === "Deny")
    || (choices.length === 3 && choices[0] === "Approve" && choices[1] === "Approve write for this session" && choices[2] === "Deny")
  )
  return params.mode === "form" && typeof params.sessionId === "string" && typeof params.message === "string"
    && /^Allow tool: write\r?\n\s*\S/.test(params.message) && validField && validChoices
}

/**
 * OMP opt-in ACP client: the write-approval form is delegated to the caller's
 * one-shot decision callback. Only OMP's exact observed form shape is accepted;
 * session grants, free text, custom schemas and URL flow are always cancelled
 * without asking.
 */
export function createOmpAcpConnection(child: ChildProcess, ask: (request: { sessionId: string; id: string | number; message: string; signal: AbortSignal }) => Promise<boolean>) {
  return new AcpSessionConnection(child, "OMP", async (id, params, signal) => {
    if (!isWriteApproval(params)) return { action: "cancel" }
    // One-shot only: never select the "for this session" ongoing grant.
    const once = await ask({ id, sessionId: params.sessionId, message: params.message, signal })
    return signal.aborted ? { action: "cancel" } : once === true ? { action: "accept", content: { value: "Approve" } } : { action: "decline" }
  })
}
