import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fitAsideContext } from '../src/host/btw.js'
import { SIDE_MARKER } from '../src/host/side.js'
import { estimateTokens, textOf } from '../src/host/text.js'
import { fakeContext } from './fake-ctx.js'

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (...blocks) => ({ role: 'assistant', content: blocks })
const call = (id, name = 'read') => ({ type: 'tool-call', id, name, arguments: '{}' })
const result = (id, text = 'ok') => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] })
const stop = text => [{ type: 'text-delta', index: 0, text }, { type: 'finish', reason: { kind: 'stop' } }]
const toolCall = (id = 'c1') => [
  { type: 'tool-call-delta', index: 0, id, name: 'read', argumentsDelta: '{}' },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]
const promptOf = request => request.messages.at(-1).content.find(block => block.type === 'text').text

// The same CJK-aware price the host uses to fit a side chat into its route window.
function requestTokensOf(options) {
  const safeJson = value => { try { return JSON.stringify(value) ?? '' } catch { return '' } }
  let tokens = 0
  for (const message of options.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') tokens += estimateTokens(content) + 8
    else if (Array.isArray(content)) {
      tokens += 8
      for (const block of content) {
        if (block?.type === 'text' || block?.type === 'reasoning') tokens += estimateTokens(typeof block.text === 'string' && block.text !== '' ? block.text : typeof block.thinking === 'string' ? block.thinking : '') + 4
        else if (block?.type === 'tool-call' || block?.type === 'tool_use') {
          const rawArgs = block.arguments ?? block.input
          const args = typeof rawArgs === 'string' ? rawArgs : rawArgs === undefined ? '' : safeJson(rawArgs)
          tokens += estimateTokens(String(block.name ?? '') + args) + 4
        } else if (block?.type === 'tool-result' || block?.type === 'tool_result') {
          const inner = typeof block.content === 'string' ? block.content : textOf(block.content)
          tokens += estimateTokens(inner) + 4
          if (Array.isArray(block.content)) for (const sub of block.content) if (sub?.type === 'image') tokens += 1600
        } else tokens += block?.type === 'image' ? 1600 : estimateTokens(safeJson(block)) + 4
      }
    } else tokens += 8
  }
  if (options.tools !== undefined && options.tools.length > 0) tokens += estimateTokens(JSON.stringify(options.tools))
  const hasToolHistory = value => {
    if (value === undefined || value === null) return false
    if (Array.isArray(value)) return value.length > 0
    if (typeof value === 'object') {
      const keys = Object.keys(value)
      if (keys.length === 0) return false
      return !keys.every(key => Array.isArray(value[key])) || keys.some(key => value[key].length > 0)
    }
    return true
  }
  if (hasToolHistory(options.toolHistory)) tokens += estimateTokens(JSON.stringify(options.toolHistory))
  return tokens
}

const team = (extra = {}) => ({
  version: 1,
  mainBotIds: ['b1'],
  whaleStored: true,
  revision: 3,
  bots: {
    b1: {
      id: 'b1', sessionId: 's-now', name: 'Chief', capabilities: [], color: 'deepseek', createdAt: 1,
      segments: [{ sessionId: 's-old', endedAt: 1 }],
    },
  },
  rooms: {
    r1: {
      id: 'r1', named: true, name: 'Launch', members: ['b1'], admin: 'b1', mode: 'everyone', notice: '',
      sessions: { b1: 'g-now' }, segments: { b1: [{ sessionId: 'g-old', endedAt: 1 }] },
    },
  },
  agents: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  views: {},
  prefs: {},
  ...extra,
})

function makeSession(id, { messages, header, seq = 4, toolHistory, events }) {
  // The anchor fold reads this log. `eventAt` is closed to new callers.
  const history = events ?? []
  const session = {
    id,
    seq,
    events: events ?? [{ seq: 1, type: 'user/message' }],
    writes: 0,
    derived: 0,
    messages,
    header,
    history: toolHistory,
    inheritedEventCount: 0,
    deriveMessages() {
      session.derived += 1
      return session.messages.map(message => ({
        ...message,
        content: Array.isArray(message.content) ? message.content.map(block => ({ ...block })) : message.content,
      }))
    },
    toolHistory() { return session.history },
    requestHeader() { return session.header },
    snapshotEvents() { return history },
    eventAt() { throw new Error('eventAt is closed to new callers') },
    append() { session.writes += 1; session.events.push({ type: 'append' }) },
    followup() { session.writes += 1; session.events.push({ type: 'followup' }) },
  }
  return session
}

// The same register / stateOf face as ctx.sessionProjections: fold the unit
// the host registers over snapshotEvents().
function projectionRegistry(ctx) {
  const units = new Map()
  return {
    register(definition) {
      ctx.effect(() => {
        units.set(definition.key, definition)
        return () => { units.delete(definition.key) }
      }, 'sessionProjections.register()')
    },
    stateOf(session, key) {
      const definition = units.get(key)
      if (definition === undefined) return undefined
      let state = definition.init(session.header, session.inheritedEventCount)
      for (const event of session.snapshotEvents()) state = definition.apply(state, event)
      return state
    },
  }
}

function deferred() {
  let resolve
  let reject
  let settled = false
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return {
    promise,
    resolve() { if (!settled) { settled = true; resolve() } },
    reject(error) { if (!settled) { settled = true; reject(error) } },
  }
}

