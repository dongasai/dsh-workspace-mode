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
}
vm.runInNewContext(readFileSync(join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
assert.ok(plugin, 'client bundle 应注册工厂')
assert.equal(plugin.name, 'workspace-mode')

const { pickInherited, collectSamples, workspaceOf, OPTIONS } = plugin.__test

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 假 ctx + 可观察的 create / select。
 */
function harness({ presets, defaultId = 'standard' } = {}) {
  const calls = []
  const selects = []
  const listeners = []
  const listState = { byId: {}, ids: [] }
  const workspaceState = { items: [], archivedSessionIds: [] }
  const effects = []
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
  const ctx = {
    sessions,
    workspaces,
    remote: { agentPresets: presetsRemote, $on: () => () => {} },
    on: () => () => {},
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
      return disposer
    },
    dispose() {
      while (effects.length > 0) effects.pop()()
    },
  }
  return { ctx, sessions, calls, selects, listeners, listState, workspaceState, effects }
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
      projectionValues: { agentPreset: session.preset },
    }
    h.listState.ids.push(session.id)
  }
}

/** 塞一个当前空白会话（mainView 持有）。 */
function seedBlank(h, { id = 'b1', path = '/p', preset = 'standard' } = {}) {
  h.listState.byId[id] = {
    id,
    blank: true,
    updatedAt: 99,
    cwd: path,
    retainedBy: { mainView: 1 },
    projectionValues: { agentPreset: preset },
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

// ── 旧空白回填 ────────────────────────────────────────────────────────────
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
