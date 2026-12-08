/**
 * Route configuration: defaults, credential resolution, and the model catalog.
 *
 * The plugin declares no `Config` schema because an installed bundle cannot
 * depend on the harness's schema library; `normalize` validates the row's
 * config by hand and reports one message that names the offending field.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default reasoning ladder: harness effort id -> provider reasoning effort value. */
const DEFAULT_EFFORTS = { off: 'none', low: 'low', medium: 'medium', high: 'high', max: 'xhigh' }

/** Chat-capable families the gateway serves; image models are not chat routes. */
const NON_CHAT_MODEL = /(?:^|[-_/])(?:image|embedding|whisper|tts)(?:$|[-_/])/iu

/**
 * Read the default route configuration.
 * @returns a fresh mutable copy of every default.
 */
export function defaults() {
  return {
    provider: 'ws-model',
    displayName: 'WebSocket 模型',
    baseURL: 'https://your-gateway.example/v1',
    apiKey: undefined,
    apiKeyEnv: 'LINGO_API_KEY',
    codexConfigPath: join(homedir(), '.codex', 'config.toml'),
    openaiBeta: 'responses_websockets=2026-02-06',
    userAgent: 'dsh-llm-ws',
    connectTimeoutMs: 20_000,
    streamIdleTimeoutMs: 600_000,
    reuseConnections: true,
    continuation: true,
    idleCloseMs: 300_000,
    discoverModels: true,
    modelCacheMs: 300_000,
    defaultContextWindow: 400_000,
    defaultMaxTokens: 128_000,
    efforts: { ...DEFAULT_EFFORTS },
    defaultEffort: undefined,
    models: [],
  }
}

/** One reported configuration problem. */
function fail(message) {
  throw new Error(`dsh-llm-ws: ${message}`)
}

/**
 * Merge a profile row's config over the defaults and validate it.
 * @param raw - the row's `config` object, or undefined.
 * @returns the resolved route configuration.
 */
export function normalize(raw) {
  const config = { ...defaults(), ...(raw ?? {}) }
  if (typeof config.provider !== 'string' || config.provider.length === 0) fail('provider must be a non-empty route name')
  if (typeof config.displayName !== 'string' || config.displayName.length === 0) fail('displayName must be non-empty')
  if (typeof config.baseURL !== 'string' || !/^https?:\/\//u.test(config.baseURL)) {
    fail(`baseURL must be an http(s) URL; got ${JSON.stringify(config.baseURL)}`)
  }
  for (const field of ['connectTimeoutMs', 'streamIdleTimeoutMs', 'modelCacheMs']) {
    const value = config[field]
    if (!Number.isFinite(value) || value <= 0) fail(`${field} must be a positive number of milliseconds`)
  }
  if (!Number.isFinite(config.idleCloseMs) || config.idleCloseMs < 0) {
    fail('idleCloseMs must be zero or a positive number of milliseconds')
  }
  for (const field of ['defaultContextWindow', 'defaultMaxTokens']) {
    const value = config[field]
    if (!Number.isInteger(value) || value <= 0) fail(`${field} must be a positive integer`)
  }
  if (config.efforts === null || typeof config.efforts !== 'object' || Array.isArray(config.efforts)) {
    fail('efforts must map harness effort ids to provider effort values')
  }
  for (const [id, value] of Object.entries(config.efforts)) {
    if (typeof value !== 'string') fail(`efforts.${id} must be a string provider value`)
  }
  if (config.defaultEffort !== undefined && !(config.defaultEffort in config.efforts)) {
    fail(`defaultEffort ${JSON.stringify(config.defaultEffort)} is not one of efforts: ${Object.keys(config.efforts).join(', ')}`)
  }
  for (const field of ['reuseConnections', 'continuation', 'discoverModels']) {
    if (typeof config[field] !== 'boolean') fail(`${field} must be true or false`)
  }
  for (const field of ['apiKey', 'apiKeyEnv']) {
    const value = config[field]
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      fail(`${field} must be a non-empty string when set`)
    }
  }
  if (config.continuation && !config.reuseConnections) {
    fail('continuation requires reuseConnections: a continuation only survives on the connection that began it')
  }
  if (!Array.isArray(config.models)) fail('models must be a list')
  config.models = config.models.map((entry, index) => normalizeModel(entry, index, config))
  return config
}

/**
 * Validate one configured model entry and fill its defaults.
 * @param entry - the row's model entry.
 * @param index - position, for diagnostics.
 * @param config - the resolved route configuration supplying defaults.
 * @returns the resolved model entry.
 */