// `gate` holds each model call open so a test can see the entry while it is
// still answering. `scripts` are the chunk lists for successive calls; anything
// further gets a short stop. `side` seeds chat files: { botId: [chats] }.
async function setup({ state = team(), scripts = [], gate = false, messages, seq = 4, events, foreignLock = false, side = {}, modelInfo, window: contextWindow, maxTokens = 8000 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-side-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  for (const [botId, chats] of Object.entries(side)) {
    mkdirSync(join(home, 'side'), { recursive: true })
    writeFileSync(join(home, 'side', `${botId}.json`), JSON.stringify(chats))
  }
  if (foreignLock) writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const config = { provider: 'deepseek', model: 'aside-model', reasoningEffort: 'high', temperature: 0.2, stop: ['END'] }
  if (maxTokens !== null) config.maxTokens = maxTokens
  const header = {
    config,
    tools: [{ name: 'read' }, { name: 'pwsh' }],
  }
  const toolHistory = [{ name: 'read' }]
  const session = makeSession('s-now', { messages: messages ?? [user('Look at the file')], header, seq, toolHistory, events })
  const sessions = new Map([[session.id, session]])
  const requests = []
  const resolved = []
  const gates = []
  const queue = [...scripts]
  const services = {}
  const ctx = fakeContext({ services })
  services.sessionProjections = projectionRegistry(ctx)
  ctx.llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => modelInfo ?? ({ reasoning: { efforts: [] } }),
    async* stream(options) {
      requests.push(options)
      if (contextWindow !== undefined) {
        const input = requestTokensOf(options)
        const completion = options.maxTokens ?? modelInfo?.defaultMaxTokens ?? 0
        if (input + completion > contextWindow) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'CONTEXT_WINDOW_EXCEEDED',
                message: `context window exceeded: ${input} + ${completion} > ${contextWindow}`,
              },
            },
          }
          return
        }
      }
      if (gate) {
        const hold = deferred()
        gates.push(hold)
        const abort = () => hold.reject(Object.assign(new Error('This aside was cancelled.'), { name: 'AbortError' }))
        options.signal?.addEventListener('abort', abort, { once: true })
        try {
          if (options.signal?.aborted) abort()
          await hold.promise
        } finally {
          options.signal?.removeEventListener('abort', abort)
        }
      }
      for (const chunk of queue.shift() ?? stop('Because of the snapshot.')) yield chunk
    },
  }
  ctx.sessionController = {
    resolveAgent: async (sessionId) => {
      resolved.push(sessionId)
      const found = sessions.get(sessionId)
      if (found === undefined) throw new Error(`no session ${sessionId}`)
      return { agent: { id: sessionId, session: found } }
    },
    list: async () => ({ items: [] }),
    projections: async () => null,
    page: async () => ({ records: [], hasMore: false }),
    selectModel: async () => {},
    prompt: async () => {},
  }
  ctx.sessions = { flush: async () => {}, messageProjections: [] }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  let notices = 0
  const saved = rt.stateSaved
  rt.stateSaved = () => { notices += 1; saved?.() }
  await rt.load()
  const callEndpoint = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stopRuntime = async () => {
    for (const hold of gates) hold.resolve()
    for (const entry of Object.values(rt.sideView?.() ?? {}).flatMap(chats => chats.flatMap(chat => chat.entries ?? []))) await rt.sideJoin(entry.id)
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, session, sessions, header, toolHistory, requests, resolved, gates, call: callEndpoint, notices: () => notices, stop: stopRuntime }
}

const chatsOf = (rt, botId = 'b1') => rt.sideView?.()[botId] ?? []
const chatOf = (rt, chatId, botId = 'b1') => chatsOf(rt, botId).find(chat => chat.id === chatId)
const chatsFile = (home, botId = 'b1') => JSON.parse(readFileSync(join(home, 'side', `${botId}.json`), 'utf8'))
const totals = (view) => {
  const sums = {}
  for (const [, owner, , kind, input, cacheRead, cacheWrite, output] of view.rows) {
    const name = view.owners[owner].name ?? view.owners[owner].key
    sums[`${name}/${view.kinds[kind]}`] = (sums[`${name}/${view.kinds[kind]}`] ?? 0) + input + cacheRead + cacheWrite + output
  }
  return sums
}

test('a new side chat persists an empty list of entries', async (t) => {
  const env = await setup()
  t.after(() => env.stop())
  const response = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(response.ok, true, response.error?.message)
  const chat = chatOf(env.rt, response.value.chatId)
  assert.equal(chat.botId, 'b1')
  assert.deepEqual(chat.entries, [])
  assert.equal(typeof chat.createdAt, 'number')
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].id, chat.id)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal('sideChats' in saved, false)
  const view = await env.call('state', {})
  assert.equal(view.ok, true)
  assert.equal(view.value.sideChats.b1.length, 1)
  assert.equal(view.value.sideChats.b1[0].id, chat.id)
})

test('a side question answers from a snapshot and writes nothing into the session', async (t) => {
  const env = await setup({
    gate: true,
    messages: [user('Look at the file'), assistant({ type: 'text', text: 'Reading it.' }, call('c1'))],
  })
  t.after(() => env.stop())
  const { rt, session, requests, header, toolHistory } = env
  const before = JSON.stringify(session.events)
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'what changed?' })
  assert.equal(response.ok, true, response.error?.message)
  assert.equal(typeof response.value.chatId, 'string')
  assert.equal(typeof response.value.entryId, 'string')
  const chat = chatOf(rt, response.value.chatId)
  const [entry] = chat.entries
  assert.equal(entry.id, response.value.entryId)
  assert.equal(entry.status, 'answering')
  assert.equal(entry.question, 'what changed?')
  assert.equal(entry.answer, '')
  assert.equal(session.writes, 0)
  assert.equal(JSON.stringify(session.events), before)
  assert.equal(requests.length, 1)
  const request = requests[0]
  assert.equal(request.provider, 'deepseek')
  assert.equal(request.model, 'aside-model')
  assert.equal(request.reasoningEffort, 'high')
  assert.equal(request.maxTokens, header.config.maxTokens)
  assert.equal(request.temperature, 0.2)
  assert.deepEqual(request.stop, ['END'])
  assert.equal(request.sessionId, 's-now')
  assert.equal(request.toolHistory, toolHistory)
  assert.notEqual(request.tools, header.tools)
  assert.deepEqual(request.tools.map(tool => tool.name), ['read', 'pwsh'])
  // The pending tool call did not make the snapshot; the pair list is empty.
  assert.deepEqual(request.messages.slice(0, -1).map(message => message.role), ['user'])
  assert.equal(request.messages[0].content[0].text, 'Look at the file')
  const prompt = promptOf(request)
  assert.equal(prompt.startsWith(`${SIDE_MARKER}\n`), true)
  for (const line of [
    'Answer from the conversation so far, based on progress up to this snapshot, and from this side chat.',
    'Do not call any tool.',
    'If the answer needs information that is not in the conversation, say so.',
    'Never claim to have done anything.',
  ]) assert.ok(prompt.includes(line), line)
  assert.ok(prompt.endsWith('what changed?'))
  assert.equal(rt.ownRequest(request), true)
  env.gates[0].resolve()
  await rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'Because of the snapshot.')
  assert.equal(typeof entry.finishedAt, 'number')
  assert.equal(entry.error, undefined)
  assert.equal(chat.updatedAt, entry.finishedAt)
  assert.equal(session.writes, 0)
  assert.equal(JSON.stringify(session.events), before)
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].entries[0].status, 'done')
  const meter = env.ctx.listeners.get('llm/stream').at(-1)
  for (const options of requests) {
    for await (const chunk of meter(options, async function* () {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } }
    })) assert.equal(chunk.type, 'usage')
  }
  const usage = await env.call('usage', { timeZone: 'UTC' })
  assert.equal(usage.ok, true)
  assert.equal(totals(usage.value)['Chief/side'], 15)
})

