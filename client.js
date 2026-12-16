/**
 * @module @dongasai/dsh-workspace-mode/client
 *
 * **工作区模式继承 —— 浏览器半边**
 *
 * 目标：打开工作区、新会话窗口出现时，模式控件（Agent 预设 chip）、权限控件
 * （权限 chip）与模型控件默认选中的是该工作区最近会话用的值，而不是 profile 全局默认。
 *
 * 三条路径：
 *
 * 1. **模式：包装 `ctx.sessions.create` 传 `agentPreset`。** 官方 Web 端新建会话只有
 *    这一条链路：`uiWorkspace.startSession/openWorkspace → connectBlank →
 *    createInWorkspace → ctx.sessions.create({ workspaceId, sessionId?, agentPreset? })`。
 *    请求里没带 `agentPreset` 时补上继承值，空白会话从出生就是继承模式，
 *    chip 第一帧显示的就是它，不存在「先默认再跳」。
 * 2. **权限：创建返回后发 `/permission <name>` 命令。** `sessions.create` 的入参里
 *    没有任何权限字段（`SessionCreateRequest` 只有 workspaceId/cwd/sessionId/
 *    agentPreset 四个），纯客户端唯一的写入口就是官方 `/permission` 斜杠命令：
 *    `ctx.remote.commands.execute(id, '/permission x', [])` → 宿主 `apply()` 追加
 *    `permission/preset` + `sandbox/mode` + `approval/policy`。命令在 `create` 兑现
 *    之后才发（此时 agent 已物化，`commands/execute` 是 agent 作用域）。代价是权限
 *    chip 可能先显示全局默认、随即变成继承值（模式没有这个闪烁）。
 * 3. **模型：创建返回后调 `remote.session.selectModel`。** 模型同样不在创建请求里，
 *    只能在 `create` 兑现后通过 session controller 的 selectModel remote 写入；chip
 *    可能先显示全局默认、随即变成继承值。
 * 4. **兜底：旧空白回填。** 插件装上之前就存在的空白、以及重启时按记录恢复的
 *    默认空白，创建时注入管不到，用官方同一条 `remote.agentPresets.select`、
 *    `/permission` 与 `remote.session.selectModel` 各补一次（每个 blank 每页一次）。
 *
 * 约束：
 *
 * - 不碰 `conversation.hero.agentPreset` 槽位（单槽、官方已占，自注册即影子 UI）。
 * - 显式传了 `agentPreset` 的调用方一律透传（创造模式入口、自动指派等）。
 * - 用户在工作区里手选过模式 / 权限 / 模型的空白，复用时保留记录值，不覆盖。
 * - 自动选中的值会弹一行 3 秒提示（`已经自动选择 xx模式` / `已经自动选择 xx 权限` /
 *   `已经自动选择 模型供应商xxx，模型xxx`）；提示只给新建会话，复用已有空白一律不弹。
 * - 卸载时还原 `create` 并清掉提示条；探针覆盖透传、还原、写命令与回填次数。
 */
