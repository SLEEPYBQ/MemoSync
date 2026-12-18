import type { Event } from '@opencode-ai/sdk/v2/client'

const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const str = (v: unknown) => typeof v === 'string' ? v : ''
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : []

// Narrow conversion only at the envelope boundary: synthesize the manager's v1
// event projection; never fake HTTP acceptance.
const emit = (type: string, properties: Record<string, unknown>) => ({ type, properties } as Event)

export interface V2FormField { key: string; type: string; description?: string; title?: string; options?: Array<{ label?: string; value?: string; description?: string }> }
export interface V2FormBinding { sessionID: string; fields: V2FormField[] }

/** Per-connection translator for the 2.5.1 SSE stream. Holds only the current
 * turn's correlation state; `begin` resets everything, so nothing leaks across
 * turns or mutates other sessions. */
export class OpencodeV2Events {
  private sessionID = ''
  private promptID: string | undefined
  private delivered = false
  private onDelivered: (() => void) | undefined
  private tools = new Map<string, { name: string; input: Record<string, unknown> }>()
  private names = new Map<string, string>()
  private permissions = new Map<string, string>()
  private forms = new Map<string, V2FormBinding>()
  constructor(private readonly rejectForm: (sessionID: string, formID: string) => void) {}

  /** promptID is the admitted user item for ordinary turns; commands correlate
   * by their own enqueued user inbox item instead. */
  begin(sessionID: string, promptID?: string, onDelivered?: () => void) {
    this.sessionID = sessionID
    this.promptID = promptID
    this.delivered = false
    this.onDelivered = onDelivered
    this.tools.clear(); this.names.clear(); this.permissions.clear(); this.forms.clear()
  }

  /** Turn over: no event may be correlated or trigger side-effects any more. */
  end() {
    this.sessionID = ''
    this.promptID = undefined
    this.delivered = false
    this.onDelivered = undefined
    this.tools.clear(); this.names.clear(); this.permissions.clear(); this.forms.clear()
  }

  get inputDelivered() { return this.delivered }
  permissionSession(id: string) { return this.permissions.get(id) }
  formRequest(id: string) { return this.forms.get(id) }