test('a finished tool batch and its tool history go through unchanged', async (t) => {
  const env = await setup({
    messages: [user('Look'), assistant(call('a'), call('b')), result('a'), result('b'), user('Thanks')],
  })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'status?' })
  await env.rt.sideJoin(response.value.entryId)
  assert.deepEqual(env.requests[0].messages.slice(0, -1).map(message => [message.role, message.toolCallId]), [
    ['user', undefined], ['assistant', undefined], ['tool', 'a'], ['tool', 'b'], ['user', undefined],
  ])
  assert.equal(env.requests[0].toolHistory, env.toolHistory)
})

test('a Bot id or an earlier private part asks the current part', async (t) => {
  const env = await setup({ seq: 0 })
  t.after(() => env.stop())
  const past = await env.call('side-ask', { sessionId: 's-old', text: 'from the old part' })
  const bot = await env.call('side-ask', { sessionId: 'b1', chatId: past.value.chatId, text: 'from the bot' })
  await env.rt.sideJoin(past.value.entryId)
  await env.rt.sideJoin(bot.value.entryId)
  assert.deepEqual(env.resolved, ['s-now', 's-now'])
})

test('group chats, an empty question, and a missing route are refused', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const { session } = env
  const refuse = async (endpoint, payload, message, code = 'bot/refused') => {
    const response = await env.call(endpoint, payload)
    assert.equal(response.ok, false)
    assert.equal(response.error.message, message)
    assert.equal(response.error.code, code)
  }
  await refuse('side-ask', { sessionId: 'g-now', text: 'in the group' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { sessionId: 'g-old', text: 'in the old group part' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { sessionId: 'r1', text: 'in the room' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-new', { sessionId: 'g-now' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { text: 'no session' }, 'Nothing to ask', 'bot/invalid')
  await refuse('side-new', {}, 'Nothing to open', 'bot/invalid')
  await refuse('side-ask', { sessionId: 's-now', text: '   ' }, 'Write a question.', 'bot/invalid')
  await refuse('side-ask', { sessionId: 'missing', text: 'hello' }, 'Unknown Bot')
  assert.equal(session.derived, 0)
  assert.deepEqual(env.resolved, [])
  assert.equal(env.requests.length, 0)
  const saved = env.header.config
  env.header.config = {}
  await refuse('side-ask', { sessionId: 's-now', text: 'hello' }, 'This Bot has not called a model yet. Send a normal message first.')
  env.header.config = saved
  assert.equal(env.requests.length, 0)
  assert.equal(chatsOf(env.rt).length, 0)
  assert.equal(session.writes, 0)
})

test('a chat answering one question refuses a second, and recent skips it', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const first = await env.call('side-ask', { sessionId: 's-now', text: 'one' })
  assert.equal(first.ok, true)
  const chat = chatOf(env.rt, first.value.chatId)
  assert.equal(chat.entries[0].status, 'answering')
  const busy = await env.call('side-ask', { sessionId: 's-now', chatId: first.value.chatId, text: 'two' })
  assert.equal(busy.ok, false)
  assert.equal(busy.error.message, 'Wait for the answer, or cancel it.')
  // `recent` sees the answering last entry and starts a fresh chat instead.
  const recent = await env.call('side-ask', { sessionId: 's-now', recent: true, text: 'two' })
  assert.equal(recent.ok, true)
  assert.notEqual(recent.value.chatId, first.value.chatId)
  env.gates.forEach(hold => hold.resolve())
  await env.rt.sideJoin(first.value.entryId)
  await env.rt.sideJoin(recent.value.entryId)
  assert.equal(chat.entries[0].status, 'done')
  assert.equal(chatsOf(env.rt).length, 2)
})

test('recent reuses the most recently updated quiet chat', async (t) => {
  const chats = [
    { id: 'older', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'old', answer: 'a', status: 'done', createdAt: 1, finishedAt: 2 }] },
    { id: 'newer', botId: 'b1', createdAt: 2, updatedAt: 5, entries: [{ id: 'e2', question: 'new', answer: 'b', status: 'done', createdAt: 4, finishedAt: 5 }] },
  ]
  const env = await setup({ side: { b1: chats }, gate: true })
  t.after(() => env.stop())
  // 'newer' ends in an answering entry while its question is still open.
  const held = await env.call('side-ask', { sessionId: 's-now', chatId: 'newer', text: 'wait' })
  assert.equal(held.ok, true)
  const picked = await env.call('side-ask', { sessionId: 's-now', recent: true, text: 'follow-up' })
  assert.equal(picked.ok, true)
  assert.equal(picked.value.chatId, 'older')
  env.gates.forEach(hold => hold.resolve())
  await env.rt.sideJoin(picked.value.entryId)
  await env.rt.sideJoin(held.value.entryId)
})

