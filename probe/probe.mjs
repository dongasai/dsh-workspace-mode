/**
 * 工作区模式继承 —— 探针。
 *
 * 不起浏览器：用 vm 跑 client.js，桩掉 `window.__ModuleLoader__` 拿插件对象，
 * 再用假 ctx（sessions / workspaces / remote.agentPresets）驱动两条路径。
 *
 * 覆盖：
 *   - 解析纯函数：多数票、平票取最近、window、latest、minSamples、排除预设、roster 过滤
 *   - 创建补值：新建、显式预设透传、复用空白保留用户选择、复用默认空白补继承、
 *     未知工作区、继承值等于默认、继承值不在 roster
 *   - 权限继承：写 `/permission`、等于全局默认不写、排除集、目录未就绪、复用空白不覆盖、
 *     完全权限照实继承、写失败不影响创建
 *   - 提示层：文案、3 秒停留后淡出移除、自动选模式/权限时真弹一条、显式传值与写失败不弹
 *   - 卸载还原
 *   - 旧空白回填只做一次、用户手选过的空白不回填
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let plugin
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(spec) {
        plugin = spec.factory()
      },
    },
  },
  console,
  // 真实定时器：默认让 client.js 的 `typeof setTimeout` 判定通过。
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
}
vm.runInNewContext(readFileSync(join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
assert.ok(plugin, 'client bundle 应注册工厂')
assert.equal(plugin.name, 'workspace-mode')

const {
  pickInherited,
  collectSamples,
  collectPermissionSamples,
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
  collectModelSamples,
} = plugin.__test

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 假 ctx + 可观察的 create / select / 命令写入 / 模型写入。
 * @param options - `presets`（Agent 预设 roster）、`defaultId`、
 *   `permissionCatalog`（权限目录）、`modelCatalog`（模型目录）。
 */
