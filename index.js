/**
 * dsh-llm-ws — a model route that speaks the Responses WebSocket protocol.
 *
 * The harness's bundled pi-ai adapter reaches this protocol family only over
 * HTTP SSE; the implementation that runs it over WebSocket is pinned to a
 * `/codex/responses` path this gateway does not serve. This plugin registers
 * its own adapter instead, so a session on the route streams over one upgraded
 * socket with no local relay process and no port to open.
 *
 * Behaviour follows the reference Codex client: a session keeps one socket and
 * continues it with `previous_response_id`, uploading only the new turn instead
 * of the whole transcript. The gateway binds that continuation to the socket,
 * so connection reuse is not an optimisation here — it is what makes the
 * saving possible.
 *
 * The module imports nothing from the harness: an installed bundle resolves
 * its own dependencies, and this adapter only needs the `ctx` it is handed.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  entryFor, isChatModel, modelInfo, normalize, resolveAuthorization, responsesUrl, webSocketUrl,
} from './lib/config.js'
import { ConnectionPool } from './lib/pool.js'
import { buildRequestBody, nextContinuation, planRequest } from './lib/request.js'
import { Config } from './lib/schema.js'
import { streamResponses } from './lib/stream.js'

/** Host plugin name used by the Loader row. */
export const name = 'llm-ws'

/**
 * The route's configuration schema. Exporting it is what gives the plugin a
 * settings form: the harness projects `Config` into a namespace, persists edits
 * into the profile's patch layer, and updates the volatile value in place — so
 * the next request already runs on the new configuration.
 */
export { Config }

/** The LLM service is the only capability this plugin consumes. */
export const inject = ['llm']

const VERSION = '0.3.0'

/** Stats of the most recently registered route, for diagnostics and tests. */
let lastPool

/**
 * Counters for the most recent route instance.
 * @returns connection and upload statistics, or undefined before registration.
 */
export function getStats() {
  return lastPool?.stats
}

/**
 * One route's adapter. Implements the harness's adapter seam directly rather
 * than extending its abstract base class, because that class lives in a
 * package an installed bundle does not resolve.
 *
 * Every entry point re-reads the route through {@link currentRoute}, because the
 * row's configuration is volatile: a settings save updates it in place and the
 * next request must already use the new values.
 */
class WebSocketResponsesAdapter {
  #currentRoute
  #pool
  #ctx
  #discovered

  constructor(currentRoute, pool, ctx) {
    this.#currentRoute = currentRoute
    this.#pool = pool
    this.#ctx = ctx
    this.#discovered = { at: 0, models: [] }
  }