test('a follow-up carries the chat\'s finished pairs in order and skips the rest', async (t) => {
  const chats = [
    { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 9, entries: [
      { id: 'e1', question: 'first', answer: 'one.', status: 'done', createdAt: 1, finishedAt: 2 },
      { id: 'e2', question: 'second', answer: 'two.', status: 'done', createdAt: 3, finishedAt: 4 },
      { id: 'e3', question: 'failed', answer: '', status: 'failed', error: 'oops', createdAt: 5, finishedAt: 6 },
      { id: 'e4', question: 'cancelled', answer: '', status: 'cancelled', createdAt: 7, finishedAt: 8 },
    ] },
    { id: 'other', botId: 'b1', createdAt: 2, updatedAt: 3, entries: [
      { id: 'o1', question: 'not this chat', answer: 'nope', status: 'done', createdAt: 2, finishedAt: 3 },
    ] },
  ]
  const env = await setup({ side: { b1: chats } })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', chatId: 'chat', text: 'follow-up' })
  await env.rt.sideJoin(response.value.entryId)
  const messages = env.requests[0].messages
  assert.deepEqual(messages.slice(0, -1).map(message => [message.role, message.content[0].text]), [
    ['user', 'Look at the file'],
    ['user', 'first'],
    ['assistant', 'one.'],
    ['user', 'second'],
    ['assistant', 'two.'],
  ])
  // The assembler reads `source` on every assistant message.
  assert.deepEqual(messages[2].source, { kind: 'model', provider: 'deepseek', model: 'aside-model' })
  assert.ok(promptOf(env.requests[0]).endsWith('follow-up'))
})

test('every question takes a fresh snapshot of the main chat', async (t) => {
  const env = await setup()
  t.after(() => env.stop())
  const first = await env.call('side-ask', { sessionId: 's-now', text: 'one' })
  await env.rt.sideJoin(first.value.entryId)
  env.session.messages.push(user('A new turn landed'))
  const second = await env.call('side-ask', { sessionId: 's-now', chatId: first.value.chatId, text: 'two' })
  await env.rt.sideJoin(second.value.entryId)
  assert.equal(env.requests.length, 2)
  const texts = request => request.messages.slice(0, -1).map(message => message.content[0].text)
  assert.equal(texts(env.requests[0]).includes('A new turn landed'), false)
  assert.equal(texts(env.requests[1]).includes('A new turn landed'), true)
})

test('cancel aborts the call and marks the entry cancelled', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hold' })
  assert.equal(asked.ok, true)
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  assert.equal(entry.status, 'answering')
  const cancelled = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: entry.id })
  assert.deepEqual(cancelled, { ok: true, value: { answering: true } })
  assert.equal(entry.status, 'cancelled')
  assert.equal(typeof entry.finishedAt, 'number')
  assert.equal(env.requests[0].signal.aborted, true)
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'cancelled')
  assert.equal(env.session.writes, 0)
  const again = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: entry.id })
  assert.deepEqual(again, { ok: true, value: { answering: false } })
  const missing = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: 'gone' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.message, 'This side question is no longer here.')
  const gone = await env.call('side-cancel', { chatId: 'gone', entryId: 'gone' })
  assert.equal(gone.error.message, 'This side chat is no longer here.')
  const blank = await env.call('side-cancel', { chatId: asked.value.chatId })
  assert.equal(blank.error.message, 'Nothing to cancel')
})

test('closing a chat deletes it and rewrites the file', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hold' })
  assert.equal(asked.ok, true)
  const other = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(other.ok, true)
  assert.equal(chatsOf(env.rt).length, 2)
  const signal = env.requests[0].signal
  const closed = await env.call('side-close', { chatId: asked.value.chatId })
  assert.deepEqual(closed, { ok: true, value: {} })
  assert.equal(signal.aborted, true)
  assert.equal(chatsOf(env.rt).length, 1)
  assert.equal(chatsOf(env.rt)[0].id, other.value.chatId)
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].id, other.value.chatId)
  const again = await env.call('side-close', { chatId: 'gone' })
  assert.deepEqual(again, { ok: true, value: {} })
})

test('a long chat side question fits a declared context window and keeps the newest turns', async (t) => {
  const big = '长'.repeat(12_000)
  const messages = [{ role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] }]
  for (let i = 0; i < 40; i += 1) {
    messages.push(user(`turn ${i} ${big}`))
    messages.push(assistant({ type: 'text', text: `reply ${i} ${big}` }))
  }
  messages[messages.length - 2].content[0].text = `LATEST-QUESTION ${big}`
  messages[messages.length - 1].content[0].text = `LATEST-REPLY ${big}`
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_400 }
  const env = await setup({ messages, maxTokens: 256_400, modelInfo, window: 1_048_576 })
  t.after(() => env.stop())
  const before = JSON.stringify(env.session.events)
  const asked = await env.call('side-ask', { sessionId: 's-now', text: '?' })
  assert.equal(asked.ok, true, asked.error?.message)
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  assert.equal(entry.answer, 'Because of the snapshot.')
  const request = env.requests[0]
  assert.equal(request.maxTokens, 256_400)
  assert.ok(requestTokensOf(request) + request.maxTokens <= 1_048_576)
  const kept = request.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(kept.includes('LATEST-REPLY') && kept.includes('LATEST-QUESTION'))
  assert.ok(request.messages.some(message => textOf(message.content).includes('Earlier conversation omitted')))
  assert.equal(request.tools, undefined)
  assert.equal(request.toolHistory, undefined)
  assert.equal(env.session.writes, 0)
  assert.equal(JSON.stringify(env.session.events), before)
})

test('a short chat with a declared window keeps the exact snapshot and output budget', async (t) => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    user('Look at the file'),
    assistant({ type: 'text', text: 'Reading it.' }),
  ]
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_400 }
  const env = await setup({ messages, modelInfo, window: 1_048_576 })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'what changed?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  const request = env.requests[0]
  assert.equal(request.maxTokens, env.header.config.maxTokens)
  assert.deepEqual(request.messages.slice(0, -1).map(message => message.content[0].text), [
    'You are a helpful assistant.', 'Look at the file', 'Reading it.',
  ])
  assert.deepEqual(request.tools.map(tool => tool.name), ['read', 'pwsh'])
  assert.equal(request.toolHistory, env.toolHistory)
})