function harness({ presets, defaultId = 'standard', permissionCatalog, modelCatalog } = {}) {
  const calls = []
  const selects = []
  const commands = []
  const modelSelects = []
  const listeners = []
  const listState = { byId: {}, ids: [] }
  const workspaceState = { items: [], archivedSessionIds: [] }
  const effects = []
  let commandOk = true
  let commandThrows = false
  let modelOk = true
  let modelThrows = false
  const sessions = {
    create(request) {
      calls.push(request)
      return Promise.resolve('created')
    },
    list: {
      getSnapshot: () => listState,
      subscribe(fn) {
        listeners.push(fn)
        return () => {
          const index = listeners.indexOf(fn)
          if (index !== -1) listeners.splice(index, 1)
        }
      },
    },
  }
  const workspaces = { list: { getSnapshot: () => workspaceState } }
  const presetsRemote = {
    list: async () => ({
      ok: true,
      value: {
        presets: presets || [
          { id: 'standard', isDefault: defaultId === 'standard' },
          { id: 'cordis', isDefault: defaultId === 'cordis' },
        ],
      },
    }),
    select: async (sessionId, presetId) => {
      selects.push([sessionId, presetId])
      return { ok: true, value: presetId }
    },
  }
  const defaultCatalog = {
    defaultPreset: 'workspace-write',
    defaultOptions: [
      { value: 'read-only', name: 'read-only' },
      { value: 'workspace-write', name: 'workspace-write' },
      { value: 'danger-full-access', name: 'danger-full-access' },
    ],
    options: [
      { value: 'read-only', name: 'read-only' },
      { value: 'workspace-write', name: 'workspace-write' },
      { value: 'danger-full-access', name: 'danger-full-access' },
      { value: 'auto', name: 'auto' },
    ],
  }
  const defaultModelCatalog = {
    default: { provider: 'p1', model: 'm1' },
    routableProviders: ['p1', 'p2'],
    groups: [
      { id: 'p1', name: 'Provider1', models: [{ id: 'm1', name: 'Model1' }, { id: 'm2', name: 'Model2' }] },
      { id: 'p2', name: 'Provider2', models: [{ id: 'm3', name: 'Model3' }] },
    ],
    failures: [],
  }
  const permissionRemote = {
    catalog: async () => ({ ok: true, value: permissionCatalog === undefined ? defaultCatalog : permissionCatalog }),
  }
  const commandsRemote = {
    execute: async (sessionId, line, attachments) => {
      commands.push([sessionId, line, attachments])
      if (commandThrows) throw new Error('boom')
      if (!commandOk) return { ok: false, error: { code: 'x', message: 'nope' } }
      return { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'preset' } } }
    },
  }
  const sessionRemote = {
    modelCatalog: async () => ({
      ok: true,
      value: modelCatalog === undefined ? defaultModelCatalog : modelCatalog,
    }),
    selectModel: async (request) => {
      // request 来自 vm realm，拷贝成主 realm 纯对象，避免 deepStrictEqual 原型不匹配。
      modelSelects.push(JSON.parse(JSON.stringify(request)))
      if (modelThrows) throw new Error('boom')
      if (!modelOk) return { ok: false, error: { code: 'x', message: 'nope' } }
      return { ok: true, value: { selected: { provider: request.provider, model: request.model } } }
    },
  }
  const ctx = {
    sessions,
    workspaces,
    remote: {
      agentPresets: presetsRemote,
      permissionPresets: permissionRemote,
      commands: commandsRemote,
      session: sessionRemote,
      $on: () => () => {},
    },
    on: () => () => {},
    /**
     * 真机里 `remote.<namespace>` 是 Cordis 服务，`ctx.get` 能在不声明 inject
     * 的情况下读到它；探针用同一份表来模拟，顺带给「命名空间没挂在 remote
     * 对象上」的用例留了开关。
     */
    get(name) {
      const services = {
        'remote.commands': commandsRemote,
        'remote.permissionPresets': permissionRemote,
        'remote.agentPresets': presetsRemote,
        'remote.session': sessionRemote,
      }
      return services[name]
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
      return disposer
    },
    dispose() {
      while (effects.length > 0) effects.pop()()
    },
  }
  return {
    ctx,
    sessions,
    calls,
    selects,
    commands,
    modelSelects,
    listeners,
    listState,
    workspaceState,
    effects,
    setCommandOk: (value) => {
      commandOk = value
    },
    setCommandThrows: (value) => {
      commandThrows = value
    },
    setModelOk: (value) => {
      modelOk = value
    },
    setModelThrows: (value) => {
      modelThrows = value
    },
  }
}

/** 往假状态里塞一个工作区与若干历史会话。 */
function seedWorkspace(h, { workspaceId = 'w1', path = '/p', sessions = [] } = {}) {
  h.workspaceState.items.push({ workspaceId, path, sessionIds: sessions.map((s) => s.id) })
  for (const session of sessions) {
    h.listState.byId[session.id] = {
      id: session.id,
      blank: false,
      origin: session.origin,
      updatedAt: session.updatedAt === undefined ? 1 : session.updatedAt,
      cwd: path,
      retainedBy: {},
      projectionValues: {
        agentPreset: session.preset,
        ...session.permission === undefined ? {} : { permissions: { currentValue: session.permission } },
        ...session.model === undefined
          ? {}
          : { modelSelection: { lastUsed: session.model, next: session.model } },
      },
    }
    h.listState.ids.push(session.id)
  }
}

/** 塞一个当前空白会话（默认 mainView 持有）。 */
function seedBlank(h, { id = 'b1', path = '/p', preset = 'standard', permission, model, retainedBy } = {}) {
  h.listState.byId[id] = {
    id,
    blank: true,
    updatedAt: 99,
    cwd: path,
    retainedBy: retainedBy === undefined ? { mainView: 1 } : retainedBy,
    projectionValues: {
      agentPreset: preset,
      ...permission === undefined ? {} : { permissions: { currentValue: permission } },
      ...model === undefined ? {} : { modelSelection: { lastUsed: model, next: model } },
    },
  }
  h.listState.ids.push(id)
}

const checks = []
function check(name, fn) {
  checks.push({ name, fn })
}