function normalizeModel(entry, index, config) {
  if (entry === null || typeof entry !== 'object') fail(`models[${index}] must be an object`)
  if (typeof entry.id !== 'string' || entry.id.length === 0) fail(`models[${index}].id must be a non-empty model id`)
  const efforts = entry.efforts ?? config.efforts
  if (efforts === null || typeof efforts !== 'object') fail(`models[${index}].efforts must be an object`)
  const contextWindow = entry.contextWindow ?? config.defaultContextWindow
  const maxTokens = entry.maxTokens ?? config.defaultMaxTokens
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) fail(`models[${index}].contextWindow must be a positive integer`)
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) fail(`models[${index}].maxTokens must be a positive integer`)
  return {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
    description: typeof entry.description === 'string' ? entry.description : undefined,
    contextWindow,
    maxTokens,
    input: Array.isArray(entry.input) && entry.input.length > 0 ? entry.input : ['text'],
    efforts,
    defaultEffort: entry.defaultEffort ?? config.defaultEffort,
  }
}

/**
 * Resolve the endpoint every request targets.
 * @param baseURL - configured base URL, with or without a trailing `/v1`.
 * @returns the absolute Responses endpoint over http(s).
 */
export function responsesUrl(baseURL) {
  const trimmed = baseURL.replace(/\/+$/u, '')
  if (/\/responses$/u.test(trimmed)) return trimmed
  if (/\/v\d+$/u.test(trimmed)) return `${trimmed}/responses`
  return `${trimmed}/v1/responses`
}

/**
 * Translate the Responses endpoint into its WebSocket form.
 * @param baseURL - configured base URL.
 * @returns the `ws(s)://` endpoint used for the upgrade.
 */
export function webSocketUrl(baseURL) {
  const url = new URL(responsesUrl(baseURL))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/**
 * Read an `Authorization` value from a Codex `config.toml`, so a machine that
 * already runs Codex against the same gateway needs no second credential.
 * @param path - absolute path to the Codex config.
 * @returns the header value, or undefined when absent or unreadable.
 */
export function authorizationFromCodexConfig(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  const match = /^\s*Authorization\s*=\s*"([^"]+)"\s*$/mu.exec(text)
  return match?.[1]
}

/**
 * Resolve the credential this route sends, in the documented order: explicit
 * config, then the named environment variable, then a local Codex config.
 * @param config - the resolved route configuration.
 * @returns the `Authorization` header value.
 * @throws Error naming every place that was checked.
 */
export function resolveAuthorization(config) {
  if (typeof config.apiKey === 'string' && config.apiKey.length > 0) {
    return config.apiKey.startsWith('Bearer ') ? config.apiKey : `Bearer ${config.apiKey}`
  }
  const names = [config.apiKeyEnv, 'LINGO_API_KEY', 'OPENAI_API_KEY'].filter(
    (name) => typeof name === 'string' && name.length > 0,
  )
  for (const name of [...new Set(names)]) {
    const value = process.env[name]
    if (typeof value === 'string' && value.length > 0) {
      return value.startsWith('Bearer ') ? value : `Bearer ${value}`
    }
  }
  const fromCodex = authorizationFromCodexConfig(config.codexConfigPath)
  if (fromCodex !== undefined) return fromCodex
  fail(
    '没有可用的网关凭据。请任选其一：'
    + '在插件配置里设 apiKey；'
    + `设置环境变量 ${names.join(' 或 ')}；`
    + `或在 ${config.codexConfigPath} 里保留 [model_providers.*.http_headers] Authorization。`,
  )
}

/**
 * Whether a discovered model id is a chat model this route can serve.
 * @param id - model id reported by the gateway.
 * @returns true for chat-capable models.
 */
export function isChatModel(id) {
  return typeof id === 'string' && id.length > 0 && !NON_CHAT_MODEL.test(id)
}

/**
 * The entry describing one model id: its configured row, or the route's
 * defaults for an id the configuration does not list.
 * @param config - the resolved route configuration.
 * @param id - model id.
 * @returns the resolved model entry.
 */
export function entryFor(config, id) {
  return config.models.find((entry) => entry.id === id) ?? {
    id,
    name: id,
    description: undefined,
    contextWindow: config.defaultContextWindow,
    maxTokens: config.defaultMaxTokens,
    input: ['text'],
    efforts: config.efforts,
    defaultEffort: config.defaultEffort,
  }
}

/**
 * Build the display metadata for one model, configured or discovered.
 * @param config - the resolved route configuration.
 * @param id - model id.
 * @returns the model entry together with its selector metadata.
 */
export function modelInfo(config, id) {
  const entry = entryFor(config, id)
  return {
    entry,
    provider: config.provider,
    id: entry.id,
    name: entry.name,
    description: entry.description,
    inputModalities: entry.input,
  }
}
