/**
 * Request serialization: harness messages -> Responses API request body.
 *
 * The gateway this route talks to is Codex-compatible, which constrains the
 * shape more than the public Responses API does: `developer`-role input items
 * are rejected outright, so later system and developer messages travel as
 * user items wrapped in `<system-reminder>`, and assistant turns are replayed
 * from native items when the adapter's own replay state is available.
 */

/** Placeholder sent for an image block: this route declares text input only. */
const IMAGE_PLACEHOLDER = '[image omitted by this route]'

/**
 * Concatenate the text of a content list.
 * @param content - harness content blocks.
 * @returns the joined text, one block per line.
 */
function textOf(content) {
  return (content ?? [])
    .map((block) => (block?.type === 'text' ? block.text : undefined))
    .filter((text) => typeof text === 'string')
    .join('\n')
}

/**
 * Project one harness content block into a Responses input part.
 * @param block - a harness content block.
 * @returns the input part, or undefined when the block carries no model input.
 */
function userPart(block) {
  switch (block?.type) {
    case 'text':
      return { type: 'input_text', text: block.text }
    case 'image':
      return { type: 'input_text', text: IMAGE_PLACEHOLDER }
    case 'file':
      return { type: 'input_text', text: `[file omitted by this route: ${block.attachment?.name ?? 'attachment'}]` }
    default:
      return undefined
  }
}

/**
 * Replay state this adapter attached to an assistant message, when it is
 * structurally usable for the message's current block list.
 * @param message - an assistant message.
 * @returns native items aligned with the message's blocks, or undefined.
 */
function nativeBlocks(message) {
  const replay = message?.source?.replayState
  if (replay === null || typeof replay !== 'object') return undefined
  const blocks = replay.blocks
  if (!Array.isArray(blocks) || blocks.length !== (message.content?.length ?? 0)) return undefined
  return blocks
}

/**
 * Project one assistant message into Responses input items.
 *
 * A replayed native item is reused as-is rather than rebuilt: the gateway
 * accepts a turn as a continuation only when the resent transcript matches what
 * it already holds byte for byte, and a rebuilt object would differ in field
 * order alone.
 * @param message - an assistant message.
 * @param index - position in the request, used for synthesized item ids.
 * @returns input items in the message's block order.
 */
function assistantItems(message, index) {
  const native = nativeBlocks(message)
  const items = []
  let textIndex = 0
  for (const [position, block] of (message.content ?? []).entries()) {
    const replay = native?.[position]
    if (block?.type === 'reasoning') {
      // Only a replayed native reasoning item is valid input; its visible text
      // alone cannot be sent back because the encrypted payload is required.
      if (replay?.type === 'reasoning' && typeof replay.encrypted_content === 'string') items.push(replay)
      continue
    }
    if (block?.type === 'text') {
      if (replay?.type === 'message') {
        items.push(replay)
        textIndex += 1
        continue
      }
      const id = textIndex === 0 ? `msg_route_${index}` : `msg_route_${index}_${textIndex}`
      textIndex += 1
      items.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: block.text, annotations: [] }],
        status: 'completed',
        id,
      })
      continue
    }
    if (block?.type === 'tool-call') {
      if (replay?.type === 'function_call') {
        items.push(replay)
        continue
      }
      items.push({
        type: 'function_call',
        call_id: block.id,
        name: block.name,
        arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
        status: 'completed',
      })
    }
  }
  return items
}

/**
 * Split a harness message list into the system prompt and the turn items.
 * @param options - the request being serialized.
 * @returns the instructions text and the ordered input items.
 */
function transcript(options) {
  const messages = options.messages ?? []
  let instructions = typeof options.system === 'string' ? options.system : ''
  let start = 0
  const first = messages[0]
  if (first?.role === 'system') {
    if (instructions.length === 0) instructions = textOf(first.content)
    start = 1
  }
  const input = []
  for (const [offset, message] of messages.slice(start).entries()) {
    const index = start + offset
    switch (message?.role) {
      case 'system':
      case 'developer': {
        const text = textOf(message.content)
        if (text.length > 0) {
          input.push({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
          })
        }
        break
      }
      case 'user': {
        const content = (message.content ?? []).map(userPart).filter((part) => part !== undefined)
        if (content.length > 0) input.push({ type: 'message', role: 'user', content })
        break
      }
      case 'assistant':
        input.push(...assistantItems(message, index))
        break
      case 'tool': {
        const callId = message.toolCallId ?? message.source?.callId
        if (typeof callId !== 'string' || callId.length === 0) break
        const output = textOf(message.content)
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: output.length > 0 ? output : message.isError === true ? 'tool failed' : '',
        })
        break
      }
      default:
        break
    }
  }
  return { instructions, input }
}

