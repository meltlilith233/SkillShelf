# 架构

> 面向维护者。产品边界与验收标准以 [REQUIREMENTS.md](../REQUIREMENTS.md) 为准；本文解释代码如何实现它们，以及哪些不变量在改动时必须保持。

## 1. 设计约束

SkillShelf 是单用户、本地优先的独立桌面应用。所有真实状态以本机文件系统为准，应用自身只持久化「意图」与少量审计历史：

- 一个技能只有一个**本体 Home**；激活只增删 Agent 根目录里的链接投影。
- **有效状态**从真实目录重新推导，不从操作返回值猜测。
- 远端技能由**基线 Manifest**保护：只做可验证的替换；有本地改动就不静默覆盖。
- 本地技能只发现与托管，不改写内容；既有链接被识别，不粗暴重建。
- 破坏性操作需要确认；常规激活可撤销；移除工作区/自定义 Agent 不删除本体和未纳管文件。
- Agent 差异全部封装在适配器（`src/core/adapters.ts`）里；核心与 UI 不写死 Agent 名称或目录（UI 只显示适配器给出的声明）。

## 2. 运行时拓扑

```text
┌────────────────────────────────────────────────────────────────────┐
│ Electron main process (src/main)                                   │
│  app lifecycle · single instance · BrowserWindow · Tray · timers   │
│  IPC handlers (zod validation) · directory picker · openPath        │
│           │ services injected, snapshots broadcast                  │
│           ▼                                                          │
│  SkillshelfService (src/core/service.ts)                            │
│    in-process mutation queue · scan/reconcile · refresh jobs        │
│    adapters · skills · github/git · upstream · fs-ops · store       │
│           │                                                          │
│     ┌─────┴───────────────┬──────────────────┬────────────────┐    │
│     ▼                     ▼                  ▼                ▼    │
│  config.json        <data>/library      Agent roots      <data>/cache/git │
└─────┬───────────────────────────────────────────────────────────────┘
      │ contextBridge (src/preload/index.ts)
      ▼
┌────────────────────────────────────────────────────────────────────┐
│ Renderer (src/renderer, React 19 + TypeScript, sandboxed)           │
│  App state / RuntimeContext → views → components → pure derive.ts   │
│  window.skillshelf API (SkillshelfApi in src/shared/contracts.ts)   │
└────────────────────────────────────────────────────────────────────┘
```

### 模块地图

| 路径 | 职责 |
| --- | --- |
| `src/shared/contracts.ts` | 唯一跨进程契约：领域视图、请求/响应、`Snapshot`、`IPC_CHANNELS`、`SkillshelfApi`、常量与限制。 |
| `src/core/service.ts` | 业务编排门面：初始化、扫描/校准、激活、撤销、来源、刷新、issue 处理、工作区/本地目录/自定义 Agent、设置与快照。 |
| `src/core/adapters.ts` | 内置与自定义 Agent 的根目录/优先级/物化/探测、`AgentView`、`isAgentTargetable`。 |
| `src/core/skills.ts` | `SKILL.md` frontmatter 解析、调用策略提取、文件名/体积限制、Manifest 哈希与差异。 |
| `src/core/github.ts` | GitHub 引用解析（`owner/repo`、URL、`/tree/<ref>/<path>`、SSH）、refs 树解析、ref 最长匹配。 |
| `src/core/git.ts` | 系统 Git 封装：mirror 缓存、fetch、refs/tree/blob、超时、错误分类与脱敏。 |
| `src/core/upstream.ts` | 上游树中的技能发现（top-most `SKILL.md`）、过滤、解析、全文件加载。 |
| `src/core/fs-ops.ts` | 链接创建/验证/删除、adoption、staging/publish/backup/swap、受管 Home 删除。 |
| `src/core/store.ts` | 持久化 schema（zod）、默认配置、原子读写、损坏恢复、保留裁剪。 |
| `src/core/paths.ts` | 路径 key、规范化、越界/根目录/相对路径校验、显示路径、ID 与哈希。 |
| `src/core/errors.ts` | `AppError` / `IpcResult` 错误包装与稳定错误码。 |
| `src/main/index.ts` | 单实例、窗口、托盘、菜单、后台调度、资源定位、隔离环境变量、快照广播。 |
| `src/main/ipc.ts` | 所有 IPC channel 的 zod 校验与分发、目录选择、白名单 `openPath`、窗口控制。 |
| `src/preload/index.ts` | `contextBridge.exposeInMainWorld('skillshelf', api)`；只暴露白名单方法。 |
| `src/renderer/src/**` | React UI：`App`、`hooks/useRuntime`、`lib/derive` 与组件；不接触 Node/文件系统。 |