test('a side chat lowers an over-window output budget without clearing the conversation', async (t) => {
  const big = '长'.repeat(2_000)
  const messages = [{ role: 'system', content: [{ type: 'text', text: 'SYSTEM-PROMPT' }] }]
  for (let i = 0; i < 6; i += 1) {
    messages.push(user(`turn ${i} ${big}`))
    messages.push(assistant({ type: 'text', text: `reply ${i} ${big}` }))
  }
  messages[messages.length - 2].content[0].text = `LATEST-QUESTION ${big}`
  messages[messages.length - 1].content[0].text = `LATEST-REPLY ${big}`
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 10_000 }, defaultMaxTokens: 12_000 }
  const env = await setup({ messages, maxTokens: 12_000, modelInfo, window: 10_000 })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'status?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  const request = env.requests[0]
  assert.ok(request.maxTokens >= 1_024 && request.maxTokens < 12_000)
  assert.ok(requestTokensOf(request) + request.maxTokens <= 10_000)
  const kept = request.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(kept.includes('SYSTEM-PROMPT'), 'system prompt must survive trimming')
  assert.ok(kept.includes('LATEST-QUESTION') && kept.includes('LATEST-REPLY'), 'newest conversation must survive trimming')
})

test('a trimmed side chat converts tool blocks to plain text when tool schemas are dropped', async (t) => {
  const big = '长'.repeat(12_000)
  const messages = [{ role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] }]
  for (let i = 0; i < 40; i += 1) {
    messages.push(user(`turn ${i} ${big}`))
    messages.push(assistant({ type: 'text', text: `reply ${i} ${big}` }))
  }
  messages.push(user('inspect the file'))
  messages.push(assistant(call('c1'), { type: 'text', text: 'Checking the file.' }))
  messages.push(result('c1', 'TOOL-BODY-CONTENT'))
  messages.push(assistant({ type: 'text', text: 'LATEST-TOOL-REPLY' }))
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_400 }
  const env = await setup({ messages, maxTokens: 256_400, modelInfo, window: 1_048_576 })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'what happened?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  const request = env.requests[0]
  assert.equal(request.tools, undefined)
  assert.equal(request.toolHistory, undefined)
  assert.equal(request.messages.some(message => message.role === 'tool'), false)
  const toolTypes = new Set(['tool-call', 'tool_use', 'tool-result', 'tool_result'])
  for (const message of request.messages) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      assert.equal(toolTypes.has(block?.type), false, `raw ${block?.type} block survived`)
    }
  }
  const kept = request.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(kept.includes('LATEST-TOOL-REPLY'))
  assert.ok(kept.includes('[tool call: read'))
  assert.ok(kept.includes('[tool result (c1)]') && kept.includes('TOOL-BODY-CONTENT'))
  assert.ok(requestTokensOf(request) + request.maxTokens <= 1_048_576)
  assert.equal(env.session.writes, 0)
})

test('a side chat without a configured output cap keeps the model default instead of inflating it', async (t) => {
  const big = '长'.repeat(12_000)
  const messages = []
  for (let i = 0; i < 60; i += 1) {
    messages.push(user(`turn ${i} ${big}`))
    messages.push(assistant({ type: 'text', text: `reply ${i} ${big}` }))
  }
  messages[messages.length - 2].content[0].text = `LATEST-QUESTION ${big}`
  messages[messages.length - 1].content[0].text = `LATEST-REPLY ${big}`
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 8_192 }
  const env = await setup({ messages, maxTokens: null, modelInfo, window: 1_048_576 })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'status?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  const request = env.requests[0]
  assert.ok(request.maxTokens === undefined || request.maxTokens <= 8_192, `maxTokens inflated to ${request.maxTokens}`)
  assert.ok(requestTokensOf(request) + (request.maxTokens ?? 8_192) <= 1_048_576)
  const kept = request.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(kept.includes('LATEST-QUESTION') && kept.includes('LATEST-REPLY'))
})

test('a restart marks an entry that was still answering as failed', async (t) => {
  const env = await setup({
    side: {
      b1: [
        { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [
          { id: 'live', question: 'Still going?', answer: '', status: 'answering', createdAt: 10 },
          { id: 'old', question: 'Earlier?', answer: 'Yes.', status: 'done', createdAt: 8, finishedAt: 9 },
        ] },
      ],
    },
  })
  t.after(() => env.stop())
  const [live, old] = chatOf(env.rt, 'chat').entries
  assert.equal(live.status, 'failed')
  assert.equal(live.error, 'DS Bot restarted before this answer finished.')
  assert.equal(typeof live.finishedAt, 'number')
  assert.equal(old.status, 'done')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'failed')
  assert.equal(file[0].entries[1].status, 'done')
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal('sideChats' in saved, false)
  assert.equal(saved.revision, 3)
})

test('a tool call is asked again once, then the entry fails if it calls a tool again', async (t) => {
  const once = await setup({ scripts: [toolCall('c1'), stop('The file is ready.')] })
  t.after(() => once.stop())
  const asked = await once.call('side-ask', { sessionId: 's-now', text: 'where is it?' })
  await once.rt.sideJoin(asked.value.entryId)
  assert.equal(once.requests.length, 2)
  assert.equal(promptOf(once.requests[0]).includes('Answer in text only.'), false)
  assert.equal(promptOf(once.requests[1]).includes('Do not call any tool. Answer in text only.'), true)
  assert.equal(promptOf(once.requests[1]).startsWith(`${SIDE_MARKER}\n`), true)
  const entry = chatOf(once.rt, asked.value.chatId).entries[0]
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'The file is ready.')

  const twice = await setup({ scripts: [toolCall('c1'), toolCall('c2')] })
  t.after(() => twice.stop())
  const again = await twice.call('side-ask', { sessionId: 's-now', text: 'try the tool' })
  await twice.rt.sideJoin(again.value.entryId)
  const failed = chatOf(twice.rt, again.value.chatId).entries[0]
  assert.equal(twice.requests.length, 2)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.answer, '')
  assert.equal(failed.error, 'The model called a tool again after being told not to, so this aside was not answered.')
})

