/**
 * WebSocket transport: one `response.create` per request, translated into the
 * harness's `StreamChunk` vocabulary.
 *
 * The gateway speaks the Codex flavour of the Responses WebSocket protocol:
 * the first frame is `{"type":"response.create", ...body}` and every later
 * frame is one Responses event. Its private `codex.*` frames are not response
 * events and are ignored.
 */
import { closeQuietly } from './pool.js'

/** Close code the gateway uses when a frame exceeds its size bound. */
const MESSAGE_TOO_BIG = 1009

/**
 * Bounded FIFO that turns socket callbacks into an async iterator.
 */
class EventQueue {
  #items = []
  #waiters = []
  #error
  #ended = false

  push(item) {
    if (this.#ended || this.#error !== undefined) return
    const waiter = this.#waiters.shift()
    if (waiter === undefined) this.#items.push(item)
    else waiter.resolve({ value: item, done: false })
  }

  fail(error) {
    if (this.#ended || this.#error !== undefined) return
    this.#error = error
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ error })
  }

  end() {
    if (this.#ended) return
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ done: true })
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.#error !== undefined) throw this.#error
      const buffered = this.#items.shift()
      if (buffered !== undefined) {
        yield buffered
        continue
      }
      if (this.#ended) return
      const next = await new Promise((resolve) => this.#waiters.push({ resolve }))
      if (next.error !== undefined) throw next.error
      if (next.done) return
      yield next.value
    }
  }
}

/** One in-flight output item, keyed by the protocol's `output_index`. */
class Slot {
  constructor(kind, native) {
    this.kind = kind
    this.native = native
    this.text = ''
    this.arguments = ''
    this.callId = native?.call_id ?? ''
    this.name = native?.name ?? ''
    /** Whether this slot's `block-end` has been emitted. */
    this.closed = false
  }
}

/** The block kind a protocol output item maps to. */
function kindOf(item) {
  if (item?.type === 'reasoning') return 'reasoning'
  if (item?.type === 'message') return 'text'
  if (item?.type === 'function_call') return 'tool-call'
  return undefined
}

/**
 * Stream one request over an already-open socket.
 * @param options - transport inputs.
 * @param options.socket - the open upstream socket.
 * @param options.body - the `response.create` payload.
 * @param options.signal - caller cancellation.
 * @param options.idleTimeoutMs - deadline between two upstream events.
 * @param options.toolCallId - builder for a harness tool-call id.
 * @param options.onResponse - receives the terminal response, for continuation state.
 * @param options.onEvent - called once when the first response event arrives.
 * @yields StreamChunk values in the adapter contract's order.
 */