`electron.vite.config.ts` 构建三个目标：main、preload 与 renderer；alias `@shared` / `@renderer` 由构建配置提供。主进程与 preload 的运行时依赖只有 `yaml`、`zod`、`write-file-atomic`（其余 UI 依赖打进 renderer bundle）。

## 3. 领域模型与不变量

### 核心视图

- **SkillView**：`id/name/description/origin/homePath/remote?/status/invocation/duplicates`。`status` 只对远端技能有意义（`ready | drifted | conflict | update-failed | upstream-removed | local-retained`）；本地为 `ready`。
- **SourceView**：来源的仓库引用、resolved ref、子路径、最近 commit/检查/刷新状态、已安装技能名、未安装上游数量。
- **ActivationView**：`skillId × agentId × scopeKey`，带一个或多个 `targets`（同 Agent 多根时可能多个），每个 target 有实际路径、根标签、`createdBy: 'app' | 'existing'` 及回读健康度。
- **EffectiveIndex**：`[agentId][scopeKey][skillId] → EffectiveCell`，由真实根目录存在性推导，不从激活记录复制。
- **InboxIssue / RefreshReceipt**：需要处理的问题与安静的刷新回执。
- **Snapshot**：以上全部 + workspaces、agents、settings、localDirs、diagnostics、lastRefreshAt、revision、scannedAt。`revision` 只在快照指纹变化时递增。

### 必须保持的不变量

| 不变量 | 代码中的保证 |
| --- | --- |
| **I1 单一本体** | `library/` 下每个技能一个 Home；同名冲突不安装/不覆盖；本地发现目录中的重复副本只保留一个 Home 并生成 `duplicate-local` 诊断。 |
| **I2 投影式激活** | 启用创建指向 Home 的目录链接；停用只移除链接与记录。任何停用路径都不删除 Home；移除来源只删除其明确管理的 `remote-*` Home。 |
| **I3 作用域语义** | 全局写入 Agent 的全局根；工作区写入项目根。工作区 context 合并项目根 + 全局根，按根 rank 排序；全局激活不能在工作区单独屏蔽，界面会提示并跳到全局操作。 |
| **I4 来源生命周期** | 本地技能只读托管、不参与刷新；远端技能由 `RemoteSkillRecord.manifest` 基线保护，刷新只更新 Home。 |
| **I5 有效状态优先** | UI 的「已启用」由 `activations` 回读结果 + `effective` 推导；`getBookmarkState` 区分 `on / inherited / anomaly / native / blocked / off`，不拿意图冒充成功。 |
| **I6 原子与可逆** | 链接经临时链接 + rename 发布；远端 Home 更新走 staging → backup → swap → verify；失败保留旧版。启用/停用可撤销（进程内最近 20 步）。破坏性操作有确认。 |
| **I7 验证后回执** | 每次启停后回读真实根目录；`ActivationResult.verified` 只有 `active`/`inactive` 才为 true；toast 依据结果而非调用意图；异常生成 issue。 |
| **I8 适配器隔离** | Agent 根目录、rank、物化方式、探测路径、验证等级、生效时机都在适配器声明中；核心只处理 `AgentRuntime` 接口。 |

`scan/reconcile` 是核心不变量的“单一裁判”：即使没有用户操作，也持续把持久意图、真实目录、远端基线与有效状态对齐。

## 4. Snapshot、扫描与校准

### 快照流

