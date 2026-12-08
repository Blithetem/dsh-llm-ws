# WebSocket 模型路由

给 DSH 增加一条**走 Responses WebSocket 协议**的模型路由。选中该路由的会话，每一次模型请求都是一条升级后的 WebSocket 连接，而不是默认的 HTTP SSE。

## 为什么需要插件

DSH 自带两类模型适配器：直接 HTTP 的，和封装 pi-ai 的。pi-ai 里只有 `openai-codex-responses` 协议实现了 WebSocket，但它把请求路径写死成 `{baseURL}/codex/responses`，本网关只提供 `/v1/responses`（实测 `POST /v1/codex/responses` 返回 404，`POST /v1/responses` 返回 200，`WS /v1/responses` 返回 101）。因此插件自己实现了这条协议，而不是绕道本地中转服务：没有额外进程、没有本地端口。

## 装上之后

1. **设置 → 模型** 里出现该路由，模型列表来自网关的 `GET /v1/models`。
2. 在会话的模型选择器里选中该路由下的模型即可。
3. 请求头会带 `OpenAI-Beta: responses_websockets=2026-02-06`，首帧是 `{"type":"response.create", …}`。

## 凭据

按顺序解析，命中即用：

1. 行配置里的 `apiKey`（设置页里直接粘贴；保存后只显示「已保存密钥」，不回显内容）
2. 环境变量 `apiKeyEnv`（默认 `LINGO_API_KEY`），然后 `OPENAI_API_KEY`
3. 本机 `~/.codex/config.toml` 里 `[model_providers.*.http_headers]` 的 `Authorization`

第 3 条是「一键」的关键：已经装过 Codex 并连过同一网关的机器，装完插件就能用，密钥栏留空即可。三者都没有时，请求会明确报错并列出这三条出路，不会静默失败。

## 在界面里配置

安装后，**设置 → WebSocket 模型** 是本插件自己的配置页（因为它不是 `llm-pi-ai` 的提供商，不会出现在「模型」页的编辑器里）。

页面上每个插件行一张卡片，可直接修改：

| 字段 | 作用 |
| --- | --- |
| 网关地址 | 拼成 WebSocket 端点 `/responses` |
| 密钥 | 直接粘贴网关密钥；留空则用本机 Codex 配置里的 Authorization |
| 模型列表 | 每行一个模型 ID，可在后面跟显示名；留空自动发现 |
| 复用连接 / 增量续写 | 两个「省」的开关 |
| 空闲关闭（秒） | 空闲多久关闭连接 |

密钥是**只写**字段：保存后页面只显示「已保存密钥」，不会回显内容；要改就点「更换」，不用了就点「清除」。不点这两个按钮时保存其他字段，密钥原样保留。

保存会写进 profile 的 patch 层，**下一次请求就按新配置发出**（配置是热更新的，不需要重启插件或应用）。同一条路由也会出现在**设置 → 模型**里（可看到路由与模型），但那里的编辑器对非 `llm-pi-ai` 路由只给提示，实际编辑请用上面的页面。

多个 `llm-ws*` 行会各出一张卡片。

## 配置（文件方式）

全部可省，默认值写在 `cordis.patch.yml`。要改就在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里按 `id: llm-ws` 覆盖（`config` 是整体替换，需重述要保留的字段）。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `provider` | `ws-model` | 路由 id，模型选择器里的分组名 |
| `displayName` | `WebSocket 模型` | 显示名 |
| `baseURL` | `https://your-gateway.example/v1` | 网关地址（`/responses` 由插件补），**必须改成你的网关** |
| `apiKey` | 无 | 直接写网关密钥（页面里填；文件里写会明文保存） |
| `apiKeyEnv` | `LINGO_API_KEY` | 存放密钥的环境变量名，页面不提供，仅供文件方式使用 |
| `models` | `[]` | 留空则用网关目录；列出条目可固定名称、上下文窗口与推理档位 |
| `efforts` | `off→none, low→low, medium→medium, high→high, max→xhigh` | 推理档位到上游取值的映射 |
| `connectTimeoutMs` | `20000` | 握手超时 |
| `streamIdleTimeoutMs` | `600000` | 两个上游事件之间的最长间隔 |
| `reuseConnections` | `true` | 是否按会话复用连接；关掉可彻底停用续写 |
| `continuation` | `true` | 是否只上传增量（依赖连接复用） |
| `idleCloseMs` | `300000` | 空闲连接保留多久后关闭 |
| `discoverModels` | `true` | 是否从 `GET /v1/models` 发现模型 |

