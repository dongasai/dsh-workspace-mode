# 工作区模式继承（@dongasai/dsh-workspace-mode）

| 项 | 值 |
| --- | --- |
| 版本 / npm | `0.4.0` / [`@dongasai/dsh-workspace-mode`](https://www.npmjs.com/package/@dongasai/dsh-workspace-mode) |
| 形态 | 纯 Client：Host 半边只有空 `apply()`，行为全在 `client.js` |
| 依赖 | 无：不 import 任何 Harness 包，不需要 React，零构建 |
| 运行环境 | DSH Web（`engines.dsh: >=0.3.0-rc.2 <0.5.0-0`） |
| 生效 | 改 `client.js` 后刷新页面；改 `package.json` / `cordis.patch.yml` 后重启 `dsh web` |

官方新建会话的模式、权限与模型默认都来自 profile 全局设置；同一个 profile 下，不同工作区只能共用一个默认值。本插件让**新会话窗口默认继承该工作区最近会话用过的 Agent 预设（模式）、权限预设与模型**。它只在浏览器端工作，不新增面板、Host 服务或模型工具。

| 文档 | 只写 | 不写 |
| --- | --- | --- |
| [README.md](README.md) | **怎么用**：装、配、界面、排错、验证、边界 | 设计取舍、给 agent 的约束 |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | **为什么**：四条写入路径、继承算法、被否掉的方案 | 装法与操作步骤 |
| [AGENTS.md](AGENTS.md) | **给 agent 的约束**：命令、硬规则、改动连带项 | 用户用法 |

> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 功能

- **新会话继承**：打开一个有历史会话的工作区，新建会话时模式 chip 默认选中该工作区最近会话的模式；权限 chip 与模型 chip 在会话创建后落到继承值。
- **保留手选**：复用已有空白时，记录里不是全局默认的模式、权限、模型视为用户手选，不覆盖。
- **自动提示**：新建会话自动选中某项时，顶部弹一条 3 秒提示（`已经自动选择 创造模式` / `已经自动选择 完全权限` / `已经自动选择 模型供应商…`）。
- **旧空白回填**：插件装上之前就存在的空白会话，在页面加载或相关目录变化时静默补齐；每一页每个空白每项只补一次。
- **可收紧规则**：可排除某些模式 / 权限 / 模型，或用 `latest` 策略只取最近一个会话。

**不提供**：不提供配置界面（v1 参数是 `client.js` 常量）；不提供模型工具或 Host 路由；不修改历史会话；只在浏览器客户端创建会话时生效。

## 快速开始

### 1. 装插件

#### 方式一：Web 界面（推荐）

DSH Web → 左侧栏**插件** → **添加插件** → 填入 `@dongasai/dsh-workspace-mode`（或本仓库的 git 地址 / 本地绝对路径）→ **安装** → 装完点**立即启用**。

仓库地址：https://github.com/dongasai/dsh-workspace-mode.git

- 「添加插件」接受：包名（可带版本）、Git 地址、压缩包、**本地绝对路径**。
- 装完不点**立即启用**，就只是「装着但没启用」。
- 侧栏这个「插件」页才能装和开关；**设置 → 内置插件**里的清单是只读的。

#### 方式二：命令行 · npm / git 源（分发）

```bash
# npm（推荐，当前 0.4.0）
dsh plugin --profile web add @dongasai/dsh-workspace-mode

# 钉 npm 版本
dsh plugin --profile web add @dongasai/dsh-workspace-mode@0.4.0

# GitHub 源码
dsh plugin --profile web add github:dongasai/dsh-workspace-mode
# 或
dsh plugin --profile web add git+https://github.com/dongasai/dsh-workspace-mode.git
# 钉 git 版本（URL 后加 #<tag>）
dsh plugin --profile web add github:dongasai/dsh-workspace-mode#0.4
```

`dsh plugin --profile <name> <pnpm args>` 把参数转发给该 profile 目录里的 pnpm。走 npm 或 git 装进来的是**副本**：之后改本仓库代码不影响已装的副本（想边改边用就走方式三）。

- `--profile` **必填**（不写直接报 `required option '--profile <name> not specified'`）。
- **必须带 `git+` 或 `github:` 前缀**。`git@github.com:owner/repo.git` 这种 scp 写法不会被认成 git spec，pnpm 会把它当路径，装出一条指向不存在目录的 `link:` 死链。
- **钉版本**：URL 后加 `#`，tag / 分支 / commit 都行；本仓库当前 tag 是 `0.4`，对应 `package.json` 的 `0.4.0`——不带 `#` 则跟 `main` 走，每次装到的都可能是新代码。
- 手动改 `~/.dsh/profiles/web/package.json` 时，只加 `dependencies` 不够，还要把包名加进 `dsh.profile.bundles`（否则装了不挂载）；`dsh plugin add` 会自动同时写两处。
- 本包没有任何构建步骤，`client.js` 是手写的浏览器 bundle，由 Host 直接读盘发出，不会遇到 pnpm 拦 `prepare` 的问题。

#### 方式三：命令行 · 本地目录（link，开发）

```bash
dsh plugin --profile web add link:<本仓库绝对路径>
```

装成 `link:` 依赖，代码改动立刻是「已装的那份」——适合边改插件边用。

- 改 **`client.js`**：**刷新页面**即可（bundle 每次请求都从磁盘现读，按内容 revision 换 URL）。
- 改 **`index.js`**、`package.json` 或 `cordis.patch.yml`：**重启 `dsh web`**（Host 启动时合成插件行）。

#### 装完确认

命令行可以直接看合成后的 profile 树（不启动服务）：

```bash
dsh --profile web --dump-config | grep -A1 "id: workspace-mode"
```

期望看到：

```yaml
- id: workspace-mode
  name: '@dongasai/dsh-workspace-mode'
```

Web 插件页安装后点**立即启用**会按官方流程挂载；如果手动改过 profile 或插件行，运行中的实例要**重启 `dsh web`**，插件行才会重新合成。

### 2. 配置继承参数（v1 常量）

没有配置界面。参数写在 [client.js](client.js) 的 `OPTIONS` 里，改完刷新页面（`link:` 安装）或重新发版（npm 安装）：

| 常量 | 默认值 | 作用 |
| --- | --- | --- |
| `window` | `5` | 参与多数票的最近会话数 |
| `strategy` | `'majority'` | 多数票；也可改成 `'latest'`，只取最近一个 |
| `minSamples` | `1` | 少于这个样本数时不继承 |
| `includeArchived` | `false` | 归档会话是否参与统计 |
| `excludePresets` | `[]` | 不参与继承的预设 id |
| `inheritPermissions` | `true` | 是否连带继承权限预设 |
| `excludePermissions` | `[]` | 不参与权限继承的取值；例如填 `danger-full-access` 可避免自动继承完全权限 |
| `inheritModels` | `true` | 是否连带继承模型 |
| `excludeModels` | `[]` | 不参与模型继承的取值，格式 `provider/model` |
| `TOAST_HOLD_MS` | `3000` | 自动选择提示停留毫秒 |
| `TOAST_FADE_MS` | `1000` | 提示淡出毫秒 |

### 3. 用一次并确认它真的在工作

1. 打开一个有历史会话的工作区，在新建会话窗口观察**模式 chip**：应默认显示该工作区最近会话的模式，而不是 profile 全局默认。
2. 创建会话，观察**权限 chip** 与**模型 chip** 最终落在同一工作区最近会话的值上。
3. 顶部应出现「已经自动选择 …」提示，停留约 3 秒后淡出。
4. 在浏览器控制台执行 `window.__dshWorkspaceMode`：`active` / `wrapped` 为 `true` 表示包装生效；`remotes()` 可看权限与模型 remote 是否接上。

如果第 1–3 步没有发生，按下面的「排错」表定位；界面清单见「怎么验证」。

## 界面长什么样

| 区域 | 默认值与行为 | 空态 / 失败 |
| --- | --- | --- |
| 新建会话窗口的模式 chip | 继承该工作区最近会话的 Agent 预设（模式）；模式在创建请求里带上，chip 首帧就是继承值 | 没有合格样本、roster 未加载或继承值不在候选集时，保持 profile 全局默认 |
| 新建会话窗口的权限 chip | 创建后由 `/permission` 写入该工作区最近会话的权限预设 | 权限目录未就绪、`remote.commands` 缺失或写入失败时，停在全局默认 |
| 新建会话窗口的模型 chip | 创建后由 `remote.session.selectModel` 写入该工作区最近会话的模型（含 `reasoningEffort` 变体） | 模型目录未就绪、模型不可用或写入失败时，停在全局默认 |
| 顶部提示条 | 位置 `top: 40px`、水平居中、`pointer-events: none`；停留 3 秒，再用 1 秒淡出 | 只在**新建**会话自动选中时弹；复用已有空白、回填、显式传值或写入失败都不弹 |
| 旧空白回填 | 页面加载、连接重置、会话列表变化、权限/模型目录变化时，对当前空白会话静默补值 | 每个空白每页每项只补一次；回填不弹提示 |
| 新增面板 / 按钮 / 页签 | 无 | 插件不占用任何新槽位 |

看不见的行为：不轮询；通过 `sessions.list` 订阅、`connection/reset`、设置/权限/模型目录变化事件刷新样本；包装的是 `ctx.sessions.create`，创建后写入权限与模型。

## 继承规则（默认开启）

- **样本**：取该工作区 `sessionIds` 里非空白、非子代理、默认排除归档、且带有该项字段的会话，按 `updatedAt` 降序取前 `window` 个。
- **取值**：多数票；平票时取其中最近的一个。`strategy: 'latest'` 时直接取最近一个，不做多数票。
- **候选集**：模式取 roster 里非 `broken` 的预设 id；权限取权限目录的 `defaultOptions`（天然排除 `auto` / `custom`）；模型取 `session/modelCatalog` 的可用模型键（含 reasoningEffort 变体）。
- **不继承**：样本数少于 `minSamples`、继承值不在候选集、目录未就绪，均回退到 profile 全局默认。
- **手选保护**：复用已有空白且记录值不是全局默认时，保留记录值；调用方显式传了 `agentPreset` 时原样透传。
- **关闭方式**：把 `inheritPermissions` 或 `inheritModels` 设为 `false` 可只继承模式；用 `excludePresets` / `excludePermissions` / `excludeModels` 收窄候选。

## 结构

| 文件 | 作用 |
| --- | --- |
| [client.js](client.js) | 浏览器半边全部实现：创建补模式、创建后写权限/模型、提示、旧空白回填、诊断对象 |
| [index.js](index.js) | Host 半边：只有空 `apply()`，不注册服务、路由或工具 |
| [cordis.patch.yml](cordis.patch.yml) | 插入 `workspace-mode` 一行 |
| [package.json](package.json) | 包元数据与 `dsh.bundle` / `dsh.client` 清单 |
| [probe/probe.mjs](probe/probe.mjs) | 62 项探针（vm 跑 `client.js` + 假 ctx / DOM） |
| [icon.svg](icon.svg) | 插件图标 |
| [README.md](README.md) | 怎么用（本文件） |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | 为什么这么实现 |
| [AGENTS.md](AGENTS.md) | 给 agent 的约束与改动连带项 |

**Host inject**：无。本插件不注册 Host 服务、路由或模型工具。

**Client inject**（`client.js` 的 factory）：`sessions`、`workspaces`、`remote`、`remote.agentPresets`。权限与模型相关命名空间（`remote.commands`、`remote.permissionPresets`、`remote.session`）通过 `ctx.get('remote.<ns>', false)` 可选读取：缺失时只少对应那一路继承，模式继承照常工作。

**扩展点占用**：

| 扩展点 | 注册物 | id | order | priority | patterns |
| --- | --- | --- | --- | --- | --- |
| 槽位 | 无 | — | — | — | — |
| Host 路由 / 工具 | 无 | — | — | — | — |
| `ctx.sessions.create`（实例方法包装，非槽位） | 补 `agentPreset` 的包装函数 | — | — | — | — |

## 与 Agent 的关系

- **模型工具**：无。本插件不注册任何 agent tool，不主动调用模型。
- **Host 能力**：无。`index.js` 没有业务逻辑，不读写文件、不提供路由。
- **生效范围**：只影响浏览器客户端通过 `sessions.create` 新建的会话；CLI、其他客户端创建的会话仍用 profile 全局默认。
- **权限影响**：继承的权限预设会作用到新会话的沙箱与审批策略；自动继承 `danger-full-access` 不经过官方客户端 RiskConfirmation，想拦需在 `OPTIONS.excludePermissions` 排除它。

## 排错

先看顶部提示条是否出现，再看浏览器控制台是否有 `[workspace-mode]` 前缀的日志；`window.__dshWorkspaceMode` 可看当前远程能力、样本和工作区继承预览。

| 症状 | 原因 | 处置 |
| --- | --- | --- |
| 装完后没有任何变化 | 没点「立即启用」；只改 `dependencies` 没加 `dsh.profile.bundles`；或页面没刷新 | 插件页点立即启用；确认包名在 `dsh.profile.bundles`；刷新页面；手动改过 profile 就重启 `dsh web` |
| 提示条不出现，chip 仍是全局默认 | 工作区没有合格样本（空白 / 子代理 / 归档 / 缺字段），或继承值不在候选集 | 换一个有过往会话的工作区；在控制台看 `window.__dshWorkspaceMode.workspaces()` 与 `preview(request)` |
| 模式 chip 首帧是全局默认 | roster 还没加载完；继承值不在 roster；或调用方显式传了 `agentPreset`（按设计透传） | 等 roster 加载后新建；看 `preview(request)`；显式传值属于正常透传 |
| 权限 chip 没变成继承值 | `remote.commands` / `remote.permissionPresets` 没接上，或 `/permission` 写入失败；或空白里已有非默认手选值 | 看控制台 `[workspace-mode]` 日志与 `window.__dshWorkspaceMode.remotes()`；确认权限目录已加载；新建会话再试 |
| 模型 chip 没变成继承值 | `remote.session` 缺失、模型目录未就绪、继承模型已不可用，或复用空白已有手选值 | 看 `remotes()` / `models()`；用可用模型的新会话验证；手选值按设计保留 |
| 权限 chip 先显示全局默认再跳 | 权限不能放进创建请求，只能在创建后写 `/permission` | 已知限制；等创建返回即可，属正常闪烁窗口 |
| 复用旧空白时没有弹提示 | 复用已有空白（请求带 `sessionId`）一律不弹 | 正常行为；值直接体现在 chip 上 |
| 旧空白会话一开始没继承 | 回填只在页面加载 / 连接重置 / 列表或目录变化时触发，且每空白每页每项只补一次 | 刷新页面或新建会话；看 `window.__dshWorkspaceMode.workspaces()` 的继承预览 |
| 改 `OPTIONS` 后没生效 | 没有配置界面；npm 装的是发布快照；改本地源码对 npm 副本无效 | 用 `link:` 安装本地目录并刷新页面；要分发给 npm 用户需发新版本 |
| 想让完全权限不自动继承 | `/permission` 走命令通道，不经过客户端 RiskConfirmation | 把 `danger-full-access` 放进 `OPTIONS.excludePermissions`，刷新页面；它只会退回全局默认，不会阻止手动选择 |
| `dsh plugin ... add` 报 `required option '--profile <name> not specified'` | 漏了 `--profile` | 命令补上 `--profile web` |
| 装出指向不存在目录的 `link:` 死链 | git 源用了 `git@github.com:...` scp 写法 | 改用 `github:dongasai/dsh-workspace-mode` 或 `git+https://…` |
| npm 安装报 `404` / `ERR_PNPM_FETCH_404` | 默认镜像 registry 还没同步，或包名漏了 scope | 用 `npm_config_registry=https://registry.npmjs.org/ dsh plugin --profile web add @dongasai/dsh-workspace-mode`；核对包名 |
| `window.__dshWorkspaceMode` 是 `undefined` | 插件没加载 / 没启用，或客户端模块加载失败 | 确认插件页已启用并刷新；看控制台是否有模块加载错误；必要时重启 `dsh web` |
| 卸载后还会改新会话默认 | 旧页面还持有客户端模块 | 禁用/卸载后刷新页面；确认 `dsh.profile.bundles` 已移除；必要时重启 `dsh web` |

## 怎么验证

### 命令行

| 命令 | 期望 |
| --- | --- |
| `node --check index.js` | 无输出，退出码 `0` |
| `node --check client.js` | 无输出，退出码 `0` |
| `node probe/probe.mjs` | 末行 `62/62 通过` |
| `dsh --profile web --dump-config \| grep -A1 "id: workspace-mode"` | 已安装时输出 `- id: workspace-mode` 与 `name: '@dongasai/dsh-workspace-mode'` |

探针覆盖（[probe/probe.mjs](probe/probe.mjs)，共 62 项）：

| 覆盖点 | 说明 |
| --- | --- |
| 纯函数 | 多数票、平票取最近、window、latest、minSamples、排除预设、roster/样本过滤、权限与模型样本过滤、中英文标签与文案 |
| 创建补值 | 新建、显式预设透传、复用空白保留手选、复用默认空白补继承、未知工作区、继承值等于默认、继承值不在 roster |
| 权限继承 | `/permission` 写入、等于全局默认不写、完全权限照实继承、`excludePermissions`、`auto` 不在候选集、目录未就绪、失败不影响创建、`remote.commands` 缺失、`inheritPermissions=false` |
| 模型继承 | `selectModel`、等于全局默认不写、复用空白不覆盖、复用默认空白补值、写失败不影响创建、`remote.session.selectModel` 缺失、`inheritModels=false` |
| 提示层 | 3 秒 + 1 秒、DOM 容器与淡出、无 DOM 静默、自动选中真弹、显式传值与写失败不弹、复用空白静默 |
| 回填与卸载 | 只回填一次、手选过不回填、高危权限不被覆盖、权限停在默认时回填、无权限投影时回填、主路径不重复写命令 / `selectModel`、卸载还原 |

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

### 浏览器

逐条勾一遍（新建会话、复用空白、旧空白三类都要覆盖）：

- [ ] 打开有历史会话的工作区，新建会话时模式 chip 首帧显示最近会话的模式，不是 profile 全局默认。
- [ ] 同一工作区新建会话的权限 chip 最终值与最近会话一致。
- [ ] 同一工作区新建会话的模型 chip 最终值与最近会话一致（有 reasoningEffort 时也保留）。
- [ ] 每自动选中一项，顶部出现对应的「已经自动选择 …」提示条；约 3 秒后开始淡出。
- [ ] 复用已有空白（带 `sessionId`）时不弹任何提示，chip 显示记录值。
- [ ] 工作区没有任何历史会话时，保持 profile 全局默认且不弹提示。
- [ ] 空白里已手选非默认模式时，复用它不被覆盖。
- [ ] 空白里已手选非默认权限或模型时，复用它不被覆盖。
- [ ] 显式传入 `agentPreset` 的入口（如创造模式入口）不会被改写。
- [ ] 自动继承 `danger-full-access` 时仍能生效并弹提示；把 `excludePermissions` 加上它后不再继承。
- [ ] 归档会话不参与统计：只有归档会话的工作区仍使用全局默认。
- [ ] 权限或模型目录里不存在的旧值不会被继承。
- [ ] 插件装上之前存在的空白会话，在页面加载或连接重置后被静默回填。
- [ ] 深色主题下提示条的文字与背景可读，不挡页面点击。
- [ ] 页面没有新增侧栏面板、按钮或页签；官方 chip 仍可手动切换。
- [ ] 控制台执行 `window.__dshWorkspaceMode`：`active` / `wrapped` 为 `true`，`remotes()` 反映实际能力。
- [ ] 禁用插件并刷新后，新建会话恢复官方默认，且不再出现提示条。
- [ ] 浏览器控制台没有报错；失败时能看到 `[workspace-mode]` 前缀的调试日志。

## 已知边界

| 边界 | 原因 | 代价 |
| --- | --- | --- |
| 只在浏览器生效 | 纯 Client，没有 Host 入口 | CLI、桌面或其他客户端创建的会话仍用全局默认 |
| 包装的是官方 Client 服务方法 | `ISessions.create` 是公开契约，但实例方法不是正式扩展点 | 上游大改时要跟着适配；卸载会还原，探针盯住透传与还原 |
| 模式 chip 可能闪一下默认 | 创建响应先到、`projectionValues.agentPreset` 后到 | 会话本身从出生就是继承模式，但 UI 可能短暂显示默认 |
| 权限 chip 可能闪一下 | 权限只能创建后写，不能进创建请求 | 已用「等写完再兑现」把窗口压到一次往返，无法完全消除 |
| 每次权限继承多两条不可见日志 | 宿主命令执行器追加 `command/run`、`command/done` | 聊天里不可见，但会增加会话日志条目 |
| 完全权限可能进收件箱 | 权限真翻转时宿主追加 `user-approval` 消息 | 用户可能多收到一条收件箱消息；不需要就 `excludePermissions` |
| 自动继承完全权限不经过 RiskConfirmation | `/permission` 是客户端命令通道，不经过官方 chip 的确认状态 | 这是有意的继承行为；要人工确认需排除该权限 |
| 旧空白要回填 | 插件装上之前创建的空白，创建时注入管不到 | 首次补值时 chip 会跳一次，且该次不弹提示 |
| 未选工作区的空白页仍显示全局默认 | 那时还不知道属于哪个工作区 | 选定工作区并创建请求时才会带上继承值 |
| 模式 / 权限 / 模型混用的工作区可能反复横跳 | 同一工作区最近会话各有不同，按多数票决定 | 可调 `window` / `minSamples` / 排除集；平票取最近 |
| 与官方 staged 选择有窄窗口竞争 | 回填路径与官方 Remote 用同一条入口 | 依赖「不是全局默认就不动手」让手选通常先落盘；极端时序仍可能竞争 |
| 没有配置界面 | v1 参数是 `client.js` 里的 `OPTIONS` 常量 | 修改要改源码并刷新 / 重新发版，不能运行时调整 |
| 权限 / 模型目录未就绪时不继承 | 目录通过独立异步请求加载 | 等待目录加载后新建；失败方向是回退到全局默认 |

## 相关文件

| 文件 | 关系 |
| --- | --- |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | 想理解四条写入路径、继承算法与被否掉的方案时打开 |
| [AGENTS.md](AGENTS.md) | 改代码前看命令、硬约束与改动连带项 |
| [client.js](client.js) | 浏览器半边全部实现 |
| [index.js](index.js) | Host 半边，只有空 `apply()` |
| [cordis.patch.yml](cordis.patch.yml) | profile 里的插入行 |
| [probe/probe.mjs](probe/probe.mjs) | 62 项探针 |
| [package.json](package.json) | 包元数据与 `dsh.bundle` / `dsh.client` 清单 |
