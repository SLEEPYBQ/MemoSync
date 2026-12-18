import { realpath } from 'node:fs/promises'
import type { OpencodeServer } from './opencode-server'
import { OpencodeV2Events } from './opencode-v2-events'

const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const str = (v: unknown) => typeof v === 'string' ? v : ''

// Only the observed 2.5.1 release speaks this wire format; no other version is claimed.
export const usesOpencodeV2 = (version?: string) => version === '2.5.1'

type Opt = { signal?: AbortSignal; throwOnError?: boolean }
type Sid = { sessionID: string }
export type OpencodeV2Model = { providerID: string; modelID: string }
interface V2Rule { action: string; resource: string; effect: string }

const rules = (effect: string): V2Rule[] => [{ action: '*', resource: '*', effect }]
const branchRules: V2Rule[] = [...rules('deny'), ...['read', 'grep', 'glob'].map(action => ({ action, resource: '*', effect: 'ask' }))]

/** Convert the 1.x server config shape into the 2.5.1 `OPENCODE_CONFIG_CONTENT` payload. */
export function opencodeV2Config(config: Record<string, unknown>, systemPrompt?: string) {
  const provider = obj(obj(config.provider).memosync), options = obj(provider.options), servers = obj(config.mcp)
  const refine = obj(obj(config.agent)['native-refine'])
  const models = Object.fromEntries(Object.entries(obj(provider.models)).map(([id, value]) => {
    const m = obj(value)
    return [id, { name: m.name, limit: m.limit, capabilities: { tools: true, input: m.attachment ? ['text', 'image'] : ['text'], reasoning: { supported: m.reasoning === true } } }]
  }))
  return {
    share: 'disabled', update: 'disable', ...(config.command ? { commands: config.command } : {}),
    ...(systemPrompt ? { agents: { memosync: { mode: 'primary', system: systemPrompt }, 'memosync-branch': { mode: 'primary', system: systemPrompt, permissions: branchRules } } } : {}),
    ...(refine.prompt ? { agents: { 'native-refine': { mode: 'primary', system: refine.prompt, permissions: rules('deny') } }, plugins: [], instructions: [], permissions: rules('deny') } : {}),
    ...(provider.npm ? { model: config.model, providers: { memosync: { name: 'MemoSync', package: provider.npm, settings: options, models } },
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'memosync', effect: 'allow' }] } : {}),
    ...(servers.memosync ? { mcp: { servers: { memosync: { ...obj(servers.memosync), codemode: false } } } } : {}),
  }
}

