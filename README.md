# 工作区模式继承（@dongasai/dsh-workspace-mode）

| 项 | 值 |
| --- | --- |
| 版本 | 0.3.0（M3：模式 + 权限 + 模型） |
| 形态 | 纯 Client：Host 半边只有空 `apply()`，行为全在 `client.js` |
| 依赖 | 无：不 import 任何 Harness 包，不需要 React，零构建 |
| 生效 | 装进 profile 后刷新页面；Host 半边没有代码，不用重启 `dsh web` |

打开工作区、新会话窗口出现时，**模式控件（Agent 预设 chip）、权限控件（权限 chip）与模型控件默认选中的是该工作区最近会话用的值**，而不是 profile 全局默认。

每自动选一次，顶部会弹一行 3 秒提示：`已经自动选择 创造模式`、`已经自动选择 完全权限`、`已经自动选择 模型供应商Provider1，模型Model2`。

**提示只给新建会话**：请求里带 `sessionId` 就是复用已有空白，那种情况下 chip 上早就显示着值，一律不弹。复用空白真被补了继承值（如记录还是全局默认）也不弹——这是 2026-11-14 与用户的约定。

> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 为什么

新会话窗口的模式与权限都来自「这个空白会话记录的投影」；空白会话创建时如果调用方没指定，就用 profile 全局默认。于是同一个 profile 下，写代码的工作区和造插件的工作区只能共用一个默认值——尤其是权限，每个工作区里干的活儿不一样（有的要放开到完全权限，有的只想让看），却被迫每次都手动切。

## 四条路径

### 1. 主路径：创建时补模式（包装 `ctx.sessions.create`）

官方 Web 端新建会话只有一条链路：

```text
uiWorkspace.startSession / openWorkspace
  → connectBlank → createInWorkspace
  → ctx.sessions.create({ workspaceId, sessionId?, agentPreset? })
```

`ctx.sessions.create` 是公开契约（`ISessions.create`，注释写明「runs the named preset, or the Host default when none is named」）。插件在它外面包一层，请求没带 `agentPreset` 时按工作区算继承值补进去。模式进的是**创建请求**，所以 chip 第一帧显示的就是它，不是先显示默认再跳。

补值规则：

| 调用情况 | 处理 |
| --- | --- |
| 调用方显式给了 `agentPreset` | 原样透传（创造模式入口、自动指派等），不提示 |
| 目标目录不是注册工作区（含 Ungrouped） | 透传，用全局默认 |
| 复用已有空白，且它记录的模式 ≠ 全局默认 | 显式带上记录值，保留用户当时的选择；不提示（chip 本来就显示它） |
| 复用已有空白且记录 = 全局默认 | 继承值存在且 ≠ 默认时注入继承值；仍算复用，**不提示** |
| 新建会话 | 继承值存在且 ≠ 默认时注入继承值，并**提示** |
| roster 未加载 / 无样本 / 继承值不在 roster（含 broken） | 透传 |

### 2. 权限：创建返回后发 `/permission <name>`

`sessions.create` 的入参里**没有任何权限字段**（`SessionCreateRequest` 只有 `workspaceId` / `cwd` / `sessionId` / `agentPreset` 四个），纯客户端唯一的写入口是官方斜杠命令：

```text
ctx.remote.commands.execute(sessionId, '/permission workspace-write', [])
  → 宿主 apply() 追加 permission/preset + sandbox/mode + approval/policy
```

要点：

| 点 | 说明 |
| --- | --- |
| 时机 | 命令是 agent 作用域，必须等 `create` 兑现之后（agent 已物化）才能发 |
| 代价 | 权限 chip 可能先显示全局默认、随即变成继承值（模式没有这个闪烁）；所以插件 `await` 写完命令才把 `create` 兑现给调用方，缩短这个窗口 |
| 判据 | 只对「当前值就是全局默认」的会话动手；复用空白且记录着非默认权限视为用户手选，不覆盖 |
| 候选集 | 取 `permissionPresets/catalog` 的 `defaultOptions`，天然排除 `auto`（需要活的自动审查集成）与 `custom`（不对应任何预设） |
| 失败 | 只记日志：会话已经建出来了，权限停在全局默认即可，绝不让创建翻车 |
| 日志 | 宿主会追加两条不可见日志（`command/run`、`command/done`）；权限开关真翻转时（完全权限）还会多一条 `user-approval` 收件箱消息 |
| 跳过确认 | 官方权限 chip 的 RiskConfirmation 是纯客户端 React 状态，走 `/permission` 天然不经过它 |