// ── 解析纯函数 ────────────────────────────────────────────────────────────
check('多数票', () => {
  const samples = [{ preset: 'a' }, { preset: 'b' }, { preset: 'a' }]
  assert.equal(pickInherited(samples), 'a')
})

check('平票取最近', () => {
  // 已按 updatedAt 降序：b 最近
  const samples = [{ preset: 'b' }, { preset: 'a' }, { preset: 'a' }, { preset: 'b' }]
  assert.equal(pickInherited(samples), 'b')
})

check('window 截断后统计', () => {
  const samples = [
    { preset: 'a' },
    { preset: 'b' },
    { preset: 'b' },
    { preset: 'b' },
    { preset: 'b' },
    { preset: 'b' },
  ]
  assert.equal(pickInherited(samples, { window: 5 }), 'b')
})

check('latest 只看最近一个', () => {
  const samples = [{ preset: 'a' }, { preset: 'b' }, { preset: 'b' }]
  assert.equal(pickInherited(samples, { strategy: 'latest' }), 'a')
})

check('minSamples 不足不继承', () => {
  assert.equal(pickInherited([{ preset: 'a' }], { minSamples: 2 }), undefined)
})

check('excludePresets 排除', () => {
  const samples = [{ preset: 'cordis' }, { preset: 'standard' }]
  assert.equal(pickInherited(samples, { excludePresets: ['cordis'] }), 'standard')
})

check('roster 里没有就不继承', () => {
  assert.equal(pickInherited([{ preset: 'ghost' }], { roster: new Set(['standard']) }), undefined)
})

check('collectSamples 过滤空白/子代理/归档/无预设', () => {
  const workspace = { sessionIds: ['s1', 's2', 's3', 's4', 's5'] }
  const listState = {
    byId: {
      s1: { id: 's1', blank: false, updatedAt: 5, projectionValues: { agentPreset: 'cordis' } },
      s2: { id: 's2', blank: true, updatedAt: 9, projectionValues: { agentPreset: 'standard' } },
      s3: { id: 's3', blank: false, origin: 'subagent', updatedAt: 8, projectionValues: { agentPreset: 'standard' } },
      s4: { id: 's4', blank: false, updatedAt: 7, projectionValues: {} },
      s5: { id: 's5', blank: false, updatedAt: 6, projectionValues: { agentPreset: 'standard' } },
    },
  }
  const samples = collectSamples(workspace, listState, new Set(['s5']), false)
  assert.deepEqual(Array.from(samples, (s) => s.id), ['s1'])
})

check('workspaceOf 认 workspaceId 与 cwd（去尾斜杠）', () => {
  const state = { items: [{ workspaceId: 'w1', path: '/p/note', sessionIds: [] }] }
  assert.equal(workspaceOf({ workspaceId: 'w1' }, state).workspaceId, 'w1')
  assert.equal(workspaceOf({ cwd: '/p/note/' }, state).workspaceId, 'w1')
  assert.equal(workspaceOf({ cwd: '/p/other' }, state), undefined)
})

// ── 创建补值 ──────────────────────────────────────────────────────────────
check('新建会话补继承值', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', updatedAt: 2 }, { id: 's2', preset: 'standard', updatedAt: 1 }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(h.calls.at(-1).agentPreset, 'cordis')
})

check('显式预设透传', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', agentPreset: 'standard' })
  assert.equal(h.calls.at(-1).agentPreset, 'standard')
})

check('复用空白保留用户手选（非默认）', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  seedBlank(h, { id: 'b1', preset: 'cordis' })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.equal(h.calls.at(-1).agentPreset, 'cordis')
})

check('复用默认空白补继承值', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  seedBlank(h, { id: 'b1', preset: 'standard' })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.equal(h.calls.at(-1).agentPreset, 'cordis')
})

check('未知工作区透传', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'nope' })
  assert.equal(h.calls.at(-1).agentPreset, undefined)
})

check('继承值等于默认时不写', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'standard' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(h.calls.at(-1).agentPreset, undefined)
})

