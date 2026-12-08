/**
 * WebSocket connection pool and continuation state.
 *
 * Codex keeps one upgraded socket per session and continues a conversation on
 * it with `previous_response_id`, so a later turn uploads only its new input
 * instead of the whole transcript. The gateway reproduces that behaviour and
 * binds the continuation to the connection: the same `previous_response_id`
 * sent on a *new* socket never answers, so this pool is what makes the saving
 * available at all.
 */

/** Idle sockets are closed after this long, like the reference client. */
const IDLE_TTL_MS = 5 * 60 * 1000

/** A socket is never reused past this age, so a stale server-side session cannot linger. */
const MAX_AGE_MS = 55 * 60 * 1000

/**
 * Open one socket.
 * @param url - absolute `ws(s)://` endpoint.
 * @param headers - handshake headers, including the credential.
 * @param timeoutMs - connect deadline.
 * @param signal - caller cancellation.
 * @returns the open socket.
 */
async function connect(url, headers, timeoutMs, signal) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('dsh-llm-ws: this runtime exposes no global WebSocket')
  }
  const socket = new globalThis.WebSocket(url, { headers })
  await new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn(value)
    }
    const timer = setTimeout(() => {
      closeQuietly(socket, 1001, 'connect_timeout')
      settle(reject, new Error(`dsh-llm-ws: WebSocket connect timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    const onAbort = () => {
      closeQuietly(socket, 1001, 'aborted')
      settle(reject, Object.assign(new Error('dsh-llm-ws: request aborted'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.addEventListener('open', () => settle(resolve, socket), { once: true })
    socket.addEventListener('error', () => settle(reject, new Error('dsh-llm-ws: WebSocket handshake failed')), { once: true })
    socket.addEventListener('close', (event) => settle(
      reject,
      new Error(`dsh-llm-ws: WebSocket closed during handshake (${event.code}${event.reason ? ` ${event.reason}` : ''})`),
    ), { once: true })
  })
  return socket
}

/**
 * Close a socket without letting a teardown failure escape.
 * @param socket - the socket to close.
 * @param code - WebSocket close code.
 * @param reason - close reason.
 */
export function closeQuietly(socket, code = 1000, reason = 'done') {
  try {
    socket.close(code, reason)
  } catch {
    // A socket already closing or closed is the expected state here.
  }
}

/** Whether a socket can still serve another request. */
function reusable(entry) {
  const readyState = entry.socket.readyState
  return (readyState === undefined || readyState === 1) && !entry.busy
    && Date.now() - entry.createdAt < MAX_AGE_MS
}

/**
 * Per-session socket pool. A session's later turns reuse its socket, which is
 * what lets the continuation survive; a busy or expired entry opens a fresh
 * one instead of queueing the caller.
 */
export class ConnectionPool {
  #entries = new Map()
  #stats = {
    connectionsCreated: 0,
    connectionsReused: 0,
    connectionsClosed: 0,
    deltaRequests: 0,
    fullRequests: 0,
    uploadBytes: 0,
    savedBytes: 0,
  }

  /** Counters, readable for diagnostics. */
  get stats() {
    return { ...this.#stats }
  }

  /**
   * Take a socket for one request.
   *
   * A busy entry is never evicted: another request for the same session (a
   * title generator, for example) gets a short-lived socket of its own rather
   * than tearing down the connection the first request is streaming on.
   * @param key - reuse key, normally the session id; undefined disables reuse.
   * @param options - endpoint, headers, and deadlines for a fresh connection.
   * @returns the socket, its pool entry, and whether it was reused.
   */
  async acquire(key, options) {
    if (key !== undefined) {
      const existing = this.#entries.get(key)
      if (existing !== undefined) {
        if (!existing.busy && reusable(existing)) {
          clearTimeout(existing.idleTimer)
          existing.busy = true
          this.#stats.connectionsReused += 1
          return { socket: existing.socket, entry: existing, reused: true }
        }
        if (existing.busy) {
          const socket = await connect(options.url, options.headers, options.connectTimeoutMs, options.signal)
          this.#stats.connectionsCreated += 1
          return {
            socket,
            entry: { socket, createdAt: Date.now(), busy: true, continuation: undefined, idleTimer: undefined, ephemeral: true },
            reused: false,
          }
        }
        // Idle but expired: retire it and continue with a fresh socket.
        this.#discard(key, existing)
      }
    }
    const socket = await connect(options.url, options.headers, options.connectTimeoutMs, options.signal)
    const entry = {
      socket,
      createdAt: Date.now(),
      busy: true,
      continuation: undefined,
      idleTimer: undefined,
      ephemeral: false,
    }
    this.#stats.connectionsCreated += 1
    socket.addEventListener('close', () => {
      if (key !== undefined && this.#entries.get(key) === entry) this.#entries.delete(key)
      entry.continuation = undefined
    }, { once: true })
    if (key !== undefined) this.#entries.set(key, entry)
    return { socket, entry, reused: false }
  }

  /**
   * Return a socket after one request.
   * @param key - the reuse key used by {@link acquire}.
   * @param entry - the entry returned by {@link acquire}.
   * @param keep - whether the socket stays open for the next turn.
   * @param idleTtlMs - how long an idle socket may stay pooled.
   */
  release(key, entry, keep, idleTtlMs = IDLE_TTL_MS) {
    entry.busy = false
    if (!keep || key === undefined || entry.ephemeral) {
      // An ephemeral request ran on its own socket, so it never touched the
      // pooled connection's continuation; leaving that state alone is what
      // keeps a concurrent side request from breaking the main conversation's
      // next turn. A stale continuation is caught by the prefix check instead.
      this.#discard(key, entry)
      return
    }
    clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => this.#discard(key, entry), Math.max(0, idleTtlMs))
    if (typeof entry.idleTimer?.unref === 'function') entry.idleTimer.unref()
  }

  /**
   * Forget a socket, closing it.
   * @param key - the reuse key.
   * @param entry - the entry to drop.
   */
  #discard(key, entry) {
    clearTimeout(entry.idleTimer)
    entry.continuation = undefined
    if (key !== undefined && this.#entries.get(key) === entry) this.#entries.delete(key)
    closeQuietly(entry.socket)
    this.#stats.connectionsClosed += 1
  }

  /** Close every pooled socket; called when the plugin unloads. */
  closeAll() {
    for (const [key, entry] of [...this.#entries]) {
      entry.busy = false
      this.#discard(key, entry)
    }
  }

  /**
   * Record the outcome of one request for the counters.
   * @param delta - whether the request sent only an input delta.
   * @param bytes - body bytes actually uploaded.
   * @param fullBytes - bytes a full-history request would have uploaded.
   */
  record(delta, bytes, fullBytes) {
    if (delta) {
      this.#stats.deltaRequests += 1
      this.#stats.uploadBytes += bytes
      this.#stats.savedBytes += Math.max(0, fullBytes - bytes)
    } else {
      this.#stats.fullRequests += 1
      this.#stats.uploadBytes += bytes
      this.#stats.savedBytes += 0
    }
  }

  /**
   * Forget a session's continuation without closing its socket.
   * @param key - the reuse key whose continuation no longer applies.
   */
  invalidate(key) {
    if (key === undefined) return
    const entry = this.#entries.get(key)
    if (entry !== undefined) entry.continuation = undefined
  }
}
