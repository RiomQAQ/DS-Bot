// Aside cards (btw) are the earlier single-shot aside: the ask path is gone,
// but existing cards stay readable until the user deletes them. This file keeps
// their files, their turn placement, and the shared snapshot/model-call
// helpers that side chats (side.js) use.
// Cards live in a file per Bot and part (<home>/btw/<botId>/<partId>.json), not
// in state.json, so a save never rewrites them; only the host that owns the
// team writes them.
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { replaceFile } from './files.js'
import { assembleLlmStream } from './models.js'
import { clip, estimateTokens, headOf, textOf } from './text.js'
import { markPrefixReusableCompaction } from './cache-prefix.js'

export const RESTART_ERROR = 'DS Bot restarted before this answer finished.'
export const TOOL_ERROR = 'The model called a tool again after being told not to, so this aside was not answered.'
export const EMPTY_ERROR = 'The model wrote nothing.'
// Events that still belong to a turn. A model selection or a title does not.
const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/start', 'turn/end'])
// Host-only projection. `turnBoundary` clears its open seq on turn/end, so a
// log-only tail would lose the turn it still belongs to.
const ANCHOR_KEY = 'dsBotAnchor'

const seqOf = (value) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null)
const turnOf = (value) => (typeof value === 'number' && Number.isInteger(value) ? value : null)

// Checkpoint check for the projection registry. The live read does not use it.
const anchorStateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('ds-bot anchor projection state is not an object')
    const starts = []
    if (Array.isArray(value.starts)) {
      for (const start of value.starts) {
        const seq = seqOf(start?.seq)
        const turn = turnOf(start?.turn)
        if (seq === null || turn === null) continue
        starts.push({ seq, turn })
      }
    }
    return { turnStartSeq: seqOf(value.turnStartSeq), turn: turnOf(value.turn), messageSeq: seqOf(value.messageSeq), starts }
  },
}

// `turnStartSeq` is the latest turn/start and stays set after turn/end.
// `starts` lists every numbered turn/start so a later page can seed its rows.
const anchorProjection = {
  key: ANCHOR_KEY,
  stateVersion: 1,
  stateSchema: anchorStateSchema,
  init() {
    return { turnStartSeq: null, turn: null, messageSeq: null, starts: [] }
  },
  apply(state, event) {
    const seq = seqOf(event?.seq)
    if (seq === null) return state
    if (event.type === 'turn/start') {
      const turn = turnOf(event.data?.turn)
      if (turn === null) return state.turnStartSeq === seq && state.messageSeq === seq ? state : { ...state, turnStartSeq: seq, messageSeq: seq }
      return { turnStartSeq: seq, turn, messageSeq: seq, starts: [...state.starts, { seq, turn }] }
    }
    if (!MESSAGE_EVENTS.has(event.type) || state.messageSeq === seq) return state
    return { ...state, messageSeq: seq }
  },
}

// `session.eventAt` is closed to new callers. The registry folds the log;
// this reads the fold. Absent means the capability is not loaded.
function registerAnchor(ctx) {
  const register = (projections) => {
    if (typeof projections?.register === 'function') projections.register(anchorProjection)
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], (projectionCtx) => { register(projectionCtx.sessionProjections) })
    return
  }
  register(ctx.get?.('sessionProjections'))
}

function anchorState(session, projections) {
  if (typeof projections?.stateOf !== 'function' || session == null) return undefined
  return projections.stateOf(session, ANCHOR_KEY)
}

const callIds = (message) => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return []
  const ids = []
  for (const block of message.content) if (block?.type === 'tool-call') ids.push(block.id)
  return ids
}

// DSH commits the assistant message before tool results exist. A tail that still
// owes a result is dropped whole: an adapter rejects a tool call with no result,
// and an aside does not wait for one or invent one.
export function trimToolBoundary(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  let index = messages.length
  while (index > 0 && messages[index - 1]?.role === 'tool') index -= 1
  const calls = callIds(messages[index - 1])
  if (calls.length === 0) return messages
  const answered = new Set()
  for (const message of messages.slice(index)) {
    if (typeof message?.toolCallId === 'string') answered.add(message.toolCallId)
  }
  const balanced = calls.every(id => typeof id === 'string' && answered.has(id))
  return balanced ? messages : messages.slice(0, index - 1)
}

// `seq` is the next event's number. The last committed one is the snapshot's atSeq.
const committedSeq = (session) => {
  const seq = session?.seq
  return typeof seq === 'number' && Number.isInteger(seq) && seq > 0 ? seq - 1 : null
}

