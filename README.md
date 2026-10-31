# 工作区模式继承（@dongasai/dsh-workspace-mode）

| 项 | 值 |
| --- | --- |
| 版本 | 0.1.0（M1） |
| 形态 | 纯 Client：Host 半边只有空 `apply()`，行为全在 `client.js` |
| 依赖 | 无：不 import 任何 Harness 包，不需要 React，零构建 |
| 生效 | 装进 profile 后刷新页面；Host 半边没有代码，不用重启 `dsh web` |

打开工作区、新会话窗口出现时，**模式控件（Agent 预设 chip）默认选中的是该工作区最近会话的模式**，而不是 profile 全局默认。

## 为什么

新会话窗口的模式来自「这个空白会话记录的预设」；空白会话创建时如果调用方没指定，就用 profile 全局默认。于是同一个 profile 下，写代码的工作区和造插件的工作区只能共用一个默认值。

本插件在**创建请求**里补上工作区自己的模式，所以 chip 第一帧显示的就是它，不是先显示默认再跳。

## 两条路径

### 1. 主路径：创建时补值（包装 `ctx.sessions.create`）

官方 Web 端新建会话只有一条链路：

```text
uiWorkspace.startSession / openWorkspace
  → connectBlank → createInWorkspace
  → ctx.sessions.create({ workspaceId, sessionId?, agentPreset? })
```

`ctx.sessions.create` 是公开契约（`ISessions.create`，注释写明「runs the named preset, or the Host default when none is named」）。插件在它外面包一层，请求没带 `agentPreset` 时按工作区算继承值补进去。

补值规则：

| 调用情况 | 处理 |
| --- | --- |
| 调用方显式给了 `agentPreset` | 原样透传（创造模式入口、自动指派等） |
| 目标目录不是注册工作区（含 Ungrouped） | 透传，用全局默认 |
| 复用已有空白，且它记录的模式 ≠ 全局默认 | 显式带上记录值，保留用户当时的选择 |
| 复用已有空白且记录 = 全局默认，或新建会话 | 继承值存在且 ≠ 默认时，注入继承值 |
| roster 未加载 / 无样本 / 继承值不在 roster（含 broken） | 透传 |

### 2. 兜底：旧空白回填

插件装上之前就存在的空白、以及重启时按记录恢复的默认空白，创建时注入管不到，所以保留一条回填：页面加载、连接重置、会话列表变化时，找当前 `blank && retainedBy.mainView > 0` 的会话，若它仍是全局默认且继承值不同，用官方同一条 `remote.agentPresets.select` 补一次。每个空白每页只补一次；用户手选过的不覆盖。

## 继承算法

```text
samples = workspace.sessionIds
  → 去掉空白 / 子代理 / 归档（默认排除）/ 无 agentPreset
  → 按 updatedAt 降序，取前 window 个
counts  = 各预设出现次数
winner  = 次数最多者；平票取其中最近的一个
若样本数 < minSamples，或 winner 不在 roster（含 broken）→ 不继承
```

`strategy: latest` 时直接取最近一个，不做多数票。

## 装法

推荐用 `plugin_manager` 的 `install_bundle`，target 指向本目录；它会写 profile 的 `dependencies` 与 `dsh.profile.bundles`。

手工方式：在 `~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"@dongasai/dsh-workspace-mode": "link:/data/ai/dsh/dsh_workspace_mode"`，再把包名加进 `dsh.profile.bundles`，然后在 profile 目录装依赖。

生效：`client.js` 刷新页面即换新（页面开着时 HMR 通常也会自己换上）；`package.json` / `cordis.patch.yml` 的改动要重启 `dsh web`。

## v1 常量

Client 半边的 boot 行只带 name（`dsh-client-modules` 的 `create()` 只传 `{ name }`），拿不到 profile 行的 config，所以判定参数先写成 `client.js` 里的常量：

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `window` | `5` | 参与多数票的最近会话数 |
| `strategy` | `'majority'` | 或 `'latest'` |
| `minSamples` | `1` | 少于这个样本数不继承 |
| `includeArchived` | `false` | 归档会话是否参与 |
| `excludePresets` | `[]` | 不参与继承的预设 id |

## 已知边界

| 边界 | 原因 / 代价 |
| --- | --- |
| 只在浏览器生效 | 纯 Client；CLI、桌面、其他客户端创建的新会话仍用全局默认 |
| 包装的是官方 Client 服务方法 | `ISessions.create` 是公开契约，但实例方法不是正式扩展点；卸载会还原，探针盯住透传与还原，上游大改要跟一次 |
| 首帧可能闪一下默认 | 创建响应先到、`projectionValues.agentPreset` 后到；会话本身从出生就是继承模式 |
| 旧空白要回填 | 插件装上之前存在的空白由兜底 `select` 补，chip 会跳一次 |
| 未选工作区的空白页仍显示全局默认 | 那时还不知道属于哪个工作区；工作区一选定、创建请求就会带上继承值 |
| 模式混用的工作区可能反复横跳 | `window` / `minSamples` / `excludePresets` 可调；平票取最近 |
| 与官方 staged 选择有窄窗口竞争 | 回填路径与官方 chip 同一条 Remote；「preset === 默认」门槛让手选通常先落盘 |

## 验证

```bash
node probe/probe.mjs
```

19 项断言：解析纯函数（多数票、平票、window、latest、minSamples、排除预设、roster 过滤、样本过滤、工作区识别）、创建补值六种情况、卸载还原、回填一次、用户手选不回填。

页面侧诊断：插件挂上后 `window.__dshWorkspaceMode` 为 `{ active: true }`，卸载即删除。

## 文件

| 文件 | 作用 |
| --- | --- |
| `client.js` | 浏览器半边：创建补值 + 旧空白回填 |
| `index.js` | Host 半边：空 `apply()` |
| `cordis.patch.yml` | 插入 `workspace-mode` 一行 |
| `probe/probe.mjs` | 探针（vm 跑 client.js + 假 ctx） |
| `icon.svg` | 插件图标 |