check('继承值不在 roster（broken）不写', async () => {
  const h = harness({
    presets: [
      { id: 'standard', isDefault: true },
      { id: 'cordis', broken: '无法加载' },
    ],
  })
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(h.calls.at(-1).agentPreset, undefined)
})

check('卸载还原 sessions.create', async () => {
  const h = harness()
  const original = h.sessions.create
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  plugin.apply(h.ctx)
  await tick()
  assert.notEqual(h.sessions.create, original)
  h.ctx.dispose()
  assert.equal(h.sessions.create, original)
})

// ── 权限继承 ──────────────────────────────────────────────────────────────
check('collectPermissionSamples 读 permissions.currentValue 并过滤', () => {
  const workspace = { sessionIds: ['s1', 's2', 's3', 's4'] }
  const listState = {
    byId: {
      s1: { id: 's1', blank: false, updatedAt: 4, projectionValues: { permissions: { currentValue: 'read-only' } } },
      s2: { id: 's2', blank: true, updatedAt: 9, projectionValues: { permissions: { currentValue: 'auto' } } },
      s3: { id: 's3', blank: false, origin: 'subagent', updatedAt: 8, projectionValues: { permissions: { currentValue: 'auto' } } },
      s4: { id: 's4', blank: false, updatedAt: 2, projectionValues: {} },
    },
  }
  const samples = collectPermissionSamples(workspace, listState, new Set(), false)
  assert.deepEqual(Array.from(samples, (s) => [s.id, s.preset]), [['s1', 'read-only']])
})

check('权限标签与文案', () => {
  assert.equal(permissionLabel('workspace-write'), '工作区内修改')
  assert.equal(permissionLabel('danger-full-access'), '完全权限')
  assert.equal(permissionLabel('read-only'), '仅可查看')
  assert.equal(permissionLabel('auto'), '自动审查')
  assert.equal(permissionLabel('my-own', new Map([['my-own', '我的档']])), '我的档')
  assert.equal(permissionNotice('工作区内修改'), '已经自动选择 工作区内修改权限')
  assert.equal(permissionNotice('完全权限'), '已经自动选择 完全权限')
})

check('模式标签与文案', () => {
  assert.equal(presetLabel('standard'), '标准模式')
  assert.equal(presetLabel('cordis'), '创造模式')
  assert.equal(presetLabel('custom-x', new Map([['custom-x', '我的模式']])), '我的模式')
  assert.equal(modeNotice('标准模式'), '已经自动选择 标准模式')
})

check('模型键、比较与文案', () => {
  assert.equal(modelKey({ provider: 'p1', model: 'm1' }), 'p1\0m1\0')
  assert.equal(modelKey({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }), 'p1\0m1\0high')
  assert.equal(modelKey(null), '')
  assert.equal(sameModelSelection({ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm1' }), true)
  assert.equal(sameModelSelection({ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }), false)
  const catalog = {
    groups: [
      { id: 'p1', name: 'Provider1', models: [{ id: 'm1', name: 'Model1' }] },
      { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'chat', name: 'DeepSeek Chat' }] },
    ],
  }
  assert.deepEqual(JSON.parse(JSON.stringify(modelDisplay({ provider: 'p1', model: 'm1' }, catalog))), { providerName: 'Provider1', modelName: 'Model1' })
  assert.deepEqual(JSON.parse(JSON.stringify(modelDisplay({ provider: 'deepseek-account', model: 'chat' }, catalog))), { providerName: 'DeepSeek 账号', modelName: 'DeepSeek Chat' })
  assert.equal(modelNotice({ provider: 'p1', model: 'm1' }, catalog), '已经自动选择 模型供应商Provider1，模型Model1')
})

check('collectModelSamples 只取 next 且过滤空白/子代理/归档', () => {
  const workspace = { sessionIds: ['s1', 's2', 's3', 's4'] }
  const listState = {
    byId: {
      s1: { id: 's1', blank: false, updatedAt: 4, projectionValues: { modelSelection: { next: { provider: 'p1', model: 'm2' } } } },
      s2: { id: 's2', blank: true, updatedAt: 9, projectionValues: { modelSelection: { next: { provider: 'p1', model: 'm2' } } } },
      s3: { id: 's3', blank: false, origin: 'subagent', updatedAt: 8, projectionValues: { modelSelection: { next: { provider: 'p1', model: 'm2' } } } },
      s4: { id: 's4', blank: false, updatedAt: 2, projectionValues: { modelSelection: { next: null, lastUsed: { provider: 'p1', model: 'm1' } } } },
    },
  }
  const samples = collectModelSamples(workspace, listState, new Set(), false)
  assert.deepEqual(Array.from(samples, (s) => [s.id, s.preset]), [['s1', 'p1\0m2\0']])
})

check('新建会话写 /permission 继承值', async () => {
  const h = harness()
  seedWorkspace(h, {
    sessions: [
      { id: 's1', preset: 'cordis', permission: 'read-only', updatedAt: 2 },
      { id: 's2', preset: 'cordis', permission: 'read-only', updatedAt: 1 },
    ],
  })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
  assert.equal(h.commands[0][0], 'created')
})

check('权限继承值等于全局默认时不写', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'workspace-write' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands, [])
})