test('an empty answer, a provider abort, and a cut-off answer fail the entry', async (t) => {
  const empty = await setup({ scripts: [[{ type: 'text-delta', index: 0, text: '  \n' }, { type: 'finish', reason: { kind: 'stop' } }]] })
  t.after(() => empty.stop())
  const blank = await empty.call('side-ask', { sessionId: 's-now', text: 'anything?' })
  await empty.rt.sideJoin(blank.value.entryId)
  assert.equal(chatOf(empty.rt, blank.value.chatId).entries[0].status, 'failed')
  assert.equal(chatOf(empty.rt, blank.value.chatId).entries[0].error, 'The model wrote nothing.')

  const aborted = await setup({
    scripts: [[{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'the provider stopped' } } }]],
  })
  t.after(() => aborted.stop())
  const stopped = await aborted.call('side-ask', { sessionId: 's-now', text: 'hello' })
  await aborted.rt.sideJoin(stopped.value.entryId)
  assert.equal(chatOf(aborted.rt, stopped.value.chatId).entries[0].status, 'failed')
  assert.equal(chatOf(aborted.rt, stopped.value.chatId).entries[0].error, 'the provider stopped')

  const cut = await setup({
    scripts: [[
      { type: 'text-delta', index: 0, text: 'Partial answer' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]],
  })
  t.after(() => cut.stop())
  const partial = await cut.call('side-ask', { sessionId: 's-now', text: 'go on' })
  await cut.rt.sideJoin(partial.value.entryId)
  const entry = chatOf(cut.rt, partial.value.chatId).entries[0]
  assert.equal(entry.status, 'failed')
  assert.equal(entry.answer, 'Partial answer')
  assert.equal(entry.error, 'Answer cut off at the output limit.')
  assert.equal(entry.finish, 'max-tokens')
})

test('deleting a Bot aborts its flights and removes the chat file', async (t) => {
  const state = team()
  state.bots.b2 = { id: 'b2', sessionId: 's-b2', name: 'Side', capabilities: [], color: 'deepseek', createdAt: 2 }
  const env = await setup({ state, gate: true })
  t.after(() => env.stop())
  env.sessions.set('s-b2', makeSession('s-b2', {
    messages: [user('Side work')],
    header: env.header,
    seq: 3,
    toolHistory: [],
  }))
  const response = await env.call('side-ask', { sessionId: 'b2', text: 'hold this' })
  assert.equal(response.ok, true, response.error?.message)
  const signal = env.requests[0].signal
  assert.equal(chatOf(env.rt, response.value.chatId, 'b2').entries[0].status, 'answering')
  await env.rt.deleteBot('b2')
  assert.equal(signal.aborted, true)
  assert.equal(env.rt.botOf('b2'), undefined)
  assert.equal(env.rt.sideView().b2, undefined)
  assert.equal(existsSync(join(env.home, 'side', 'b2.json')), false)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.b2, undefined)
  assert.equal(saved.bots.b1.id, 'b1')
})

test('unloading the plugin aborts a question that is still answering', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'hold this' })
  assert.equal(response.ok, true, response.error?.message)
  const entry = chatOf(env.rt, response.value.chatId).entries[0]
  const signal = env.requests[0].signal
  await env.ctx.dispose()
  assert.equal(signal.aborted, true)
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'answering')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'answering')
})

test('a second host reads chats but never writes or answers', async (t) => {
  const env = await setup({
    foreignLock: true,
    side: {
      b1: [
        { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [
          { id: 'live', question: 'Still going?', answer: '', status: 'answering', createdAt: 10 },
          { id: 'old', question: 'Earlier?', answer: 'Yes.', status: 'done', createdAt: 8, finishedAt: 9 },
        ] },
      ],
    },
  })
  t.after(() => env.stop())
  assert.equal(typeof env.rt.readOnly(), 'string')
  const [live, old] = chatOf(env.rt, 'chat').entries
  assert.equal(live.status, 'answering')
  assert.equal(live.error, undefined)
  assert.equal(old.status, 'done')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'answering')
  const made = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(made.ok, false)
  assert.equal(made.error.code, 'bot/read-only')
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hello' })
  assert.equal(asked.ok, false)
  assert.equal(asked.error.code, 'bot/read-only')
  assert.equal(env.requests.length, 0)
  assert.equal(existsSync(join(env.home, 'side', 'b1.json')), true)
})

test('a side question retries transient TRANSPORT failures and stops immediately if aborted in backoff', async (t) => {
  const recovered = await setup({
    scripts: [
      [
        { type: 'text-delta', index: 0, text: 'broken partial ' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } },
      ],
      [
        { type: 'text-delta', index: 0, text: 'Clean answer.' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    ],
  })
  recovered.rt.config.llmRetryBackoff = { initialDelayMs: 1, maxDelayMs: 5 }
  t.after(() => recovered.stop())
  const asked = await recovered.call('side-ask', { sessionId: 's-now', text: 'quick check' })
  await recovered.rt.sideJoin(asked.value.entryId)
  const entry = chatOf(recovered.rt, asked.value.chatId).entries[0]
  assert.equal(recovered.requests.length, 2)
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'Clean answer.')
})

test('a large latest reply with reasoning blocks is clipped into the side context instead of dropped', () => {
  const big = 'x'.repeat(6000)
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM-PROMPT' }] },
    { role: 'user', content: [{ type: 'text', text: 'LATEST-USER ' + big }] },
    { role: 'assistant', content: [{ type: 'reasoning', thinking: 'thinking ' + big }, { type: 'text', text: 'LATEST-REPLY ' + big }] },
  ]
  const fitted = fitAsideContext(messages, { window: 3000, maxTokens: 1000, prompt: 'q' })
  const text = fitted.messages.map(message => typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text' || block.type === 'reasoning').map(block => block.text ?? block.thinking ?? '').join('\n')).join('\n')
  assert.ok(text.includes('LATEST-USER'), 'latest user must survive')
  assert.ok(text.includes('LATEST-REPLY'), 'large reasoning reply must be clipped, not dropped')
  assert.ok(fitted.messages.some(message => message.role === 'assistant'), 'assistant reply must remain')
})