1. 服务初始化 `init()`：加载/恢复配置、构建适配器、执行首次 reconcile。
2. 每次变更（文件系统或配置）在 `enqueue` 互斥队列中执行；完成后生成新快照。
3. 快照指纹包含除 `scannedAt`/`revision` 外的所有内容；只有变化时才递增 `revision` 并通知监听者。
4. 主进程 `onSnapshot` → 所有窗口 `stateChanged`；`App` 只在 `next.revision >= current.revision` 时采用，然后以 `useMemo` 派生界面状态。
5. IPC 写操作同时返回最新快照（`IpcResult`），作为命令式 UI 的即时结果；广播用于后台刷新与多窗口一致性。

### `reconcileInternal` 的关键顺序

1. **占名**：远端记录先占名（防止本地同名劫持远端技能），再加载 `localSkills` 持久记录。
2. **本地发现**：扫描 `~/Skills` 与 `localDiscoveryDirs`，合法技能保留原位、只读、自动出现；不跟随符号链接越过发现根；与 Agent 根重叠的目录会跳过并生成 `local-dir-overlap`。
3. **Agent 根目录里的真实目录技能**：自动纳管到 `<data>/library/local-<hash>`，原位置留下目录链接，保证原有可用性；写入 `localSkills`，创建 `createdBy: 'app'` 的激活记录，并更新根缓存（否则会把新链接误判为遮蔽）。
4. **Agent 根目录里的既有链接**：解析真实目标；指向已占名 Home 的采纳为 `createdBy: 'existing'` 激活 target；指向未占名且合法的外部技能时，将其作为该本地技能的 Home 并持久化记录，后续停用/移除不会让技能从库存消失。
5. **远端状态**：逐个技能比较 Home Manifest 与基线；检测本地改动/上游变化，更新 `drifted`、`conflict`、`update-failed`、`upstream-removed` 等状态并同步 issue。
6. **激活验证**：逐 target 回读：`active | missing | blocked` → 关系 `active | partial | broken | blocked`；缺失/被占生成 activation issue；技能已不在库存的孤立记录被清理并留下一条 info issue。
7. **有效状态**：对每个 skill × agent × scope，读取当前 context 的真实根目录条目（投影、原生技能、未纳管技能、占位物、坏链），经适配器优先级得到 winner，输出 `available | shadowed | blocked | inconsistent | not-visible` 与 `via`；workspace 的 `available` 可以是继承全局的 `via: 'global'`。同一根内策略冲突或来源不明时可得到 `inconsistent`。
8. **裁剪与落盘**：issues 80（resolved 30）、receipts 100；`write-file-atomic` 保存配置；必要时递增 `revision` 并广播。

发现类诊断 `invalid-skill | duplicate-local | adoption-failed | local-dir-overlap | config-recovered` 保存在快照并在设置页以诊断列表呈现；它们不伪装成需要用户立即决策的收件箱阻塞项。

### 路径与链接

- Windows 用目录 **junction**（无需管理员权限），其他平台用目录 symlink；创建前校验目标不是占用物，发布用临时链接 + rename；绝不覆盖已有目录或文件。
- 路径比较使用 `pathKey`/`samePath`（Windows 大小写不敏感）；`init()` 对 home/data 做 realpath 规范化，避免 Windows 8.3 短路径与长路径不一致。
- 根缓存按 root 缓存目录条目，扫描后统一刷新；任何改变根目录的操作都必须让缓存失效，否则有效状态可能陈旧。

## 5. 激活、有效状态与撤销

### 启用

1. 在 `target skill × agent × scope` 上解析可物化根（同 Agent 内 rank 小优先；工作区优先项目根，否则回退全局根）。
2. 目标路径为 `<root>/<skill.name>`。如已是当前 Home 的链接，则采纳现有链接而非重建。
3. 目标不存在 → 创建原子链接 → 回读 realpath 与可读性；成功则创建/更新关系记录。
4. 目标被其他内容占用 → **不覆盖**，返回 `blocked`、`verified: false`，写 `activation-blocked` issue。
5. 一个 Agent 可能有多个既有 target（例如 DSH 的 `.dsh` 与 `.agents`）；已有关系启用时补齐缺失 target，不破坏已生效 target。

### 停用

