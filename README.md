# dsh-llm-ws

A DeepSeek Harness bundle that adds a model route speaking the **Responses
WebSocket** protocol, so sessions on that route stream over one upgraded socket
instead of HTTP SSE. No relay process, no local port.

It behaves like the Codex client rather than merely swapping the transport: a
session keeps one socket and continues it with `previous_response_id`, uploading
only the new turn instead of the whole transcript. Measured against a
Responses-compatible gateway, a turn dropped from 51.6 KB to 26.0 KB of request
body and a warm turn answered in ~0.9 s against ~2.5 s on a fresh connection.

That saves upload bytes and handshake latency, **not** billed tokens: the
gateway still accounts the full context, and the context window is not reduced.

## Install

On the machine that has this repository:

```powershell
# via the plugin manager (agent or UI)
plugin_manager install_bundle D:\TRAE\dsh-llm-ws
```

Or in the UI: **Plugins → Add plugin**, pick this directory. Then choose the new
route's model in a session's model selector.

Configuration lives in **Settings → WebSocket 模型**: gateway address, credential,
model list, and the two savings switches. Saving writes the profile's patch layer
and applies on the next request, so no restart is needed. The Models page also
lists the route, but only edits `llm-pi-ai` providers, so it points here instead.

> The bundled defaults are placeholders. Point `baseURL` at your own
> Responses-compatible gateway before the first request, and set a credential
> (a key in the settings page, an environment variable, or an existing Codex
> config on the same machine).

### On another DSH

The packed tarball is self-contained (`npm pack` in this directory):

```powershell
dsh plugin --profile <profile> add D:\path\to\dsh-llm-ws-0.4.0.tgz
# or, from an agent: plugin_manager install_bundle D:\path\to\dsh-llm-ws-0.4.0.tgz
```

Either way the bundle lands in that profile's `package.json` `dsh.profile.bundles`
and its Host row is inserted from the bundle's own `cordis.patch.yml`. Restart
the app after swapping an already-installed copy; a first install activates live.


## Credential

Nothing to fill in on a machine that already runs Codex against the same
gateway: the adapter falls back to `~/.codex/config.toml`'s
`[model_providers.*.http_headers] Authorization`. Explicit alternatives are the
row's `apiKey` (a write-only field in the settings page), or an environment
variable named by `apiKeyEnv` (`LINGO_API_KEY`, then `OPENAI_API_KEY`).

## Layout

| Path | Role |
| --- | --- |
| `index.js` | Host plugin: adapter, request loop, connection and continuation policy |
| `lib/config.js` | Defaults, validation, credential order, endpoint and catalog |
| `lib/request.js` | Harness messages → `response.create` body, and the delta decision |
| `lib/pool.js` | Per-session socket pool and its counters |
| `lib/stream.js` | WebSocket frames → `StreamChunk` blocks, usage, finish |
| `cordis.patch.yml` | The single Host row this bundle inserts |
| `docs/DETAIL.md` | Full configuration and limitations (also the plugin detail page) |

## Verify

Set `LLM_WS_TRACE=1` before launching, then read
`%TEMP%\dsh-llm-ws-trace.log`. `mode=delta` means the turn continued the
previous one; `saved=` is the byte reduction against a full upload.