check('权限继承走多数票（不是取最近）', async () => {
  const h = harness()
  seedWorkspace(h, {
    sessions: [
      { id: 's1', permission: 'read-only', updatedAt: 3 },
      { id: 's2', permission: 'danger-full-access', updatedAt: 2 },
      { id: 's3', permission: 'danger-full-access', updatedAt: 1 },
    ],
  })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission danger-full-access'])
})

check('完全权限照实继承（用户要求，不额外拦）', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', permission: 'danger-full-access' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission danger-full-access'])
})

check('excludePermissions 能挡掉高危档', async () => {
  const previous = OPTIONS.excludePermissions
  OPTIONS.excludePermissions = ['danger-full-access']
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', permission: 'danger-full-access' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(h.commands, [])
  } finally {
    OPTIONS.excludePermissions = previous
  }
})

check('auto 不在候选集（目录 defaultOptions 不含它）', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', permission: 'auto' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands, [])
})

check('权限目录未就绪（读不到）就不写', async () => {
  const h = harness({ permissionCatalog: null })
  seedWorkspace(h, { sessions: [{ id: 's1', permission: 'read-only' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands, [])
})

check('复用空白手选过权限不覆盖', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  seedBlank(h, { id: 'b1', preset: 'cordis', permission: 'read-only' })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.deepEqual(h.commands, [])
})

check('复用空白手选过的高危权限也不被继承值覆盖', async () => {
  const h = harness()
  // 工作区多数票是 read-only，但用户在这个空白里手选了完全权限——必须保留。
  seedWorkspace(h, {
    sessions: [
      { id: 's1', preset: 'cordis', permission: 'read-only', updatedAt: 3 },
      { id: 's2', preset: 'cordis', permission: 'read-only', updatedAt: 2 },
    ],
  })
  // retainedBy 留空：跳过兜底路径，确保测的是主路径的判据。
  seedBlank(h, { id: 'b1', preset: 'cordis', permission: 'danger-full-access', retainedBy: {} })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.deepEqual(h.commands, [])
})

check('复用空白权限停在全局默认时补继承值', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  // 宿主创建空白时就把全局默认写进投影了，这不是用户的选择。
  seedBlank(h, { id: 'b1', preset: 'cordis', permission: 'workspace-write' })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
})

check('写命令失败不影响创建返回', async () => {
  const h = harness()
  h.setCommandOk(false)
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  plugin.apply(h.ctx)
  await tick()
  const result = await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(result, 'created')
})

check('写命令抛错也不影响创建返回', async () => {
  const h = harness()
  h.setCommandThrows(true)
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  plugin.apply(h.ctx)
  await tick()
  const result = await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(result, 'created')
})

check('没有 remote.commands 时跳过权限继承', async () => {
  const h = harness()
  delete h.ctx.remote.commands
  h.ctx.get = () => undefined
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  plugin.apply(h.ctx)
  await tick()
  const result = await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(result, 'created')
  assert.equal(h.calls.at(-1).agentPreset, 'cordis')
})

check('ctx.get 缺失时回退到 ctx.remote 命名空间（老 ctx 也接得上）', async () => {
  const h = harness()
  delete h.ctx.get
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
})

check('inheritPermissions=false 关掉整条权限路径', async () => {
  const previous = OPTIONS.inheritPermissions
  OPTIONS.inheritPermissions = false
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', permission: 'read-only' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(h.commands, [])
  } finally {
    OPTIONS.inheritPermissions = previous
  }
})