1. 找出记录中的 targets 以及各相关根内的同名链接；只处理指向该 Home 的链接。
2. 若目标是 Home 本身（原生实体目录），不删除它，返回拒绝并保留说明。
3. 成功移除链接后删除关系记录；即使目标被外部内容占用，也不触碰占用者，只清理记录并给出 outcome。之后 `scan` 会按真实状态重新呈现。

`ActivationResult.outcome` 为 `active | inactive | partial | broken | blocked`；`verified` 只在完全成功（active/inactive）时为 true。撤销令牌只对实际变更生成，保存在内存（最多 20 条），执行反向操作且不再生成新令牌；重启失效。启停/撤销的 UI toast 一律使用结果消息。

激活 toast 的描述同时给出上下文（技能 · Agent · 作用域）、回读后 relation targets 的实际 `displayPath`（启用为「写入 …」，停用为「移除 …」）以及 Agent 声明的 `effectiveWhen`，让用户在一步操作后可以直接读到影响面和生效时机。

### 有效状态（Effective）

- 由 `computeEffective` 在每个 context（全局或某工作区）真实扫描 Agent 根目录；先看项目根，再看全局根（按 rank 合并）。
- 优先级高的位置存在同名条目时，低优先级同名条目为 **shadowed**；目标被其他名称/非技能内容占用为 **blocked**；链接损坏或命名冲突等可产生 **inconsistent**；没有任何 entry 为 **not-visible**。
- `presence` 区分：`projection`（本应用链接）、`native`（Agent 目录里的真实目录技能）、`unmanaged-skill`、`blocker`、`broken-link` 等，用于解释 winner 与 `via`。
- 激活关系存在而实际不可见/被遮蔽/阻塞时，书签显示异常（琥珀）或 warning，不声称已生效；点击打开检查器查看处理项。
- 调用策略（`disable-model-invocation` / `user-invocable`）只从 `SKILL.md` 解析为只读元数据展示，与激活状态正交。

### 检查器与 UI 派生

`src/renderer/src/lib/derive.ts` 是 UI 侧唯一派生层：书签状态、矩阵 cell、attention 列表、分组 issue、收据排序/格式化等都从这里输出。UI 的 `on / inherited / anomaly / native / blocked / off` 与矩阵 cell 共用有效状态，不另起一套判断。任何改激活语义的后端变更都需要同步更新该派生与对应 E2E。

## 6. 远端来源与刷新状态机

### 引用与 Git mirror

- `parseGithubReference` 支持 `owner/repo`、HTTPS/HTTP GitHub URL、`github.com/...`、`git@github.com:...`、`ssh://...` 与 `/tree/<ref>/<subpath>`；拒绝非 GitHub、带凭据的 URL、`blob` 链接与路径穿越。ref 解析会用远端 refs 做最长前缀匹配，因此允许含 `/` 的分支；显式 `ref`/`subPath` 会覆盖 URL 推断。
- `GitClient.ensureMirror` 在 `<data>/cache/git/<sha1(canonicalUrl)>` 下 `git clone --mirror`；已有 mirror 则 `fetch --prune --tags`。所有 Git 命令用参数数组、无 shell、`GIT_TERMINAL_PROMPT=0`，设置超时并分类错误（Git 缺失、认证、网络、无效 ref、其他），对外脱敏。
- **注意**：mirror 的 `origin` 在首次 clone 时固定。测试若修改 `SKILLSHELF_GIT_REMOTE_MAP` 不会改动已有 mirror 的 fetch 目标；模拟离线/失败应移走或重命名原始仓库目录。
- 上游技能 = 树里最外层包含合法 `SKILL.md` 的目录，忽略 `.git`、`node_modules` 等；子路径与根技能都支持。文件数 ≤1000、总量 ≤50 MB、`SKILL.md` ≤512 KB；拒绝符号链接/子模块/越界路径。frontmatter 必须有合法 kebab-case `name`（≤64）和非空 `description`（≤4000）；调用策略布尔字段非法则技能不合法。

### 预览与安装

