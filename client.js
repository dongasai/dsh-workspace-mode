/**
 * @module @dongasai/dsh-workspace-mode/client
 *
 * **工作区模式继承 —— 浏览器半边**
 *
 * 目标：打开工作区、新会话窗口出现时，模式控件（Agent 预设 chip）默认选中的是
 * 该工作区最近会话用的模式，而不是 profile 全局默认。
 *
 * 两条路径：
 *
 * 1. **主路径：包装 `ctx.sessions.create`。** 官方 Web 端新建会话只有这一条链路：
 *    `uiWorkspace.startSession/openWorkspace → connectBlank → createInWorkspace →
 *    ctx.sessions.create({ workspaceId, sessionId?, agentPreset? })`。
 *    请求里没带 `agentPreset` 时补上继承值，空白会话从出生就是继承模式，
 *    chip 第一帧显示的就是它，不存在「先默认再跳」。
 * 2. **兜底：旧空白回填。** 插件装上之前就存在的空白、以及重启时按记录恢复的
 *    默认空白，创建时注入管不到，用官方同一条 `remote.agentPresets.select`
 *    补一次（每个 blank 每页一次）。
 *
 * 约束：
 *
 * - 不碰 `conversation.hero.agentPreset` 槽位（单槽、官方已占，自注册即影子 UI）。
 * - 显式传了 `agentPreset` 的调用方一律透传（创造模式入口、自动指派等）。
 * - 用户在工作区里手选过模式的空白，复用时保留记录值，不覆盖。
 * - 卸载时还原 `create`；探针覆盖透传、还原与回填次数。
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
        inject: ['sessions', 'workspaces', 'remote', 'remote.agentPresets'],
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

          let disposed = false
          /** roster 快照：默认预设 id 与可用集合（broken 的不参与继承）。 */
          let roster = { ready: false, defaultId: undefined, ids: new Set() }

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
          const create = (request) => {
            createCalls += 1
            return originalCreate.call(sessions, choose(request))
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
              roster: () => ({
                ready: roster.ready,
                defaultId: roster.defaultId,
                ids: Array.from(roster.ids),
              }),
              workspaces: () => {
                const state = workspaces.list.getSnapshot()
                return (state.items || []).map((item) => ({
                  workspaceId: item.workspaceId,
                  path: item.path,
                  title: item.title,
                  inherited: inheritedFor(item),
                }))
              },
              preview: (request) => choose(request),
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
          }, 'workspace-mode: restore session create')

          // ── 兜底：旧空白回填 ───────────────────────────────────────────────
          const handled = new Set()

          const backfill = () => {
            if (disposed || !roster.ready) return
            const listState = sessions.list.getSnapshot()
            const workspaceState = workspaces.list.getSnapshot()
            const entry = Object.values(listState.byId).find(
              (row) => row.blank && ((row.retainedBy && row.retainedBy.mainView) || 0) > 0,
            )
            if (!entry || handled.has(entry.id)) return
            handled.add(entry.id)
            const listed = presetOf(entry.id)
            // 已经带着非默认模式（用户手选，或本插件刚注入）就不动。
            if (typeof listed === 'string' && listed !== roster.defaultId) return
            const workspace =
              workspaceOf({ cwd: entry.cwd }, workspaceState) ||
              (Array.isArray(workspaceState.items)
                ? workspaceState.items.find(
                    (item) => Array.isArray(item.sessionIds) && item.sessionIds.indexOf(entry.id) !== -1,
                  )
                : undefined)
            if (!workspace) return
            const inherited = inheritedFor(workspace)
            if (!inherited || inherited === roster.defaultId) return
            presetsRemote.select(entry.id, inherited).catch((error) => debug('回填被拒', error))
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
                }
                backfill()
              })
              .catch((error) => debug('roster 读取失败', error))
          }

          ctx.effect(() => {
            const offs = []
            const stop = sessions.list.subscribe(() => backfill())
            if (typeof stop === 'function') offs.push(stop)
            if (typeof ctx.on === 'function') {
              offs.push(
                ctx.on('connection/reset', () => {
                  loadRoster()
                  backfill()
                }),
              )
            }
            if (ctx.remote && typeof ctx.remote.$on === 'function') {
              offs.push(
                ctx.remote.$on('settings/document-updated', (namespace) => {
                  if (namespace === PRESET_SETTINGS_NS) loadRoster()
                }),
              )
            }
            loadRoster()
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
        /** 探针入口：纯函数，浏览器里不消费。 */
        __test: { pickInherited, collectSamples, workspaceOf, OPTIONS },
      }
    },
  })
})()