// ── 模型继承 ──────────────────────────────────────────────────────────────
check('新建会话写 selectModel 继承值', async () => {
  const h = harness()
  seedWorkspace(h, {
    sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }],
  })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.modelSelects, [{ sessionId: 'created', provider: 'p1', model: 'm2' }])
})

check('模型继承值等于全局默认时不写', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm1' } }] })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1' })
  assert.deepEqual(h.modelSelects, [])
})

check('复用空白手选过模型不覆盖', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  seedBlank(h, { id: 'b1', preset: 'cordis', model: { provider: 'p2', model: 'm3' } })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.deepEqual(h.modelSelects, [])
})

check('复用空白模型停在全局默认时补继承值', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  seedBlank(h, { id: 'b1', preset: 'cordis', model: { provider: 'p1', model: 'm1' } })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.deepEqual(h.modelSelects, [{ sessionId: 'b1', provider: 'p1', model: 'm2' }])
})

check('模型写入失败不影响创建返回', async () => {
  const h = harness()
  h.setModelOk(false)
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  plugin.apply(h.ctx)
  await tick()
  const result = await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(result, 'created')
})

check('没有 remote.session.selectModel 时跳过模型继承', async () => {
  const h = harness()
  delete h.ctx.remote.session
  h.ctx.get = (name) => {
    const services = {
      'remote.commands': h.ctx.remote.commands,
      'remote.permissionPresets': h.ctx.remote.permissionPresets,
      'remote.agentPresets': h.ctx.remote.agentPresets,
    }
    return services[name]
  }
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  plugin.apply(h.ctx)
  await tick()
  const result = await h.sessions.create({ workspaceId: 'w1' })
  assert.equal(result, 'created')
  assert.deepEqual(h.modelSelects, [])
})

check('inheritModels=false 关掉整条模型路径', async () => {
  const previous = OPTIONS.inheritModels
  OPTIONS.inheritModels = false
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', model: { provider: 'p1', model: 'm2' } }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(h.modelSelects, [])
  } finally {
    OPTIONS.inheritModels = previous
  }
})

// ── 提示层 ────────────────────────────────────────────────────────────────
/**
 * 最小 DOM 桩：够 noticeHost / showNotice 用（createElement、body、getElementById、
 * remove、removeChild、childNodes）。
 */
function fakeDom() {
  const created = []
  const make = (tag) => {
    const node = {
      tagName: tag,
      id: '',
      style: {},
      textContent: '',
      childNodes: [],
      parent: null,
      setAttribute() {},
      appendChild(child) {
        child.parent = node
        node.childNodes.push(child)
        return child
      },
      removeChild(child) {
        const index = node.childNodes.indexOf(child)
        if (index !== -1) node.childNodes.splice(index, 1)
        child.parent = null
        return child
      },
      remove() {
        if (node.parent) node.parent.removeChild(node)
      },
    }
    created.push(node)
    return node
  }
  const document = {
    createElement: make,
    body: make('body'),
    /** 真实 DOM 按 id 找；桩里也要这样，否则每次提示都会再建一个容器。 */
    getElementById(id) {
      const walk = (node) => {
        if (node.id === id) return node
        for (const child of node.childNodes) {
          const found = walk(child)
          if (found) return found
        }
        return undefined
      }
      return walk(document.body)
    },
  }
  return { document, created }
}

