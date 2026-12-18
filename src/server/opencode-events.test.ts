import { expect, test } from 'bun:test'
import { readOpencodeEvents } from './opencode-events'
import { OpencodeV2Events } from './opencode-v2-events'
import { OpencodeV2Client, requestV2 } from './opencode-v2'

test('native SSE preserves split UTF-8/CRLF and cancellation settles without a discarded rejection', async () => {
  const controller = new AbortController()
  const frames = new TextEncoder().encode(': ping\r\n\r\ndata: {"type":"server.connected"}\r\n\r\ndata: {"type":"synthetic","text":"中文"}\r\n\r\n')
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    expect(request.headers.get('authorization')).toBe('synthetic')
    expect(new URL(request.url).searchParams.get('directory')).toBe('/synthetic 中文')
    let offset = 0
    return new Response(new ReadableStream({ pull(stream) { if (offset < frames.length) stream.enqueue(frames.slice(offset, ++offset)) } }),
      { headers: { 'content-type': 'text/event-stream' } })
  } })
  const events = readOpencodeEvents(`http://127.0.0.1:${server.port}`, '/synthetic 中文', 'synthetic', controller.signal)
  try {
    expect((await events.next()).value).toEqual({ type: 'server.connected' })
    expect((await events.next()).value).toEqual({ type: 'synthetic', text: '中文' })
    const pending = events.next().catch(error => error)
    controller.abort()
    expect((await pending).name).toBe('AbortError')
  } finally { await events.return(undefined); server.stop(true) }
})

test('OpenCode 2 commands wait for the exact enqueued user item and ignore stale deliveries', () => {
  const stream = new OpencodeV2Events(() => {}); let deliveries = 0
  const send = (type: string, data: Record<string, unknown>) => [...stream.translate({ type, data: { sessionID: 's', ...data } })]
  stream.begin('s', undefined, () => { deliveries++ })
  send('session.inbox.enqueued', { inboxID: 'command', item: { type: 'user' } })
  send('session.inbox.delivered', { inboxID: 'synthetic' })
  send('session.inbox.delivered', { sessionID: 'other', inboxID: 'command' })
  expect(send('session.execution.succeeded', {})).toHaveLength(0); expect(deliveries).toBe(0)
  send('session.inbox.delivered', { inboxID: 'command' }); send('session.inbox.delivered', { inboxID: 'command' })
  expect(deliveries).toBe(1); expect(send('session.execution.succeeded', {})).toMatchObject([{ type: 'session.idle' }])
  stream.end(); expect(send('session.text.delta', { delta: 'stale' })).toHaveLength(0)
})

test('OpenCode 2 interrupt uses its own result schema, not a data envelope', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ interrupted: false }) })
  try {
    const api = { url: `http://127.0.0.1:${server.port}`, authorization: 'synthetic' }
    expect((await requestV2(api, '/session/s/interrupt', AbortSignal.timeout(3000), undefined, 'POST')).data).toEqual({ interrupted: false })
    await expect(requestV2(api, '/session/s/prompt', AbortSignal.timeout(3000), {})).rejects.toThrow('Invalid OpenCode API response')
  } finally { server.stop(true) }
})

test('OpenCode 2 step events normalize missing tokens/cache and form replies fall back to option label', async () => {
  const bodies: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      bodies.push(await request.json())
      return new Response(null, { status: 204 })
    },
  })
  try {
    const client = new OpencodeV2Client(
      { url: `http://127.0.0.1:${server.port}`, authorization: 'synthetic' } as never,
      '/tmp',
      AbortSignal.timeout(5000),
    )
    client.events.begin('s', 'p1')
    ;[...client.events.translate({ type: 'session.inbox.delivered', data: { sessionID: 's', inboxID: 'p1' } })]

    const noTokens = [...client.events.translate({
      type: 'session.step.ended',
      created: 100,
      data: { sessionID: 's', assistantMessageID: 'm1' },
    })]
    expect(noTokens[0]).toMatchObject({ type: 'message.updated', properties: { info: { id: 'm1', tokens: undefined, cost: 0 } } })

    const partialTokens = [...client.events.translate({
      type: 'session.step.ended',
      created: 101,
      data: { sessionID: 's', assistantMessageID: 'm2', tokens: { input: 12, output: 5 } },
    })]
    expect(partialTokens[0]).toMatchObject({
      type: 'message.updated',
      properties: { info: { id: 'm2', tokens: { input: 12, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } } },
    })

    const asked = [...client.events.translate({
      type: 'form.created',
      data: {
        sessionID: 's',
        form: {
          id: 'f1',
          metadata: { kind: 'question' },
          fields: [{ key: 'confirm', type: 'string', title: 'Confirm', description: 'Proceed?', options: [{ label: 'Approve' }] }],
        },
      },
    })]
    expect(asked).toHaveLength(1)
    await client.question.reply({ requestID: 'f1', answers: [['Approve']] })
    expect(bodies).toEqual([{ answer: { confirm: 'Approve' } }])
  } finally {
    server.stop(true)
  }
})