- `previewSource` 只读 mirror，返回 repository label/ref/commit、候选技能与不可安装原因，不写库。
- `installSource` 必须带预览得到的 `commit`（或显式 ref）并在该固定版本上安装；先检查同名冲突（本地或其他来源已占名即不可安装）；读取全文件并构建 Manifest；写入 staging 目录 → 校验 → rename 到 `<data>/library/remote-<hex>`，失败回滚。支持向已有来源追加安装新技能。
- 每来源维护 `uninstalledUpstream`（不计已安装与本地同名技能）。新来源初始列表包含全部未安装项；之后只有**新出现**的未安装项才产生 `new-upstream` 回执。上游新增技能不自动安装，不会自动出现在库存。

### 刷新状态机

远端技能状态（`RemoteSkillRecord.status`）：

| 状态 | 含义 | 后续动作 |
| --- | --- | --- |
| `ready` | Home 与基线一致；上游无待应用变化 | 正常刷新可应用干净更新 |
| `drifted` | 仅本地相对基线有改动，上游无变化 | `keep-local` 或 `adopt-upstream`；刷新保留本地并生成回执 |
| `conflict` | 本地相对基线有改动，且上游也变化 | 必须决策：`keep-local` 或 `adopt-upstream`（覆盖确认）；不自动应用 |
| `update-failed` | 上游更新非法/结构错误/超限，无法应用 | 保留旧 Home 与旧基线；`update-failed` issue + `retry-refresh`；下次有效提交自动恢复 |
| `upstream-removed` | 上游同路径技能消失或改名 | 保留 Home 与激活，标记 issue；`acknowledge` 后安静；上游恢复则同步清除 |
| `local-retained` | 用户选择保留本地 | `localOverride=true`，自动更新暂停；后续 refresh 对该技能记为 skipped；当前没有直接恢复上游的 UI 路径 |

刷新由 `refreshAll` / `refreshSource` 执行：同一时间只串行运行一个 refresh job（`refreshChain`）；网络 fetch 在 `opLock` 外，不阻塞普通交互；应用变更在 `enqueue` 内。每个来源每轮都会生成一条 `RefreshReceipt`（`updated | up-to-date | attention | failed`）；干净或跳过的刷新保持安静，只落在回执中。手动刷新、启动后补做与定时刷新通过 receipt 的 `trigger` 区分。

`scan()`（每 8 秒及窗口 focus）也会重新评估本地改动/冲突状态，不只依赖 refresh，因此外部编辑器改动会在下一次扫描变成真实状态。

### 冲突处理动作

- `keep-local`：把基线更新为当前本地 Manifest，置 `localOverride=true`，状态 `local-retained`，自动更新暂停并关闭 issue。
- `adopt-upstream`：需要破坏性确认；重新 fetch 最新上游（失败时回退到 `source.lastCommit`/`appliedCommit` 缓存），校验后经 staging → backup → swap → verify 覆盖 Home；更新 description/invocation/manifest/commit，清 issue 并写入「已采用上游版本」回执。失败时旧版本保留。
- 上游移除的 `acknowledge`：持久化 `upstreamRemovedAcknowledged`，之后扫描/刷新不重复打开 issue；上游恢复时自动同步并清除标记。
- 来源级失败（`source-failed`）不修改任何技能或激活；`retry-refresh` 重新尝试，成功后清 issue；`acknowledge` 只关闭提示。
- 激活异常动作：`retry-activation`（对记录的 target 重试创建/补齐）与 `forget-activation`（移除记录，不删除 Home 或占用物）。

> 维护坑：`retry-refresh` 在 `runRefreshJob` 内不能再次调用 `refreshSource`（会重入同一互斥链而死锁）；当前实现直接调用内部刷新步骤。`adopt-upstream` 的缓存回退和清 issue 必须在同一事务式流程内完成。

### 移除来源

`removeSource` 检查关联技能是否存在本地改动（`localOverride`、`drifted`、`conflict` 等）；若存在且未传 `force: true`，返回 `LOCAL_CHANGES_PRESENT`，UI 必须第二次明确确认。成功后清理该来源安装的技能在本应用中的所有链接/激活记录、删除受管 Home（只允许 `library` 内）、移除来源/技能记录和相关 open issues，并保留本地技能与未纳管文件。

## 7. 工作区、本地目录与自定义 Agent