// `atSeq` is the last committed event, which may be log-only. `anchorSeq` is the
// turn/start of the turn that event belongs to (or the newest message when no
// turn has started) so the card is not left turnless. `turn` is that turn's
// number from the same read, or null when no numbered turn owns the snapshot.
function placementOf(session, projections) {
  const state = anchorState(session, projections)
  if (state == null) return { anchorSeq: null, turn: null }
  return { anchorSeq: seqOf(state.turnStartSeq) ?? seqOf(state.messageSeq), turn: turnOf(state.turn) }
}

// The turn number in effect at `seq`: the latest numbered turn/start at or
// before it. No projection, no session, or no such start leaves it unset.
export function openTurnAt(projections, session, seq) {
  if (seqOf(seq) === null) return undefined
  const starts = anchorState(session, projections)?.starts
  if (!Array.isArray(starts)) return undefined
  let best = -1
  let turn
  for (const start of starts) {
    const at = seqOf(start?.seq)
    if (at === null || at > seq || at < best) continue
    const next = turnOf(start.turn)
    if (next === null) continue
    best = at
    turn = next
  }
  return turn
}

// Header, derived history, tool history, and the session id, taken together.
export function snapshotOf(session, projections) {
  const header = session.requestHeader()
  const messages = trimToolBoundary(session.deriveMessages())
  const toolHistory = session.toolHistory()
  const sessionId = session.id
  const { anchorSeq, turn } = placementOf(session, projections)
  return { header, messages, toolHistory, sessionId, atSeq: committedSeq(session), anchorSeq, turn }
}

const ASIDE_TRANSCRIPT_BYTES = 48_000
const ASIDE_EXTRA_BYTES = 24_000
const ASIDE_LINE_MAX = 4_000
const ASIDE_LOCAL_SYSTEM = 'You are answering a side-chat question from a snapshot of the conversation. Answer in plain text only, without running any tools or changing any files.'

// Bounded plain-text snapshot transcript for isolated local-agent side-chat calls,
// newest messages kept within budget and ordered oldest first. Always preserves the
// latest handoff message even when newer turns exceed the byte budget.
function formatAsideTranscript(snapshotMessages, extra, prompt) {
  const body = (snapshotMessages ?? []).filter(message => message?.role !== 'system' && message?.source?.kind !== 'runtime-context')
  const latestHandoff = [...body].reverse().find(message => message?.source?.handoff === true)
  const kept = []
  let keptHandoff = false
  let used = 0
  let truncated = false
  for (const message of [...body].reverse()) {
    const raw = textOf(message?.content).trim()
    if (raw === '') continue
    const label = message.role === 'assistant' ? 'Assistant' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'
    const keepWhole = message === latestHandoff
    const line = `${label}: ${keepWhole ? raw : clip(raw, ASIDE_LINE_MAX, 'truncated')}`
    if (!keepWhole && kept.length > 0 && used + line.length > ASIDE_TRANSCRIPT_BYTES) {
      truncated = true
      break
    }
    kept.unshift(line)
    if (keepWhole) keptHandoff = true
    else used += line.length + 1
  }
  const sections = []
  if (kept.length > 0 || latestHandoff !== undefined) {
    const handoffRaw = !keptHandoff && latestHandoff !== undefined ? textOf(latestHandoff.content).trim() : ''
    const head = handoffRaw !== '' ? `User: ${handoffRaw}\n\n` : ''
    sections.push(`Conversation snapshot (oldest first):\n${head}${truncated ? '…\n' : ''}${kept.join('\n\n')}`)
  }
  const sideKept = []
  let sideUsed = 0
  let sideTruncated = false
  for (const message of [...(extra ?? [])].reverse()) {
    const text = textOf(message?.content).trim()
    if (text === '') continue
    const line = `${message.role === 'assistant' ? 'Side assistant' : 'Side user'}: ${clip(text, ASIDE_LINE_MAX, 'truncated')}`
    if (sideKept.length > 0 && sideUsed + line.length > ASIDE_EXTRA_BYTES) {
      sideTruncated = true
      break
    }
    sideKept.unshift(line)
    sideUsed += line.length + 1
  }
  if (sideKept.length > 0) {
    sections.push(`Earlier side chat (oldest first):\n${sideTruncated ? '…\n' : ''}${sideKept.join('\n\n')}`)
  }
  sections.push(prompt)
  return sections.join('\n\n')
}

const ASIDE_INPUT_SHARE = 0.95
const ASIDE_MIN_OUTPUT = 1_024
const ASIDE_IMAGE_TOKENS = 1_600

