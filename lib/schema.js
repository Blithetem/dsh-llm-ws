/**
 * The route's configuration schema.
 *
 * The harness projects a plugin's exported `Config` into a settings form, so
 * this schema is what makes the route editable from the app instead of only
 * from `cordis.patch.yml`. It also validates the Loader row at activation,
 * which means the two must agree: {@link import('./config.js').normalize}
 * applies the same defaults and the same checks to whichever object the Loader
 * has already validated.
 */
import Schema from '@deepseek-ai/schemastery'

/** One entry in the model list; discovery fills the rest. */
const ModelEntry = Schema.object({
  id: Schema.string().required().description('网关上的模型 ID，例如 your-model-id'),
  name: Schema.string().description('选择器里显示的名称，留空则用模型 ID'),
  contextWindow: Schema.natural().description('上下文窗口（token），留空用默认值'),
  maxTokens: Schema.natural().description('单次输出上限（token），留空用默认值'),
})

/** Reasoning effort ladder: harness effort id → value sent to the provider. */
const Efforts = Schema.object({
  off: Schema.string().default('none').description('关闭思考时发送的值'),
  low: Schema.string().default('low'),
  medium: Schema.string().default('medium'),
  high: Schema.string().default('high'),
  max: Schema.string().default('xhigh'),
})

/**
 * The route's configuration, as the settings form presents it.
 *
 * The root is declared volatile on purpose. The harness's settings service only
 * projects a plugin whose schema has at least one volatile field — an ordinary
 * field would need the plugin to restart to take effect — and a form without
 * volatile fields is dropped from `describe()` entirely, leaving no namespace
 * to edit. Volatile here means the adapter re-reads this object per request,
 * which is what {@link import('../index.js').apply} does.
 */
export const Config = Schema.object({
  provider: Schema.string()
    .default('ws-model')
    .description('路由 ID，模型选择器和会话默认模型用它引用这条路由'),
  displayName: Schema.string()
    .default('WebSocket 模型')
    .description('在模型选择器与设置里显示的名称'),
  baseURL: Schema.string()
    .default('https://your-gateway.example/v1')
    .description('网关地址；插件会把 /responses 换成 WebSocket 端点'),
  apiKey: Schema.string()
    .role('secret')
    .description('网关密钥；留空则读取本机 Codex 配置里的 Authorization'),
  apiKeyEnv: Schema.string()
    .description('存放密钥的环境变量名；apiKey 与 Codex 配置都没有时才会用到'),
  models: Schema.array(ModelEntry)
    .default([])
    .description('固定模型列表；留空则自动从网关发现'),
  efforts: Efforts.description('推理档位到网关取值的映射'),
  reuseConnections: Schema.boolean()
    .default(true)
    .description('同一会话复用一条 WebSocket 连接'),
  continuation: Schema.boolean()
    .default(true)
    .description('只上传新增内容并用 previous_response_id 续写，需要连接复用'),
  idleCloseMs: Schema.natural()
    .default(300_000)
    .description('连接空闲多久后关闭（毫秒）'),
  streamIdleTimeoutMs: Schema.natural()
    .default(600_000)
    .description('两个上游事件之间的最长等待（毫秒）'),
  discoverModels: Schema.boolean()
    .default(true)
    .description('models 为空时，是否向网关查询可用模型'),
}).volatile()

export default Config