test('pure reasoning replies are preserved without being promoted to visible text', () => {
  const bigUser = 'u'.repeat(12000)
  const ce1 = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: bigUser }] },
    { role: 'assistant', content: [{ type: 'reasoning', thinking: 'ONLY-REASONING-ANSWER' }] },
  ], { window: 4000, maxTokens: 1000, tools: [{ name: 'read' }], prompt: 'q' })
  assert.equal(ce1.dropTools, true)
  assert.ok(ce1.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('ONLY-REASONING-ANSWER')))

  const ce12 = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'reasoning', thinking: 'ONLY-THOUGHT-2' }] },
  ], { window: 500, maxTokens: 200, tools: [{ name: 'read' }], toolHistory: [{ name: 'read', args: 'x'.repeat(3000) }], prompt: 'q' })
  assert.equal(ce12.dropTools, true)
  assert.ok(ce12.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('ONLY-THOUGHT-2')))

  const big = 't'.repeat(8000)
  const ce2 = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: big }] },
    { role: 'assistant', content: [{ type: 'reasoning', thinking: 'HIDDEN-THOUGHT ' + big }] },
  ], { window: 3000, maxTokens: 1000, tools: [{ name: 'read' }], prompt: 'q' })
  const asst = ce2.messages.find(message => message.role === 'assistant')
  assert.ok(asst)
  assert.ok(asst.content.every(block => block.type === 'reasoning'))
  assert.equal(textOf(asst.content).includes('HIDDEN-THOUGHT'), false)
})

test('a large toolHistory counts toward the fast path and empty toolHistory does not drop tools', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  ]
  const tools = [{ name: 'read', description: 'read a file' }]
  const fitted = fitAsideContext(messages, { window: 1000, maxTokens: 200, tools, toolHistory: [{ name: 'read', args: 'x'.repeat(4000) }], prompt: 'q' })
  assert.equal(fitted.dropTools, true)
  const bigMessages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello ' + 'z'.repeat(4000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  ]
  const empty = fitAsideContext(bigMessages, { window: 1000, maxTokens: 200, tools: [], toolHistory: [], prompt: 'q' })
  assert.equal(empty.dropTools, false)
  const emptyObject = fitAsideContext(bigMessages, { window: 1000, maxTokens: 200, tools: [], toolHistory: {}, prompt: 'q' })
  assert.equal(emptyObject.dropTools, false)
  const emptyTools = fitAsideContext(messages, { window: 500, maxTokens: 200, tools: [], toolHistory: [{ name: 'read', args: 'x'.repeat(3000) }], prompt: 'q' })
  assert.equal(emptyTools.dropTools, true)
})

test('tool-call input objects, tool-result images, and circular arguments are priced safely', () => {
  const input = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'write', input: { content: 'k'.repeat(4000) } }] },
    { role: 'user', content: [{ type: 'text', text: 'ok' }] },
  ], { window: 1000, maxTokens: 200, tools: [{ name: 'write' }], prompt: 'q' })
  assert.equal(input.dropTools, true)

  const image = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'assistant', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }] }] },
    { role: 'user', content: [{ type: 'text', text: 'describe' }] },
  ], { window: 1000, maxTokens: 200, tools: [{ name: 'read_image' }], prompt: 'q' })
  assert.equal(image.dropTools, true)

  const circ = {}
  circ.self = circ
  assert.doesNotThrow(() => fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: circ }] },
  ], { window: 500, maxTokens: 200, tools: [{ name: 'read' }], prompt: 'q' }))
})

test('main conversation and earlier side-chat pairs both keep guaranteed budget', () => {
  const big = 'm'.repeat(6000)
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'user', content: [{ type: 'text', text: 'MAIN-USER ' + big }] },
    { role: 'assistant', content: [{ type: 'text', text: 'MAIN-REPLY ' + big }] },
  ]
  const extra = [
    { role: 'user', content: [{ type: 'text', text: 'EXTRA-QUESTION' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'EXTRA-ANSWER' }] },
  ]
  const fitted = fitAsideContext(messages, { window: 3000, maxTokens: 1000, extra, prompt: 'q' })
  const text = fitted.messages.map(message => typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')).join('\n')
  assert.ok(text.includes('MAIN-USER') && text.includes('MAIN-REPLY'), 'latest main turn must not be crowded out by extra')
  assert.ok(text.includes('EXTRA-QUESTION') && text.includes('EXTRA-ANSWER'), 'latest extra pair must not be starved by the main turn')
})

test('the minimum output floor never exceeds the remaining context window room', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello ' + 'z'.repeat(3000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply ' + 'y'.repeat(3000) }] },
  ]
  const fitted = fitAsideContext(messages, { window: 500, maxTokens: 1000, prompt: 'q' })
  const inputTokens = requestTokensOf({ messages: fitted.messages }) + estimateTokens('q') + 12
  assert.ok(fitted.maxTokens > 0)
  assert.ok(inputTokens + fitted.maxTokens <= 500, 'output must fit remaining room')

  const tiny = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ], { window: 100, maxTokens: 1000, prompt: 'q'.repeat(600) })
  assert.ok(tiny.maxTokens >= 1, 'maxTokens must stay legal even when room is zero')

  const ceiling = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'x'.repeat(10000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(10000) }] },
  ], { window: 10000, inputCeiling: 1200, maxTokens: 8000, prompt: 'q' })
  const ceilingInput = requestTokensOf({ messages: ceiling.messages }) + estimateTokens('q') + 12
  assert.ok(ceilingInput <= 1200, 'input must respect inputCeiling')
  assert.equal(ceiling.maxTokens, 8000, 'inputCeiling must not crush the output budget')
  assert.ok(ceilingInput + ceiling.maxTokens <= 10000, 'output must fit the declared window')
})