- **工作区**：绝对存在的目录；realpath 后禁止磁盘根、主目录本身、数据目录或已注册工作区之间的包含/重叠；名称去重。添加后立即 reconcile，会读取该工作区各 Agent 项目根。移除时只清理该 scope 中由本应用创建的链接与记录；`createdBy: 'existing'` 的链接保留并通过 `leftExistingLinks` 返回；不删 Home、不触碰项目内未纳管文件。
- **本地发现目录**：`~/Skills` 为默认且不可移除；自定义目录必须存在、不能在 Agent 根目录/默认目录/数据目录之内且不得重叠。移除只删配置项，不删文件。仅存在于发现目录、未被持久记录的技能会从库存消失，相关激活走 orphan 清理并留下 info issue；已纳管的本地技能仍由 `localSkills` 保持。
- **自定义 Agent**：名称 1–40 字符且不与现有 Agent 重名；全局目录为绝对路径，不能是磁盘根、数据目录、主目录/默认本地目录、或与本地发现目录重叠；项目目录必须是工作区内的相对 POSIX 路径（无 `..`、盘符、绝对路径、Windows 保留名等）。验证级别固定 `unverified`，默认生效时机为「新会话启动时」。移除时清理本应用创建的投影与记录，保留 existing 链接、Home 与未纳管文件。
- **设置**：`refreshIntervalMinutes` 5–1440（默认 30）、`closeToTray`（默认 true）、`theme`（`system | light | dark`，默认 system）。修改后立即落盘并触发快照；调度 tick 读取最新快照，所以间隔改动最迟在一个 30 秒 tick 后采用。
- **`openPath`**：只允许应用数据目录、默认/已配置本地目录、当前库存技能 Home、已注册工作区；不暴露任意路径打开。

## 8. 持久化与恢复

`config.json`（`ConfigState.schemaVersion = 1`）包含：settings、workspaces、customAgents、sources、remoteSkills（名称、路径、commit、manifest 基线、状态、上游移除标记、调用策略等）、localSkills、activations、issues、receipts、lastRefreshAt。

- 使用 `write-file-atomic` 写入；zod 校验整个文档。损坏时把原文件备份为 `config.corrupt-<timestamp>.json`，以默认配置继续启动并生成 `config-recovered` 诊断，而不是阻塞启动。
- 激活目标路径、来源与技能记录均保存绝对路径；Home 移动或目录链接被外部替换后，scan 会以真实状态修正并生成 issue。
- 保留上限：issues 80、resolved 30、receipts 100；撤销栈 20（仅内存）。
- 配置损坏恢复、重复副本、无效技能等发现类问题进入 `diagnostics`（设置页展示）；需要决策的异常进入 `inbox.issues`（按 `key` 去重并可自动 resolve）。

## 9. 桌面运行模型

- **窗口**：Windows/Linux `frame: false`，自绘标题栏（最小化/最大化/关闭、拖动区域、双击最大化）；macOS `titleBarStyle: hiddenInset`。初始 1380×900，最小 1040×700。窄于 1250px 时检查器从 dock 变为对话框抽屉。
- **托盘**：默认 `closeToTray: true`；关闭窗口隐藏而不是退出，后台扫描/刷新继续。托盘菜单：打开 SkillShelf、立即刷新全部来源、退出。托盘创建失败时降级为关窗退出，避免应用被隐藏后无入口。
- **调度**：启动后 900 ms 做一次 `refreshAll('startup')`；每 8 秒 `scan()`；每 30 秒检查刷新到期（`refreshIntervalMinutes`，只在有来源时）；窗口 focus 时 `scan()`。`SKILLSHELF_DISABLE_AUTO=1` 只用于测试/确定性场景。
- **资源**：`resolveResource` 兼容开发目录 `resources/` 与打包后的 `process.resourcesPath/resources/`；`electron-builder.yml` 用 `extraResources` 复制图标/托盘图片。
- **单实例**：`requestSingleInstanceLock`；第二实例激活已有窗口。

## 10. IPC 与安全边界