本插件**不替用户决定「能不能继承完全权限」**：`danger-full-access` 一样照实继承，只是会弹 `已经自动选择 完全权限`。真的想拦，把 `excludePermissions` 填上。

### 3. 模型：创建返回后调 `remote.session.selectModel`

模型同样不在 `sessions.create` 请求里，只能在 `create` 兑现后通过 session controller 的 `selectModel` remote 写入：

```text
ctx.remote.session.selectModel({ sessionId, provider, model, reasoningEffort? })
```

要点：

| 点 | 说明 |
| --- | --- |
| 时机 | `create` 兑现之后发；与权限写入并行等待，缩短 chip 闪烁窗口 |
| 判据 | `projectionValues.modelSelection.next` 非空且不等于目录默认值才算用户手选；否则补一次 |
| 候选集 | 取 `session/modelCatalog` 的可用模型键集合（含 reasoningEffort 变体），不可用模型不继承 |
| 失败 | 只记日志，不影响创建 |
| 提示 | 新建会话才弹：`已经自动选择 模型供应商xxx，模型xxx` |

### 4. 兜底：旧空白回填

插件装上之前就存在的空白、以及重启时按记录恢复的默认空白，创建时注入管不到，所以保留一条回填：页面加载、连接重置、会话列表变化、权限目录/模型目录变化时，找当前 `blank && retainedBy.mainView > 0` 的会话，模式用官方同一条 `remote.agentPresets.select`，权限用 `/permission`，模型用 `remote.session.selectModel`，各补一次。

- 每个空白每个路径每页只补一次（模式、权限、模型各一个 `handled` 集合：目录是独立异步读取，先后到达，共用一个集合会让先到的锁死后到的）。
- 记录值不是全局默认 = 用户手选过，不覆盖。
- 复用时若兜底已经写过，主路径不再重复发同一条命令。
- 回填静默：它改的正是「已存在的空白」= 复用，按规矩不弹提示（值直接体现在 chip 上）。

## 继承算法

模式、权限、模型共用同一份投票实现，只是样本字段不同（`agentPreset`、`permissions.currentValue`、`modelSelection.next`）：

```text
samples = workspace.sessionIds
  → 去掉空白 / 子代理 / 归档（默认排除）/ 缺该字段
  → 按 updatedAt 降序，取前 window 个
counts  = 各取值出现次数
winner  = 次数最多者；平票取其中最近的一个
若样本数 < minSamples，或 winner 不在候选集 → 不继承
```

候选集：模式用 roster（`agentPresets/list` 里非 `broken` 的 id），权限用 catalog 的 `defaultOptions`，模型用 `session/modelCatalog` 的可用模型键。

`strategy: latest` 时直接取最近一个，不做多数票。

## 提示层

纯 DOM 手搓，不引 React：官方 Toast 组件（`@deepseek-ai/dsh-client-ui-primitives`）是平台 seed 模块，插件零构建的身份拿不到它。视觉按官方取值，全部走 `dsw` 令牌：

| 项 | 值 |
| --- | --- |
| 位置 | `position: fixed`，`top: 40px`，水平居中，`z-index: 2147483001`（高过官方满屏透明 gate `2147483000`），`pointer-events: none` 不挡点击 |
| 背景 / 前景 | `--dsw-alias-toast-bg` / `--dsw-alias-toast-label`（深色主题自动跟随） |
| 圆角 / 阴影 | `--dsw-radius-lg` / `--dsw-shadow-lv3` |
| 字号 | `14px/22px`，与官方一致 |
| 时长 | `TOAST_HOLD_MS = 3000` 停留，再 `TOAST_FADE_MS = 1000` 淡出并移除 |
| 文案 | 模式 `已经自动选择 创造模式`；权限 `已经自动选择 工作区内修改权限`（标签自带「权限」二字时不重复，如 `已经自动选择 完全权限`） |
| 何时弹 | 只在**新建**会话时弹。复用已有空白（请求带 `sessionId`）一律不弹，即便插件真的补了继承值 |
| 失败 | 建会话不受影响：任何 DOM/定时器异常都吞掉 |

## 装法

从 npm 安装（推荐）：

```bash
dsh plugin --profile web add @dongasai/dsh-workspace-mode
```

从 GitHub 源码安装：

```bash
dsh plugin --profile web add github:dongasai/dsh-workspace-mode
```