固定模型的写法：

```yaml
- id: llm-ws
  name: dsh-llm-ws
  config:
    models:
      - id: your-model-id
        name: 显示名
        contextWindow: 400000
        maxTokens: 128000
```

## 和 Codex 一样省

这条路由复刻了 Codex 客户端的行为，不是「换了传输协议但每轮仍重传全文」：

| 机制 | 做法 | 收益 |
| --- | --- | --- |
| 连接复用 | 同一会话只在第一轮建连，之后复用同一条 WebSocket（空闲 5 分钟 / 最长 55 分钟） | 省掉每轮的 TCP + Upgrade 握手，实测冷连接约 2.5 s、热连接约 0.9 s |
| 增量续写 | 下一轮只上传新增的 input，并带 `previous_response_id` | 不再重传历史；实测一轮省 26.5 KB（51.6 KB → 26.0 KB），历史越长省得越多 |

增量只有在**除 input 外的一切都与上一轮相同**、且新历史正好是「上一轮 input + 上一轮输出」的前缀时才会启用；否则自动退回全量。这会自动覆盖历史被改写、工具集变化、system prompt 变化等情况，不会把错误状态发给服务端。

⚠️ 省的是**上行字节和握手延迟**，不是 token 账单：网关仍按完整上下文计费（实测 `input_tokens` 随轮次增长）。上下文窗口占用同理，不会因为增量上传而变小。

⚠️ `dsh headless "<task>"` 这类一次性运行**不保持连接**（每轮关闭）：常开的 socket 会让进程在任务结束后不退出。桌面/长驻应用不受此限制。需要强制开启时把 `reuseConnections` 设为 `false` 即可彻底关掉复用与续写。

## 自检

设 `LLM_WS_TRACE=1` 后重启应用，每次请求会往 `%TEMP%\dsh-llm-ws-trace.log` 追加一行：

```
ws-model send mode=delta reused=yes uploaded=25989B full=52533B messages=7 tools=24 keep=yes
ws-model ok   mode=delta events=14 ms=1421 saved=26544B
```

`mode=delta` 表示走了续写，`saved=` 是相对全量省下的字节。日志只有数字，不含提示词与凭据。

## 协议细节（与 Codex 客户端一致）

- 握手头：`Authorization`、`OpenAI-Beta: responses_websockets=2026-02-06`
- 首帧 `{"type":"response.create", ...}`，之后每帧一个 Responses 事件
- 私有帧 `codex.rate_limits`、`codex.response.metadata` 被忽略
- 文本：`response.output_text.delta`；推理：`response.reasoning_summary_text.delta`；工具：`response.function_call_arguments.delta`
- 用量取自 `response.completed`，缓存输入按 DSH 的口径从 prompt 总数里扣除
- 推理项（`encrypted_content`）与工具项的 `fc_*` id 存进 `replayState`，下一轮原样回放

## 限制

- **只支持文本输入**：图片与会话里的图片块会以占位文本发送，路由在模型元数据里声明 `text`。
- 不支持 `stop` 序列（会明确报错，不会静默丢弃）。
- 一个会话同时只跑一个请求时复用效果最好；并发的后台请求（如标题生成）会各自开临时连接，可能让紧接着的一轮退回全量。
- 续写以「连接 + `previous_response_id`」为界：断线、空闲超过 `idleCloseMs`、或历史被压缩改写，下一轮自动全量，不会串上下文。
- 网关若不返回 `response.completed` 就关闭连接，本次请求会以传输错误失败。