- `src/shared/contracts.ts` 同时是请求/响应与 `SkillshelfApi` 的单一来源；preload 逐方法映射到 `ipcRenderer.invoke`，不暴露 `ipcRenderer` 本身。
- 每个 IPC handler 用 zod 校验入参，捕获 `AppError` 并映射为带中文 `message`、`code` 与可选 `details` 的 `IpcResult`；未知错误不泄漏堆栈/路径给渲染器。
- `BrowserWindow`：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`；CSP 写在 `src/renderer/index.html`；`setWindowOpenHandler` 仅允许打开 `https://github.com/`，其余拒绝；`will-navigate` 阻止导航离开当前页面。
- 文件系统写入只发生在：`<data>`（配置、库、缓存）、适配器声明的可物化 Agent 根目录、经校验的本地发现目录读取。链接删除前校验目标确为受管投影/链接，不递归删除 Home，不跟随未知链接到外部。
- 远端文件是**数据**：只解析 `SKILL.md` 与复制普通文件；拒绝符号链接/子模块/穿越路径；不执行脚本、不安装依赖、不运行任何技能命令。

## 11. Renderer 架构

- **入口**：`src/renderer/src/main.tsx` → `App.tsx`。`App` 负责 bootstrap、订阅 `onSnapshot`、全局快捷键（`Ctrl/Cmd+K`、`/`、`Esc`）、主题乐观切换、toast 与撤销、响应式 Inspector、模态状态。`RuntimeContext` 只向组件暴露快照、视图状态与命令式回调。
- **视图**：`Inventory`（搜索/筛选/书签列/虚拟化）、`Inspector`（来源版本、只读调用策略、激活矩阵、attention、诊断）、`Inbox`（issues 与 receipts）、`Sources`（来源卡片、刷新、移除确认、来源预览入口）、`Settings`（外观、后台、本地发现、诊断、Agent 注册表、关于）。
- **派生**：`lib/derive.ts` 输出书签/矩阵/attention/issue action 标签等；`lib/labels.ts` 是中文标签唯一来源；`lib/api.ts` 解包 `IpcResult` 并将错误映射为可操作提示；`lib/toast.ts` 聚合刷新结果。
- **直接操作**：书签点击调用 `setActivation`；不预判成功，toast 与状态都来自返回结果/快照；`on` 仅在经过回读且有效状态支持时显示；异常/阻塞点击打开检查器，不假启用。
- **无障碍**：所有 dialog 有 Title/Description；命令面板用 cmdk；焦点可见；`aria-pressed/current/expanded/selected`；键盘可完成搜索、命令、对话框与矩阵；`prefers-reduced-motion` 关闭过渡；标题与语义色并用（不单靠颜色）；主要文本对比度经检查 ≥ WCAG AA。
- **响应式**：1250px 断点决定 Inspector dock 或 drawer；窗口最小宽度 1040。`useThemeSetting` 处理 `system` 媒体查询，并把 `data-theme` 写到 `<html>`。
- **虚拟化**：库存 ≤80 条走普通 `<ul>`（行高自然、语义简单）；>80 条启用 `@tanstack/react-virtual`，只挂载视口附近行（overscan 6），以 `scrollMargin` 对齐 `.app-main` 滚动容器，动态测量行高。列表面仍保留 `aria-live` 的精确计数（`共 N 个技能` / `显示 N / M 个技能`）。
- **样式**：`styles/{tokens,base,shell,inventory,inspector,views,dialogs,command}.css`，自托管 Newsreader / Manrope / Noto Serif SC / Noto Sans SC 字体；无 Tailwind。

## 12. 性能设计

详见 [PERFORMANCE.md](PERFORMANCE.md)。要点：

- 500 技能是预算上限；Row 内 `content-visibility: auto` 减少中小列表的屏外布局/绘制；>80 行切换到窗口化渲染，避免 500 × 5 个书签控件的全量挂载与筛选重挂载。
- 搜索在渲染层即时过滤（无网络、无后端往返）；搜索结果计数用 `aria-live` 公布。
- 启动时的本地扫描/读取在 Electron 主进程完成；渲染层通过一次 bootstrap 拿快照。冷/热启动预算与本机结果以实测文档为准。

## 13. 测试与验证