// Token price of one side-chat message, matching the host's context accounting.
const safeJson = (value) => {
  try { return JSON.stringify(value) ?? '' } catch { return '' }
}
const asideBlockText = block => typeof block?.text === 'string' && block.text !== '' ? block.text : typeof block?.thinking === 'string' ? block.thinking : ''
const asideMessageTokens = (message) => {
  const content = message?.content
  if (typeof content === 'string') return estimateTokens(content) + 8
  if (!Array.isArray(content)) return 8
  let tokens = 8
  for (const block of content) {
    if (block?.type === 'text' || block?.type === 'reasoning') tokens += estimateTokens(asideBlockText(block)) + 4
    else if (block?.type === 'tool-call' || block?.type === 'tool_use') {
      const rawArgs = block.arguments ?? block.input
      const args = typeof rawArgs === 'string' ? rawArgs : rawArgs === undefined ? '' : safeJson(rawArgs)
      tokens += estimateTokens(String(block.name ?? '') + args) + 4
    } else if (block?.type === 'tool-result' || block?.type === 'tool_result') {
      const inner = typeof block.content === 'string' ? block.content : textOf(block.content)
      tokens += estimateTokens(inner) + 4
      if (Array.isArray(block.content)) for (const sub of block.content) if (sub?.type === 'image') tokens += ASIDE_IMAGE_TOKENS
    } else tokens += block?.type === 'image' ? ASIDE_IMAGE_TOKENS : estimateTokens(safeJson(block)) + 4
  }
  return tokens
}
const asideTokensOf = messages => (messages ?? []).reduce((sum, message) => sum + asideMessageTokens(message), 0)
function visibleTextOf(message) {
  const content = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : (Array.isArray(message?.content) ? message.content : [])
  const text = content.filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join('\n').trim()
  if (text !== '') return text
  return content.filter(block => block?.type === 'reasoning').map(block => asideBlockText(block)).join('\n').trim()
}
function clipBlockText(block, limit) {
  if (block?.type === 'reasoning') {
    const out = { ...block }
    const clipField = value => typeof value !== 'string' || value.length <= limit ? value : `${headOf(value, Math.max(1, limit))}…`
    const text = typeof block.text === 'string' ? block.text : ''
    const thinking = typeof block.thinking === 'string' ? block.thinking : ''
    const truncated = text.length > limit || thinking.length > limit || (!text && !thinking && asideBlockText(block).length > limit)
    if (typeof block.text === 'string') out.text = clipField(block.text)
    if (typeof block.thinking === 'string') out.thinking = clipField(block.thinking)
    if (typeof block.text !== 'string' && typeof block.thinking !== 'string') out.text = clipField(asideBlockText(block))
    if (truncated) for (const key of ['signature', 'thinkingSignature', 'encrypted_content', 'encryptedContent', 'redactedContent', 'redacted_content']) delete out[key]
    return out
  }
  const raw = typeof block?.text === 'string' ? block.text : ''
  return { ...block, text: raw.length <= limit ? raw : `${headOf(raw, Math.max(1, limit))}…` }
}
function clipAsideMessage(message, maxTokens) {
  if (asideMessageTokens(message) <= maxTokens) return message
  const content = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : (Array.isArray(message?.content) ? message.content : [])
  const blocks = content.filter(block => (block?.type === 'text' || block?.type === 'reasoning') && asideBlockText(block).trim() !== '')
  if (blocks.length === 0 || maxTokens <= 13) return undefined
  const overhead = 8 + blocks.length * 4
  const total = blocks.reduce((sum, block) => sum + estimateTokens(asideBlockText(block)), 0)
  let scale = Math.min(1, Math.max(0, maxTokens - overhead) / Math.max(1, total))
  for (let attempt = 0; attempt < 40 && scale > 0; attempt += 1) {
    const clipped = blocks.map(block => {
      const raw = asideBlockText(block)
      return clipBlockText(block, Math.max(1, Math.floor(raw.length * scale)))
    })
    const candidate = { ...message, content: clipped }
    if (asideMessageTokens(candidate) <= maxTokens) return candidate
    scale *= 0.9
  }
  return undefined
}
function fitLatestPair(messages, budget) {
  if (budget <= 0) return []
  const userIndex = messages.findLastIndex(message => message?.role === 'user')
  const user = userIndex === -1 ? undefined : messages[userIndex]
  const reply = (userIndex === -1 ? messages : messages.slice(userIndex + 1))
    .findLast(message => message?.role === 'assistant' && visibleTextOf(message) !== '')
  const out = []
  let used = 0
  const replyTokens = reply === undefined ? 0 : asideMessageTokens(reply)
  const replyReserve = reply === undefined ? 0 : Math.min(replyTokens, Math.max(1, Math.floor(budget / 2)))
  const userBudget = Math.max(1, budget - replyReserve)
  if (user !== undefined) {
    const keptUser = asideMessageTokens(user) <= userBudget ? user : clipAsideMessage(user, userBudget)
    if (keptUser !== undefined) { out.push(keptUser); used += asideMessageTokens(keptUser) }
  }
  if (reply !== undefined && budget - used > 0) {
    const left = budget - used
    const keptReply = replyTokens <= left ? reply : clipAsideMessage(reply, left)
    if (keptReply !== undefined) out.push(keptReply)
  }
  return out
}
const asideHasToolHistory = (value) => {
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 0) return false
    return !keys.every(key => Array.isArray(value[key])) || keys.some(key => value[key].length > 0)
  }
  return true
}
function asideGroups(list) {
  const groups = []
  for (const message of list ?? []) {
    if (message?.role === 'user' || groups.length === 0) groups.push([message])
    else groups.at(-1).push(message)
  }
  return groups
}
function takeNewestGroups(list, budget) {
  const groups = asideGroups(list)
  let start = groups.length
  let used = 0
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const tokens = asideTokensOf(groups[index])
    if (used + tokens > budget) break
    used += tokens
    start = index
  }
  return { kept: start < groups.length ? groups.slice(start).flat() : [], used }
}
// The side prompt forbids tools, so when their schemas are dropped raw tool blocks
// must become text: some providers reject tool_use/tool_result without a schema.
// Adjacent same-role plain text merges and assistant source is preserved.
function plainAsideMessages(messages) {
  const out = []
  const appendBlocks = (prevContent, blocks) => {
    const next = Array.isArray(prevContent) ? [...prevContent] : []
    for (const block of blocks) {
      const last = next.at(-1)
      if (block?.type === 'text' && last?.type === 'text') {
        next[next.length - 1] = { ...last, text: `${String(last.text ?? '')}\n\n${String(block.text ?? '')}` }
      } else next.push(block)
    }
    return next
  }
  const push = (role, blocks, source) => {
    const clean = (blocks ?? []).filter(block => {
      if (block?.type === 'text') return String(block.text ?? '').trim() !== ''
      if (block?.type === 'reasoning') return asideBlockText(block).trim() !== ''
      return block !== undefined && block !== null
    })
    if (clean.length === 0) return
    const prev = out.at(-1)
    if (prev !== undefined && prev.role === role) {
      out[out.length - 1] = {
        ...prev,
        content: appendBlocks(prev.content, clean),
        ...(prev.source === undefined && source !== undefined ? { source } : {}),
      }
    } else out.push({ role, content: clean, ...(source === undefined ? {} : { source }) })
  }
  for (const message of messages ?? []) {
    const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'system' ? 'system' : message?.role === 'developer' ? 'developer' : 'user'
    if (message?.role === 'tool' || message?.role === 'tool-result') {
      const body = (typeof message?.content === 'string' ? message.content : textOf(message.content)).trim()
      push('user', [{ type: 'text', text: `[tool result${message.toolCallId ? ` (${message.toolCallId})` : ''}]${body === '' ? '' : `: ${body}`}` }])
      continue
    }
    const content = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : (Array.isArray(message?.content) ? message.content : [])
    const blocks = []
    for (const block of content) {
      if (block?.type === 'text') {
        if (String(block.text ?? '').trim() !== '') blocks.push({ ...block, text: String(block.text) })
      } else if (block?.type === 'reasoning') {
        if (asideBlockText(block).trim() !== '') blocks.push({ ...block })
      } else if (block?.type === 'tool-call' || block?.type === 'tool_use') {
        const args = block.arguments ?? block.input
        const argText = typeof args === 'string' ? args : safeJson(args)
        blocks.push({ type: 'text', text: `[tool call: ${block.name ?? 'tool'}${argText && argText !== '{}' ? `(${argText})` : ''}]` })
      } else if (block?.type === 'tool-result' || block?.type === 'tool_result') {
        const id = block.toolCallId ?? block.tool_use_id
        const raw = block.content
        const body = (typeof raw === 'string' ? raw : textOf(raw ?? [])).trim()
        blocks.push({ type: 'text', text: `[tool result${id ? ` (${id})` : ''}]${body === '' ? '' : `: ${body}`}` })
      } else if (block?.type === 'image') {
        blocks.push(block)
      }
    }
    push(role, blocks, message?.source)
  }
  return out
}
// Fits a side chat into the route's context window. A request that already fits
// keeps its exact messages and output budget (prompt-cache prefix). A longer one
// keeps the newest complete turns, drops tool schemas (converting tool history to
// text), and lowers output only when the window cannot hold the configured one.
export function fitAsideContext(messages, { window, reserve, inputCeiling, maxTokens, extra = [], prompt = '', tools = [], toolHistory } = {}) {
  const all = [...(messages ?? []), ...(extra ?? [])]
  if (!Number.isInteger(window) || window <= 0) return { messages: all, maxTokens, dropTools: false, trimmed: false }
  const configured = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : undefined
  const reserveCap = Number.isInteger(reserve) && reserve > 0 ? reserve : undefined
  const ceiling = Number.isInteger(inputCeiling) && inputCeiling > 0 ? inputCeiling : undefined
  const promptTokens = estimateTokens(prompt) + 12
  const schemaTokens = (tools?.length ?? 0) > 0 ? estimateTokens(JSON.stringify(tools)) : 0
  const hasToolHistory = asideHasToolHistory(toolHistory)
  const historyTokens = hasToolHistory ? estimateTokens(safeJson(toolHistory)) : 0
  const budgetFor = (held, inputFloor) => {
    let usable = window - held
    if (inputFloor && usable < Math.floor(window * 0.5)) usable = Math.floor(window * 0.5)
    if (ceiling !== undefined) usable = Math.min(usable, ceiling)
    return Math.max(0, Math.floor(usable * ASIDE_INPUT_SHARE))
  }
  const held = configured ?? reserveCap ?? Math.min(32_768, Math.floor(window * 0.1))
  if (asideTokensOf(all) + promptTokens + schemaTokens + historyTokens <= budgetFor(held, false)) {
    return { messages: all, maxTokens: configured, dropTools: false, trimmed: false }
  }
  // Trimming: when the configured output would squeeze input below half the
  // window, reserve that half for the conversation and fit output to what is left.
  const available = Math.max(0, budgetFor(held, true) - promptTokens)
  const mainMessages = messages ?? []
  const extraMessages = extra ?? []
  const fixed = []
  let bodyStart = 0
  while (bodyStart < mainMessages.length && (mainMessages[bodyStart]?.role === 'system' || mainMessages[bodyStart]?.role === 'developer')) {
    fixed.push(mainMessages[bodyStart])
    bodyStart += 1
  }
  const body = mainMessages.slice(bodyStart)
  let fixedTokens = asideTokensOf(fixed)
  if (fixedTokens > available) {
    const share = Math.max(1, Math.floor(available / Math.max(1, fixed.length)))
    fixed.splice(0, fixed.length, ...fixed.map(message => clipAsideMessage(message, share)).filter(Boolean))
    fixedTokens = asideTokensOf(fixed)
  }
  const bodyBudget = Math.max(0, available - fixedTokens - 64)
  const bothSides = body.length > 0 && extraMessages.length > 0 && bodyBudget > 1
  const mainBudget = bothSides ? bodyBudget - Math.max(1, Math.min(bodyBudget - 1, Math.floor(bodyBudget * 0.25))) : bodyBudget
  let kept = []
  let used = 0
  if (body.length > 0 && mainBudget > 0) {
    const mainFit = takeNewestGroups(body, mainBudget)
    kept = mainFit.kept
    used = mainFit.used
    if (kept.length === 0) {
      kept = fitLatestPair(body, mainBudget)
      used = asideTokensOf(kept)
    }
  }
  let keptExtra = []
  const extraBudget = Math.max(0, bodyBudget - used)
  if (extraMessages.length > 0 && extraBudget > 0) {
    const extraFit = takeNewestGroups(extraMessages, extraBudget)
    keptExtra = extraFit.kept
    if (keptExtra.length === 0) keptExtra = fitLatestPair(extraMessages, extraBudget)
  }
  const dropped = (body.length - kept.length) + (extraMessages.length - keptExtra.length)
  const note = dropped > 0 ? [{ role: 'user', content: [{ type: 'text', text: `[Earlier conversation omitted to fit the context window: ${dropped} message(s) not shown.]` }] }] : []
  const dropTools = schemaTokens > 0 || hasToolHistory
  const fitted = [...fixed, ...note, ...kept, ...keptExtra]
  const finalMessages = dropTools ? plainAsideMessages(fitted) : fitted
  const inputTokens = asideTokensOf(finalMessages) + promptTokens
  const basis = configured ?? reserveCap
  let output = configured
  if (basis !== undefined && inputTokens + basis > window) {
    const room = Math.max(0, window - inputTokens)
    const cap = Math.max(0, Math.floor(room - Math.min(32_768, room / 4)))
    output = Math.max(1, Math.min(ASIDE_MIN_OUTPUT, basis, Math.max(1, room)), Math.min(basis, cap))
  }
  return { messages: finalMessages, maxTokens: output, dropTools, trimmed: true }
}