check('提示时长就是 3 秒 + 1 秒（用户明确要求）', () => {
  assert.equal(TOAST_HOLD_MS, 3000)
  assert.equal(TOAST_FADE_MS, 1000)
})

check('showNotice 建容器、写入文案、3 秒后淡出移除', async () => {
  const { document } = fakeDom()
  const timers = []
  const later = (fn, ms) => {
    timers.push({ fn, ms })
    return timers.length
  }
  const row = showNotice('已经自动选择 完全权限', { document, setTimeout: later })
  assert.ok(row, '应返回提示元素')
  assert.equal(row.textContent, '已经自动选择 完全权限')
  assert.equal(document.body.childNodes.length, 1)
  const host = document.body.childNodes[0]
  assert.equal(host.id, 'dsh-workspace-mode-notices')
  assert.equal(host.childNodes.length, 1)
  // 第一个定时器：下一帧提透明度。
  assert.equal(timers[0].ms, 0)
  timers[0].fn()
  assert.equal(row.style.opacity, '1')
  // 第二个定时器：持满后开始淡出。
  assert.equal(timers[1].ms, TOAST_HOLD_MS)
  timers[1].fn()
  assert.equal(row.style.opacity, '0')
  // 第三个定时器：淡出结束移除行，容器空了就一起移除。
  assert.equal(timers[2].ms, TOAST_FADE_MS)
  timers[2].fn()
  assert.equal(host.childNodes.length, 0)
  assert.equal(document.body.childNodes.length, 0)
})

check('showNotice 无 DOM 时静默返回 undefined', () => {
  assert.equal(showNotice('已经自动选择 标准模式', {}), undefined)
})

/**
 * 把假 DOM 挂到 vm 沙箱的全局上，让 client.js 里的 `document` 真的能建节点。
 *
 * vm 上下文与 sandbox 对象是活绑定的：加载之后再塞全局属性，client.js 里的
 * `typeof document` 判定就能看到。
 * @returns `{ document, rows, stop }`：`rows` 是当前所有提示条文本。
 */
function installDom() {
  const { document } = fakeDom()
  const previousDocument = sandbox.document
  const previousSetTimeout = sandbox.setTimeout
  const timers = []
  sandbox.document = document
  // 定时器改成排队，由用例自己推进：断言只看「弹了哪几条」。
  sandbox.setTimeout = (fn, ms) => {
    timers.push({ fn, ms })
    return timers.length
  }
  return {
    document,
    timers,
    rows: () => {
      const host = document.body.childNodes[0]
      return host ? host.childNodes.map((node) => node.textContent) : []
    },
    /** 把排队的定时器全跑掉（含它们再排的）。 */
    flush: () => {
      while (timers.length > 0) {
        const timer = timers.shift()
        timer.fn()
      }
    },
    stop: () => {
      sandbox.document = previousDocument
      sandbox.setTimeout = previousSetTimeout
    },
  }
}

check('自动选模式时弹出「已经自动选择 创造模式」', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(dom.rows(), ['已经自动选择 创造模式'])
  } finally {
    dom.stop()
  }
})

check('显式传模式时不弹提示', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1', agentPreset: 'standard' })
    assert.deepEqual(dom.rows(), [])
  } finally {
    dom.stop()
  }
})

check('写权限成功时弹出「已经自动选择 工作区内修改权限」', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(dom.rows(), ['已经自动选择 创造模式', '已经自动选择 仅可查看权限'])
  } finally {
    dom.stop()
  }
})

check('复用空白补继承值时也不弹提示（用户 2026-11-14 决定）', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
    // 复用默认空白：模式会从 standard 变成 cordis，权限会从默认写成 read-only，
    // 真机上这两步都会发生 —— 但值的变化不提示，只有新出生的会话才提示。
    seedBlank(h, { id: 'b1', preset: 'standard', permission: 'workspace-write', retainedBy: {} })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
    assert.equal(h.calls.at(-1).agentPreset, 'cordis')
    assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
    assert.deepEqual(dom.rows(), [])
  } finally {
    dom.stop()
  }
})

