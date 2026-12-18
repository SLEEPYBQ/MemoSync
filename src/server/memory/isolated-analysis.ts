// Isolated memory analysis for local ACP engines (devin, omp): a separately
// disclosed, default-OFF, user-selected model that reviews and audits memory
// WITHOUT tools, workspace access or the engine's session. The grant is
// pinned to a connection identity (endpoint protocol + base URL + model) and
// re-verified live before and after every awaited call, so a changed or
// revoked setting can never silently retarget an in-flight analysis.
//
// The ACP CLI itself still never receives credentials, memory candidates,
// branches or unselected memories — this transport only ever talks to the
// chosen endpoint.

import OpenAI from "openai"
import { memoryAnalysisTarget, type MemoryAnalysisTarget } from "../../shared/model-access"
import type { LocalAcpProvider } from "../../shared/types"
import { connectionNeedsKey, getModelAccessService } from "../model-access/service"

export interface IsolatedAnalysisMessage {
  role: "user" | "assistant"
  content: string
}

export interface IsolatedAnalysis {
  readonly target: MemoryAnalysisTarget
  /** Throws a sanitized error when the grant no longer matches live settings. */
  assertCurrent(): void
  complete(messages: IsolatedAnalysisMessage[], signal: AbortSignal): Promise<string>
}

async function completeOpenAiChat(client: OpenAI, model: string, messages: IsolatedAnalysisMessage[], signal: AbortSignal): Promise<string> {
  const stream = await client.chat.completions.create(
    { model, messages: messages.map(({ role, content }) => ({ role, content })), stream: true },
    { signal },
  )
  let text = ""
  let finishReason: string | null = null
  let sawToolCall = false
  for await (const chunk of stream) {
    const choice = chunk.choices?.[0]
    if (!choice) continue
    const delta = choice.delta
    if (delta?.tool_calls?.length || delta?.function_call) sawToolCall = true
    if (typeof delta?.content === "string") text += delta.content
    if (choice.finish_reason) finishReason = choice.finish_reason
  }
  if (sawToolCall || finishReason !== "stop" || !text.trim()) throw new Error(FAILED)
  return text
}

async function completeOpenAiResponses(client: OpenAI, model: string, messages: IsolatedAnalysisMessage[], signal: AbortSignal): Promise<string> {
  const stream = await client.responses.create(
    { model, input: messages.map(({ role, content }) => ({ role, content })), stream: true },
    { signal },
  )
  let text = ""
  let completed = false
  let sawToolCall = false
  for await (const event of stream) {
    if (event.type === "response.output_text.delta") {
      text += event.delta
    } else if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
      if (typeof event.item?.type === "string" && (event.item.type === "function_call" || event.item.type.endsWith("_call"))) sawToolCall = true
    } else if (event.type === "response.completed") {
      completed = event.response.status === "completed"
      for (const item of event.response.output ?? []) {
        if (typeof item.type === "string" && (item.type === "function_call" || item.type.endsWith("_call"))) sawToolCall = true
        if (!text && item.type === "message") {
          for (const part of item.content ?? []) {
            if (part.type === "output_text" && typeof part.text === "string") text += part.text
          }
        }
      }
    } else if (event.type === "response.failed" || event.type === "response.incomplete") {
      completed = false
    }
  }
  if (sawToolCall || !completed || !text.trim()) throw new Error(FAILED)
  return text
}

const REVOKED = "memory-analysis-revoked"
const FAILED = "memory-analysis-failed"

/** The saved grant object as the service sees it right now; undefined = no valid grant. */
function currentTarget(engine: LocalAcpProvider): MemoryAnalysisTarget | undefined {
  const service = getModelAccessService()
  if (!service) return
  const setup = service.setup(engine)
  if (setup.localAcpEnabled !== true || !setup.memoryAnalysis) return
  const status = service.getSnapshot().engines[engine]
  if (!status?.ready) return
  const connection = service.connection(setup.memoryAnalysis.connectionId)
  if (!connection || connection.readOnly) return
  const rebuilt = memoryAnalysisTarget(connection, setup.memoryAnalysis.model)
  const saved = setup.memoryAnalysis
  if (!rebuilt || rebuilt.protocol !== saved.protocol || rebuilt.baseUrl !== saved.baseUrl) return
  return saved
}

/**
 * The explicitly configured analysis model for this local engine, or
 * undefined. Never falls back to the Model Registry default or another
 * engine's connection.
 */
export function isolatedAnalysisFor(engine: LocalAcpProvider): IsolatedAnalysis | undefined {
  const owner = getModelAccessService()
  const target = currentTarget(engine)
  if (!owner || !target) return
  return {
    target,
    assertCurrent() {
      // Identity, not values: revoke + re-enable with the same choice is a
      // NEW grant — an in-flight request must never ride it. Secrets are
      // never compared.
      if (getModelAccessService() !== owner || currentTarget(engine) !== target) throw new Error(REVOKED)
    },
    async complete(messages, signal) {
      this.assertCurrent()
      signal.throwIfAborted()
      const connection = owner.connection(target.connectionId)
      if (!connection) throw new Error(REVOKED)
      // A stored key must still exist — including for loopback endpoints where
      // no key is strictly required; credential failures surface as the one
      // fixed revocation message, never the underlying store error.
      let key: string | undefined
      try {
        key = await owner.getKey(target.connectionId)
      } catch {
        throw new Error(REVOKED)
      }
      if ((connection.keySource === "stored" || connectionNeedsKey(connection)) && !key) throw new Error(REVOKED)
      this.assertCurrent()
      const client = new OpenAI({
        apiKey: key || "no-key",
        baseURL: target.baseUrl.replace(/\/+$/, ""),
        maxRetries: 0,
        fetch: (url, init) => globalThis.fetch(url, { ...init, redirect: "error" }),
      })
      let reply: string
      try {
        reply = target.protocol === "openai-responses"
          ? await completeOpenAiResponses(client, target.model, messages, signal)
          : await completeOpenAiChat(client, target.model, messages, signal)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Error && (error.message === REVOKED || error.message === FAILED)) throw error
        throw new Error(FAILED)
      }
      signal.throwIfAborted()
      this.assertCurrent()
      return reply
    },
  }
}