/**
 * Map one harness reasoning effort to the provider's value.
 * @param effortId - the selected harness effort id.
 * @param entry - the resolved model entry owning the ladder.
 * @returns the provider effort value, or undefined to send no reasoning field.
 */
export function providerEffort(effortId, entry) {
  const id = effortId ?? entry.defaultEffort
  if (id === undefined) return undefined
  const value = entry.efforts?.[id]
  if (typeof value !== 'string') {
    throw new Error(`dsh-llm-ws: model ${entry.id} does not accept reasoning effort ${JSON.stringify(id)}; it accepts ${Object.keys(entry.efforts ?? {}).join(', ')}`)
  }
  return value === 'none' ? undefined : value
}

/**
 * Build one `response.create` payload.
 * @param options - the assembled harness request.
 * @param route - resolved route configuration.
 * @param entry - resolved model entry for `options.model`.
 * @returns the request body, without the leading `type` field.
 */
export function buildRequestBody(options, route, entry) {
  if (Array.isArray(options.stop) && options.stop.length > 0) {
    throw new Error('dsh-llm-ws: this route does not support stop sequences')
  }
  const { instructions, input } = transcript(options)
  const effort = providerEffort(options.reasoningEffort, entry)
  const tools = (options.tools ?? []).map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }))
  const body = {
    model: entry.id,
    store: false,
    stream: true,
    instructions: instructions.length > 0 ? instructions : 'You are a helpful assistant.',
    input,
    text: { verbosity: 'low' },
    include: ['reasoning.encrypted_content'],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    max_output_tokens: options.maxTokens ?? entry.maxTokens,
  }
  if (tools.length > 0) body.tools = tools
  if (effort !== undefined) body.reasoning = { effort, summary: 'auto' }
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.sessionId !== undefined) body.prompt_cache_key = String(options.sessionId)
  return body
}

/** UTF-8 byte length of a JSON payload. */
function payloadBytes(body) {
  return Buffer.byteLength(JSON.stringify({ type: 'response.create', ...body }), 'utf8')
}

/**
 * The continuation one completed response leaves for the next turn.
 * @typedef {object} Continuation
 * @property {string} bodyKey - every request field except `input`, serialized.
 * @property {unknown[]} inputItems - the input items that were uploaded.
 * @property {unknown[]} responseItems - the items the response produced.
 * @property {string} responseId - the response id used by `previous_response_id`.
 */

/**
 * Decide whether this turn may continue the previous one on the same socket.
 *
 * A continuation is valid only when everything except the transcript matches
 * the previous request and the new transcript starts with exactly the previous
 * input followed by the previous output. Then the only thing the server does
 * not already have is the tail, which is what gets uploaded.
 * @param body - the full-history request body this turn would send.
 * @param continuation - state left by the previous response, when one exists.
 * @returns the body to send, plus accounting for the saving.
 */
export function planRequest(body, continuation) {
  const full = {
    body,
    delta: false,
    bytes: payloadBytes(body),
    fullBytes: payloadBytes(body),
  }
  if (continuation === undefined || typeof continuation.responseId !== 'string' || continuation.responseId.length === 0) {
    return full
  }
  const { input: _input, previous_response_id: _previous, ...rest } = body
  if (JSON.stringify(rest) !== continuation.bodyKey) return full
  const baseline = [...continuation.inputItems, ...continuation.responseItems]
  const current = body.input ?? []
  if (current.length < baseline.length) return full
  if (JSON.stringify(current.slice(0, baseline.length)) !== JSON.stringify(baseline)) return full
  const delta = current.slice(baseline.length)
  if (delta.length === 0) return full
  const continued = { ...body, previous_response_id: continuation.responseId, input: delta }
  return {
    body: continued,
    delta: true,
    bytes: payloadBytes(continued),
    fullBytes: full.fullBytes,
  }
}

/**
 * The continuation a completed response leaves behind.
 * @param body - the body that was actually sent.
 * @param response - the terminal protocol response.
 * @returns the state {@link planRequest} reads on the next turn.
 */
export function nextContinuation(body, response) {
  const { input, previous_response_id: _previous, ...rest } = body
  if (typeof response?.id !== 'string' || response.id.length === 0) return undefined
  return {
    bodyKey: JSON.stringify(rest),
    inputItems: input ?? [],
    responseItems: Array.isArray(response.output) ? response.output : [],
    responseId: response.id,
  }
}