check('新建会话照常弹提示（对照组，防止上面的过滤写宽）', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(dom.rows(), ['已经自动选择 创造模式', '已经自动选择 仅可查看权限'])
  } finally {
    dom.stop()
  }
})

check('写权限失败时不弹权限提示', async () => {
  const dom = installDom()
  try {
    const h = harness()
    h.setCommandOk(false)
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(dom.rows(), ['已经自动选择 创造模式'])
  } finally {
    dom.stop()
  }
})

check('自动选模型时弹出「已经自动选择 模型供应商xxx，模型xxx」', async () => {
  const dom = installDom()
  try {
    const h = harness()
    seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
    plugin.apply(h.ctx)
    await tick()
    await h.sessions.create({ workspaceId: 'w1' })
    assert.deepEqual(dom.rows(), ['已经自动选择 创造模式', '已经自动选择 模型供应商Provider1，模型Model2'])
  } finally {
    dom.stop()
  }
})

check('旧空白回填同时补模式与权限（手选过权限就不动）', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  seedBlank(h, { id: 'b1', preset: 'standard', permission: 'read-only' })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  assert.deepEqual(h.selects, [['b1', 'cordis']])
  // 权限已是非默认的具体值 → 视为手选，不回填。
  assert.deepEqual(h.commands, [])
})

check('旧空白权限停在全局默认时回填权限', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  seedBlank(h, { id: 'b1', preset: 'standard', permission: 'workspace-write' })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  await tick()
  assert.deepEqual(h.selects, [['b1', 'cordis']])
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
})

check('旧空白没有权限投影时也回填权限', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  seedBlank(h, { id: 'b1', preset: 'standard' })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  await tick()
  assert.deepEqual(h.selects, [['b1', 'cordis']])
  assert.deepEqual(h.commands.map((c) => c[1]), ['/permission read-only'])
})


check('旧空白回填一次', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  seedBlank(h, { id: 'b1', preset: 'standard' })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  assert.deepEqual(h.selects, [['b1', 'cordis']])
  for (const fn of h.listeners) fn()
  await tick()
  assert.equal(h.selects.length, 1)
})

check('用户手选过的空白不回填', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis' }] })
  seedBlank(h, { id: 'b1', preset: 'cordis' })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  assert.deepEqual(h.selects, [])
})

check('主路径写过之后不再重复写同一条 /permission', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', permission: 'read-only' }] })
  // 空白记录的权限 = 全局默认，所以主路径会补；补完再走一次创建不该重复发。
  // retainedBy 留空：别让兜底路径先替它写上，否则测不到主路径自己的去重。
  seedBlank(h, { id: 'b1', preset: 'cordis', permission: 'workspace-write', retainedBy: {} })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.equal(h.commands.length, 1, `期望只写一次，实际 ${h.commands.length} 次`)
})

check('旧空白模型停在全局默认时回填模型', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  seedBlank(h, { id: 'b1', preset: 'standard', model: { provider: 'p1', model: 'm1' } })
  plugin.apply(h.ctx)
  await tick()
  await tick()
  await tick()
  assert.deepEqual(h.modelSelects, [{ sessionId: 'b1', provider: 'p1', model: 'm2' }])
})

check('主路径写过之后不再重复写同一条 selectModel', async () => {
  const h = harness()
  seedWorkspace(h, { sessions: [{ id: 's1', preset: 'cordis', model: { provider: 'p1', model: 'm2' } }] })
  seedBlank(h, { id: 'b1', preset: 'cordis', model: { provider: 'p1', model: 'm1' }, retainedBy: {} })
  plugin.apply(h.ctx)
  await tick()
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  await h.sessions.create({ workspaceId: 'w1', sessionId: 'b1' })
  assert.equal(h.modelSelects.length, 1, `期望只写一次，实际 ${h.modelSelects.length} 次`)
})

// ── 跑 ────────────────────────────────────────────────────────────────────
let failed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

console.log(`\n${checks.length - failed}/${checks.length} 通过`)
if (failed > 0) process.exit(1)
