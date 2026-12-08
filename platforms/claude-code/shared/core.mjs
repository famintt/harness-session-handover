/** Platform-independent summary, health assessment and delivery state helpers. */
export const SUMMARY_MAX_CHARS = 20000

export function handoffTitle(id) {
  const suffix = String(id ?? '').replace(/^handoff-/, '').replace(/[^a-z0-9]/gi, '').slice(0, 12)
  if (!suffix) throw new Error('handoff title needs an identifier')
  return `handoff-${suffix}`
}

/** No implicit provider ceiling: adapters supply an explicit scoped count and policy. */
export function assessRequests(input = {}) {
  const { requests, limits = {}, contextTokens, contextWindow, hasSummary } = input
  const known = Number.isFinite(requests) && requests >= 0
  const contextRatio = Number.isFinite(contextTokens) && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextTokens / contextWindow : undefined
  const requestRatio = known && Number.isFinite(limits.limit) && limits.limit > 0 ? requests / limits.limit : undefined
  let phase = 'idle'
  if (known) {
    for (const [key, value] of [['warn', 'warned'], ['prepare', 'prepare'], ['forceLocal', 'force-local'], ['stop', 'stop']]) {
      if (Number.isFinite(limits[key]) && requests >= limits[key]) phase = value
    }
  }
  const reason = []
  if (known && Number.isFinite(limits.warn) && requests >= limits.warn) {
    reason.push(`${requests}/${limits.limit ?? '?'} ${input.requestLabel ?? 'model requests'}`)
  }
  if (contextRatio !== undefined && contextRatio >= (limits.capacityWarnRatio ?? 0.6)) reason.push(`context ${(contextRatio * 100).toFixed(1)}% of window`)
  if (hasSummary === true) reason.push('summary stored')
  return { phase, requestRatio, contextRatio, reason: reason.join('; ') }
}

/** Cut text by code units without leaving a dangling UTF-16 surrogate. */
export function truncate(text, max) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const bound = Math.max(0, Math.floor(max))
  if (source.length <= bound) return source
  if (bound === 0) return ''
  let end = bound - 1
  if (end > 0 && /[\uD800-\uDBFF]/.test(source[end - 1])) end -= 1
  return source.slice(0, end) + '…'
}

/** Local extraction is labelled as such; supplied human/model summaries stay distinct. */
export function buildSummary(input = {}) {
  const cap = input.limits?.summaryMaxChars ?? SUMMARY_MAX_CHARS
  const counts = input.counts ?? {}
  const head = [
    `# Harness session handover — ${input.sessionId ?? '(unknown)'}`, '',
    `- generated: ${input.generatedAt ?? new Date().toISOString()}`,
    `- source: ${input.local === true ? 'local log extraction (no model request)' : 'model-authored'}`,
    `- requestId: ${input.requestId ?? '(none)'}`,
    `- platform: ${input.platform ?? 'dsh'}`,
    `- model: ${input.provider ?? '?'} / ${input.model ?? '?'}`,
  ]
  const total = counts.modelRequests ?? counts.requests
  head.push(`- model requests: ${Number.isFinite(total) ? total : 'unknown'}`)
  if (Number.isFinite(input.scopedRequests)) head.push(`- provider-scoped requests: ${input.scopedRequests} (limit ${input.limits?.limit ?? 'unset'})`)
  if (Number.isFinite(counts.assistantMessages)) head.push(`- completed assistant messages: ${counts.assistantMessages} (not model-request attempts)`)
  if (Number.isFinite(counts.turns)) head.push(`- turns: ${counts.turns}, steps: ${counts.steps ?? '?'}, tool calls: ${counts.toolCalls ?? '?'}, errors: ${counts.errors ?? '?'}`)
  if (input.cwd) head.push(`- workspace: ${input.cwd}`)
  if (input.note?.trim()) head.push(`- operator note: ${truncate(input.note.trim(), 2000)}`)
  if (input.goalPath) head.push(`- complete original request: ${input.goalPath} (read this file before continuing if the excerpt below omits any constraint)`)
  if (input.previousSummaryPath) head.push(`- previous handoff document: ${input.previousSummaryPath} (read it for earlier decisions and evidence)`)
  if (input.goal?.trim()) head.push('', '## Original goal', truncate(input.goal.trim(), 6000))
  head.push('', '## Progress')
  const lines = Array.isArray(input.lines) ? input.lines.filter(line => typeof line === 'string') : []
  const footer = [
    '', '## Continuation instructions',
    '- You are continuing the work described above in a fresh session.',
    '- Do not re-derive settled conclusions; verify only what is explicitly open.',
    '- The previous session is preserved and must not be modified or archived.',
    '- Preserve the original goal and explicit constraints. A local extract may omit details; verify missing facts from the workspace.',
  ].join('\n')
  const prefix = head.join('\n') + '\n'
  const progress = lines.length ? lines.map(line => '- ' + line).join('\n') : '- (no extracted lines)'
  return truncate(prefix + truncate(progress, Math.max(0, cap - prefix.length - footer.length)) + footer, cap)
}