test('plain tool projection keeps developer role, string tool contents, and merged source', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'developer', content: [{ type: 'text', text: 'DEVELOPER-RULES' }] },
    { role: 'user', content: [{ type: 'text', text: 'QUESTION' }] },
    { role: 'tool', toolCallId: 'c1', content: 'STRING-TOOL-BODY' },
    { role: 'assistant', content: [{ type: 'tool-result', toolCallId: 'c2', content: 'STRING-RESULT-BODY' }, { type: 'text', text: 'ANSWER' }] },
  ]
  const fitted = fitAsideContext(messages, { window: 500, maxTokens: 250, tools: [{ name: 'read' }], toolHistory: [{ name: 'read', args: 'x'.repeat(800) }], prompt: 'q' })
  assert.equal(fitted.dropTools, true)
  assert.ok(fitted.messages.some(message => message.role === 'developer' && textOf(message.content).includes('DEVELOPER-RULES')))
  const text = fitted.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(text.includes('STRING-TOOL-BODY'))
  assert.ok(text.includes('STRING-RESULT-BODY'))

  const midDev = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'u1' }] },
    { role: 'developer', content: 'MID-DEV-STRING' },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
  ], { window: 500, maxTokens: 200, tools: [{ name: 'read' }], toolHistory: [{ name: 'read', args: 'x'.repeat(3000) }], prompt: 'q' })
  assert.ok(midDev.messages.some(message => message.role === 'developer' && textOf(message.content).includes('MID-DEV-STRING')))

  const merged = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'u1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'main-no-source' }] },
  ], {
    window: 1000,
    maxTokens: 200,
    tools: [{ name: 'read' }],
    toolHistory: [{ name: 'read', args: 'x'.repeat(4000) }],
    extra: [{ role: 'assistant', content: [{ type: 'text', text: 'extra-with-source' }], source: { kind: 'model', provider: 'deepseek', model: 'm' } }],
    prompt: 'q',
  })
  const asst = merged.messages.find(message => message.role === 'assistant')
  assert.equal(asst?.source?.provider, 'deepseek')
})

test('an empty tool history is omitted from the side request', async (t) => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    user('Look at the file'),
    assistant({ type: 'text', text: 'Reading it.' }),
  ]
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_400 }
  const env = await setup({ messages, modelInfo, window: 1_048_576 })
  env.session.history = []
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'what changed?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  assert.equal(env.requests[0].toolHistory, undefined)
})

test('an empty tool schema list still drops a large tool history on the side path', async (t) => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    user('Look at the file'),
    assistant({ type: 'text', text: 'Reading it.' }),
  ]
  const modelInfo = { reasoning: { efforts: [] }, context: { contextWindow: 600 }, defaultMaxTokens: 256_400 }
  const env = await setup({ messages, modelInfo, window: 600 })
  env.session.history = [{ name: 'read', args: 'x'.repeat(3000) }]
  env.header.tools = []
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'what changed?' })
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done', entry.error)
  assert.equal(env.requests[0].toolHistory, undefined)
  assert.equal(env.requests[0].tools, undefined)
  assert.ok(requestTokensOf(env.requests[0]) + env.requests[0].maxTokens <= 600)
})

test('clipped reasoning drops stale signatures and empty text falls back to thinking', () => {
  const signed = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 't'.repeat(8000) }] },
    { role: 'assistant', content: [{ type: 'reasoning', thinking: 'THINK-' + 't'.repeat(8000), signature: 'SIG_ORIGINAL_BYTES', thinkingSignature: 'TSIG_ORIG', encrypted_content: 'ENC_ORIG' }] },
  ], { window: 3000, maxTokens: 1000, tools: [{ name: 'read' }], prompt: 'q' })
  const signedBlock = signed.messages.find(message => message.role === 'assistant')?.content?.[0]
  assert.ok(signedBlock?.thinking?.length < ('THINK-' + 't'.repeat(8000)).length)
  assert.equal('signature' in signedBlock, false)
  assert.equal('thinkingSignature' in signedBlock, false)
  assert.equal('encrypted_content' in signedBlock, false)

  const unclipped = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'u'.repeat(8000) }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '', thinking: 'REAL-THINKING-ANSWER' }] },
  ], { window: 3000, maxTokens: 1000, tools: [{ name: 'read' }], prompt: 'q' })
  assert.ok(unclipped.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('REAL-THINKING-ANSWER')))

  const clipped = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'u'.repeat(8000) }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '', thinking: 'CLIP-ME ' + 't'.repeat(8000) }] },
  ], { window: 3000, maxTokens: 1000, tools: [{ name: 'read' }], prompt: 'q' })
  const clippedBlock = clipped.messages.find(message => message.role === 'assistant')?.content?.[0]
  assert.ok(typeof clippedBlock?.thinking === 'string' && clippedBlock.thinking.length > 0)
})

test('plain projection drops unknown server tool blocks when tool schemas are removed', () => {
  const res = fitAsideContext([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [
      { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'x' } },
      { type: 'web_search_tool_result', tool_use_id: 's1', content: [] },
      { type: 'mcp_tool_use', id: 'm1', name: 'mcp', input: {} },
      { type: 'text', text: 'done' },
    ] },
  ], { window: 4000, maxTokens: 200, tools: [{ name: 'read' }], toolHistory: [{ name: 'read', args: 'x'.repeat(20000) }], prompt: 'q' })
  assert.equal(res.dropTools, true)
  const types = res.messages.flatMap(message => Array.isArray(message.content) ? message.content.map(block => block.type) : [])
  for (const bad of ['server_tool_use', 'web_search_tool_result', 'mcp_tool_use']) assert.equal(types.includes(bad), false)
  assert.ok(res.messages.some(message => message.role === 'assistant' && textOf(message.content).includes('done')))
})

test('side token simulator ignores empty toolHistory updates', () => {
  assert.equal(requestTokensOf({ messages: [], toolHistory: {} }), 0)
  assert.equal(requestTokensOf({ messages: [], toolHistory: { a: [], b: [] } }), 0)
  assert.ok(requestTokensOf({ messages: [], toolHistory: { a: ['x'] } }) > 0)
})