;(() => {
  /** 插件包名：`__ModuleLoader__.load` 的 id，与 package.json 的 name 逐字一致。 */
  const PACKAGE_NAME = '@dongasai/dsh-workspace-mode'

  /** 预设默认值所在的 settings 命名空间；用户改默认时刷新 roster。 */
  const PRESET_SETTINGS_NS = 'agent-preset-registry'

  /**
   * v1 判定参数。Client 半边的 boot 行只带 name（dsh-client-modules 的
   * `create()` 只传 `{ name }`），拿不到 profile 行的 config，所以先写成常量；
   * 需要可调时再走 Host 路由或 settings 命名空间。
   */
  const OPTIONS = {
    /** 参与多数票的最近会话数。 */
    window: 5,
    /** `majority` 多数票，或 `latest` 只看最近一个。 */
    strategy: 'majority',
    /** 少于这个样本数不继承。 */
    minSamples: 1,
    /** 归档会话是否参与统计。 */
    includeArchived: false,
    /** 不参与继承的预设 id。 */
    excludePresets: [],
    /** 是否连带继承权限预设（创建返回后发官方 `/permission` 命令）。 */
    inheritPermissions: true,
    /** 不参与权限继承的预设值（如 `danger-full-access` 想留人工确认就填进来）。 */
    excludePermissions: [],
    /** 是否连带继承模型（创建返回后调 `remote.session.selectModel`）。 */
    inheritModels: true,
    /** 不参与模型继承的取值，格式 `provider/model`（如 `openai/gpt-4o`）。 */
    excludeModels: [],
  }

  /**
   * 权限预设的官方中文标签（与 `dsh-client-ui-permission-presets` 的
   * `accessZh` 逐字一致；宿主自定义预设没有标签时退回宿主给的 name）。
   */
  const PERMISSION_LABELS = {
    'read-only': '仅可查看',
    'workspace-write': '工作区内修改',
    'danger-full-access': '完全权限',
    auto: '自动审查',
  }

  /**
   * Agent 预设的内置中文标签（与 `dsh-client-ui-agent-preset` 的中文字典一致）。
   * 内生预设不发布 `name`，展示名只存在于客户端字典里。
   */
  const PRESET_LABELS = {
    standard: '标准模式',
    ptc: 'PTC 模式',
    minimal: '极简模式',
    cordis: '创造模式',
  }

  /** 自动选择提示的停留时长（毫秒）；官方 Toast 默认也是 3 秒。 */
  const TOAST_HOLD_MS = 3000

  /** 提示淡出时长，与官方 Toast 的 fade 时长一致。 */
  const TOAST_FADE_MS = 1000

  /**
   * 权限预设值 → 展示名。
   * @param value - 预设机读值，如 `workspace-write`。
   * @param names - catalog 里 `value → name` 的映射（宿主自定义名优先）。
   * @returns 中文官方标签，其次宿主名，最后机读值。
   */
  function permissionLabel(value, names) {
    if (typeof value !== 'string' || value === '') return ''
    const custom = names && names.get ? names.get(value) : undefined
    if (typeof custom === 'string' && custom !== '' && custom !== value) return custom
    return PERMISSION_LABELS[value] || custom || value
  }

  /**
   * Agent 预设 id → 展示名。
   * @param value - 预设 id。
   * @param names - roster 里 `id → name` 的映射（自命名预设优先）。
   * @returns 内置中文标签，其次预设自带的 name，最后 id。
   */
  function presetLabel(value, names) {
    if (typeof value !== 'string' || value === '') return ''
    const custom = names && names.get ? names.get(value) : undefined
    if (typeof custom === 'string' && custom !== '' && custom !== value) return custom
    return PRESET_LABELS[value] || value
  }

  /**
   * 模式提示文案：内置标签自带「模式」二字，自命名预设补上。
   * @param label - 展示名。
   * @returns 提示文案。
   */
  function modeNotice(label) {
    return `已经自动选择 ${label}`
  }

  /**
   * 权限提示文案。标签里没有「权限」二字时补上（`完全权限` 就不补）。
   * @param label - 展示名。
   * @returns 提示文案。
   */
  function permissionNotice(label) {
    return `已经自动选择 ${label.indexOf('权限') === -1 ? `${label}权限` : label}`
  }

  /**
   * 模型选择的稳定键，用于样本去重/比较/排除。
   * @param selection - `{ provider, model, reasoningEffort? }`。
   * @returns 稳定字符串键；无效输入返回空串。
   */
  function modelKey(selection) {
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return ''
    if (selection.provider === '' || selection.model === '') return ''
    const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : ''
    return `${selection.provider}\0${selection.model}\0${effort}`
  }

  /**
   * 比较两个模型选择是否相同（provider + model + reasoningEffort）。
   * @param a - 选择 A。
   * @param b - 选择 B。
   * @returns 相同返回 true。
   */
  function sameModelSelection(a, b) {
    const ka = modelKey(a)
    const kb = modelKey(b)
    return ka !== '' && ka === kb
  }

  /**
   * 从模型目录里解析供应商/模型展示名。
   * @param selection - `{ provider, model }`。
   * @param catalog - 模型目录快照（`{ groups }`）。
   * @returns `{ providerName, modelName }`。
   */
  function modelDisplay(selection, catalog) {
    const provider = selection && typeof selection.provider === 'string' ? selection.provider : ''
    const model = selection && typeof selection.model === 'string' ? selection.model : ''
    const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
    const group = groups.find((item) => item && item.id === provider)
    const providerName = group && typeof group.name === 'string' && group.name !== ''
      ? (group.id === 'deepseek-account' ? 'DeepSeek 账号' : group.name)
      : provider
    const models = group && Array.isArray(group.models) ? group.models : []
    const entry = models.find((item) => item && item.id === model)
    const modelName = entry && typeof entry.name === 'string' && entry.name !== '' ? entry.name : model
    return { providerName, modelName }
  }

  /**
   * 模型提示文案。
   * @param selection - 继承的模型选择。
   * @param catalog - 模型目录快照。
   * @returns 提示文案。
   */
  function modelNotice(selection, catalog) {
    const { providerName, modelName } = modelDisplay(selection, catalog)
    return `已经自动选择 模型供应商${providerName}，模型${modelName}`
  }

  /**
   * 提示层：单例容器，多条竖排（与官方 Toast 同位置、同时长）。
   *
   * 纯 DOM，不引 React：本插件零构建、不 import Harness 包，官方 Toast 组件
   * （`@deepseek-ai/dsh-client-ui-primitives`）只在 bundle 里，拿不到。
   */
  const NOTICE_HOST_ID = 'dsh-workspace-mode-notices'

  /** 提示行的固定样式：位置、配色、圆角都与官方 Toast 对齐，取值全走 dsw 令牌。 */
  const NOTICE_ROW_STYLE = {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    maxWidth: 'min(640px, calc(100vw - 48px))',
    padding: '12px 16px',
    borderRadius: 'var(--dsw-radius-lg, 12px)',
    background: 'var(--dsw-alias-toast-bg, rgb(32, 33, 36))',
    color: 'var(--dsw-alias-toast-label, #fff)',
    font: '14px/22px var(--dsw-font-family, system-ui, -apple-system, sans-serif)',
    boxShadow: 'var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, 0.24))',
    pointerEvents: 'none',
    opacity: '0',
    transition: `opacity ${TOAST_FADE_MS}ms ease`,
  }

  /** 提示容器的固定样式：顶部居中，不挡点击。 */
  const NOTICE_HOST_STYLE = {
    position: 'fixed',
    top: '40px',
    left: '50%',
    // 高过官方 gate（2147483000）：gate 是满屏透明层，提示必须压在它之上。
    zIndex: '2147483001',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '8px',
    transform: 'translateX(-50%)',
    pointerEvents: 'none',
  }

  /**
   * 取（或建）提示容器。
   * @param doc - 宿主文档。
   * @returns 容器元素；文档不具备 DOM 能力时返回 undefined。
   */
  function noticeHost(doc) {
    if (!doc || typeof doc.createElement !== 'function') return undefined
    const existing = doc.getElementById ? doc.getElementById(NOTICE_HOST_ID) : null
    if (existing) return existing
    if (!doc.body || typeof doc.body.appendChild !== 'function') return undefined
    const host = doc.createElement('div')
    host.id = NOTICE_HOST_ID
    Object.assign(host.style, NOTICE_HOST_STYLE)
    doc.body.appendChild(host)
    return host
  }

  /**
   * 弹一条自动选择提示，`TOAST_HOLD_MS` 后淡出，`TOAST_FADE_MS` 后移除。
   *
   * 不抛错：提示是纯附加效果，任何 DOM/定时器失败都不该影响建会话。
   * @param text - 提示文案。
   * @param env - 可选环境（`{ document, setTimeout }`），探针用；缺省走全局。
   * @returns 提示元素；无法渲染时返回 undefined。
   */
  function showNotice(text, env) {
    const doc = env && env.document ? env.document : typeof document === 'undefined' ? undefined : document
    const later = env && env.setTimeout ? env.setTimeout : typeof setTimeout === 'function' ? setTimeout : undefined
    if (!doc || !later || typeof text !== 'string' || text === '') return undefined
    try {
      const host = noticeHost(doc)
      if (!host) return undefined
      const row = doc.createElement('div')
      row.setAttribute('role', 'status')
      row.textContent = text
      Object.assign(row.style, NOTICE_ROW_STYLE)
      host.appendChild(row)
      // 下一帧起透明度，触发 transition（首帧仍是 0，避免闪一下）。
      later(() => {
        row.style.opacity = '1'
      }, 0)
      later(() => {
        row.style.opacity = '0'
        later(() => {
          try {
            if (typeof row.remove === 'function') row.remove()
            else if (host.removeChild) host.removeChild(row)
            if (host.childNodes && host.childNodes.length === 0 && host.remove) host.remove()
          } catch (error) {
            debug('移除提示失败', error)
          }
        }, TOAST_FADE_MS)
      }, TOAST_HOLD_MS)
      return row
    } catch (error) {
      debug('弹提示失败', error)
      return undefined
    }
  }

  /**
   * 调试日志：默认静默，只在控制台留痕，不打扰用户。
   * @param args - 任意日志参数。
   */
  function debug(...args) {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[workspace-mode]', ...args)
    }
  }

  /**
   * 去掉末尾路径分隔符，便于 cwd 与工作区登记路径比较。
   * @param value - 原始路径。
   * @returns 归一化后的路径；非字符串原样返回。
   */
  function normalizePath(value) {
    if (typeof value !== 'string' || value === '') return value
    return value.replace(/[\\/]+$/, '') || value
  }

  /**
   * 从会话样本里挑出继承模式。
   * @param samples - 已按 updatedAt 降序排好的 `{ preset }` 数组。
   * @param options - `window / strategy / minSamples / excludePresets / roster`。
   * @returns 继承的预设 id；样本不足或不在 roster 时返回 undefined。
   */
  function pickInherited(samples, options) {
    const opts = options || {}
    const window = opts.window === undefined ? OPTIONS.window : opts.window
    const strategy = opts.strategy === undefined ? OPTIONS.strategy : opts.strategy
    const minSamples = opts.minSamples === undefined ? OPTIONS.minSamples : opts.minSamples
    const excludePresets = opts.excludePresets === undefined ? OPTIONS.excludePresets : opts.excludePresets
    const usable = samples.filter(
      (sample) => typeof sample.preset === 'string' && excludePresets.indexOf(sample.preset) === -1,
    )
    const recent = usable.slice(0, window)
    if (recent.length < minSamples) return undefined

    let winner
    if (strategy === 'latest') {
      winner = recent[0].preset
    } else {
      const counts = new Map()
      for (const sample of recent) counts.set(sample.preset, (counts.get(sample.preset) || 0) + 1)
      let best = 0
      for (const sample of recent) {
        const count = counts.get(sample.preset)
        // 严格大于：平票时 recent 里更靠前（更新）的那个赢。
        if (count > best) {
          best = count
          winner = sample.preset
        }
      }
    }
    if (opts.roster && !opts.roster.has(winner)) return undefined
    return winner
  }

  /**
   * 收集一个工作区里参与统计的会话。
   * @param workspace - 工作区行（`{ sessionIds }`）。
   * @param listState - 客户端会话列表快照（`{ byId }`）。
   * @param archived - 归档会话 id 集合。
   * @param includeArchived - 归档会话是否参与。
   * @returns 按 updatedAt 降序的 `{ id, preset, updatedAt }` 数组。
   */
  function collectSamples(workspace, listState, archived, includeArchived) {
    const out = []
    const sessionIds = workspace && Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    for (const id of sessionIds) {
      const row = listState && listState.byId ? listState.byId[id] : undefined
      if (!row || row.blank) continue
      if (row.origin === 'subagent') continue
      if (!includeArchived && archived && archived.has(id)) continue
      const preset = row.projectionValues && row.projectionValues.agentPreset
      if (typeof preset !== 'string' || preset === '') continue
      out.push({ id, preset, updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0 })
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out
  }

  /**
   * 收集一个工作区里参与权限统计的会话。
   *
   * 与 {@link collectSamples} 同一套过滤（跳过空白、子代理、归档），只是读
   * `projectionValues.permissions.currentValue`；返回形状刻意与模式样本一致
   * （`preset` 槽位装权限预设值），好复用同一份投票实现。
   * @param workspace - 工作区行（`{ sessionIds }`）。
   * @param listState - 客户端会话列表快照（`{ byId }`）。
   * @param archived - 归档会话 id 集合。
   * @param includeArchived - 归档会话是否参与。
   * @returns 按 updatedAt 降序的 `{ id, preset, updatedAt }` 数组。
   */
  function collectPermissionSamples(workspace, listState, archived, includeArchived) {
    const out = []
    const sessionIds = workspace && Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    for (const id of sessionIds) {
      const row = listState && listState.byId ? listState.byId[id] : undefined
      if (!row || row.blank) continue
      if (row.origin === 'subagent') continue
      if (!includeArchived && archived && archived.has(id)) continue
      const permissions = row.projectionValues && row.projectionValues.permissions
      const value = permissions && permissions.currentValue
      if (typeof value !== 'string' || value === '') continue
      out.push({ id, preset: value, updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0 })
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out
  }

  /**
   * 收集一个工作区里参与模型统计的会话。
   *
   * 读 `projectionValues.modelSelection.next`（显式选择）；`next` 为 null 表示
   * 会话跟随初始/默认路由，不算手选，不参与继承投票。返回形状复用投票实现：
   * `preset` 槽位装稳定的模型键，`selection` 保留完整选择供写回。
   * @param workspace - 工作区行（`{ sessionIds }`）。
   * @param listState - 客户端会话列表快照（`{ byId }`）。
   * @param archived - 归档会话 id 集合。
   * @param includeArchived - 归档会话是否参与。
   * @returns 按 updatedAt 降序的 `{ id, preset, selection, updatedAt }` 数组。
   */
  function collectModelSamples(workspace, listState, archived, includeArchived) {
    const out = []
    const sessionIds = workspace && Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    for (const id of sessionIds) {
      const row = listState && listState.byId ? listState.byId[id] : undefined
      if (!row || row.blank) continue
      if (row.origin === 'subagent') continue
      if (!includeArchived && archived && archived.has(id)) continue
      const modelSelection = row.projectionValues && row.projectionValues.modelSelection
      const next = modelSelection && modelSelection.next
      const key = modelKey(next)
      if (key === '') continue
      out.push({
        id,
        preset: key,
        selection: {
          provider: next.provider,
          model: next.model,
          ...(typeof next.reasoningEffort === 'string' && next.reasoningEffort !== ''
            ? { reasoningEffort: next.reasoningEffort }
            : {}),
        },
        updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
      })
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out
  }

  /**
   * 创建请求 → 工作区行：workspaceId 优先，其次 cwd 与登记路径精确相等。
   * @param request - `sessions.create` 的请求。
   * @param workspaceState - 客户端工作区快照（`{ items }`）。
   * @returns 命中的工作区行，或 undefined。
   */
  function workspaceOf(request, workspaceState) {
    if (!request || !workspaceState || !Array.isArray(workspaceState.items)) return undefined
    if (request.workspaceId) {
      return workspaceState.items.find((item) => item.workspaceId === request.workspaceId)
    }
    if (typeof request.cwd === 'string' && request.cwd !== '') {
      const target = normalizePath(request.cwd)
      return workspaceState.items.find((item) => normalizePath(item.path) === target)
    }
    return undefined
  }

  window.__ModuleLoader__.load({
    id: PACKAGE_NAME,
    /**
     * 客户端模块工厂（本插件不需要 React，也不 import 任何 Harness 包）。
     * @returns 客户端插件对象。
     */
    factory() {
      return {
        name: 'workspace-mode',
        // `remote` 必须一起注入：只注入 `remote.agentPresets` 时，取 `ctx.remote`
        // 会在 apply 里抛错（Cordis 按注入声明放行服务属性）。
        inject: [
          'sessions',
          'workspaces',
          'remote',
          'remote.agentPresets',
        ],
        /**
         * 装创建补值 + 旧空白回填。
         * @param ctx - Client Cordis 上下文。
         */
        apply(ctx) {
          const sessions = ctx.sessions
          const workspaces = ctx.workspaces
          let presetsRemote
          try {
            presetsRemote = ctx.remote && ctx.remote.agentPresets
          } catch (error) {
            debug('remote.agentPresets 不可用', error)
          }

          /**
           * 读一个 `remote.<namespace>` 服务，读不到就返回 undefined。
           *
           * 刻意不用 `inject` 声明这两个命名空间：Cordis 的 inject 是硬依赖，
           * 服务不存在时整个插件会一直挂起等它，连带模式继承一起失效。权限是
           * 附加能力，缺了就只少这一路。`ctx.get` 是不受 inject 限制的读取
           * （非严格模式下连未激活的实现也能拿到，正好用于「装了就接上」）。
           * @param namespace - 命名空间名，如 `commands`。
           * @returns 命名空间服务，或 undefined。
           */
          const remoteOf = (namespace) => {
            try {
              if (typeof ctx.get === 'function') {
                const service = ctx.get(`remote.${namespace}`, false)
                if (service) return service
              }
            } catch (error) {
              debug(`ctx.get(remote.${namespace}) 失败`, error)
            }
            try {
              const remote = ctx.remote
              return remote ? remote[namespace] : undefined
            } catch (error) {
              debug(`remote.${namespace} 不可用`, error)
              return undefined
            }
          }

          let disposed = false
          /** roster 快照：默认预设 id、可用集合（broken 的不参与继承）与自命名映射。 */
          let roster = { ready: false, defaultId: undefined, ids: new Set(), names: new Map() }
          /**
           * 权限目录快照：默认预设、可继承集合（`defaultOptions`，天然排除
           * `auto` 与 `custom`）与展示名映射。
           */
          let permCatalog = {
            ready: false,
            defaultPreset: undefined,
            values: new Set(),
            names: new Map(),
          }
          /**
           * 模型目录快照：默认模型、可用模型键集合与目录本体（用于展示名解析）。
           */
          let modelCatalog = {
            ready: false,
            defaultSelection: undefined,
            keys: new Set(),
            catalog: undefined,
          }
          /** 发出的 `/permission` 写命令次数（诊断用）。 */
          let permissionWrites = 0
          /** 发出的 `session/selectModel` 写次数（诊断用）。 */
          let modelWrites = 0
          /**
           * 回填「做过就记下」的集合，模式、权限与模型各一份。
           *
           * 分开是因为 roster/权限目录/模型目录是独立异步读取，先后到达；用一个
           * 集合会让先到的路径把后到的路径一并锁死。声明放在最前面（`create`
           * 与 `backfill` 都要用）。
           */
          const handled = { mode: new Set(), permission: new Set(), model: new Set() }

          /**
           * 读一个会话当前记录的预设。
           * @param sessionId - 会话 id。
           * @returns 预设 id，或 undefined。
           */
          const presetOf = (sessionId) => {
            const row = sessions.list.getSnapshot().byId[sessionId]
            const value = row && row.projectionValues && row.projectionValues.agentPreset
            return typeof value === 'string' ? value : undefined
          }

          /**
           * 读一个会话当前记录的权限预设。
           * @param sessionId - 会话 id。
           * @returns 权限预设值（`currentValue`），或 undefined。
           */
          const permissionOf = (sessionId) => {
            const row = sessions.list.getSnapshot().byId[sessionId]
            const permissions = row && row.projectionValues && row.projectionValues.permissions
            const value = permissions && permissions.currentValue
            return typeof value === 'string' && value !== '' ? value : undefined
          }

          /**
           * 读一个会话当前记录的显式模型选择（`next`）。
           * @param sessionId - 会话 id。
           * @returns 模型选择对象，或 undefined（跟随默认/初始路由）。
           */
          const modelOf = (sessionId) => {
            const row = sessions.list.getSnapshot().byId[sessionId]
            const modelSelection = row && row.projectionValues && row.projectionValues.modelSelection
            const next = modelSelection && modelSelection.next
            return modelKey(next) !== '' ? next : undefined
          }

          /**
           * 判断模型选择是否等于当前目录默认值。
           * @param selection - 模型选择。
           * @returns 是默认值返回 true。
           */
          const isDefaultModel = (selection) => sameModelSelection(selection, modelCatalog.defaultSelection)

          /**
           * 算一个工作区要继承的权限预设。
           *
           * 投票逻辑与模式完全一致（同一份 `pickInherited`），只是样本来自
           * `permissions.currentValue`；候选集用 catalog 的 `defaultOptions`
           * ——它天然不含 `auto`（需活体集成）与 `custom`（不对应任何预设）。
           * @param workspace - 工作区行。
           * @returns 继承的权限预设值，或 undefined。
           */
          const inheritedPermissionFor = (workspace) => {
            if (!OPTIONS.inheritPermissions || !permCatalog.ready) return undefined
            const workspaceState = workspaces.list.getSnapshot()
            const listState = sessions.list.getSnapshot()
            const archived = new Set(workspaceState.archivedSessionIds || [])
            const samples = collectPermissionSamples(workspace, listState, archived, OPTIONS.includeArchived)
            return pickInherited(samples, {
              window: OPTIONS.window,
              strategy: OPTIONS.strategy,
              minSamples: OPTIONS.minSamples,
              excludePresets: OPTIONS.excludePermissions,
              roster: permCatalog.values,
            })
          }

          /**
           * 算一个工作区要继承的模型选择。
           * @param workspace - 工作区行。
           * @returns 继承的模型选择对象，或 undefined。
           */
          const inheritedModelFor = (workspace) => {
            if (!OPTIONS.inheritModels || !modelCatalog.ready) return undefined
            const workspaceState = workspaces.list.getSnapshot()
            const listState = sessions.list.getSnapshot()
            const archived = new Set(workspaceState.archivedSessionIds || [])
            const samples = collectModelSamples(workspace, listState, archived, OPTIONS.includeArchived)
            const winner = pickInherited(samples, {
              window: OPTIONS.window,
              strategy: OPTIONS.strategy,
              minSamples: OPTIONS.minSamples,
              excludePresets: OPTIONS.excludeModels,
              roster: modelCatalog.keys,
            })
            if (!winner) return undefined
            const sample = samples.find((item) => item.preset === winner)
            return sample ? sample.selection : undefined
          }

          /**
           * 把继承的权限预设写到刚建好的会话上。
           *
           * 客户端没有 `permissionPresets/set` 这类 Remote，唯一写入口是官方
           * `/permission` 命令：宿主 handler 会追加 `permission/preset` +
           * `sandbox/mode` + `approval/policy`。`commands/execute` 是 agent 作用域，
           * 所以只能在 `create` 兑现之后发。失败只记日志：会话已经建出来了，
           * 权限停在全局默认即可，不能让创建翻车。
           * @param sessionId - 目标会话。
           * @param value - 权限预设值。
           * @returns 写命令的 promise。
           */
          const applyPermission = (sessionId, value) => {
            if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(false)
            if (typeof value !== 'string' || value === '') return Promise.resolve(false)
            const commands = remoteOf('commands')
            if (!commands || typeof commands.execute !== 'function') {
              debug('remote.commands 不可用，跳过权限继承')
              return Promise.resolve(false)
            }
            permissionWrites += 1
            return Promise.resolve()
              .then(() => commands.execute(sessionId, `/permission ${value}`, []))
              .then((result) => {
                if (!result || !result.ok) {
                  debug('权限写入被拒', result && result.error)
                  return false
                }
                const value2 = result.value
                if (value2 === undefined) {
                  debug('宿主没有提供 /permission 命令')
                  return false
                }
                if (value2.result && value2.result.kind === 'error') {
                  debug('权限写入失败', value2.result.text)
                  return false
                }
                return true
              })
              .catch((error) => {
                debug('权限写入抛错', error)
                return false
              })
          }

          /**
           * 把继承的模型选择写到刚建好的会话上。
           * @param sessionId - 目标会话。
           * @param selection - 模型选择 `{ provider, model, reasoningEffort? }`。
           * @returns 写入是否成功。
           */
          const applyModel = (sessionId, selection) => {
            if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(false)
            const key = modelKey(selection)
            if (key === '') return Promise.resolve(false)
            const sessionRemote = remoteOf('session')
            if (!sessionRemote || typeof sessionRemote.selectModel !== 'function') {
              debug('remote.session.selectModel 不可用，跳过模型继承')
              return Promise.resolve(false)
            }
            modelWrites += 1
            return Promise.resolve()
              .then(() =>
                sessionRemote.selectModel({
                  sessionId,
                  provider: selection.provider,
                  model: selection.model,
                  ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
                    ? { reasoningEffort: selection.reasoningEffort }
                    : {}),
                }),
              )
              .then((result) => {
                if (!result || !result.ok) {
                  debug('模型写入被拒', result && result.error)
                  return false
                }
                return true
              })
              .catch((error) => {
                debug('模型写入抛错', error)
                return false
              })
          }

          /**
           * 算一个工作区的继承模式。
           * @param workspace - 工作区行。
           * @returns 继承的预设 id，或 undefined。
           */
          const inheritedFor = (workspace) => {
            if (!roster.ready) return undefined
            const workspaceState = workspaces.list.getSnapshot()
            const listState = sessions.list.getSnapshot()
            const archived = new Set(workspaceState.archivedSessionIds || [])
            const samples = collectSamples(workspace, listState, archived, OPTIONS.includeArchived)
            return pickInherited(samples, {
              window: OPTIONS.window,
              strategy: OPTIONS.strategy,
              minSamples: OPTIONS.minSamples,
              excludePresets: OPTIONS.excludePresets,
              roster: roster.ids,
            })
          }

          /**
           * 给一次创建请求补默认预设。
           * @param request - 原始请求。
           * @returns 原请求，或带 `agentPreset` 的新请求。
           */
          const choose = (request) => {
            if (!request || typeof request !== 'object') return request
            if (typeof request.agentPreset === 'string') return request
            const workspace = workspaceOf(request, workspaces.list.getSnapshot())
            if (!workspace) return request
            const listed = request.sessionId === undefined ? undefined : presetOf(request.sessionId)
            if (typeof listed === 'string' && listed !== roster.defaultId) {
              // 用户在这个空白里手选过模式：带上记录值，别覆盖。
              return { ...request, agentPreset: listed }
            }
            const inherited = inheritedFor(workspace)
            if (!inherited || inherited === roster.defaultId) return request
            return { ...request, agentPreset: inherited }
          }

          // ── 主路径：包装创建 ───────────────────────────────────────────────
          const originalCreate = sessions.create
          let createCalls = 0
          /**
           * 包装后的创建：先补 `agentPreset`，兑现后再补权限并弹提示。
           *
           * 权限不能进请求（`SessionCreateRequest` 没有权限字段），只能在
           * `create` 兑现后发命令；因此这里 `await` 写命令再返回，让调用方看到
           * 权限落定后的会话（代价是多一次往返）。
           * @param request - 原始创建请求。
           * @returns 原始返回值（会话 id）。
           */
          const create = async (request) => {
            createCalls += 1
            const workspace = workspaceOf(request, workspaces.list.getSnapshot())
            const given = request && typeof request === 'object' ? request.agentPreset : undefined
            const listed = request && typeof request === 'object' ? presetOf(request.sessionId) : undefined
            // 不包装时 chip 会显示的值：显式传入 > 空白记录 > 全局默认。
            const before =
              typeof given === 'string' ? given : typeof listed === 'string' ? listed : roster.defaultId
            const applied = choose(request)
            const after =
              applied && typeof applied.agentPreset === 'string' ? applied.agentPreset : before
            // 只有我们真的改了（且调用方没显式给值）才提示：原样带上的记录值不提示，
            // 因为它在这之前就已经显示在 chip 上了。
            const autoMode = typeof given !== 'string' && typeof after === 'string' && after !== before ? after : undefined
            // 提示只给「新出生」的会话：请求里带 `sessionId` 就是复用已有空白，
            // 那种情况下 chip 早就显示着值，用户不需要再被告知一次（用户 2026-11-14
            // 明确要求「只在新建会话时弹，复用一律不弹」）。
            const announcing =
              !(request && typeof request === 'object' && typeof request.sessionId === 'string')
            const result = await originalCreate.call(sessions, applied)
            // 复用空白时返回值就是那个空白 id；新建时才只有返回值可用。
            const sessionId =
              request && typeof request === 'object' && typeof request.sessionId === 'string'
                ? request.sessionId
                : typeof result === 'string'
                  ? result
                  : undefined
            if (autoMode !== undefined && announcing) {
              showNotice(modeNotice(presetLabel(autoMode, roster.names)))
            }
            if (!workspace || typeof sessionId !== 'string' || sessionId === '') return result

            const writes = []

            // ── 权限继承 ──
            const reusedPermission =
              request && request.sessionId !== undefined ? permissionOf(request.sessionId) : undefined
            const permissionHandPicked =
              typeof reusedPermission === 'string' && reusedPermission !== permCatalog.defaultPreset
            if (!permissionHandPicked && !handled.permission.has(sessionId)) {
              const inheritedPermission = inheritedPermissionFor(workspace)
              if (inheritedPermission && inheritedPermission !== permCatalog.defaultPreset) {
                writes.push(
                  applyPermission(sessionId, inheritedPermission).then((written) => {
                    handled.permission.add(sessionId)
                    if (written && announcing) {
                      showNotice(permissionNotice(permissionLabel(inheritedPermission, permCatalog.names)))
                    }
                  }),
                )
              }
            }

            // ── 模型继承 ──
            const reusedModel =
              request && request.sessionId !== undefined ? modelOf(request.sessionId) : undefined
            const modelHandPicked = reusedModel !== undefined && !isDefaultModel(reusedModel)
            if (!modelHandPicked && !handled.model.has(sessionId)) {
              const inheritedModel = inheritedModelFor(workspace)
              if (inheritedModel && !isDefaultModel(inheritedModel)) {
                writes.push(
                  applyModel(sessionId, inheritedModel).then((written) => {
                    handled.model.add(sessionId)
                    if (written && announcing) {
                      showNotice(modelNotice(inheritedModel, modelCatalog.catalog))
                    }
                  }),
                )
              }
            }

            if (writes.length > 0) await Promise.all(writes)
            return result
          }
          let wrapped = false
          try {
            sessions.create = create
            wrapped = sessions.create === create
          } catch (error) {
            debug('sessions.create 不可写，只走回填路径', error)
          }
          if (!wrapped) debug('sessions.create 包装未生效，只走回填路径')

          // 诊断标记：页面控制台可确认插件已挂上、包装已生效（卸载时删除）。
          // 只读：不创建会话、不改状态。
          try {
            window.__dshWorkspaceMode = {
              active: true,
              package: PACKAGE_NAME,
              get wrapped() {
                return sessions.create === create
              },
              get createCalls() {
                return createCalls
              },
              get permissionWrites() {
                return permissionWrites
              },
              get modelWrites() {
                return modelWrites
              },
              /** 附加 Remote 命名空间是否接上了（权限/模型那一路的前置条件）。 */
              remotes: () => ({
                commands: typeof (remoteOf('commands') || {}).execute === 'function',
                permissionPresets: typeof (remoteOf('permissionPresets') || {}).catalog === 'function',
                session: typeof (remoteOf('session') || {}).selectModel === 'function',
              }),
              roster: () => ({
                ready: roster.ready,
                defaultId: roster.defaultId,
                ids: Array.from(roster.ids),
              }),
              permissions: () => ({
                ready: permCatalog.ready,
                defaultPreset: permCatalog.defaultPreset,
                values: Array.from(permCatalog.values),
              }),
              models: () => ({
                ready: modelCatalog.ready,
                defaultSelection: modelCatalog.defaultSelection,
                keys: Array.from(modelCatalog.keys),
              }),
              workspaces: () => {
                const state = workspaces.list.getSnapshot()
                return (state.items || []).map((item) => ({
                  workspaceId: item.workspaceId,
                  path: item.path,
                  title: item.title,
                  inherited: inheritedFor(item),
                  inheritedPermission: inheritedPermissionFor(item),
                  inheritedModel: inheritedModelFor(item),
                }))
              },
              preview: (request) => choose(request),
              /** 预览一次创建会落下的权限（不会真的写）。 */
              previewPermission: (request) => {
                const workspace = workspaceOf(request, workspaces.list.getSnapshot())
                if (!workspace) return undefined
                const listed = request && request.sessionId !== undefined ? permissionOf(request.sessionId) : undefined
                if (typeof listed === 'string') return listed
                return inheritedPermissionFor(workspace)
              },
              /** 预览一次创建会落下的模型（不会真的写）。 */
              previewModel: (request) => {
                const workspace = workspaceOf(request, workspaces.list.getSnapshot())
                if (!workspace) return undefined
                const listed = request && request.sessionId !== undefined ? modelOf(request.sessionId) : undefined
                if (listed && !isDefaultModel(listed)) return listed
                return inheritedModelFor(workspace)
              },
            }
          } catch (error) {
            debug('写诊断标记失败', error)
          }

          ctx.effect(() => () => {
            disposed = true
            // 卸载路径不抛错：HMR 替换整个 combo 时，任何一个 disposer 抛错都会
            // 冒到 Cordis 的 dispose 上，表现为一次无关的「会话打开失败」。
            try {
              if (sessions.create === create) sessions.create = originalCreate
            } catch (error) {
              debug('还原 sessions.create 失败', error)
            }
            try {
              delete window.__dshWorkspaceMode
            } catch (error) {
              debug('清诊断标记失败', error)
            }
            // 顺带清掉还挂着的提示条，避免卸载后残留。
            try {
              const host = typeof document === 'undefined' ? undefined : noticeHost(document)
              if (host && typeof host.remove === 'function') host.remove()
            } catch (error) {
              debug('清提示容器失败', error)
            }
          }, 'workspace-mode: restore session create')

          // ── 兜底：旧空白回填 ───────────────────────────────────────────────

          const backfill = () => {
            if (disposed) return
            const listState = sessions.list.getSnapshot()
            const workspaceState = workspaces.list.getSnapshot()
            const entry = Object.values(listState.byId).find(
              (row) => row.blank && ((row.retainedBy && row.retainedBy.mainView) || 0) > 0,
            )
            if (!entry || !entry.id) return
            const workspace =
              workspaceOf({ cwd: entry.cwd }, workspaceState) ||
              (Array.isArray(workspaceState.items)
                ? workspaceState.items.find(
                    (item) => Array.isArray(item.sessionIds) && item.sessionIds.indexOf(entry.id) !== -1,
                  )
                : undefined)
            if (!workspace) return

            // 模式：已经带着非默认值（用户手选，或本插件刚注入）就不动。
            // 回填本身的对象就是「已存在的空白」= 复用，按用户 2026-11-14 的规矩
            // 一律不弹提示（值会直接显示在 chip 上）。
            if (roster.ready && !handled.mode.has(entry.id)) {
              handled.mode.add(entry.id)
              const listed = presetOf(entry.id)
              if (!(typeof listed === 'string' && listed !== roster.defaultId)) {
                const inherited = inheritedFor(workspace)
                if (inherited && inherited !== roster.defaultId) {
                  presetsRemote.select(entry.id, inherited).catch((error) => debug('回填被拒', error))
                }
              }
            }

            // 权限：同一个判据——记录值不是全局默认才算用户手选过，
            // 否则（含宿主创建时写入的默认值）就补一次。
            if (OPTIONS.inheritPermissions && permCatalog.ready && !handled.permission.has(entry.id)) {
              handled.permission.add(entry.id)
              const listedPermission = permissionOf(entry.id)
              if (!(typeof listedPermission === 'string' && listedPermission !== permCatalog.defaultPreset)) {
                const inheritedPermission = inheritedPermissionFor(workspace)
                if (inheritedPermission && inheritedPermission !== permCatalog.defaultPreset) {
                  applyPermission(entry.id, inheritedPermission).catch((error) => debug('回填写权限失败', error))
                }
              }
            }

            // 模型：next 非空且不是默认 = 用户手选过；否则补一次。
            if (OPTIONS.inheritModels && modelCatalog.ready && !handled.model.has(entry.id)) {
              handled.model.add(entry.id)
              const listedModel = modelOf(entry.id)
              if (!(listedModel && !isDefaultModel(listedModel))) {
                const inheritedModel = inheritedModelFor(workspace)
                if (inheritedModel && !isDefaultModel(inheritedModel)) {
                  applyModel(entry.id, inheritedModel).catch((error) => debug('回填写模型失败', error))
                }
              }
            }
          }

          /**
           * 读一次 roster；读不到就保持未就绪（不继承）。
           */
          const loadRoster = () => {
            Promise.resolve()
              .then(() => presetsRemote.list())
              .then((result) => {
                if (disposed || !result || !result.ok) return
                const presets = (result.value && result.value.presets) || []
                const usable = presets.filter((preset) => !preset.broken)
                roster = {
                  ready: true,
                  defaultId: (presets.find((preset) => preset.isDefault) || {}).id,
                  ids: new Set(usable.map((preset) => preset.id)),
                  names: new Map(
                    usable
                      .filter((preset) => typeof preset.name === 'string' && preset.name !== '')
                      .map((preset) => [preset.id, preset.name]),
                  ),
                }
                backfill()
              })
              .catch((error) => debug('roster 读取失败', error))
          }

          /**
           * 读一次权限目录；读不到就保持未就绪（不继承权限）。
           *
           * 只读 Remote（`permissionPresets/catalog`），写要靠 `/permission`。
           * `defaultOptions` 是「能作为默认值」的子集，天然排除 `auto`
           * （需要活的自动审查集成）与 `custom`（不对应任何预设），正是我们要的
           * 候选集。
           */
          const loadPermissionCatalog = () => {
            const catalogRemote = remoteOf('permissionPresets')
            if (!catalogRemote || typeof catalogRemote.catalog !== 'function') {
              debug('remote.permissionPresets 不可用，跳过权限继承')
              return
            }
            Promise.resolve()
              .then(() => catalogRemote.catalog())
              .then((result) => {
                if (disposed || !result || !result.ok) return
                const catalog = result.value || {}
                const options = Array.isArray(catalog.defaultOptions) ? catalog.defaultOptions : []
                permCatalog = {
                  ready: true,
                  defaultPreset: typeof catalog.defaultPreset === 'string' ? catalog.defaultPreset : undefined,
                  values: new Set(options.map((option) => option.value)),
                  names: new Map(
                    options
                      .filter((option) => typeof option.name === 'string' && option.name !== '')
                      .map((option) => [option.value, option.name]),
                  ),
                }
                backfill()
              })
              .catch((error) => debug('权限目录读取失败', error))
          }

          /**
           * 读一次模型目录；读不到就保持未就绪（不继承模型）。
           */
          const loadModelCatalog = () => {
            const sessionRemote = remoteOf('session')
            if (!sessionRemote || typeof sessionRemote.modelCatalog !== 'function') {
              debug('remote.session.modelCatalog 不可用，跳过模型继承')
              return
            }
            Promise.resolve()
              .then(() => sessionRemote.modelCatalog())
              .then((result) => {
                if (disposed || !result || !result.ok) return
                const catalog = result.value || {}
                const groups = Array.isArray(catalog.groups) ? catalog.groups : []
                const keys = new Set()
                for (const group of groups) {
                  const models = Array.isArray(group && group.models) ? group.models : []
                  for (const model of models) {
                    if (group && typeof group.id === 'string' && typeof model.id === 'string') {
                      keys.add(`${group.id}\0${model.id}\0`)
                      const reasoning = model.reasoning
                      const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
                      for (const effort of efforts) {
                        if (effort && typeof effort.id === 'string' && effort.id !== '') {
                          keys.add(`${group.id}\0${model.id}\0${effort.id}`)
                        }
                      }
                    }
                  }
                }
                const defaultSelection = catalog.default && modelKey(catalog.default) !== '' ? catalog.default : undefined
                // 默认值也应可继承（虽然继承默认值本身是 no-op，但作为候选集成员是合理的）。
                if (defaultSelection) keys.add(modelKey(defaultSelection))
                modelCatalog = {
                  ready: true,
                  defaultSelection,
                  keys,
                  catalog,
                }
                backfill()
              })
              .catch((error) => debug('模型目录读取失败', error))
          }

          ctx.effect(() => {
            const offs = []
            const stop = sessions.list.subscribe(() => backfill())
            if (typeof stop === 'function') offs.push(stop)
            if (typeof ctx.on === 'function') {
              offs.push(
                ctx.on('connection/reset', () => {
                  loadRoster()
                  loadPermissionCatalog()
                  loadModelCatalog()
                  backfill()
                }),
              )
            }
            if (ctx.remote && typeof ctx.remote.$on === 'function') {
              offs.push(
                ctx.remote.$on('settings/document-updated', (namespace) => {
                  if (namespace === PRESET_SETTINGS_NS) loadRoster()
                }),
                ctx.remote.$on('permission-presets/catalog-changed', () => loadPermissionCatalog()),
                ctx.remote.$on('llm/models-updated', () => loadModelCatalog()),
                ctx.remote.$on('llm/adapters-updated', () => loadModelCatalog()),
              )
            }
            loadRoster()
            loadPermissionCatalog()
            loadModelCatalog()
            backfill()
            return () => {
              for (const off of offs) {
                try {
                  off()
                } catch (error) {
                  debug('退订失败', error)
                }
              }
            }
          }, 'workspace-mode: preset roster and backfill')
        },
        /** 探针入口：纯函数与纯 DOM 提示层，浏览器里不消费。 */
        __test: {
          pickInherited,
          collectSamples,
          collectPermissionSamples,
          collectModelSamples,
          workspaceOf,
          permissionLabel,
          presetLabel,
          modeNotice,
          permissionNotice,
          modelKey,
          sameModelSelection,
          modelDisplay,
          modelNotice,
          showNotice,
          OPTIONS,
          TOAST_HOLD_MS,
          TOAST_FADE_MS,
        },
      }
    },
  })
})()