export async function* streamResponses(options) {
  const { socket, body, signal, idleTimeoutMs, toolCallId, onResponse, onEvent } = options
  signal?.throwIfAborted()
  const queue = new EventQueue()
  const slots = new Map()
  const order = []
  let idleTimer
  let terminal = false

  const armIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      queue.fail(new Error(`dsh-llm-ws: no upstream event for ${idleTimeoutMs}ms`))
      closeQuietly(socket, 1001, 'idle_timeout')
    }, idleTimeoutMs)
  }
  const onAbort = () => {
    queue.fail(Object.assign(new Error('dsh-llm-ws: request aborted'), { name: 'AbortError' }))
    closeQuietly(socket, 1001, 'aborted')
  }

  socket.addEventListener('message', (event) => {
    armIdle()
    let parsed
    try {
      parsed = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch {
      queue.fail(new Error('dsh-llm-ws: upstream sent a non-JSON frame'))
      return
    }
    if (typeof parsed?.type === 'string' && parsed.type.startsWith('codex.')) return
    onEvent?.()
    queue.push(parsed)
  })
  socket.addEventListener('error', () => queue.fail(new Error('dsh-llm-ws: upstream WebSocket failed')))
  socket.addEventListener('close', (event) => {
    if (terminal) return
    const detail = event.code === MESSAGE_TOO_BIG
      ? 'frame exceeded the gateway size limit'
      : event.reason || 'no reason'
    queue.fail(new Error(`dsh-llm-ws: upstream closed the socket before the response finished (${event.code} ${detail})`))
  })
  signal?.addEventListener('abort', onAbort, { once: true })

  /** Find or create the slot for one `output_index`; the flag reports creation. */
  const ensure = (outputIndex, kind, native) => {
    const existing = slots.get(outputIndex)
    if (existing !== undefined) return [existing, false]
    const slot = new Slot(kind, native)
    slots.set(outputIndex, slot)
    order.push(slot)
    return [slot, true]
  }
  const blockEnd = (slot) => {
    slot.closed = true
    const index = order.indexOf(slot)
    if (slot.kind === 'text') return { type: 'block-end', index, block: { type: 'text', text: slot.text } }
    if (slot.kind === 'reasoning') return { type: 'block-end', index, block: { type: 'reasoning', text: slot.text } }
    return {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: toolCallId(slot), name: slot.name, arguments: slot.arguments },
    }
  }

  armIdle()
  try {
    socket.send(JSON.stringify({ type: 'response.create', ...body }))

    for await (const event of queue) {
      switch (event.type) {
        case 'response.output_item.added': {
          const kind = kindOf(event.item)
          if (kind === undefined) break
          const [slot, created] = ensure(event.output_index, kind, event.item)
          if (created) yield { type: 'block-start', index: order.indexOf(slot), blockType: kind }
          break
        }
        case 'response.output_text.delta': {
          const [slot, created] = ensure(event.output_index, 'text', undefined)
          if (created) yield { type: 'block-start', index: order.indexOf(slot), blockType: 'text' }
          slot.text += event.delta ?? ''
          yield { type: 'text-delta', index: order.indexOf(slot), text: event.delta ?? '' }
          break
        }
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta': {
          const [slot, created] = ensure(event.output_index, 'reasoning', undefined)
          if (created) yield { type: 'block-start', index: order.indexOf(slot), blockType: 'reasoning' }
          slot.text += event.delta ?? ''
          yield { type: 'reasoning-delta', index: order.indexOf(slot), text: event.delta ?? '' }
          break
        }
        case 'response.function_call_arguments.delta': {
          const [slot, created] = ensure(event.output_index, 'tool-call', undefined)
          if (created) yield { type: 'block-start', index: order.indexOf(slot), blockType: 'tool-call' }
          slot.arguments += event.delta ?? ''
          yield {
            type: 'tool-call-delta',
            index: order.indexOf(slot),
            id: toolCallId(slot),
            ...slot.name.length === 0 ? {} : { name: slot.name },
            argumentsDelta: event.delta ?? '',
          }
          break
        }
        case 'response.output_text.done': {
          const [slot] = ensure(event.output_index, 'text', undefined)
          if (typeof event.text === 'string') slot.text = event.text
          break
        }
        case 'response.function_call_arguments.done': {
          const [slot] = ensure(event.output_index, 'tool-call', undefined)
          if (typeof event.arguments === 'string') slot.arguments = event.arguments
          break
        }
        case 'response.output_item.done': {
          const item = event.item
          const kind = kindOf(item)
          if (kind === undefined) break
          const [slot, created] = ensure(event.output_index, kind, item)
          if (created) yield { type: 'block-start', index: order.indexOf(slot), blockType: kind }
          slot.native = item ?? slot.native
          if (slot.kind === 'text' && Array.isArray(item?.content)) {
            slot.text = item.content.map((part) => part?.text ?? '').join('')
          }
          if (slot.kind === 'tool-call') {
            if (typeof item?.arguments === 'string') slot.arguments = item.arguments
            if (typeof item?.call_id === 'string') slot.callId = item.call_id
            if (typeof item?.name === 'string') slot.name = item.name
          }
          if (slot.kind === 'reasoning') {
            slot.text = (item?.summary ?? []).map((part) => part?.text ?? '').join('')
              || (item?.content ?? []).map((part) => part?.text ?? '').join('')
              || slot.text
          }
          yield blockEnd(slot)
          break
        }
        case 'response.completed':
        case 'response.incomplete':
        case 'response.failed': {
          terminal = true
          const response = event.response ?? {}
          if (event.type === 'response.failed') {
            throw new Error(`dsh-llm-ws: upstream response failed: ${describeError(response.error)}`)
          }
          // Close any block whose terminal item never arrived, keeping the
          // indices assigned when its `block-start` was emitted.
          for (const slot of slots.values()) {
            if (!slot.closed) yield blockEnd(slot)
          }
          const usage = usageOf(response.usage)
          if (usage !== undefined) yield { type: 'usage', usage }
          const hasToolCall = order.some((slot) => slot.kind === 'tool-call')
          const reason = event.type === 'response.incomplete'
            ? (response.incomplete_details?.reason === 'max_output_tokens' ? 'max-tokens' : 'stop')
            : (hasToolCall ? 'tool-calls' : 'stop')
          onResponse?.(response)
          // Prefer the terminal response's own items: a later turn rebuilds its
          // input from these, and only byte-identical items let the server
          // accept the result as a continuation instead of a fresh transcript.
          const terminalItems = new Map()
          for (const item of Array.isArray(response.output) ? response.output : []) {
            if (typeof item?.id === 'string') terminalItems.set(item.id, item)
          }
          yield {
            type: 'finish',
            reason: { kind: reason },
            replayState: {
              response: { id: response.id ?? null, status: response.status ?? null, reason },
              blocks: order.map((slot) => {
                const id = slot.native?.id
                return (typeof id === 'string' ? terminalItems.get(id) : undefined) ?? slot.native ?? null
              }),
            },
          }
          return
        }
        case 'error': {
          throw new Error(`dsh-llm-ws: upstream error: ${describeError(event.error ?? event)}`)
        }
        default:
          // Unknown events are additive protocol surface; ignore them.
          break
      }
    }
    throw new Error('dsh-llm-ws: upstream closed the socket before the response finished')
  } finally {
    clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Project protocol usage into harness token accounting, which counts cached
 * input separately and therefore subtracts it from the reported prompt total.
 * @param usage - the terminal response's `usage`.
 * @returns the harness usage, or undefined when the provider reported none.
 */
function usageOf(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const cached = usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0
  const input = Math.max(0, (usage.input_tokens ?? 0) - cached - cacheWrite)
  const output = usage.output_tokens ?? 0
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: usage.total_tokens ?? input + cached + cacheWrite + output,
    cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite,
    ...usage.output_tokens_details?.reasoning_tokens === undefined
      ? {}
      : { reasoningTokens: usage.output_tokens_details.reasoning_tokens },
  }
}

/**
 * Render an upstream error payload as one line.
 * @param error - the provider's error object or message.
 * @returns a human-readable description.
 */
function describeError(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  const message = error.message ?? error.code ?? error.type
  return typeof message === 'string' ? message : JSON.stringify(error).slice(0, 500)
}
