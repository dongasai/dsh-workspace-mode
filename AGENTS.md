# AGENTS.md

## 变更记录 (Changelog)
- 2026-12-27: 兼容 DSH 0.4.0-rc.1：`engines.dsh` 放宽为 `>=0.3.0-rc.2 <0.5.0-0`，发 0.4.0；探针 62/62 通过。
- 2026-10-31T22:13:40+0800: 初始化架构文档（init-architect 自适应版）。仓库较小（8 个文件），全量扫描，覆盖率 100%。
- 2026-11-14T12:50:00+0800: 提示只给新建会话——复用已有空白补继承值也静默（用户决定）；探针 48 → 50 项。
- 2026-11-14T04:30:00+0800: M2 落地——权限继承（`/permission` 写命令）、3 秒自动选择提示、旧空白权限回填、诊断扩展；探针 19 → 48 项（含变异测试校正）。
- 2026-11-24T11:50:00+0800: M3 落地——模型继承（`remote.session.selectModel` 写入）、提示文案 `已经自动选择 模型供应商xxx，模型xxx`；探针 50 → 62 项。

## 项目愿景
`@dongasai/dsh-workspace-mode` 是 DSH（DeepSeek Harness）Web 插件，在新建会话窗口把该工作区最近会话所用的 **Agent 预设（模式）、权限预设与模型** 作为默认选中值，实现「工作区模式 + 权限 + 模型继承」。

## 架构总览

```mermaid
graph TD
    A["(根) @dongasai/dsh-workspace-mode"] --> B["client.js"]
    A --> C["index.js"]
    A --> D["cordis.patch.yml"]
    A --> E["probe/"]
    E --> F["probe/probe.mjs"]

    click B "./client.js" "浏览器半边：创建补模式 + 创建后写权限 + 提示 + 旧空白回填"
    click C "./index.js" "Host 半边：空 apply()"
    click D "./cordis.patch.yml" "Cordis patch"
    click F "./probe/probe.mjs" "单元探针（vm 测试 + 假 DOM）"
```

## 模块索引
| 模块路径 | 名称 | 类型 | 职责 | 入口 | 测试 |
| --- | --- | --- | --- | --- | --- |
| `.` | `@dongasai/dsh-workspace-mode` | dsh-plugin (pure client) | 模式/权限/模型继承：包装 `ctx.sessions.create` 补 `agentPreset`；创建兑现后发 `/permission` 与 `selectModel`；兜底回填旧空白；3 秒提示 | `index.js`, `client.js` | `probe/probe.mjs`（62/62） |

`client.js` 内部分层：

| 层 | 内容 |
| --- | --- |
| 常量 | `OPTIONS`、`PERMISSION_LABELS`、`PRESET_LABELS`、`TOAST_HOLD_MS`、`TOAST_FADE_MS`、提示样式与容器 id |
| 纯函数 | `normalizePath`、`collectSamples`、`collectPermissionSamples`、`collectModelSamples`、`pickInherited`、`workspaceOf`、`permissionLabel`、`presetLabel`、`modelKey`、`sameModelSelection`、`modelDisplay`、`modeNotice`、`permissionNotice`、`modelNotice` |
| 提示层 | `noticeHost`、`showNotice`（纯 DOM，走 `dsw` 令牌） |
| 插件体 | `remoteOf`（不受 inject 限制地读 `remote.<ns>`）、`roster`/`permCatalog`/`modelCatalog` 快照、`inheritedFor`/`inheritedPermissionFor`/`inheritedModelFor`、`choose`、包装后的 `create`、`backfill`、`loadRoster`/`loadPermissionCatalog`/`loadModelCatalog`、disposer、诊断 |

## 运行与开发
- **装法**：推荐用 `plugin_manager.install_bundle` 指向本目录，或手动加到 `~/.dsh/profiles/web/package.json` 依赖并加入 `dsh.profile.bundles`。
- **生效**：纯 Client，刷新页面即生效；`package.json`/`cordis.patch.yml` 改动需重启 `dsh web`。
- **调试**：挂载后 `window.__dshWorkspaceMode` 可用（`active/wrapped/createCalls/permissionWrites/modelWrites/remotes/roster/permissions/models/workspaces/preview/previewPermission/previewModel`）。
- **探针**：`node probe/probe.mjs`

## 测试策略
- **单元（探针）**：`probe/probe.mjs` 用 `vm` 加载 `client.js`，桩 `window.__ModuleLoader__`，用假 `ctx`（含 `remote.commands`/`remote.permissionPresets`/`remote.session`/`ctx.get` 服务表）与假 DOM 覆盖：纯函数（多数票/平票/window/latest/minSamples/排除集/roster/样本过滤/工作区识别/权限与模型样本与标签文案）、创建补值、权限继承、模型继承（selectModel、默认不写、手选不覆盖、回填、写失败不翻车、远端缺失、总开关）、提示层（时长常量、容器与淡出、无 DOM 静默、模式/权限/模型提示）、回填与卸载。
- **集成（页面）**：装载后 `window.__dshWorkspaceMode.remotes()` 的 `commands/permissionPresets/session` 为 `true`；新建工作区会话验证模式首帧、权限与模型 chip 最终值与提示文案；旧空白验证回填触发且不覆盖手选。

## 编码规范
- **纯 Client**：不 import Harness 包，不用 React，零构建。官方 Toast 组件拿不到，提示层是手搓 DOM。
- **最小侵入**：只包装 `sessions.create`；显式传 `agentPreset` 一律透传；用户手选过的空白复用时保留记录值。
- **提示只给新建会话**：请求带 `sessionId`（复用已有空白）一律不弹，即便真的补了继承值——复用会走到 chip 上，用户已经看得见。
- **权限只能后写**：`SessionCreateRequest` 没有权限字段，写入口只有官方 `/permission` 命令；必须 `await` 写完再兑现 `create`，且失败只记日志、绝不让创建翻车。
- **不要给 `remote.commands` / `remote.permissionPresets` 加 inject**：Cordis 的 inject 是硬依赖，缺失会让整个插件挂起；改用 `ctx.get('remote.<ns>', false)`，取不到就只少权限这一路。
- **「不是全局默认才算手选」**：宿主 `pinInitialPermission` 创建时就写入全局默认，拿「值是具体的」当判据会永远不继承。
- **卸载安全**：disposer 不抛错，还原 `create`、删诊断标记、清提示容器各包一层 try。
- **常量优先**：Client boot 行只传 `name` 拿不到 config，参数写在 `client.js` 的 `OPTIONS`。
- **诊断只读**：`window.__dshWorkspaceMode` 仅暴露快照/预览，不改状态。

## AI 使用指引
- 改动 `client.js` 后跑 `node probe/probe.mjs` 确认全绿（当前 62 项）。
- 调整 `OPTIONS`（`window/strategy/minSamples/includeArchived/excludePresets/inheritPermissions/excludePermissions/inheritModels/excludeModels`）或提示时长需同步更新 README 与 AGENTS。
- 涉及 `ISessions.create` 或 `/permission` 命令契约变动，先更新探针再改实现。
- 不要在 Host `index.js` 加业务逻辑（保持空 `apply()`）。
</content>