- **单元**：`tests/unit/github.test.ts`（引用解析、refs 最长匹配、校验）与 `tests/unit/skills.test.ts`（frontmatter、限制、Manifest、路径安全）。
- **集成**：`tests/integration/local-activation.test.ts` 用临时 home/Agent 目录验证发现、adoption、启停、undo、继承/遮蔽、工作区/自定义 Agent、本地目录与移除；`tests/integration/remote-refresh.test.ts` 用真实 `git` 的本地仓库夹具验证预览、安装、刷新、drift/conflict、缓存回退、无效更新、上游移除、拉取失败与移除保护。测试不得接触真实用户目录。
- **E2E**：`tests/e2e/*.spec.ts` 通过 Playwright `_electron` 启动真实 Electron、隔离环境、真实链接与 Git 夹具：`smoke`（首屏/启停/撤销/检查器）、`desktop-flow`（工作区/继承/移除）、`settings-flow`（主题持久化/本地目录/自定义 Agent）、`interaction-flow`（键盘搜索/命令面板/窄窗抽屉）、`remote-flow`（来源全生命周期）、`window-tray`（Windows 窗口控制与 close-to-tray）、`large-shelf`（500 技能虚拟化、滚动、搜索与激活）。`screenshots.spec.ts` 被默认 E2E 排除，用 `npm run screenshots` 生成 README 图。
- **打包冒烟**：`scripts/verify-packaged.mjs` 对 `release/win-unpacked/SkillShelf.exe` 或已安装的 `SkillShelf.exe` 运行隔离沙箱校验（`app.isPackaged`、首屏、真实链接、关闭到托盘）。
- **性能**：`scripts/benchmark.mjs` 用 500 技能/5 Agent 沙箱测启动与搜索；不进入 `npm run verify`，手动运行 `npm run benchmark`。

## 14. 扩展点

### 新增内置 Agent 适配器

在 `src/core/adapters.ts` 的 `BUILTIN_ADAPTERS` 中声明 id/name/description/verification/effectiveWhen/detectionPaths/globalRoots/projectRoots；在 `src/shared/contracts.ts` 的类型（若需要新验证级别）与 UI 图标映射处补充显示。记得更新 `docs/ADAPTERS.md`、`AGENTS.md` 的概览（如有影响）以及 `tests/integration/local-activation.test.ts` 的适配器覆盖。根优先级用 `rank` 表达，低值优先；不可物化根（只读共享）只参与有效状态，不用于创建投影。

### 新增 issue/action

1. 在 `contracts.ts` 扩展 `IssueKind`/`IssueActionId`（或复用已有通用 action）。
2. 在 `service.ts` 创建 issue 并加入 `resolveIssue` 的分支；保持 key 去重与自动 resolve 逻辑。
3. 在 `labels.ts` 与 `derive.ts` 添加中文标签/派生，在 `Inbox`/`Inspector` 渲染，UI 自动按 `issue.actions` 生成按钮。
4. 添加集成测试覆盖“创建 → 解决 → 自动恢复/安静”；若动作是破坏性/覆盖本地改动，UI 必须走现有确认框模式。

### 修改 UI 流程

先读 `src/shared/contracts.ts` 与 `lib/derive.ts`；保持 toast 以 `ActivationResult`/`IpcResult` 为准、不编造成功；若改到列表/行结构，确保 `large-shelf` E2E 与 `npm run benchmark` 仍通过；更新截图（`npm run screenshots`）与 README 引用。

## 15. 已知架构约束

- `src/core/service.ts` 仍然是较大的编排文件；它被 in-process 队列与真实文件系统副作用主导，当前不做进一步拆分以避免改变已验证的事务边界。
- 没有数据库；`config.json` 是唯一持久状态。规模上限按 500 技能设计，不是为万级库存或高并发设计。
- 刷新和本地扫描是协作式的：外部改动依赖周期扫描（8s）或 focus/refresh 被发现；不是 OS 级实时文件监听。
- `local-retained` 没有回到上游的状态迁移（见 README / 需求已知限制）；数据模型里已有 `localOverride`，后续可在 UI/契约层增加显式恢复动作，但不要把它伪装成自动更新。
- 真实 GitHub 凭据/私有仓库与 macOS/Linux 运行时未在本机验证；相关边界见 README 的验证与限制章节。