export async function requestV2(server: Pick<OpencodeServer, 'url' | 'authorization'>, path: string, signal: AbortSignal, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(server.url + '/api' + path, { signal, method, redirect: 'error', headers: { Authorization: server.authorization, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (!response.ok) throw new Error(`OpenCode API request failed (${response.status})`)
  if (response.status === 204) return { data: undefined, response, error: undefined }
  const envelope = obj(await response.json())
  // POST /interrupt answers with its own bare schema, not a data envelope.
  if (method === 'POST' && /^\/session\/[^/]+\/interrupt$/.test(path)) {
    if (typeof envelope.interrupted !== 'boolean') throw new Error('OpenCode interrupt not confirmed')
    return { data: envelope, response, error: undefined }
  }
  if (!Object.hasOwn(envelope, 'data')) throw new Error('Invalid OpenCode API response')
  return { data: envelope.data, response, error: undefined }
}

const pathFor = (id: string) => '/session/' + encodeURIComponent(id)

/** Narrow REST facade for the 2.5.1 wire format. Covers only the calls the
 * manager and command drivers make; it is not the v1 SDK surface. */
export class OpencodeV2Client {
  readonly events = new OpencodeV2Events((sessionID, formID) => {
    // Unsupported forms are never granted; bound the cleanup by client life only.
    void requestV2(this.server, pathFor(sessionID) + '/form/' + encodeURIComponent(formID), AbortSignal.any([this.life, AbortSignal.timeout(3_000)]), undefined, 'DELETE').catch(() => {})
  })
  constructor(private server: OpencodeServer, private cwd: string, private life: AbortSignal) {}
  private request(path: string, o?: Opt, body?: unknown, method?: string) {
    return requestV2(this.server, path, AbortSignal.any([this.life, o?.signal ?? AbortSignal.timeout(10_000)]), body, method)
  }
  private async info(path: string, o?: Opt, body?: unknown, method?: string) {
    const r = await this.request(path, o, body, method)
    const v = obj(r.data)
    if (!str(v.id)) throw Error('Invalid OpenCode session')
    return { ...r, data: { id: str(v.id), permissions: v.permissions, model: v.model, agent: v.agent, location: v.location } }
  }
  /** /agent registration lags server.connected until native plugins settle. */
  async ready(signal?: AbortSignal) {
    const bound = AbortSignal.any([this.life, AbortSignal.timeout(6_000), ...(signal ? [signal] : [])])
    while (true) {
      bound.throwIfAborted()
      const r = await requestV2(this.server, '/agent?location[directory]=' + encodeURIComponent(this.cwd), bound)
      const agents = (Array.isArray(r.data) ? r.data : []).map(a => str(obj(a).id))
      if (agents.includes('memosync') && agents.includes('memosync-branch')) return
      await Bun.sleep(40)
    }
  }
  /** Model/agent/permission selection must be confirmed before any prompt is admitted. */
  async configure(sessionID: string, model: OpencodeV2Model | undefined, branch: boolean, action: string | undefined, o: Opt) {
    const path = pathFor(sessionID), agent = branch ? 'memosync-branch' : 'memosync'
    const expected = branch ? branchRules : rules(action ?? 'allow')
    const same = (value: unknown) => Array.isArray(value) && value.length === expected.length && expected.every((rule, i) => {
      const v = obj(value[i])
      return v.action === rule.action && v.resource === rule.resource && v.effect === rule.effect
    })
    const matches = (v: unknown) => !model || (obj(v).providerID === model.providerID && obj(v).id === model.modelID)
    const { data: before } = await this.info(path, o)
    if (before.id !== sessionID) throw Error('OpenCode returned a different session')
    // A resumed session must belong to this project before anything mutates it.
    const reported = str(obj(before.location).directory)
    const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
    const [expectedDir, actualDir] = await Promise.all([realpath(this.cwd).catch(() => ''), realpath(reported).catch(() => '')])
    if (!actualDir || normalize(actualDir) !== normalize(expectedDir)) throw Error('OpenCode session belongs to a different project directory')
    // A turn carrying no policy must not overwrite restrictive saved permissions.
    const managePolicy = branch || action !== undefined
    if (managePolicy && !same(before.permissions)) await this.request(path, o, { permissions: expected }, 'PATCH')
    if (before.agent !== agent) await this.request(path + '/agent', o, { agent })
    if (model && !matches(before.model)) await this.request(path + '/model', o, { model: { providerID: model.providerID, id: model.modelID } })
    const { data: after } = await this.info(path, o)
    if (after.id !== sessionID || (managePolicy && !same(after.permissions)) || after.agent !== agent || !matches(after.model)) throw Error('OpenCode did not confirm the requested session configuration')
  }
  private async admit(sessionID: string, type: 'user' | 'synthetic', text: string, o?: Opt, id = 'msg_' + crypto.randomUUID().replaceAll('-', '')) {
    const synthetic = type === 'synthetic'
    const r = await this.request(pathFor(sessionID) + (synthetic ? '/synthetic' : '/prompt'), o, { text, id, ...(synthetic ? { resume: false } : {}) })
    const item = obj(r.data)
    if (item.id !== id || item.sessionID !== sessionID || item.type !== type || obj(item.payload).text !== text) throw Error('OpenCode did not confirm the submitted input')
    return r
  }
  /** A failed admit still drops its own inbox item so a later turn cannot pick it up. */
  async appendSynthetic(sessionID: string, text: string, o: Opt = {}, id = 'msg_' + crypto.randomUUID().replaceAll('-', '')) {
    try { return await this.admit(sessionID, 'synthetic', text, o, id) }
    catch (error) { await this.discardPending(sessionID, id); throw error }
  }
  async discardPending(sessionID: string, id: string) {
    await requestV2(this.server, pathFor(sessionID) + '/inbox/' + encodeURIComponent(id), AbortSignal.timeout(3_000), undefined, 'DELETE').catch(() => {})
  }
  session = {
    create: ({ title }: { title: string }, o?: Opt) => this.info('/session', o, { title, location: { directory: this.cwd } }),
    fork: ({ sessionID }: Sid, o?: Opt) => this.info(pathFor(sessionID) + '/fork', o, {}),
    get: ({ sessionID }: Sid, o?: Opt) => this.info(pathFor(sessionID), o).catch(error => { if (o?.throwOnError) throw error; return { error, data: undefined } }),
    // Orphan deletion must still work after the SSE controller aborted: bound only by the caller's signal.
    delete: ({ sessionID }: Sid, o?: Opt) => requestV2(this.server, pathFor(sessionID), o?.signal ?? AbortSignal.timeout(10_000), undefined, 'DELETE').catch(error => { if (o?.throwOnError) throw error; return { error, data: undefined } }),
    messages: async ({ sessionID }: Sid, o?: Opt) => {
      const r = await this.request(pathFor(sessionID) + '/message', o)
      if (!Array.isArray(r.data)) throw Error('Invalid OpenCode history')
      return { ...r, data: r.data.map(m => ({ info: { id: str(obj(m).id) } })) }
    },
    // Posting /interrupt alone does not prove cancellation settled; the wait
    // endpoint returns immediately once the session is idle.
    abort: async ({ sessionID }: Sid, o?: Opt) => {
      const path = pathFor(sessionID)
      const bound = { signal: o?.signal ?? AbortSignal.timeout(5_000) }
      const result = await this.request(path + '/interrupt', bound, undefined, 'POST')
      if (typeof obj(result.data).interrupted !== 'boolean') throw new Error('OpenCode interrupt not confirmed')
      await this.request('/experimental' + path + '/wait', bound, undefined, 'POST')
      return result
    },
    prompt: async (a: Sid & { noReply?: boolean; parts: Array<{ type: string; text: string }>; messageID?: string }, o?: Opt) => {
      if (!a.noReply) throw Error('Only context append is supported')
      return this.appendSynthetic(a.sessionID, a.parts.map(p => p.text).join('\n\n'), o ?? {}, a.messageID)
    },
    promptAsync: (a: Sid & { messageID: string; parts: Array<{ type: string; text: string }>; model?: unknown; agent?: string; system?: string }, o?: Opt) =>
      this.admit(a.sessionID, 'user', a.parts.map(p => p.text).join('\n\n'), o, a.messageID),
    // /command's only acknowledgement is the 204 itself; no SSE echo follows.
    command: async (a: Sid & { command: string; arguments: string; messageID: string; agent?: string; model?: string }, o?: Opt) => {
      const result = await this.request(pathFor(a.sessionID) + '/command', o, { name: a.command, text: a.arguments })
      if (result.response.status !== 204) throw new Error('OpenCode did not accept the command')
      return result
    },
    summarize: async (a: Sid & { providerID: string; modelID: string; auto: boolean }, o?: Opt) => {
      const path = pathFor(a.sessionID)
      const queued = await this.request(path + '/compact', o, {})
      const item = obj(queued.data)
      if (item.sessionID !== a.sessionID || item.type !== 'compaction' || !str(item.id)) throw Error('OpenCode compact not admitted')
      await this.request('/experimental' + path + '/wait', o, undefined, 'POST')
      const message = obj((await this.request(path + '/message/' + encodeURIComponent(str(item.id)), o)).data)
      // session.execution.succeeded fires even when the summary itself failed; only the item status is proof.
      if (message.id !== item.id || message.type !== 'compaction' || message.status !== 'completed') throw Error('OpenCode compaction did not complete')
      return { data: true, error: undefined }
    },
  }
  command = { list: (o?: Opt) => this.request('/command', o) }
  app = { skills: (o?: Opt) => this.request('/skill', o) }
  mcp = {
    status: async (o?: Opt) => {
      const r = await this.request('/mcp', o)
      if (!Array.isArray(r.data)) throw Error('Invalid MCP list')
      return { ...r, data: Object.fromEntries(r.data.map(s => [str(obj(s).name), obj(s).status])) }
    },
  }
  permission = {
    // A bare 'reject' ends the turn as a user interrupt; with a message it
    // becomes corrective feedback the model sees (v1's deny-and-continue).
    reply: (a: { requestID: string; reply: string; message?: string }, o?: Opt) => {
      const sessionID = this.events.permissionSession(a.requestID)
      if (!sessionID) return Promise.reject(new Error('Unknown OpenCode permission request'))
      return this.request(pathFor(sessionID) + '/permission/' + encodeURIComponent(a.requestID) + '/reply', o, { decision: a.reply, ...(a.message ? { message: a.message } : {}) })
    },
  }
  question = {
    reply: (a: { requestID: string; answers: string[][] }, o?: Opt) => {
      const form = this.events.formRequest(a.requestID)
      if (!form) return Promise.reject(new Error('Unknown OpenCode question request'))
      const answer = Object.fromEntries(form.fields.map((field, i) => {
        const values = (a.answers[i] ?? []).map(label => field.options?.find(option => option.label === label)?.value ?? label)
        return [field.key, field.type === 'multiselect' ? values : values[0]]
      }))
      return this.request(pathFor(form.sessionID) + '/form/' + encodeURIComponent(a.requestID) + '/reply', o, { answer })
    },
    reject: (a: { requestID: string }, o?: Opt) => {
      const form = this.events.formRequest(a.requestID)
      if (!form) return Promise.reject(new Error('Unknown OpenCode question request'))
      return this.request(pathFor(form.sessionID) + '/form/' + encodeURIComponent(a.requestID), o, undefined, 'DELETE')
    },
  }
}