  /**
   * Whether this runtime outlives one task, and may therefore keep a socket
   * open between turns.
   *
   * A one-shot run (`dsh headless "<task>"`) exits once its task ends, and an
   * open socket is an active handle that keeps that process alive. Such a run
   * closes the socket after every request instead; a long-lived app keeps it
   * and continues the conversation on it.
   * @returns true when sockets may stay pooled between turns.
   */
  #keepsConnection() {
    try {
      return this.#ctx.get('headlessStartup') === undefined
    } catch {
      // A context that cannot answer is assumed long-lived.
      return true
    }
  }

  /** Route display metadata. */
  providerInfo(provider) {
    return { id: provider, name: this.#currentRoute().displayName }
  }

  /** No provider-specific retry policy: the harness defaults apply. */
  providerRetryPolicy() {
    return undefined
  }

  /** Request-image pricing does not apply: this route declares text input. */
  imageRequestPricing() {
    return undefined
  }

  /** Image projection is the normalized identity; this route sends placeholders. */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /**
   * Advertise the route's models: configured entries when the row lists any,
   * otherwise the gateway's own catalog.
   * @returns discoverable models for selectors.
   */
  async listModels() {
    const route = this.#currentRoute()
    if (route.models.length > 0) return route.models.map((entry) => this.#modelInfo(entry.id))
    if (!route.discoverModels) return []
    const now = Date.now()
    if (now - this.#discovered.at < route.modelCacheMs && this.#discovered.models.length > 0) {
      return this.#discovered.models
    }
    try {
      const modelsUrl = `${responsesUrl(route.baseURL).replace(/\/responses$/u, '')}/models`
      const reply = await fetch(modelsUrl, {
        headers: { authorization: resolveAuthorization(route) },
        signal: AbortSignal.timeout(route.connectTimeoutMs),
      })
      if (!reply.ok) return this.#discovered.models
      const payload = await reply.json()
      const models = (payload?.data ?? [])
        .map((entry) => entry?.id)
        .filter((id) => isChatModel(id))
        .map((id) => this.#modelInfo(id))
      this.#discovered = { at: now, models }
      return models
    } catch {
      // An unreachable gateway leaves the advisory catalog empty; exact model
      // ids still route, and the next lookup retries.
      return this.#discovered.models
    }
  }

  /**
   * Exact-route metadata, including the reasoning ladder.
   * @param _provider - the registered route.
   * @param model - the model id.
   * @returns harness model info.
   */
  async resolveModel(_provider, model) {
    const info = modelInfo(this.#currentRoute(), model)
    return {
      ...info,
      context: { contextWindow: info.entry.contextWindow },
      defaultMaxTokens: info.entry.maxTokens,
      reasoning: {
        efforts: Object.keys(info.entry.efforts).map((id) => ({ id, name: id })),
        ...info.entry.defaultEffort === undefined ? {} : { defaultEffort: info.entry.defaultEffort },
      },
    }
  }

  /** Bind model metadata and dispatch to one generation. */
  async prepareCall(provider, model) {
    return { model: await this.resolveModel(provider, model), stream: (options) => this.stream(options) }
  }

  /**
   * Stream one model call over the WebSocket route.
   * @param options - the assembled harness request.
   * @yields StreamChunk values.
   */
  async *stream(options) {
    const route = this.#currentRoute()
    const entry = entryFor(route, options.model)
    const fullBody = buildRequestBody(options, route, entry)
    const endpoint = {
      url: webSocketUrl(route.baseURL),
      headers: {
        authorization: resolveAuthorization(route),
        'OpenAI-Beta': route.openaiBeta,
        'user-agent': `${route.userAgent}/${VERSION}`,
      },
      connectTimeoutMs: route.connectTimeoutMs,
      signal: options.signal,
    }
    const key = route.reuseConnections && options.sessionId !== undefined ? String(options.sessionId) : undefined

    // At most two attempts: the continuation first, then one full-history
    // retry when the continuation produced no output at all. Anything already
    // yielded cannot be replayed, so a failure after the first event propagates.
    for (let attempt = 0; ; attempt += 1) {
      const acquired = await this.#pool.acquire(key, endpoint)
      const plan = attempt === 0 && route.continuation
        ? planRequest(fullBody, acquired.entry.continuation)
        : { body: fullBody, delta: false }
      let events = 0
      let response
      const startedAt = Date.now()
      const uploaded = payloadSize(plan.body)
      const full = payloadSize(fullBody)
      const keep = this.#keepsConnection()
      trace(route, 'send', `mode=${plan.delta ? 'delta' : 'full'} reused=${acquired.reused ? 'yes' : 'no'} `
        + `uploaded=${uploaded}B full=${full}B messages=${options.messages?.length ?? 0} `
        + `tools=${options.tools?.length ?? 0} keep=${keep ? 'yes' : 'no'}`)
      try {
        for await (const chunk of streamResponses({
          socket: acquired.socket,
          body: plan.body,
          signal: options.signal,
          idleTimeoutMs: route.streamIdleTimeoutMs,
          toolCallId: (slot) => slot.callId || slot.native?.id || `call_${randomUUID()}`,
          onEvent: () => { events += 1 },
          onResponse: (terminal) => { response = terminal },
        })) {
          yield chunk
        }
        if (key !== undefined && !acquired.entry.ephemeral) {
          // Recorded from the full-history body, not from what was uploaded:
          // the next turn compares its complete transcript against this one.
          acquired.entry.continuation = nextContinuation(fullBody, response)
        }
        this.#pool.record(plan.delta, uploaded, full)
        trace(route, 'ok', `mode=${plan.delta ? 'delta' : 'full'} events=${events} `
          + `ms=${Date.now() - startedAt} saved=${Math.max(0, full - uploaded)}B`)
        this.#pool.release(key, acquired.entry, keep, route.idleCloseMs)
        return
      } catch (error) {
        trace(route, 'fail', `mode=${plan.delta ? 'delta' : 'full'} events=${events} `
          + `ms=${Date.now() - startedAt} error=${String(error?.message ?? error).slice(0, 160)}`)
        this.#pool.release(key, acquired.entry, false)
        const retryable = attempt === 0 && plan.delta && events === 0 && options.signal?.aborted !== true
        if (!retryable) throw error
        // The gateway no longer recognises this continuation (or the socket
        // died mid-handshake): resend the whole transcript on a fresh socket.
        this.#pool.invalidate(key)
      }
    }
  }

  /** Selector metadata for one model id. */
  #modelInfo(model) {
    const route = this.#currentRoute()
    const info = modelInfo(route, model)
    return {
      provider: route.provider,
      id: info.id,
      name: info.name,
      ...info.description === undefined ? {} : { description: info.description },
      inputModalities: ['text'],
    }
  }
}

/**
 * Request size in bytes, for the route's upload accounting.
 * @param body - the `response.create` payload.
 * @returns UTF-8 byte length as it goes on the wire.
 */
function payloadSize(body) {
  return typeof body === 'object' && body !== null
    ? Buffer.byteLength(JSON.stringify({ type: 'response.create', ...body }), 'utf8')
    : 0
}

/**
 * Emit one diagnostic line when `LLM_WS_TRACE` is set. Off by default; the
 * numbers contain no prompt text and no credential.
 *
 * The line goes to a file as well as stderr, because a hosted run's stderr can
 * be buffered by the caller and lost when the process is stopped.
 * @param route - the route being used.
 * @param event - what happened: `send`, `ok`, or `fail`.
 * @param detail - the numbers describing that event.
 */
function trace(route, event, detail) {
  if (process.env.LLM_WS_TRACE !== '1' && process.env.LLM_WS_TRACE !== 'true') return
  const line = `${new Date().toISOString()} ${route.provider} ${event} ${detail}\n`
  process.stderr.write(`llm-ws ${line}`)
  try {
    appendFileSync(
      join(process.env.TEMP ?? process.env.TMP ?? '.', 'dsh-llm-ws-trace.log'),
      line,
    )
  } catch {
    // Diagnostics must never fail a request.
  }
}

/**
 * Read the row's current configuration.
 *
 * The schema's root is volatile, so the Loader hands `apply` a live object
 * whose `get()` answers with whatever the settings page last wrote; a plain
 * object is accepted too, which keeps direct calls and tests simple.
 * @param config - the value the Loader passed to {@link apply}.
 * @returns the plain configuration object.
 */
function readConfig(config) {
  return typeof config?.get === 'function' ? config.get() : config
}

/** One directory entry describing this row to the Models page. */
function directoryEntry(route, settingsNs) {
  return {
    provider: route.provider,
    displayName: route.displayName,
    settingsNs,
    settingsPath: [],
    declared: true,
    defaultBaseURL: route.baseURL,
  }
}

/**
 * Register the route with the LLM service.
 * @param ctx - the plugin context, carrying `llm`.
 * @param config - the Loader row's config; volatile, so it is re-read per request.
 */
export function apply(ctx, config) {
  const pool = new ConnectionPool()
  lastPool = pool
  const settingsNs = ctx.fiber?.entry?.options?.id ?? ctx.fiber?.entry?.id ?? name

  // The row's settings namespace is the Loader entry id, which is also what
  // the settings service keys this form by. This page has its own UI, so the
  // harness's auto-generated one is switched off for this fiber.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'llm-ws.settings.configure()')
  })

  let signature
  let route
  let adapterHandle
  let directoryHandle

  /**
   * The route for the current configuration, rebuilt only when the volatile
   * value actually changed.
   *
   * A change closes pooled sockets: they were opened against the previous
   * endpoint and carry that connection's continuation state, neither of which
   * the new configuration can keep.
   * @returns the resolved route configuration.
   */
  const currentRoute = () => {
    const raw = readConfig(config)
    const next = JSON.stringify(raw ?? {})
    if (route !== undefined && next === signature) return route
    const previous = route
    signature = next
    route = normalize(raw)
    if (previous !== undefined) {
      pool.closeAll()
      adapterHandle?.replace([route.provider])
      directoryHandle?.replace([directoryEntry(route, settingsNs)])
    }
    return route
  }
  currentRoute()

  const adapter = new WebSocketResponsesAdapter(currentRoute, pool, ctx)
  ctx.effect(
    () => {
      adapterHandle = ctx.llm.registerAdapter([route.provider], adapter)
      return adapterHandle
    },
    `llm-ws.registerAdapter(${route.provider})`,
  )
  ctx.effect(() => () => pool.closeAll(), `llm-ws.connectionPool(${route.provider})`)

  // Advertise the route to configuration surfaces. Without this the Models page
  // has no row for an adapter it has never heard of, so the route would be
  // invisible there even though it is live and selectable in a session.
  if (typeof ctx.llm.registerConfigurableProviders === 'function') {
    ctx.effect(
      () => {
        directoryHandle = ctx.llm.registerConfigurableProviders([directoryEntry(route, settingsNs)])
        return directoryHandle
      },
      `llm-ws.registerConfigurableProviders(${route.provider})`,
    )
  }

  // Reject a candidate configuration this route cannot serve before the write
  // lands, so a bad value never replaces a working one.
  ctx.on('internal/config', (fiber, next) => {
    const raw = next()
    if (fiber !== ctx.fiber) return raw
    normalize(readConfig(Config(raw)))
    return raw
  })
}
