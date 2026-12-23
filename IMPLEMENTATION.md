# 工作区模式继承 — 实现说明

本文只回答**为什么这么实现**：官方接口缺什么、四条写入路径怎么分工、哪些方案被否掉。
装法、界面、排错与验证在 [README.md](README.md)；给 agent 的硬约束在 [AGENTS.md](AGENTS.md)。

## 问题

### 官方默认值来自 profile，不是一个工作区

新建会话窗口的模式、权限与模型都来自「这个空白会话记录的投影」。空白会话创建时如果调用方没指定，就用 profile 全局默认。于是同一个 profile 下，写代码的工作区和造插件的工作区只能共用一个默认值；权限尤其明显——一个工作区要放开到完全权限，另一个只想让看，却每次都得手动切。

本插件在客户端补一层：按**该工作区最近会话**算默认值，在新会话出现时自动带上。它不修改 profile 默认，也不修改历史会话。

### 为什么是纯 Client

三项继承只影响浏览器里新建会话的默认值，Host 不需要状态、路由或工具。`index.js` 只保留一个空 `apply()` 作为可挂载入口；全部逻辑在 `client.js` 里，零依赖、零构建，刷新页面即可换新。

加 Host 路由或设置接口不是不能做，但会让「装完刷新就行」变成「必须重启」，而 v1 的参数又很少，先固定成 `client.js` 里的 `OPTIONS` 更简单。

## 四条写入路径

### 1. 模式：创建时补 `agentPreset`

官方 Web 端新建会话只有一条链路：

```text
uiWorkspace.startSession / openWorkspace
  → connectBlank → createInWorkspace
  → ctx.sessions.create({ workspaceId, sessionId?, agentPreset? })
```

`ctx.sessions.create` 是公开契约（`ISessions.create`，注释写明「runs the named preset, or the Host default when none is named」）。插件在它外面包一层：请求没带 `agentPreset` 时，按工作区算继承值补进去。

模式进的是**创建请求**，所以 chip 第一帧显示的就是继承值，不存在「先默认再跳」。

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

## 提示层为什么是手搓 DOM

官方 Toast 组件（`@deepseek-ai/dsh-client-ui-primitives`）是平台 seed 模块，插件零构建的身份拿不到它，所以提示层用纯 DOM 实现，不引 React、不新增构建步骤。视觉按官方取值，全部走 `dsw` 令牌：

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

## 被否掉的方案与约束

| 方案 | 为什么不采用 |
| --- | --- |
| 注册 `conversation.hero.agentPreset` 槽位做自定义 chip | 单槽、官方已占，自注册即影子 UI；只包装创建请求就够了 |
| Host 路由 / 设置命名空间做配置 UI | v1 只有少量判定参数；加 Host 半边会打破「纯 Client、刷新即用」 |
| 把权限塞进 `sessions.create` 请求 | 官方请求结构没有这个字段，客户端不能改协议 |
| 用「值是具体的」判断是否用户手选 | 宿主 `pinInitialPermission` 在创建时就写入全局默认，拿「具体」当判据会永远不继承 |
| 给 `remote.commands` / `remote.permissionPresets` 加进 `inject` | Cordis 的 `inject` 是硬依赖，缺一个服务会让整个插件挂起；改为 `ctx.get('remote.<ns>', false)` 按能力降级 |
| 卸载后继续保留补值 | 卸载时还原 `sessions.create`、删诊断标记、清提示容器，各包一层 try |

补充约束：不提供模型工具；不改观察状态；不覆盖用户手选；显式 `agentPreset` 一律透传。

## 相关文件

| 文件 | 关系 |
| --- | --- |
| [README.md](README.md) | 怎么用：装、配、界面、排错、验证、边界 |
| [AGENTS.md](AGENTS.md) | 给 agent 的风格、约束与改动连带项 |
| [client.js](client.js) | 浏览器半边全部实现 |
| [index.js](index.js) | Host 半边，只有空 `apply()` |
| [probe/probe.mjs](probe/probe.mjs) | 62 项探针 |
