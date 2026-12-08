/**
 * dsh-llm-ws — settings page (browser half).
 *
 * Contributes one Settings section that edits this bundle's Host row through
 * the settings Remote namespace. The page exists because the Models page only
 * edits `llm-pi-ai` providers: this route is a separate adapter, so its
 * configuration needs its own seat.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-ws',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useState } = React

    const TITLE = 'WebSocket 模型'
    const SECTION_ID = 'llm-ws'
    /** Rows this page owns: this bundle's row ids all start with this prefix. */
    const NS_PREFIX = 'llm-ws'

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '18px', padding: '4px 2px 24px', font: 'inherit' },
      intro: { margin: 0, opacity: 0.72, lineHeight: 1.6, fontSize: '13px' },
      card: {
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.28))',
        borderRadius: '10px',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
      },
      head: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      name: { margin: 0, fontSize: '15px', fontWeight: 600 },
      ns: { margin: 0, opacity: 0.55, fontSize: '12px' },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontSize: '13px', fontWeight: 500 },
      hint: { margin: 0, fontSize: '12px', opacity: 0.62, lineHeight: 1.5 },
      input: {
        font: 'inherit',
        fontSize: '13px',
        padding: '7px 9px',
        borderRadius: '6px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
        background: 'transparent',
        color: 'inherit',
        width: '100%',
        boxSizing: 'border-box',
      },
      textarea: { minHeight: '84px', resize: 'vertical', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' },
      row: { display: 'flex', alignItems: 'center', gap: '8px' },
      group: { display: 'flex', flexDirection: 'column', gap: '8px' },
      footer: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      button: {
        font: 'inherit',
        fontSize: '13px',
        padding: '6px 14px',
        borderRadius: '6px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
        background: 'var(--dsh-accent, #247bbf)',
        color: '#fff',
      },
      notice: { margin: 0, fontSize: '12.5px', opacity: 0.8 },
      ghost: {
        font: 'inherit',
        fontSize: '12.5px',
        padding: '4px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      error: { margin: 0, fontSize: '12.5px', color: '#d9534f' },
    }

    /** One labeled field. */
    function Field(props) {
      return h('div', { style: styles.field },
        h('span', { style: styles.label }, props.label),
        props.children,
        props.hint === undefined ? null : h('p', { style: styles.hint }, props.hint))
    }

    /** The draft a namespace's form starts from. */
    function draftOf(value) {
      const models = Array.isArray(value?.models) ? value.models : []
      return {
        baseURL: typeof value?.baseURL === 'string' ? value.baseURL : '',
        apiKey: '',
        keyAction: 'keep',
        reuseConnections: value?.reuseConnections !== false,
        continuation: value?.continuation !== false,
        idleSeconds: Math.round((typeof value?.idleCloseMs === 'number' ? value.idleCloseMs : 300000) / 1000),
        models: models
          .map((entry) => (typeof entry?.name === 'string' && entry.name !== entry.id
            ? `${entry.id} ${entry.name}`
            : String(entry?.id ?? '')))
          .filter((line) => line.length > 0)
          .join('\n'),
      }
    }

    /** Whether the redacted view reports a stored key at `path`. */
    function hasStoredKey(view, path) {
      return (view.secrets ?? []).some((secret) => secret.set === true && secret.path.join('.') === path.join('.'))
    }

    /** Parse the models textarea back into schema entries. */
    function modelsOf(text) {
      return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          const [id, ...rest] = line.split(/\s+/u)
          const name = rest.join(' ').trim()
          return name.length > 0 ? { id, name } : { id }
        })
    }

    /** A checkbox row. */
    function Check(props) {
      return h('label', { style: styles.row },
        h('input', {
          type: 'checkbox',
          checked: props.checked,
          disabled: props.disabled,
          onChange: (event) => props.onChange(event.target.checked),
        }),
        h('span', { style: styles.label }, props.label))
    }

    /** One row's editable card. */
    function RouteCard(props) {
      const { view, disabled, mutate, reload } = props
      const initial = useMemo(() => draftOf(view.value), [view.revision])
      const [draft, setDraft] = useState(initial)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [saved, setSaved] = useState(false)
      useEffect(() => { setDraft(initial); setSaved(false) }, [initial])

      const storedKey = hasStoredKey(view, ['apiKey'])
      const dirty = JSON.stringify(draft) !== JSON.stringify(initial)
      const update = (key, value) => { setDraft((current) => ({ ...current, [key]: value })); setSaved(false) }

      const save = async () => {
        if (!/^https?:\/\//u.test(draft.baseURL.trim())) {
          setError('网关地址必须以 http:// 或 https:// 开头')
          return
        }
        setBusy(true)
        setError(null)
        try {
          const ops = [
            { op: 'set', path: ['baseURL'], value: draft.baseURL.trim() },
            { op: 'set', path: ['models'], value: modelsOf(draft.models) },
            { op: 'set', path: ['reuseConnections'], value: draft.reuseConnections },
            { op: 'set', path: ['continuation'], value: draft.continuation },
            { op: 'set', path: ['idleCloseMs'], value: Math.max(0, Math.round(draft.idleSeconds * 1000)) },
          ]
          // A secret is write-only: it is never sent back to this page, so the
          // only two ways to change it are an explicit new value or an explicit
          // clear. Leaving it alone sends no operation, which keeps it as is.
          const typedKey = draft.apiKey.trim()
          if (draft.keyAction === 'clear') ops.push({ op: 'unset', path: ['apiKey'] })
          else if (typedKey.length > 0) ops.push({ op: 'set', path: ['apiKey'], value: typedKey })
          const result = await mutate(view.ns, ops, view.revision)
          if (result.ok === false) setError(result.error?.message ?? '保存失败')
          else { setSaved(true); reload() }
        } catch (thrown) {
          setError(thrown instanceof Error ? thrown.message : String(thrown))
        } finally {
          setBusy(false)
        }
      }

      return h('section', { style: styles.card },
        h('div', { style: styles.head },
          h('h3', { style: styles.name }, view.value?.displayName ?? view.value?.provider ?? view.ns),
          h('p', { style: styles.ns }, `路由 ${view.value?.provider ?? view.ns} · ${view.ns}`)),
        h(Field, { label: '网关地址', hint: '插件会把地址拼成 WebSocket 端点 /responses，例如 https://your-gateway.example/v1' },
          h('input', {
            style: styles.input,
            value: draft.baseURL,
            disabled: disabled || busy,
            onChange: (event) => update('baseURL', event.target.value),
          })),
        h(Field, { label: '密钥', hint: '留空则读取本机 Codex 配置里的 Authorization，通常不需要填写' },
          storedKey && draft.keyAction === 'keep'
            ? h('div', { style: styles.group },
              h('p', { style: styles.notice }, '已保存密钥（出于安全考虑不会显示内容）'),
              h('div', { style: styles.row },
                h('button', {
                  type: 'button',
                  style: styles.ghost,
                  disabled: disabled || busy,
                  onClick: () => update('keyAction', 'replace'),
                }, '更换'),
                h('button', {
                  type: 'button',
                  style: styles.ghost,
                  disabled: disabled || busy,
                  onClick: () => update('keyAction', 'clear'),
                }, '清除')))
            : h('div', { style: styles.group },
              h('input', {
                type: 'password',
                style: styles.input,
                value: draft.apiKey,
                autoComplete: 'off',
                placeholder: draft.keyAction === 'clear' ? '保存后清除已存密钥' : '粘贴网关密钥',
                disabled: disabled || busy,
                onChange: (event) => update('apiKey', event.target.value),
              }),
              draft.keyAction === 'clear'
                ? h('p', { style: styles.notice }, '保存后会清除已保存的密钥，改用本机 Codex 配置或环境变量。')
                : h('button', {
                  type: 'button',
                  style: styles.ghost,
                  disabled: disabled || busy,
                  onClick: () => { update('apiKey', ''); update('keyAction', 'keep') },
                }, '取消'))),
        h(Field, { label: '模型列表', hint: '留空则自动从网关发现。每行一个：模型 ID，后面可跟显示名' },
          h('textarea', {
            style: { ...styles.input, ...styles.textarea },
            value: draft.models,
            placeholder: 'your-model-id 显示名',
            disabled: disabled || busy,
            onChange: (event) => update('models', event.target.value),
          })),
        h(Field, { label: '节省方式', hint: '关掉复用会同时停用续写：续写只在原连接上有效' },
          h('div', { style: styles.group },
            h(Check, {
              label: '复用连接（同一会话一条 WebSocket）',
              checked: draft.reuseConnections,
              disabled: disabled || busy,
              onChange: (value) => update('reuseConnections', value),
            }),
            h(Check, {
              label: '增量续写（只上传新增内容）',
              checked: draft.continuation,
              disabled: disabled || busy,
              onChange: (value) => update('continuation', value),
            }))),
        h(Field, { label: '空闲关闭（秒）', hint: '连接空闲这么久后关闭；下一次请求重新建连并发送完整历史' },
          h('input', {
            type: 'number',
            min: 0,
            style: styles.input,
            value: draft.idleSeconds,
            disabled: disabled || busy,
            onChange: (event) => update('idleSeconds', Number(event.target.value)),
          })),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: { ...styles.button, opacity: disabled || busy || !dirty ? 0.55 : 1, cursor: disabled || busy || !dirty ? 'default' : 'pointer' },
            disabled: disabled || busy || !dirty,
            onClick: save,
          }, busy ? '保存中…' : '保存'),
          saved ? h('p', { style: styles.notice }, '已保存，下一次请求即按新配置发出') : null,
          dirty && !saved ? h('p', { style: styles.notice }, '有未保存的修改') : null),
        error === null ? null : h('p', { style: styles.error, role: 'alert' }, error))
    }

    /** The Settings section: one card per row this bundle declares. */
    function WebSocketModelsSection() {
      const runtime = runtimeRef
      const [state, setState] = useState({ status: 'loading', views: [], writable: true, error: null })

      const load = async () => {
        try {
          const result = await runtime.remote.settings.describe()
          if (result.ok === false) {
            setState({ status: 'error', views: [], writable: true, error: result.error?.message ?? '读取配置失败' })
            return
          }
          const views = result.value.namespaces.filter((view) => view.ns.startsWith(NS_PREFIX))
          setState({ status: 'ready', views, writable: result.value.writable, error: null })
        } catch (thrown) {
          setState({ status: 'error', views: [], writable: true, error: thrown instanceof Error ? thrown.message : String(thrown) })
        }
      }

      useEffect(() => { void load() }, [])

      if (state.status === 'loading') {
        return h('div', { style: styles.page }, h('p', { style: styles.intro }, '正在读取配置…'))
      }
      if (state.status === 'error') {
        return h('div', { style: styles.page }, h('p', { style: styles.error, role: 'alert' }, state.error))
      }
      return h('div', { style: styles.page },
        h('p', { style: styles.intro },
          '这条路由直接与网关建立 WebSocket，和 Codex 客户端一样复用连接、只上传新增内容。保存后下一次请求即按新配置发出，无需重启。'),
        state.writable ? null : h('p', { style: styles.notice }, '当前 profile 的配置是只读的，无法在这里保存。'),
        state.views.length === 0
          ? h('p', { style: styles.notice }, '没有找到本插件的配置行。请在“插件”页确认 dsh-llm-ws 已安装并启用。')
          : null,
        state.views.map((view) => h(RouteCard, {
          key: view.ns,
          view,
          disabled: !state.writable,
          reload: load,
          mutate: (ns, ops, revision) => runtime.remote.settings.mutate(ns, ops, revision),
        })))
    }

    /** Plugin context captured at registration, read by the section component. */
    let runtimeRef = null

    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings'],
      apply(ctx) {
        runtimeRef = { ctx, remote: ctx.remote }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 16,
          label: () => TITLE,
        }, WebSocketModelsSection))
      },
    }
  },
})