// The same route as the conversation, including temperature, stop, and the output
// budget: thinking shares it, so an aside must not set a small one of its own. The
// messages array is tagged for usage. `extra` messages sit between the snapshot
// and the prompt; a side chat's earlier finished pairs go there.
// Local-agent routes never share the live CLI session; they run in an isolated
// read-only one-off session via `rt.localAgentAsk`.
export async function callAside(ctx, rt, snapshot, { extra = [], question, promptFor, kind, retry = false, signal }) {
  const route = snapshot.header?.config
  const isLocal = route?.provider !== undefined && (
    rt?.isLocalAgentRoute?.(route.provider) === true
    || (route.model !== undefined && rt?.isLocalAgentRef?.(`${route.provider}/${route.model}`) === true)
  )
  if (isLocal) {
    if (typeof rt?.localAgentAsk !== 'function') {
      return { failed: 'Side chat is not available for this local agent.' }
    }
    const baseSystem = (snapshot.messages ?? [])
      .filter(message => message?.role === 'system')
      .map(message => textOf(message.content).trim())
      .filter(Boolean)
      .join('\n\n')
    const system = baseSystem === '' ? ASIDE_LOCAL_SYSTEM : `${baseSystem}\n\n${ASIDE_LOCAL_SYSTEM}`
    const prompt = formatAsideTranscript(snapshot.messages, extra, promptFor(question, retry))
    try {
      const raw = await rt.localAgentAsk(snapshot.sessionId, {
        system,
        prompt,
        signal,
        route: route.provider,
        model: route.model,
        kind,
      })
      return { text: String(raw ?? '').trim(), toolCalls: false }
    } catch (error) {
      return { failed: error?.message ?? String(error) }
    }
  }
  const promptText = promptFor(question, retry)
  // DSH compacts a Bot session's derived history when the main chat takes a step;
  // a side chat that arrives before that step still has to fit the route's window.
  const resolved = route?.provider && route?.model && typeof rt?.contextRuntime?.resolveWindow === 'function'
    ? await rt.contextRuntime.resolveWindow(snapshot.sessionId, { route }).catch(() => undefined)
    : undefined
  const fitted = resolved !== undefined && resolved.source !== 'default'
    ? fitAsideContext(snapshot.messages, { window: resolved.window, reserve: resolved.reserve, inputCeiling: resolved.inputCeiling, maxTokens: route?.maxTokens, extra, prompt: promptText, tools: snapshot.header?.tools ?? [], toolHistory: snapshot.toolHistory })
    : { messages: [...(snapshot.messages ?? []), ...extra], maxTokens: route?.maxTokens, dropTools: false }
  const messages = rt.tagUsage([
    ...fitted.messages,
    { role: 'user', content: [{ type: 'text', text: promptText }] },
  ], { sessionId: snapshot.sessionId, kind })
  const tools = fitted.dropTools ? undefined : snapshot.header?.tools
  const callOptions = {
    ...route,
    ...(fitted.maxTokens !== undefined ? { maxTokens: fitted.maxTokens } : {}),
    messages,
    ...(fitted.dropTools || !asideHasToolHistory(snapshot.toolHistory) ? {} : { toolHistory: snapshot.toolHistory }),
    ...(tools ? { tools: [...tools] } : {}),
    sessionId: snapshot.sessionId,
    purpose: 'aside',
    signal,
  }
  if (!fitted.dropTools && !fitted.trimmed) markPrefixReusableCompaction(callOptions)
  const assembler = await (rt?.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt?.config?.llmRetryBackoff }))
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    return { failed: finish.failure?.message ?? finish.kind }
  }
  const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  // Checked before a tool-call retry: a truncated tool call is not a request.
  if (finish.kind === 'max-tokens') return { text, cutOff: true }
  const toolCalls = finish.kind === 'tool-calls' || assembler.blocks().some(block => block?.type === 'tool-call')
  return { text, toolCalls }
}