  *translate(raw: unknown): Generator<Event> {
    const e = obj(raw), type = str(e.type), d = obj(e.data)
    if (type === 'server.connected') { yield emit('server.connected', {}); return }
    const sid = str(d.sessionID) || str(obj(d.form).sessionID)
    if (!this.sessionID || sid !== this.sessionID) return
    if (type === 'session.inbox.enqueued') {
      // Commands have no caller-chosen id: bind the first user item they enqueue.
      if (!this.promptID && obj(d.item).type === 'user' && str(d.inboxID)) this.promptID = str(d.inboxID)
      return
    }
    if (type === 'session.inbox.delivered') {
      // Only this turn's own item counts; preceding synthetic or stale items never do.
      if (!this.delivered && this.promptID && str(d.inboxID) === this.promptID) { this.delivered = true; this.onDelivered?.() }
      return
    }
    if (type === 'session.inbox.cancelled') {
      // The admitted input can be cancelled even before it is delivered.
      if (this.promptID && str(d.inboxID) === this.promptID) yield emit('session.error', { sessionID: sid, error: { name: 'OpenCodeError', data: { message: 'OpenCode input cancelled' } } })
      return
    }
    // Nothing before this turn's own inbox item is delivered can belong to it.
    if (!this.delivered) return
    const messageID = str(d.assistantMessageID)
    const partID = messageID + ':text:' + String(d.ordinal ?? '')
    switch (type) {
      case 'session.step.started':
      case 'session.step.ended': {
        const ended = type.endsWith('.ended')
        const rawTokens = d.tokens && typeof d.tokens === 'object' ? obj(d.tokens) : undefined
        const rawCache = rawTokens?.cache && typeof rawTokens.cache === 'object' ? obj(rawTokens.cache) : undefined
        const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0
        const tokens = rawTokens
          ? {
              input: num(rawTokens.input),
              output: num(rawTokens.output),
              reasoning: num(rawTokens.reasoning),
              cache: { read: num(rawCache?.read), write: num(rawCache?.write) },
            }
          : undefined
        const info = { role: 'assistant', sessionID: sid, id: messageID, parentID: this.promptID,
          time: { created: e.created, ...(ended ? { completed: e.created } : {}) }, tokens, cost: num(d.cost) }
        yield emit('message.updated', { info })
        break
      }
      case 'session.text.started':
      case 'session.text.ended': {
        const ended = type.endsWith('.ended')
        const part = { type: 'text', messageID, sessionID: sid, id: partID, text: str(d.text), ...(ended ? { time: { end: e.created } } : {}) }
        yield emit('message.part.updated', { part })
        break
      }
      case 'session.text.delta': {
        yield emit('message.part.delta', { sessionID: sid, messageID, partID, field: 'text', delta: str(d.delta) })
        break
      }
      case 'session.tool.input.started': {
        this.names.set(messageID + ':' + str(d.id), str(d.name))
        break
      }
      case 'session.tool.called': {
        const callID = str(d.id)
        let name = this.names.get(messageID + ':' + callID) ?? str(d.name)
        const input = obj(d.input)
        // The 2.x tool surface renames bash/read's args; normalize to the v1 shape the translator feeds.
        if (name === 'shell') name = 'bash'
        if (['read', 'write', 'edit'].includes(name) && typeof input.path === 'string') input.filePath = input.path
        this.tools.set(messageID + ':' + callID, { name, input })
        yield emit('message.part.updated', { part: { id: messageID + ':tool:' + callID, type: 'tool', tool: name, messageID, sessionID: sid, callID, state: { status: 'running', input } } })
        break
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const callID = str(d.id)
        const recorded = this.tools.get(messageID + ':' + callID)
        const name = recorded?.name ?? this.names.get(messageID + ':' + callID) ?? str(d.name)
        const input = recorded?.input ?? obj(d.input)
        const failed = type.endsWith('.failed')
        const output = arr(d.content).map(part => str(obj(part).text)).join('')
        const state = { status: failed ? 'error' : 'completed', input, output, ...(failed ? { error: str(obj(d.error).message) } : {}) }
        yield emit('message.part.updated', { part: { id: messageID + ':tool:' + callID, type: 'tool', tool: name, messageID, sessionID: sid, callID, state } })
        break
      }
      case 'permission.asked': {
        const id = str(d.id)
        if (id) this.permissions.set(id, sid)
        const source = obj(d.source)
        yield emit('permission.asked', { sessionID: sid, id, permission: str(d.action), patterns: arr(d.resources), always: arr(d.save), metadata: obj(d.metadata),
          tool: source.type === 'tool' ? { messageID: str(source.messageID), callID: str(source.id) } : undefined })
        break
      }
      case 'form.created': {
        const form = obj(d.form), meta = obj(form.metadata)
        const fields: V2FormField[] = arr(form.fields).map(raw => {
          const field = obj(raw)
          return { key: str(field.key), type: str(field.type), description: str(field.description), title: str(field.title),
            options: arr(field.options).map(option => {
              const item = obj(option)
              const value = typeof item.value === 'string' && item.value.length > 0 ? item.value : undefined
              return { label: str(item.label), ...(value !== undefined ? { value } : {}), description: str(item.description) }
            }) }
        })
        const supported = meta.kind === 'question' && fields.every(field => field.type === 'string' || field.type === 'multiselect')
        const formID = str(form.id)
        if (!formID) break
        if (!supported) { this.rejectForm(sid, formID); break }
        this.forms.set(formID, { sessionID: sid, fields })
        const tool = obj(meta.tool)
        yield emit('question.asked', { sessionID: sid, id: formID,
          questions: fields.map(field => ({ question: str(field.description), header: str(field.title), multiple: field.type === 'multiselect',
            options: arr(field.options).map(option => ({ label: str(obj(option).label), description: str(obj(option).description) })) })),
          tool: { callID: str(tool.id) || formID } })
        break
      }
      case 'session.execution.succeeded': {
        yield emit('session.idle', { sessionID: sid })
        break
      }
      case 'session.execution.failed': {
        yield emit('session.error', { sessionID: sid, error: { name: 'OpenCodeError', data: { message: str(obj(d.error).message) || 'OpenCode execution failed' } } })
        break
      }
      case 'session.execution.interrupted': {
        yield emit('session.error', { sessionID: sid, error: { name: 'OpenCodeError', data: { message: `OpenCode execution interrupted${str(d.reason) ? ` (${str(d.reason)})` : ''}` } } })
        break
      }
      case 'session.retry.scheduled': {
        yield emit('session.status', { sessionID: sid, status: { type: 'retry', attempt: Number(d.attempt) || 0, message: str(obj(d.error).message) } })
        break
      }
      default: break // reasoning and unknown event kinds carry no v1 projection.
    }
  }
}