开发时也可以直接用 `plugin_manager` 的 `install_bundle`，target 指向本目录；它会写 profile 的 `dependencies` 与 `dsh.profile.bundles`。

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
| `inheritPermissions` | `true` | 是否连带继承权限 |
| `excludePermissions` | `[]` | 不参与权限继承的取值（填 `danger-full-access` 即人工确认） |
| `inheritModels` | `true` | 是否连带继承模型 |
| `excludeModels` | `[]` | 不参与模型继承的取值，格式 `provider/model` |
| `TOAST_HOLD_MS` | `3000` | 提示停留毫秒 |
| `TOAST_FADE_MS` | `1000` | 提示淡出毫秒 |

## 已知边界

| 边界 | 原因 / 代价 |
| --- | --- |
| 只在浏览器生效 | 纯 Client；CLI、桌面、其他客户端创建的新会话仍用全局默认 |
| 包装的是官方 Client 服务方法 | `ISessions.create` 是公开契约，但实例方法不是正式扩展点；卸载会还原，探针盯住透传与还原，上游大改要跟一次 |
| 模式首帧可能闪一下默认 | 创建响应先到、`projectionValues.agentPreset` 后到；会话本身从出生就是继承模式 |
| 权限 chip 可能闪一下 | 权限只能创建后写，无法进请求；已用「等写完再兑现」把窗口压到一次往返 |
| 每次继承多两条日志 | `command/run`、`command/done` 由宿主命令执行器追加，聊天里不可见（`isVisibleChatNode` 会隐藏 `permission` 命令节点） |
| 完全权限可能进收件箱 | 权限开关真翻转时 `approval.setPolicy` 会追加一条 `user-approval` 消息；这是宿主的既定行为 |
| 旧空白要回填 | 插件装上之前存在的空白由兜底补，chip 会跳一次 |
| 未选工作区的空白页仍显示全局默认 | 那时还不知道属于哪个工作区；工作区一选定、创建请求就会带上继承值 |
| 模式/权限/模型混用的工作区可能反复横跳 | `window` / `minSamples` / `excludePresets` / `excludePermissions` / `excludeModels` 可调；平票取最近 |
| 与官方 staged 选择有窄窗口竞争 | 回填路径与官方 Remote 用同一条入口；「不是全局默认就不动手」的门槛让手选通常先落盘 |

## 验证

```bash
node probe/probe.mjs
```

62 项断言：

- 解析纯函数：多数票、平票取最近、window、latest、minSamples、排除预设、roster 过滤、样本过滤、工作区识别、权限样本过滤、模型样本过滤、中英文标签与文案
- 创建补值：新建、显式预设透传、复用空白保留用户选择、复用默认空白补继承、未知工作区、继承值等于默认、继承值不在 roster
- 权限继承：写 `/permission`、等于全局默认不写、多数票、完全权限照实继承、`excludePermissions` 拦截、`auto` 不在候选集、目录未就绪、复用空白不覆盖、复用默认空白补值、写失败/抛错不影响创建、没有 `remote.commands`、`ctx.get` 缺失时回退、`inheritPermissions=false`
- 模型继承：写 `selectModel`、等于全局默认不写、复用空白不覆盖、复用默认空白补值、写失败不影响创建、没有 `remote.session.selectModel`、`inheritModels=false`
- 提示层：时长常量（3 秒 + 1 秒）、DOM 建容器与淡出移除、无 DOM 静默、自动选模式/权限/模型真弹、显式传值与写失败不弹、复用空白补值时静默
- 回填与卸载：回填一次、手选过不回填、手选的高危权限不被覆盖、权限停在默认时回填、无权限投影时回填、主路径不重复写同一条命令、模型回填、主路径不重复写同一条 selectModel、卸载还原

页面侧诊断（只读，不改状态）：

```js
window.__dshWorkspaceMode
// active / wrapped / createCalls / permissionWrites / modelWrites
// remotes()            → commands / permissionPresets / session 是否接上
// roster() / permissions() / models()
// workspaces()         → 每个工作区的 inherited / inheritedPermission / inheritedModel
// preview(request)     → 这次创建会补成什么模式
// previewPermission(request)
// previewModel(request)
```

## 文件

| 文件 | 作用 |
| --- | --- |
| `client.js` | 浏览器半边：创建补模式 + 创建后写权限/模型 + 提示 + 旧空白回填 |
| `index.js` | Host 半边：空 `apply()` |
| `cordis.patch.yml` | 插入 `workspace-mode` 一行 |
| `probe/probe.mjs` | 探针（vm 跑 client.js + 假 ctx + 假 DOM，62 项） |
| `icon.svg` | 插件图标 |
</content>