// A Bot id or an earlier part of its own chat means the current part, as `send` does.
// `groupError` is the refusal a group chat raises.
export function locatePrivate(rt, raw, groupError) {
  const past = rt.pastOwners.get(raw)
  const sessionId = rt.botOf(raw) ? rt.chatOf(raw) : past && past.roomId === undefined ? rt.chatOf(past.botId) : raw
  const grouped = rt.roomOf(raw) !== undefined || rt.roomOf(sessionId) !== undefined
    || rt.groupOwners.has(raw) || rt.groupOwners.has(sessionId)
    || past?.roomId !== undefined
  if (grouped) throw new Error(groupError)
  const botId = rt.chatOwners.get(sessionId) ?? rt.botOf(raw)?.id
  if (botId === undefined || rt.botOf(botId) === undefined) throw new Error('Unknown Bot')
  return { sessionId, botId }
}

const MAX_HISTORICAL_PARTS = 50

export function install(rt) {
  const { ctx, state } = rt
  registerAnchor(ctx)
  const dropped = new Set()

  // Cards by Bot and part. A part's list is read from
  // <home>/btw/<botId>/<partId>.json on first need and kept here; writes are
  // whole-file replaces, queued so a finish and a cancel never interleave. A
  // runtime without a home (a bare channel install) keeps cards in memory only.
  const cardsDir = typeof rt.home === 'string' ? join(rt.home, 'btw') : undefined
  const partFile = (botId, partId) => join(cardsDir, botId, `${partId}.json`)
  const partKey = (botId, partId) => `${botId}/${partId}`
  const writes = () => rt.readOnly?.() === undefined
  const writeKey = (botId, partId) => `${botId}:${partId}`
  /** @type {Map<string, Map<string, object[]>>} */
  const cards = new Map()
  // Bounded LRU of cached non-current parts (`botId\0partId`) so paging old history does not grow RAM unboundedly.
  const historicalParts = new Set()
  const reading = new Map()
  const writingParts = new Map()
  let writing = Promise.resolve()
  let deleting = Promise.resolve()

  const histKey = (botId, partId) => `${botId}\0${partId}`
  const isCurrentPart = (botId, partId) => rt.chatOf?.(botId) === partId
  const trackPart = (botId, partId) => {
    if (cardsDir === undefined || dropped.has(botId)) return
    const key = histKey(botId, partId)
    if (isCurrentPart(botId, partId)) {
      historicalParts.delete(key)
      const byBot = cards.get(botId)
      if (byBot !== undefined) {
        for (const cachedPart of byBot.keys()) {
          if (cachedPart !== partId) historicalParts.add(histKey(botId, cachedPart))
        }
      }
    } else {
      historicalParts.delete(key)
      historicalParts.add(key)
    }
    if (historicalParts.size <= MAX_HISTORICAL_PARTS) return
    for (const oldest of historicalParts) {
      if (historicalParts.size <= MAX_HISTORICAL_PARTS) break
      if (oldest === key) continue
      const sep = oldest.indexOf('\0')
      const bId = oldest.slice(0, sep)
      const pId = oldest.slice(sep + 1)
      if (isCurrentPart(bId, pId)) {
        historicalParts.delete(oldest)
        continue
      }
      if (reading.has(partKey(bId, pId)) || writingParts.has(writeKey(bId, pId))) continue
      historicalParts.delete(oldest)
      const byBot = cards.get(bId)
      if (byBot !== undefined) {
        byBot.delete(pId)
        if (byBot.size === 0) cards.delete(bId)
      }
    }
  }

  const listOf = (botId, partId) => cards.get(botId)?.get(partId) ?? []

  const writePart = (botId, partId, list) => {
    const key = writeKey(botId, partId)
    const snapshot = [...(list ?? cards.get(botId)?.get(partId) ?? [])]
    writingParts.set(key, (writingParts.get(key) ?? 0) + 1)
    const run = writing.then(async () => {
      if (cardsDir === undefined || !writes() || dropped.has(botId) || rt.botOf(botId) === undefined) return
      const path = partFile(botId, partId)
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.tmp`
      try {
        await writeFile(temp, JSON.stringify(snapshot, null, 2), 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).finally(() => {
      const remaining = (writingParts.get(key) ?? 0) - 1
      if (remaining <= 0) writingParts.delete(key)
      else writingParts.set(key, remaining)
    })
    writing = run.catch(() => {})
    return run
  }

  // A part's list, reading its file once. The owning host records the restart a
  // previous process left behind: an 'answering' card could only have failed
  // with it, and the file is written again. A reading host keeps the cards as
  // they were saved.
  async function readPart(botId, partId) {
    const held = cards.get(botId)?.get(partId)
    if (held !== undefined) {
      trackPart(botId, partId)
      return held
    }
    const key = partKey(botId, partId)
    const pending = reading.get(key)
    if (pending !== undefined) return pending
    const job = (async () => {
      let list = []
      if (cardsDir === undefined) {
        if (dropped.has(botId)) return list
        let byBot = cards.get(botId)
        if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
        byBot.set(partId, list)
        trackPart(botId, partId)
        return list
      }
      try {
        const parsed = JSON.parse(await readFile(partFile(botId, partId), 'utf8'))
        if (Array.isArray(parsed)) {
          list = parsed.filter(card => card !== null && typeof card === 'object' && !Array.isArray(card))
            .map(card => ({ ...card, botId, partId }))
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable btw cards %s: %s', partFile(botId, partId), error?.code ?? error)
      }
      if (dropped.has(botId)) return list
      let byBot = cards.get(botId)
      if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
      if (writes()) {
        const now = Date.now()
        let touched = false
        list = list.map((card) => {
          if (card.status !== 'answering') return card
          touched = true
          return { ...card, status: 'failed', error: card.error ?? RESTART_ERROR, finishedAt: card.finishedAt ?? now }
        })
        byBot.set(partId, list)
        if (touched) await writePart(botId, partId, list).catch(error => rt.warn('ds-bot: btw cards of %s not saved: %s', botId, error))
        if (dropped.has(botId)) return list
      } else {
        byBot.set(partId, list)
      }
      trackPart(botId, partId)
      return cards.get(botId)?.get(partId) ?? list
    })()
    reading.set(key, job)
    try {
      return await job
    } finally {
      reading.delete(key)
    }
  }

  // Only each Bot's current part is read up front. An earlier part's file is
  // read when that part's history is asked for (parts.js's earlier page).
  const offLoad = rt.onLoad?.(async () => {
    for (const botId of Object.keys(state.bots)) await readPart(botId, rt.chatOf(botId))
  })

  const offRefresh = rt.onRefresh?.(async ({ tookOver } = {}) => {
    // Taking over a team the other host closed makes this one the writer:
    // re-read the loaded parts so a leftover 'answering' is recorded now.
    if (!tookOver) return
    for (const [botId, byBot] of cards) {
      const parts = Array.from(byBot.keys())
      byBot.clear()
      for (const partId of parts) await readPart(botId, partId)
    }
  })

  // The team view carries each Bot's current part only; earlier parts come with
  // their history pages.
  const btwView = () => {
    const view = {}
    for (const botId of Object.keys(state.bots)) {
      const list = listOf(botId, rt.chatOf(botId))
      if (list.length > 0) view[botId] = list
    }
    return view
  }

  // Deleting a card removes only that saved aside. The whole read-modify-write
  // is queued so two cards deleted together cannot restore each other. A state
  // save afterwards bumps the revision, so every window polls the new lists.
  function btwDelete({ sessionId, cardId }) {
    const run = deleting.then(async () => {
      const { botId } = locatePrivate(rt, sessionId, "Side chat is only available in a Bot's private chat.")
      const list = await readPart(botId, sessionId)
      if (dropped.has(botId)) return { deleted: false }
      const next = list.filter(card => card?.id !== cardId)
      if (next.length === list.length) return { deleted: false }
      let byBot = cards.get(botId)
      if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
      byBot.set(sessionId, next)
      try {
        await writePart(botId, sessionId, next)
      } catch (error) {
        if (!dropped.has(botId)) {
          let rollback = cards.get(botId)
          if (rollback === undefined) { rollback = new Map(); cards.set(botId, rollback) }
          rollback.set(sessionId, list)
          trackPart(botId, sessionId)
        }
        throw error
      }
      if (dropped.has(botId)) return { deleted: false }
      trackPart(botId, sessionId)
      await rt.save()
      return { deleted: true }
    })
    deleting = run.catch(() => {})
    return run
  }

  // Plugin unload; queued deletes and their file writes have to finish.
  async function btwDispose() {
    offLoad?.()
    offRefresh?.()
    offBotDelete?.()
    await deleting
    await writing
    cards.clear()
    historicalParts.clear()
    reading.clear()
    writingParts.clear()
  }

  // Clears the Bot's cards before the roster save.
  async function dropBot(botId) {
    dropped.add(botId)
    cards.delete(botId)
    const histPrefix = `${botId}\0`
    for (const key of historicalParts) if (key.startsWith(histPrefix)) historicalParts.delete(key)
    for (const key of reading.keys()) if (key.startsWith(`${botId}/`)) reading.delete(key)
    if (cardsDir !== undefined && writes()) await rm(join(cardsDir, botId), { recursive: true, force: true }).catch(error => rt.warn('ds-bot: btw cards of %s not removed: %s', botId, error))
  }

  // Channel can be installed without the roster (the thinking route test).
  const offBotDelete = rt.onBotDelete?.(dropBot)

  Object.assign(rt, { btwDelete, btwDispose, btwView, btwPartCards: readPart, btwCachedParts: () => [...cards.values()].reduce((sum, map) => sum + map.size, 0) })
}