export function continuationTitle(record) {
  return handoffTitle(record.requestId)
}

export function buildContinuationPrompt(record) {
  return [
    continuationTitle(record), '',
    `Use only ${continuationTitle(record)} as this chat's title. If the host offers a rename tool, set that exact title.`, '',
    `Continuation (handoff-request: ${record.requestId})`, '',
    ...(record.goalPath ? [`Complete original request: ${record.goalPath}. Read this file before continuing; the excerpt may omit constraints.`, ''] : []),
    ...(record.summaryPath ? [`Saved handoff document: ${record.summaryPath}`, ''] : []),
    record.summary ?? '(summary missing)', '', '---',
    'Continue the work above in this fresh session. Start by stating, in one short paragraph,',
    'the current state and the first concrete action you will take. Treat the summary as the',
    'record of what is already settled; keep unresolved objectives active.',
  ].join('\n')
}

const TERMINAL = new Set(['prompted', 'failed'])
/** Stable key for the source session's record (one handoff per source session). */
export function handoffKey(sessionId) {
  return String(sessionId)
}

/** A fresh persisted record. */
export function createRecord(input) {
  const now = input.now ?? new Date().toISOString()
  return {
    sessionId: input.sessionId,
    phase: 'idle',
    provider: input.provider ?? null,
    model: input.model ?? null,
    summary: null,
    summaryPath: null,
    local: false,
    note: null,
    requestId: input.requestId ?? null,
    targetSessionId: null,
    attempts: 0,
    error: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** Whether the record still needs delivery work. */
export function isDeliverable(record) {
  return record !== null && typeof record === 'object'
    && !TERMINAL.has(record.phase)
    && (record.phase === 'prepared' || record.phase === 'local' || record.phase === 'created'
      || record.phase === 'attached')
}

/** Whether the record's summary is already stored. */
export function hasSummary(record) {
  return record !== null && typeof record === 'object' && typeof record.summary === 'string'
    && record.summary.trim() !== ''
}

/**
 * Next step of the idempotent machine.
 * @param record - persisted record.
 * @param observed - `{ targetExists, requestIdSeen, armed }`
 * @returns one of `noop | deliver | attach | prompt | verify | done | fail`
 */
export function planNext(record, observed = {}) {
  if (record === null || typeof record !== 'object') return { kind: 'noop', reason: 'no record' }
  if (record.phase === 'prompted') {
    return observed.requestIdSeen === true
      ? { kind: 'done', reason: 'prompt already delivered' }
      : { kind: 'verify', reason: 'prompt not found in target session' }
  }
  if (record.phase === 'failed') return { kind: 'noop', reason: 'record failed' }
  if (record.phase === 'created') {
    return observed.targetExists === true
      ? { kind: 'attach', reason: 'target session exists' }
      : { kind: 'deliver', reason: 'target session vanished; recreate' }
  }
  if (record.phase === 'attached') return { kind: 'prompt', reason: 'target attached' }
  if (record.phase === 'prepared' || record.phase === 'local') {
    return { kind: 'deliver', reason: 'summary ready' }
  }
  return { kind: 'noop', reason: `phase ${record.phase}` }
}

/** Record a transition immutably. */
export function advance(record, patch, now) {
  return { ...record, ...patch, updatedAt: now ?? new Date().toISOString() }
}


/**
 * Bounded extraction of recent, human-readable progress lines from derived
 * messages — the input of the local fallback path.
 * @param messages - `session.deriveMessages()` output (or a compatible array).
 * @param maxLines - upper bound, default 60.
 */
export function extractLines(messages, maxLines = 60) {
  const out = []
  const list = Array.isArray(messages) ? messages : []
  for (let index = list.length - 1; index >= 0 && out.length < maxLines; index -= 1) {
    const message = list[index]
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    const text = textOf(message.content)
    if (text === '') continue
    if (role === 'user') out.push(`user: ${truncate(oneLine(text), 300)}`)
    else if (role === 'assistant') out.push(`assistant: ${truncate(oneLine(text), 500)}`)
    else if (role === 'tool') continue
  }
  out.reverse()
  return out
}

/** Flatten content blocks to plain text. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Collapse newlines and repeated whitespace for a single line. */
function oneLine(text) {
  return text.replace(/\s+/g, ' ').trim()
}

/** Deterministic short hash (FNV-1a) used in summary file names. */
export function stableHash(text) {
  let hash = 0x811c9dc5
  const source = String(text)
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
