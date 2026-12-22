# 架构

> 面向维护者。产品边界与验收标准以 [REQUIREMENTS.md](../REQUIREMENTS.md) 为准；本文解释代码如何实现它们，以及哪些不变量在改动时必须保持。

## 1. 设计约束

SkillShelf 是单用户、本地优先的独立桌面应用。所有真实状态以本机文件系统为准，应用自身只持久化「意图」与少量审计历史：

- 同名同归属是一条**技能记录**，名下可有多份**实体目录副本**（主份在前）；每份目录默认对直接读取它的 Agent 原生可见，内容各自保留；激活只增删 Agent 根目录里的链接投影。
- **有效状态**从真实目录重新推导，不从操作返回值猜测。
- 远端技能由**基线 Manifest**保护：只做可验证的替换；有本地改动就不静默覆盖。
- 本地技能只发现与托管，不改写内容；既有链接被识别，不粗暴重建。
- 破坏性操作需要确认；常规激活可撤销；移除本地技能把目录移入回收站（可恢复、彻底删除或清空）；移除工作区/自定义 Agent 不删除本体和未纳管文件。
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
│  config.json        <data>/library      Agent roots      <data>/cache/repos  │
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
| `src/core/service.ts` | 业务编排门面：初始化、扫描/校准、激活、撤销、来源、刷新、issue 处理、工作区/本地目录/自定义 Agent、回收站、设置与快照。 |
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

`electron.vite.config.ts` 构建三个目标：main、preload 与 renderer；alias `@shared` / `@renderer` 由构建配置提供。主进程与 preload 的运行时依赖只有 `yaml`、`write-file-atomic`；`zod` 打进主进程 bundle，其余 UI 依赖打进 renderer bundle。

## 3. 领域模型与不变量

### 核心视图

- **SkillView**：`id/name/description/origin/ownerScope/placement/homePath/homeDisplayPath/managedHome?/managedHomePath?/managedHomeDisplayPath?/remote?/status/invocation/duplicates`。`ownerScope` 为 `global` 或所属工作区 id：范围书架列出在该范围有激活记录的技能，以及至少一份副本仍原位留在该范围目录里的技能（`shelfSkillsForScope`），未启用的技能只在「全部」视图出现；归属只决定本体管理与移除入口。`status` 只对远端技能有意义（`ready | drifted | conflict | update-failed | upstream-removed | local-retained`）；本地为 `ready`。`placement` 区分 `in-place` 与 `managed`：扫描直接原位索引、没有受管记录的本地/工作区技能为 `in-place`；由远端记录或受管记录支持的技能为 `managed`（`managed = Boolean(claim.managed || claim.remote)`，涵盖远端技能、`localSkills` / `managedWorkspaceSkills` 记录与既有链接生成的全局本地技能）。`managed` 不保证 Home 位于 `library/`：既有链接生成的全局本地技能 Home 是链接指向的目标目录。原位工作区技能不写入 `localSkills`，由扫描根据项目 Agent 根目录实时生成，id 由 `workspaceSkillId(ownerScope, homePath)` 计算；全局 Agent 根目录里的原位技能同样不写入 `localSkills`、不创建激活记录，由扫描实时生成（id 由 `localSkillId(homePath)` 计算）。经 `adoptSkill` 纳入管理的工作区技能由 `managedWorkspaceSkills` 加载（全局原位技能纳入后写入 `localSkills` 并位于 `library/local`），`managedHome: true`，沿用原 id、归属与激活关系，`managedHomePath/managedHomeDisplayPath` 给出受管库位置（未纳入的工作区技能用它预览迁移目标）。`SkillView` 没有单值 `scope` 字段，激活范围由 `snapshot.activations` 的实际关系推导。
- **SourceView**：来源的仓库引用、resolved ref、最近 commit/检查/刷新状态、已安装技能名、完整仓库技能目录 `skills`（含 `installed | available | blocked` 状态）与未收录数量。
- **TrashEntryView**：回收站中的本地技能：原技能 ID、名称、描述、归属 `ownerScope/ownerScopeLabel`、原位置 `originalHomePath/originalHomeDisplayPath`、当前目录 `trashPath/trashDisplayPath` 与 `removedAt`。
- **ActivationView**：`skillId × agentId × scopeKey`，带一个或多个 `targets`（同 Agent 多根时可能多个），每个 target 有实际路径、根标签、`createdBy: 'app' | 'existing'` 及回读健康度。
- **EffectiveIndex**：`[agentId][scopeKey][skillId] → EffectiveCell`，由真实根目录存在性推导，不从激活记录复制。
- **Issue**：需要处理的问题（本地改动、冲突、更新失败、上游移除、激活阻塞、旧版工作区纳管迁移）。带 `skillId` 的 open issue 显示在对应技能检查器的「需要留意」里，按钮来自 `issue.actions`；来源级失败（`source-failed`）通过来源卡片的 `lastStatus` / `lastError` 呈现，来源页不渲染 `snapshot.issues`。
- **RefreshReport**：单次来源刷新的即时结果（`updated | up-to-date | attention | failed` 与变更摘要），只随本次调用返回，不写入配置。
- **Snapshot**：以上全部 + workspaces、agents、settings、localDirs、trash、diagnostics、lastRefreshAt、revision、scannedAt。`revision` 只在快照指纹变化时递增。

### 必须保持的不变量

| 不变量 | 代码中的保证 |
| --- | --- |
| **I1 技能与副本** | 同名同归属在技能库中是一条技能记录，名下可有多份实体目录（`SkillView.copies`，主份在前）：项目不同 Agent 根、全局根或受管库中的同名合法目录各算一份副本，各自保留内容，不合并、不同步、不比较、不覆盖。主份固定：受管记录 id 等于技能行 id 的副本优先，否则第一份原位副本，不因停用/启用切换。主份可在 `library/`、本地发现/既有链接位置、全局或项目 Agent 根目录中的原位目录或 `library/local/<技能名>`；其余副本在受管库使用 `<技能名>--<来源>` 目录名并以带 `skillId` 分组键的记录持久化。全局与不同工作区允许同名技能，各自是独立实体。 |
| **I2 投影式激活** | 常规启用创建指向所选副本（该 Agent 在当前范围根目录对应的 `originPath`/同路径副本，否则主份）的目录链接；停用只移除链接与记录。停用原位可见时只把被点 Agent 直接读取的那份原位目录迁入受管库，同目录的其他读者随之停用并在回执中列出；重新启用按各自物化根写受管链接，不再往共享目录放回真实目录；任何停用路径都不删除目录内容；移除来源只删除其明确管理的远端副本；移除单个本地技能把该技能名下全部目录移入 `<data>/trash` 回收站并清理激活记录，远端技能移除删除受管副本且不进入回收站。 |
| **I3 作用域语义** | 归属决定技能由谁管理与从哪里移除：范围书架只列出真正在该范围的技能（该范围有激活记录，或至少一份副本仍原位留在该范围目录里的原位技能），仅归属该范围而既未启用也不在该范围文件里的技能不上书架，只出现在「全部」视图。全局视图与工作区视图统一按「来源 / 本地」分组（`shelfSkillsForScope`）。技能可在任意范围启用；同一技能可同时在全局和多个工作区生效，各范围关系独立启停、互不迁移。同一 `(技能 × Agent)` 不能同时在全局和任何工作区生效：工作区目标与全局关系冲突，全局目标与任一工作区关系冲突；同范围直接拒绝（`CONFLICT`，带 `details.conflicts`），带 `replaceConflicts: true` 时先停用旧范围再启用新范围，失败/被占用回滚恢复旧范围。全局写入 Agent 全局根；工作区写项目根。工作区 context 合并项目根 + 全局根，按根 rank 排序；全局激活不能在工作区单独屏蔽，但可确认把该 Agent 从全局移到工作区启用。原位技能要启用到原位置以外的范围必须先 `adoptSkill`（否则 `VALIDATION`）。`effective` 对所有范围按真实根目录计算，工作区技能在其他范围不再固定不可用。 |
| **I4 来源生命周期** | 本地技能只读托管、不参与刷新；远端技能由 `RemoteSkillRecord.manifest` 基线保护，刷新只更新 Home。 |
| **I5 有效状态优先** | UI 的「已启用」由 `activations` 回读结果 + `effective` 推导；`getBookmarkState` 区分 `on / inherited / anomaly / native / blocked / off`，不拿意图冒充成功。 |
| **I6 原子与可逆** | 链接经临时链接 + rename 发布；远端 Home 更新走 staging → backup → swap → verify；失败保留旧版；原生托管与纳入管理的 Home 迁移用 `relocateSkillHome`（同卷 rename / 跨卷 staging + Manifest 校验，失败恢复原目录），链接改指失败时连同目录一起回滚。启用/停用、纳入管理与跨范围移动可撤销（进程内最近 20 步）。破坏性操作有确认。 |
| **I7 验证后回执** | 每次启停后回读真实根目录；`ActivationResult.verified` 只有 `active`/`inactive` 才为 true；toast 依据结果而非调用意图；被占用或部分未生效的投影生成 issue，缺失投影静默剔除。 |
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

0. **旧版工作区纳管恢复**：扫描占名之前处理 `library/local` 中带工作区激活的本地记录；`findWorkspaceRestoreTarget` 只在「仅被一个工作区、单个位于项目内的链接引用，且无全局激活」时给出唯一候选，`restoreAdoptedDirectory` 校验内容后把目录放回原项目位置并删除书库副本与旧记录。存在全局启用、多个工作区或链接不匹配等歧义时保留在全局书库，并维护 `workspace-adoption` issue（`restore-to-workspace` / `keep-in-global`；`keptInGlobal` 记录用户的保留选择）。`init` 另会把旧配置 `ignoredLocalSkills` 中仍存在的合法技能目录移入 `<data>/trash` 生成回收站记录；`reconcile` 先静默清理 `trash` 中目录已丢失或不再是目录的记录。
1. **占名**：远端记录先占名（防止本地同名劫持远端技能），再加载 `localSkills` 持久记录（仅全局书库；带 `skillId` 的其余受管副本并入同一条技能行）。
2. **本地发现**：扫描 `~/.agents/skills` 与 `localDiscoveryDirs`，合法技能保留原位、只读、自动出现；不跟随符号链接越过发现根。默认目录本身是 DSH 的共享根，会按原目录内技能扫描；嵌套在其他 Agent 根内的自定义目录会跳过并生成 `local-dir-overlap`。
3. **全局 Agent 根目录里的真实目录技能**：仅对 `scopeKey === 'global'` 的根，把直接位于根内的真实技能目录原位、只读地登记为全局归属的原位技能（`placement: 'in-place'`，id 为 `localSkillId(homePath)`）；不搬移、不复制、不建链接、不写 `localSkills`、不创建激活记录，也不改写根目录，能扫描该根的 Agent 直接原生可见。同名合法目录作为同一技能行下的其余副本（例如 `~/.dsh/skills/<名>` 与 `~/.agents/skills/<名>`）。只有用户确认（停用某 Agent 的原生可见，或把技能启用到原位置以外的范围）时才经 `adoptSkill` 把相应副本迁入 `<data>/library/local/<技能名>`（主份）或 `<技能名>--<来源>`（其余副本）并写入 `localSkills`（`adoptedOrigin: 'global'`、`originPath`），原位置不留真实目录，既有投影改指新 Home。工作区根目录绝不执行这一步。
3b. **工作区根目录里的真实目录技能**：只读索引为 `ownerScope = workspaceId` 的工作区技能，先扫到的原位目录成为主份；不写入 `localSkills`、不复制进书库、不创建链接；原生位于根目录内的 Agent 由有效状态直接判定为 `via: 'native'`。同一工作区其他 Agent 根目录里的同名合法目录作为其余副本挂在同一技能行下（各自保留内容），不改写也不合并。
3c. **受管工作区副本**：`managedWorkspaceSkills` 记录（`adoptSkill` 纳入管理或 `convertNativeSkill` 产生，按 `record.skillId ?? record.id` 分组）加载为对应工作区技能行下的受管副本，主份 `homePath` 位于 `<data>/library/workspaces/<workspaceId>/<技能名>`，其余副本位于 `<技能名>--<来源>`，不进入全局书库，也不由项目根扫描发现。记录沿用原技能 id；若目录缺失/非法或被加入 `ignoredLocalSkills`，只移除该条记录并按需写 `invalid-skill` 诊断；若同名原位技能已占名（例如项目里重新放回同名目录），原位目录成为其余副本并保留受管主份，按主份固定规则归一。加载顺序位于项目根索引之后、既有链接采纳之前。
4. **Agent 根目录里的既有链接**：解析真实目标，并先遍历全部 `claimsById` 的 `copies` 按 `homeRealPath` 找到副本所有者：指向任一副本的链接采纳为 `createdBy: 'existing'` 激活 target，避免全局根里指向工作区技能副本的链接被重复登记成全局技能；指向未占名且合法的外部技能时，工作区链接生成工作区技能，全局链接生成全局本地技能。指向同名其他位置的链接记入 `duplicates` 并写 `duplicate-local` 诊断。技能已不在库存的孤立记录清理时会保留有效或既有链接路径。
5. **远端状态**：逐个技能比较 Home Manifest 与基线；检测本地改动/上游变化，更新 `drifted`、`conflict`、`update-failed`、`upstream-removed` 等状态并同步 issue。
6. **激活验证**：逐 target 回读 `active | missing | blocked`；缺失的 target 从记录剔除（`app` 创建的悬空链接一并清理），记录没有剩余 target 时删除记录并关闭 issue；仍有 target 时关系为 `active`（全部生效）、`partial`（部分投影未生效）或 `blocked`（投影被阻塞），只有 `partial` / `blocked` 保留 `activation-blocked` issue（动作为 `retry-activation` / `forget-activation`）。技能已不在库存的孤立记录静默清理（含 `app` 创建的悬空链接与相关 issue），不生成 issue。
7. **有效状态**：对每个 skill × agent × scope，读取当前 context 的真实根目录条目（投影、原生技能、未纳管技能、占位物、坏链），与技能名下全部副本的 `homeRealPath` 比对后经适配器优先级得到 winner，输出 `available | shadowed | blocked | inconsistent | not-visible` 与 `via`（`native` / `global` / `workspace` / `other` / `none`），命中的副本记在 presence 的 `matchedCopyPath`；workspace 的 `available` 可以是继承全局的 `via: 'global'`，也可以来自工作区激活的 `via: 'workspace'`。工作区技能名下的同名合法目录都属于该技能的副本，Agent 直接读自己根里那份即为 `native`；不属于该技能的其他同名项才使全局书库技能落入 `shadowed`。同一根内策略冲突或来源不明时可得到 `inconsistent`。
8. **裁剪与落盘**：issues 80（resolved 30）；`write-file-atomic` 保存配置；必要时递增 `revision` 并广播。

发现类诊断 `invalid-skill | duplicate-local | adoption-failed | local-dir-overlap | config-recovered` 保存在快照并在设置页以诊断列表呈现；它们不伪装成需要用户立即决策的阻塞项。

### 路径与链接

- Windows 用目录 **junction**（无需管理员权限），其他平台用目录 symlink；创建前校验目标不是占用物，发布用临时链接 + rename；绝不覆盖已有目录或文件。
- 路径比较使用 `pathKey`/`samePath`（Windows 大小写不敏感）；`init()` 对 home/data 做 realpath 规范化，避免 Windows 8.3 短路径与长路径不一致。
- 根缓存按 root 缓存目录条目，扫描后统一刷新；任何改变根目录的操作都必须让缓存失效，否则有效状态可能陈旧。

## 5. 激活、有效状态与撤销

### 启用

1. 校验顺序：若该技能在目标范围已原位可见（`native`）直接返回成功且不写链接；若技能主份是原位技能且目标范围不是 `ownerScope`，抛出 `VALIDATION`（提示先纳入管理）；若同一 `(skill × agent)` 在相对的范围已有关系（工作区目标查全局关系，全局目标查所有工作区关系）且未带 `replaceConflicts`，抛出 `CONFLICT`（`details.conflicts` 列出旧范围）；带 `replaceConflicts: true` 时逐个停用旧范围关系，再在新范围启用，停用、启用抛错或被占用时回滚并恢复旧范围，成功后生成带 `movedFromScopeKeys` 的移动撤销条目。随后在 `target skill × agent × scope` 上解析可物化根（同 Agent 内 rank 小优先；工作区优先项目根，否则回退全局根）。同一技能可以对不同 Agent 在不同范围独立启用。
2. 目标路径为 `<root>/<skill.name>`；链接目标按「该 Agent 在当前范围根目录对应的 `originPath` 或同路径副本，否则主份」选定。如已是本技能任一副本的链接，则采纳现有链接而非重建。
3. 目标不存在 → 创建原子链接 → 回读 realpath 与可读性；成功则创建/更新关系记录。
4. 目标被其他内容占用 → **不覆盖**，返回 `blocked`、`verified: false`，写 `activation-blocked` issue。同名位置上是本技能另一份原位副本时只返回无需启用的说明，不写关系记录或 issue。
5. 一个 Agent 可能有多个既有 target（例如 DSH 的 `.dsh` 与 `.agents`）；已有关系启用时补齐缺失 target，不破坏已生效 target。

### 停用

1. 找出记录中的 targets 以及各相关根内的同名链接；只处理指向该技能任一副本的链接。
2. 若目标位置是技能副本的原位实体目录，不删除它，返回拒绝并提示先把这份目录纳入受管库（UI 的 `adopt-stop` 确认框调用 `adoptSkill` 完成迁移与停用）。
3. 成功移除链接后删除关系记录；即使目标被外部内容占用，也不触碰占用者，只清理记录并给出 outcome。之后 `scan` 会按真实状态重新呈现。

`ActivationResult.outcome` 为 `active | inactive | partial | broken | blocked`；`verified` 只在完全成功（active/inactive）时为 true。撤销令牌只对实际变更生成，保存在内存（最多 20 条），执行反向操作且不再生成新令牌；重启失效。移动条目（带 `movedFromScopeKeys`）的撤销会停用新范围、恢复旧范围，失败回滚。启停/撤销的 UI toast 一律使用结果消息。

跨范围移动（带 `replaceConflicts: true`）的新范围启用抛错或因目标被占用返回 `blockedMessage` 时，核心层在停用旧范围前已完成的改动上逐个恢复旧范围并重新核对实际状态：恢复调用抛错或被阻塞都计入恢复失败，不再静默忽略；结果带 `recovery`（旧范围 `restored`、各范围来自快照的实际 `active` 状态、全部旧范围是否恢复）。恢复成功时 `outcome: 'blocked'`、`verified: false`、无 `undoToken`，消息明确“没有迁移，原范围仍然可用（已重新核对）”；恢复失败时 `outcome: 'broken'`、无 `undoToken`，结果带一次性 `retryToken` 与失败详情。`retryActivationRecovery({ retryToken })` 逐个恢复旧范围并重新核对：全部旧范围经关系记录与实际有效状态确认后才返回 `verified: true` 并显示“已恢复原范围”，否则保留新的 `retryToken` 与刷新后的实际状态。UI 的 `move` 确认框在恢复成功时把结果消息留在框内以便直接重试；恢复失败时关闭确认框并展示由 `recovery` 驱动的持久恢复对话框（列出各范围实际状态，提供“重试恢复原范围”“查看详情”和关闭），重试与查看详情不在前端推导恢复状态；所有失败结果先采用返回的最新快照。

### 纳入管理与原位技能

`adoptSkill({ skillId, agentId?, enable? })` 把一个原位副本纳入受管库，按 `skill.ownerScope` 分流；`enable` 表示同一次操作内纳入管理并为目标 Agent 在目标范围启用：

- 带 `agentId`（`adopt-stop`）时，取该 Agent 在 `ownerScope` 实际直接读取的全部原位副本（`presence.kind === 'native'` 的副本）；不带时取主份（须为原位副本）。
- 全局副本：主份迁入 `<data>/library/local/<技能名>`，其余副本迁入 `<data>/library/local/<技能名>--<来源>`，写入 `localSkills`（`adoptedOrigin: 'global'`、`originPath`；其余副本记录带 `skillId: 技能行 id`）。
- 工作区副本：主份迁入 `<data>/library/workspaces/<workspaceId>/<技能名>`，其余副本迁入 `<data>/library/workspaces/<workspaceId>/<技能名>--<来源>`，写入 `managedWorkspaceSkills`（保留 `ownerScope` 与 `skill.id`，写入 `originPath`；其余副本记录带 `skillId`）。

迁移时先收集指向每份被迁入副本的投影链接；带 `agentId` 时该 Agent 在 `ownerScope` 的投影移除，其余 Agent 的投影改指对应新目录（共享同一目录且没有自己生效投影的 Agent 一起停用，结果 `stoppedAgents` 按实际受影响名单回执）；任一步失败把已移动的目录与链接全部滚回原状。成功后登记内存撤销令牌（`nativeUndoEntries`，条目带本次迁入的全部副本与记录 id）；`undo` 优先匹配该表：要求全部原位置空闲，把目录迁回、投影改回、删除对应记录并重新核对；原位置被占用或受管目录已变化时拒绝且保持托管状态。

带 `enable: { agentId, scopeKey, replaceConflicts?, keepOtherReaders? }` 时，先校验目标 Agent/范围与 `(skill × Agent)` 跨范围冲突（未带 `replaceConflicts` 抛 `CONFLICT`），按目标旧关系逐个停用并启用目标范围；同时计算 `ownerScope` 中会因迁移主份而失去原生可见的其他 Agent：已有其他副本或任何生效链接（`active`/`partial`）的 Agent 保留可见，不算受影响，目标 Agent 本身不算其他读取者。`keepOtherReaders` 默认为 true：为受影响的其他读取者在各自物化根目录建立指向受管本体的链接并写入 `ownerScope` 的正常关系；为 false 时不为它们建链接并在回执列为失去可见。迁移、改指既有投影、停用目标旧关系、目标新链接与保留链接都在同一操作中完成，任一步失败或被占用时按相反顺序撤回已建链接、恢复目标旧关系、撤销迁移并还原目录与既有投影，返回 `verified: false` 与回滚后的快照及消息；成功结果带 `enable`（目标 Agent/范围、从哪些范围移动、保留与失去可见的 Agent 列表）并在消息中说明谁改到新范围、谁保留或失去可见。撤销条目附带 `enable` 元数据：`undo` 先停用目标新关系与保留关系，再迁回目录与删除记录，随后恢复目标旧范围关系；校验全部受影响读取者恢复原位可见且旧范围经核对生效，再次失败则返回未恢复项与实际状态而不抛出静默异常。`removeSkills` 移除这类受管技能时会把该技能名下全部目录移入回收站，并在回收站记录里保留主目录信息与 `extraCopies`（含 `managedKind`、`recordId`、`originPath` 与各自描述/调用策略）；`convertNativeSkill` 产生的记录没有 `originPath`，移除时同样进入回收站并以 `managedKind: 'workspace'` 恢复原 ID 与受管记录。

`convertNativeSkill({ skillId, agentId, scopeKey })` 是更早的原生工作区托管接口（后端与单测保留）：仅当技能归属该工作区、目标 Agent 在该工作区的 cell 为 `available` 且 `via: 'native'` 且 winner 命中的是主份时受理；全局技能、其余副本、已启用或未启用格返回 `VALIDATION`/`CONFLICT`。它同样校验本体是实体目录且 `path.join(root.rootPath, skill.name)` 等于 `realpath(home)`，经 `relocateSkillHome` 迁入受管库并改写投影，写 `managedWorkspaceSkills`（无 `originPath`）；结果 `outcome: 'inactive'`、`verified` 依据回读，失败回滚，可撤销。当前 UI 的行内原生书签、矩阵 `click: 'convert-native'` 格与跨范围启用统一走 `adoptSkill` 的 `adopt-stop` / `adopt-enable` 流程，不再从界面调用 `convertNativeSkill`。

激活 toast 的描述同时给出上下文（技能 · Agent · 作用域）、回读后 relation targets 的实际 `displayPath`（启用为「写入 …」，停用为「移除 …」）以及 Agent 声明的 `effectiveWhen`，让用户在一步操作后可以直接读到影响面和生效时机；纳入管理与跨范围启用的 toast 还给出本体新旧路径，并提供可回滚的撤销。

### 有效状态（Effective）

- 由 `computeEffective` 在每个 context（全局或某工作区）真实扫描 Agent 根目录；先看项目根，再看全局根（按 rank 合并）。
- 优先级高的位置存在同名条目时，低优先级同名条目为 **shadowed**（全局书库技能被不由其副本提供的同名项覆盖）；Agent 根里的同名合法目录属于该技能名下的副本，直接读取时为 **available** + `via: 'native'`（presence 的 `matchedCopyPath` 标出所读副本，不创建投影、不计入需留意）；目标被其他名称/非技能内容占用为 **blocked**；链接损坏或命名冲突等可产生 **inconsistent**；没有任何 entry 为 **not-visible**。
- `presence` 区分：`projection`（本应用链接）、`native`（Agent 目录里的真实目录副本）、`unmanaged-skill`、`blocker`、`broken-link` 等，用于解释 winner 与 `via`。
- 激活关系存在而实际不可见/被遮蔽/阻塞时，书签显示异常（琥珀）或 warning，不声称已生效；点击矩阵格显示说明；检查器不展示派生的冲突/遮蔽/阻塞卡片，「需要留意」只列出持久化的 open issue。
- 调用策略（`disable-model-invocation` / `user-invocable`）只从 `SKILL.md` 解析为只读元数据并随记录保存，与激活状态正交；检查器不展示调用策略。

### 检查器与 UI 派生

`src/renderer/src/lib/derive.ts` 是 UI 侧唯一派生层：书签状态、矩阵 cell、派生注意力项、分组 issue 摘要、收据排序/格式化等都从这里输出；`ownedSkillsForScope` 列出归属某范围的技能，`shelfSkillsForScope` 决定各范围书架（该范围有激活记录，或至少一份副本仍原位留在该范围目录里），`globallyEnabledSkills` 列出全局启用的技能，`inheritedGlobalSkillsForScope` 给出工作区顶部提示要排除已显示在当前书架的技能；`summarizeSkillEverywhere` 跨全部范围汇总单个技能的启用与需留意状态，供「全部」视图的筛选、分组统计与排序使用；`conflictingRelationsFor` 找出同一 `(技能 × Agent)` 在相对范围的关系，`activeScopesFor` / `skillScopeText` 由实际激活关系推导技能当前生效的范围。当前范围视图由 `App` 的 `scopeKey` 状态驱动（顶部单选，默认 `global`，「全部」页为常量 `ALL_SCOPE`），传给库存、命令面板与检查器；`ALL_SCOPE` 不是真实作用域，书签/矩阵/范围摘要一律不接收它。矩阵 cell 为每列一个范围分别计算 `getMatrixCellState`：自身关系按 `active / partial / warning / anomaly / blocked` 呈现；未启用但存在全局关系的工作区格为 `inherited / inherited-warning / anomaly` 且 `click: 'move'`；原位技能在所属范围命中的是某份原位副本时为 `native` + `click: 'convert-native'`（其余原生或受管副本为 `native-info`；`isInPlaceNative` 通过 `copies` 与 `matchedCopyPath` 判断）。UI 的 `on / inherited / anomaly / native / blocked / off` 与矩阵 cell 共用有效状态，不另起一套判断；不存在「自带副本」状态。`nativeStopImpact` 计算停用某个 Agent 的原位可见会一起停用哪些共用同一目录的 Agent，`adoptEnableImpact` 计算纳入管理并启用时目标副本、目标是否也在直接读取以及会受影响的其他读取者（与后端的“其他副本/已有生效链接保留可见”规则一致），`readersForCopy` 列出直接读取某份副本的 Agent。`Inspector` 只渲染头部身份、当前状态、「需要留意」（仅当 `snapshot.issues` 中存在该技能的 open issue 时出现，按钮来自 `issue.actions`）、按作用域 × Agent 排列的生效范围矩阵（含可展开的「图例与说明」）以及默认收起的「位置与来源」（逐份列出全部副本目录、受管/原位与原位置、直接读取它们的 Agent，多份时显示固定说明；远端来源/版本与打开所在文件夹）；不渲染派生的冲突/遮蔽/阻塞卡片、冲突路径的 `openPath`、调用策略、重复副本诊断，这些派生状态只体现在矩阵格的警示与悬停提示中；界面中只有检查器以 `kind: 'skill'` 打开技能本体目录，其他页面按需以 `data`、`default-local`、`local-dir`、`workspace` 打开数据目录、默认本地目录、已配置本地目录与工作区，没有界面以 `conflict` 调用 `openPath`。App 集中处理 `flowDialog` 三类确认：`adopt-stop`（停用原位可见）、`adopt-enable`（原位技能跨范围启用，一次调用后端完成纳入管理、目标启用、保留读取者与目标冲突处理）、`move`（跨范围移动，带 `replaceConflicts`）；确认框列出本体新旧路径、旧/新范围与影响面，`adopt-enable` 还列出目标 Agent、其他直接读取者及默认勾选的保留访问选项，取消保留后需在警告页二次确认；结果 toast 提供撤销，失败在框内显示错误。`move` 恢复失败时展示由后端 `recovery` 驱动、不会自动消失的恢复对话框（各范围实际状态、重试恢复原范围、查看详情），重试调用 `retryActivationRecovery` 并仅在核对成功后关闭。任何改激活语义的后端变更都需要同步更新该派生与对应 E2E。

## 6. 远端来源与刷新状态机

### 引用与 Git mirror

- `parseGithubReference` 支持 `owner/repo`、HTTPS/HTTP GitHub URL、`github.com/...`、`git@github.com:...`、`ssh://...` 与 `/tree/<ref>/<subpath>`；拒绝非 GitHub、带凭据的 URL、`blob` 链接与路径穿越。ref 解析会用远端 refs 做最长前缀匹配，因此允许含 `/` 的分支；显式 `ref`/`subPath` 会覆盖 URL 推断。
- `GitClient.ensureMirror` 在 `<data>/cache/repos/<owner>--<repo>` 下 `git clone --mirror`；已有 mirror 则 `fetch --prune --tags`。镜像目录与技能副本目录都使用可读名称；同一规范仓库只对应一个来源，重复添加合并，子目录与 ref 只用于定位引用，不截断来源范围。所有 Git 命令用参数数组、无 shell、`GIT_TERMINAL_PROMPT=0`，设置超时并分类错误（Git 缺失、认证、网络、无效 ref、其他），对外脱敏。
- **注意**：mirror 的 `origin` 在首次 clone 时固定。测试若修改 `SKILLSHELF_GIT_REMOTE_MAP` 不会改动已有 mirror 的 fetch 目标；模拟离线/失败应移走或重命名原始仓库目录。
- 上游技能 = 树里最外层包含合法 `SKILL.md` 的目录，忽略 `.git`、`node_modules` 等；子路径与根技能都支持。文件数 ≤1000、总量 ≤50 MB、`SKILL.md` ≤512 KB；拒绝符号链接/子模块/越界路径。frontmatter 必须有合法 kebab-case `name`（≤64）和非空 `description`（≤4000）；调用策略布尔字段非法则技能不合法。

### 预览与安装

- `previewSource` 只读 mirror，返回 repository label/ref/commit、候选技能与不可安装原因，不写库。候选按整仓平铺返回，不按仓库子目录分组；UI 默认不勾选任何技能，也不在预览/收录阶段选择作用域或 Agent。
- `installSource` 必须带预览得到的 `commit`（或显式 ref）并在该固定版本上收录；允许 `selectedNames: []` 仅登记来源与完整仓库目录。先检查同名冲突（本地或其他来源已占名即不可收录）；读取全文件并构建 Manifest；写入 staging 目录 → 校验 → rename 到 `<data>/library/<owner>--<repo>/<技能名>`（同仓重名追加父目录名或 `-2`、`-3`），失败清理已建副本。重复收录同一技能幂等返回空 `installedNames`。添加弹窗与来源页仓库目录都只负责把勾选的技能收录进书架，启用统一在库存中完成。
- `installSourceSkills` 从已有来源的本地镜像最新提交补装技能，复用同一套仓库校验与可读命名，并同步 `source.catalog` 与未收录清单。
- 每来源持久化 `catalog`（完整仓库技能：名称、路径、描述、SKILL.md 路径）与 `uninstalledUpstream`（不计已收录与本地同名技能）。刷新扫描整仓并更新 `catalog`；新来源初始列表包含全部未收录项，之后只有**新出现**的未收录项才进入本次刷新的变更摘要。上游新增技能不自动收录，不会自动出现在库存。

### 刷新状态机

远端技能状态（`RemoteSkillRecord.status`）：

| 状态 | 含义 | 后续动作 |
| --- | --- | --- |
| `ready` | Home 与基线一致；上游无待应用变化 | 正常刷新可应用干净更新 |
| `drifted` | 仅本地相对基线有改动，上游无变化 | `keep-local` 或 `adopt-upstream`；刷新保留本地并报告该状态 |
| `conflict` | 本地相对基线有改动，且上游也变化 | 必须决策：`keep-local` 或 `adopt-upstream`（覆盖确认）；不自动应用 |
| `update-failed` | 上游更新非法/结构错误/超限，无法应用 | 保留旧 Home 与旧基线；`update-failed` issue + `retry-refresh`；下次有效提交自动恢复 |
| `upstream-removed` | 上游同路径技能消失或改名 | 保留 Home 与激活，标记 issue；`acknowledge` 后安静；上游恢复则同步清除 |
| `local-retained` | 用户选择保留本地 | `localOverride=true`，自动更新暂停；后续 refresh 对该技能记为 skipped；当前没有直接恢复上游的 UI 路径 |

刷新由 `refreshAll` / `refreshSource` 执行：同一时间只串行运行一个 refresh job（`refreshChain`）；网络 fetch 在 `opLock` 外，不阻塞普通交互；应用变更在 `enqueue` 内。每个来源每轮都会返回一条不落盘的 `RefreshReport`（`updated | up-to-date | attention | failed`）；干净或跳过的刷新保持安静，只用于本次 toast。

`scan()`（每 8 秒及窗口 focus）也会重新评估本地改动/冲突状态，不只依赖 refresh，因此外部编辑器改动会在下一次扫描变成真实状态。

### 冲突处理动作

- `keep-local`：把基线更新为当前本地 Manifest，置 `localOverride=true`，状态 `local-retained`，自动更新暂停并关闭 issue。
- `adopt-upstream`：需要破坏性确认；重新 fetch 最新上游（失败时回退到 `source.lastCommit`/`appliedCommit` 缓存），校验后经 staging → backup → swap → verify 覆盖 Home；更新 description/invocation/manifest/commit 并清 issue。失败时旧版本保留。
- 上游移除的 `acknowledge`：持久化 `upstreamRemovedAcknowledged`，之后扫描/刷新不重复打开 issue；上游恢复时自动同步并清除标记。
- 来源级失败（`source-failed`）不修改任何技能或激活；`retry-refresh` 重新尝试，成功后清 issue；`acknowledge` 只关闭提示。
- 激活对账（每次扫描）：记录中的 target 若确认缺失（链接不存在或悬空），自动从记录移除，`app` 创建的悬空链接一并清理；记录没有剩余 target 时整个删除并关闭 issue；技能已不在库存中时同样静默清理记录与 `app` 创建的悬空链接。只有目标位置被占用（实体目录/文件、指向其他位置的有效链接）才保留 `activation-blocked` issue，动作为 `retry-activation`（对记录的 target 重试创建/补齐）与 `forget-activation`（移除记录，不删除 Home 或占用物）。

> 维护坑：`retry-refresh` 在 `runRefreshJob` 内不能再次调用 `refreshSource`（会重入同一互斥链而死锁）；当前实现直接调用内部刷新步骤。`adopt-upstream` 的缓存回退和清 issue 必须在同一事务式流程内完成。

### 批量启停与移除

- `setBatchActivation` 对 `skill × agent` 逐项执行启用或停用并一次回读验证：启用跳过已有 active 关系、原生可见（该 Agent 直接读取技能名下任一原位副本）、同一 `(技能 × Agent)` 已在相对范围启用的冲突项（工作区目标已有全局关系，全局目标已有任一工作区关系，跳过并提示旧范围），以及原位技能跨范围项（提示先纳入管理）；停用跳过未启用的项。目标被占用记为跳过并附原因，单项异常不影响其余项；每个结果带 `ok | skipped | failed` 与验证后消息。工作区视图批量作用域固定为当前工作区，全局视图可选作用域；批量 Agent 默认不选。
- `removeSkills` 逐项移除技能：远端技能校验本地改动（`includeLocalChanges` 未确认时跳过）与被占用/部分阻塞的投影，清理应用创建的链接与激活记录、保留非应用创建的既有链接、删除受管副本，来源记录与仓库目录保留以便重新收录，不进入回收站；本地技能（全局/工作区原位与受管记录）先把名下全部目录逐份用 `relocateSkillHome` 移入 `<data>/trash/<entryId>--<技能名>`（其余副本追加 `--2`、`--3` 后缀并写入 `extraCopies`），再清理该技能的全部激活记录、删除对应的 `localSkills` / `managedWorkspaceSkills` 记录（按 `id` 与 `skillId` 分组键）、关闭 issue，并写入 `trash` 记录（保留 `skillId`、主目录原位置、`managedKind`、`originPath`、`adoptedOrigin`、`keptInGlobal` 与其余目录的信息以便恢复）；任一目录移动或收尾失败会把已移动的目录全部移回原位置。回执对本地技能给出 `trashId` / `trashPath` / `trashDisplayPath`。每项独立回执，失败不改动其它项；不再向 `ignoredLocalSkills` 追加路径。

### 回收站

- `restoreTrashEntry` 校验条目及其 `extraCopies` 的字面路径严格位于 `<data>/trash` 内、`lstat` 为真实目录且 realpath 仍严格位于回收站内、工作区归属仍注册、全部原位置空闲且同归属没有同名技能；然后把目录移回原位置。若原位置在数据目录内且父目录缺失会先补建父目录；数据目录外父目录缺失时拒绝恢复。受管本地/工作区副本按记录中的 `managedKind` 与 `recordId` 重新写入 `localSkills` / `managedWorkspaceSkills`（沿用原技能 ID 与原受管目录；其余副本记录带 `skillId` 分组键）；原位目录由后续扫描重新发现。恢复同时移除当前回收站条目，并清除 `ignoredLocalSkills` 命中的原位置；不恢复原激活关系或链接，扫描后确认是否重新出现在技能库并在消息中说明。
- `deleteTrashEntry` 与 `emptyTrash` 先校验条目及其 `extraCopies` 的字面路径严格位于 `<data>/trash` 内；条目存在时拒绝非目录条目（如目录链接、文件），并校验 realpath 仍严格位于回收站内后才用 `removeManagedHome` 删除对应目录；目录已缺失的条目仍清理记录。`emptyTrash` 保留校验或删除失败的条目并在消息中列出原因。
- `trash` 记录持久化在 `config.json`；`Snapshot.trash` 按 `removedAt` 倒序输出。

### 移除来源

`removeSource` 检查关联技能是否存在本地改动（`localOverride`、`drifted`、`conflict` 等）；若存在且未传 `force: true`，返回 `LOCAL_CHANGES_PRESENT`，UI 必须第二次明确确认。成功后清理该来源安装的技能在本应用中的所有链接/激活记录、删除受管 Home（只允许 `library` 内）、移除来源/技能记录和相关 open issues，并保留本地技能与未纳管文件。

## 7. 工作区、本地目录与自定义 Agent

- **工作区**：绝对存在的目录；realpath 后禁止磁盘根、主目录本身、数据目录或已注册工作区之间的包含/重叠；名称去重。添加后立即 reconcile，会只读索引该工作区各 Agent 项目根中的技能（`ownerScope = workspaceId`，不搬移/复制/链接）；原位工作区技能不写入 `localSkills`，经 `adoptSkill` / `convertNativeSkill` 纳入管理的本体记录在 `managedWorkspaceSkills`。移除时只清理该 scope 中由本应用创建的链接、激活记录、内存派生的工作区技能索引与该工作区的受管记录；`createdBy: 'existing'` 的链接保留并通过 `leftExistingLinks` 返回；项目技能目录、受管库中的本体目录与未纳管文件保持原样，全局书库不受影响。
- **本地发现目录**：`~/.agents/skills` 为默认且不可移除（默认不自动创建，扫描时不存在即忽略）；自定义目录必须存在、不能在 Agent 根目录/默认目录/数据目录之内且不得重叠。移除只删配置项，不删文件。仅存在于发现目录、未被持久记录的技能会从库存消失，相关激活记录与 `app` 创建的悬空链接在下次扫描自动清理，不留 issue；已纳管的本地技能仍由 `localSkills` 保持。
- **自定义 Agent**：名称 1–40 字符且不与现有 Agent 重名；全局目录为绝对路径，不能是磁盘根、数据目录、主目录/默认本地目录、或与本地发现目录重叠；项目目录必须是工作区内的相对 POSIX 路径（无 `..`、盘符、绝对路径、Windows 保留名等）。验证级别固定 `unverified`，默认生效时机为「新会话启动时」。移除时清理本应用创建的投影与记录，保留 existing 链接、Home 与未纳管文件。
- **设置**：`refreshIntervalMinutes` 为 0（默认，关闭）或 5–1440、`closeToTray`（默认 true）、`theme`（`system | light | dark`，默认 system）。修改后立即落盘并触发快照；调度 tick 读取最新快照，所以间隔改动最迟在一个 30 秒 tick 后采用。
- **`openPath`**：只允许应用数据目录、默认/已配置本地目录、当前库存技能 Home、已注册工作区，以及 `conflict` 请求中属于该技能已发现冲突/占用/投影的路径；`conflict` 校验通过后只调用 `shell.showItemInFolder` 定位该文件夹/文件，不接受任意路径；界面中只有检查器以 `kind: 'skill'` 打开技能本体目录，设置与库存等页面按需以 `data`、`default-local`、`local-dir`、`workspace` 打开数据目录、默认本地目录、已配置本地目录与工作区，没有界面以 `conflict` 调用 `openPath`。库存工具栏的「重新检查」调用 `scan()`；窗口 focus 与周期扫描也会自动复核当前状态。

## 8. 持久化与恢复

`config.json`（`ConfigState.schemaVersion = 1`）包含：settings、workspaces、customAgents、sources、remoteSkills（名称、路径、commit、manifest 基线、状态、上游移除标记、调用策略等）、localSkills（全局本地技能记录，连同 `skillId` 分组键的其余受管副本记录，可带 `keptInGlobal` 标记已确认的旧版工作区纳管技能；纳入管理的全局原位副本带 `originPath` 与 `adoptedOrigin: 'global'`）、managedWorkspaceSkills（纳入管理的工作区副本记录：id、可选 skillId 分组键、ownerScope、name、description、homePath、originPath、invocation）、activations、issues、trash（回收站条目：id、skillId、name、description、ownerScope、invocation、originalHomePath、trashPath、removedAt 与可选 managedKind/recordId/originPath/adoptedOrigin/keptInGlobal/extraCopies）、ignoredLocalSkills（旧配置遗留的忽略路径；启动时把仍存在的合法目录迁入回收站，失效路径丢弃，符号链接或非法技能保留在忽略表）、lastRefreshAt。原位工作区技能不持久化，由项目目录实时扫描得出；受管工作区技能由 `managedWorkspaceSkills` 记录加载。已废弃的单值范围字段会被 zod 剥离。

- 使用 `write-file-atomic` 写入；zod 校验整个文档。损坏时把原文件备份为 `config.corrupt-<timestamp>.json`，以默认配置继续启动并生成 `config-recovered` 诊断，而不是阻塞启动。
- 激活目标路径、来源与技能记录均保存绝对路径；Home 移动或目录链接被外部替换后，scan 会以真实状态修正并生成 issue。
- 保留上限：issues 80、resolved 30；撤销栈 20（仅内存）。
- 配置损坏恢复、重复副本、无效技能等发现类问题进入 `diagnostics`（设置页展示）；需要决策的异常进入 `issues`（按 `key` 去重并可自动 resolve）。

## 9. 桌面运行模型

- **窗口**：Windows/Linux `frame: false`，自绘标题栏（最小化/最大化/关闭、拖动区域、双击最大化）；macOS `titleBarStyle: hiddenInset`。初始 1380×900，最小 1040×700。窄于 1250px 时检查器从 dock 变为对话框抽屉。
- **托盘**：默认 `closeToTray: true`；关闭窗口隐藏而不是退出，后台扫描/刷新继续。托盘菜单：打开 SkillShelf、立即刷新全部来源、退出。托盘创建失败时降级为关窗退出，避免应用被隐藏后无入口。
- **调度**：每 8 秒 `scan()`；窗口 focus 时 `scan()`；只有 `refreshIntervalMinutes > 0` 时才安排启动后 900 ms 的 `refreshAll('startup')`，并每 30 秒检查刷新到期（仅在有来源时）。`SKILLSHELF_DISABLE_AUTO=1` 只用于测试/确定性场景。
- **资源**：`resolveResource` 兼容开发目录 `resources/` 与打包后的 `process.resourcesPath/resources/`；`electron-builder.yml` 用 `extraResources` 复制图标/托盘图片，`electronLanguages` 仅保留 `zh-CN` 与 `en-US`。
- **单实例**：`requestSingleInstanceLock`；第二实例激活已有窗口。

## 10. IPC 与安全边界

- `src/shared/contracts.ts` 同时是请求/响应与 `SkillshelfApi` 的单一来源；preload 逐方法映射到 `ipcRenderer.invoke`，不暴露 `ipcRenderer` 本身。
- 每个 IPC handler 用 zod 校验入参，捕获 `AppError` 并映射为带中文 `message`、`code` 与可选 `details` 的 `IpcResult`；未知错误不泄漏堆栈/路径给渲染器。
- `BrowserWindow`：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`；CSP 写在 `src/renderer/index.html`；`setWindowOpenHandler` 仅允许打开 `https://github.com/`，其余拒绝；`will-navigate` 阻止导航离开当前页面。
- 文件系统写入只发生在：`<data>`（配置、库、缓存、回收站）、适配器声明的可物化 Agent 根目录、经校验的本地发现目录读取、以及回收站恢复写回记录的原位置。链接删除前校验目标确为受管投影/链接，不递归删除 Home，不跟随未知链接到外部；回收站删除只允许 `<data>/trash` 内的真实目录，删除前校验 realpath 未越出回收站；回收站恢复写回原位置前校验 realpath 仍位于回收站内。
- 远端文件是**数据**：只解析 `SKILL.md` 与复制普通文件；拒绝符号链接/子模块/穿越路径；不执行脚本、不安装依赖、不运行任何技能命令。

## 11. Renderer 架构

- **入口**：`src/renderer/src/main.tsx` → `App.tsx`。`App` 负责 bootstrap、订阅 `onSnapshot`、全局快捷键（`Ctrl/Cmd+K`、`/`、`Esc`）、主题乐观切换、toast 与撤销、响应式 Inspector、模态状态。`RuntimeContext` 只向组件暴露快照、视图状态与命令式回调。
- **视图**：`Inventory`（搜索/筛选、顶部单选范围视图、全局与工作区统一按「来源 / 本地」分组、仅归属当前范围的技能可勾选或移除、分组级选择与批量操作栏、书签列、虚拟化）、`Inspector`（头部身份、当前状态、仅在该技能有持久化 open issue 时出现的「需要留意」列表、按作用域列分别操作的生效范围矩阵与可展开的图例说明、默认收起的「位置与来源」）、`Sources`（来源卡片、可展开的完整仓库目录 `SourceCatalogBrowser` 与补录、刷新、移除确认、来源预览入口）、`RecycleBin`（左侧导航独立视图：回收站卡片列出原位置、回收站目录、归属与移除时间，支持恢复、彻底删除与清空，破坏性操作走 `ConfirmDialog`）、`Settings`（外观、后台、本地发现、诊断、Agent 注册表、关于）。
- **派生**：`lib/derive.ts` 输出书签/矩阵/派生注意力/issue action 标签等；`lib/labels.ts` 是中文标签唯一来源；`lib/api.ts` 解包 `IpcResult` 并将错误映射为可操作提示；`lib/toast.ts` 聚合刷新结果。
- **直接操作**：书签与矩阵格点击按状态调用 `setActivation`、`adoptSkill` 或打开对应确认框并返回新快照；不预判成功，toast 与状态都来自返回结果/快照；`on` 仅在经过回读且有效状态支持时显示；异常/阻塞点击显示说明或打开检查器，不假启用。
- **无障碍**：所有 dialog 有 Title/Description；命令面板用 cmdk；焦点可见；`aria-pressed/current/expanded/selected`；键盘可完成搜索、命令、对话框与矩阵；`prefers-reduced-motion` 关闭过渡；标题与语义色并用（不单靠颜色）；主要文本对比度经检查 ≥ WCAG AA。
- **响应式**：1250px 断点决定 Inspector dock 或 drawer；窗口最小宽度 1040。`useThemeSetting` 处理 `system` 媒体查询，并把 `data-theme` 写到 `<html>`。
- **虚拟化**：库存展开后的可见技能 ≤80 条走普通 `<ul>`（含分组行，行高自然）；>80 条启用 `@tanstack/react-virtual` 对扁平化后的「分组行 + 技能行」虚拟化，只挂载视口附近行（overscan 6），以 `scrollMargin` 对齐 `.app-main` 滚动容器，动态测量行高。列表面仍保留 `aria-live` 的精确计数（`共 N 个技能` / `显示 N / M 个技能`）。折叠状态按 `localStorage` 持久化，搜索或状态筛选时自动展开命中分组。
- **样式**：`styles/{tokens,base,shell,inventory,inspector,views,dialogs,command}.css`，自托管 Newsreader / Manrope / Noto Serif SC / Noto Sans SC 字体；Noto Serif SC 由 `scripts/subset-serif-font.py` 按 GB2312 与界面文案子集化，缺失字符回退系统衬线字体；无 Tailwind。

## 12. 性能设计

详见 [PERFORMANCE.md](PERFORMANCE.md)。要点：

- 500 技能是预算上限；Row 内 `content-visibility: auto` 减少中小列表的屏外布局/绘制；>80 行切换到窗口化渲染，避免 500 × 5 个书签控件的全量挂载与筛选重挂载。
- 搜索在渲染层即时过滤（无网络、无后端往返）；搜索结果计数用 `aria-live` 公布。
- 启动时的本地扫描/读取在 Electron 主进程完成；渲染层通过一次 bootstrap 拿快照。冷/热启动预算与本机结果以实测文档为准。

## 13. 测试与验证

- **单元**：`tests/unit/github.test.ts`（引用解析、refs 最长匹配、校验）、`tests/unit/skills.test.ts`（frontmatter、限制、Manifest、路径安全）、`tests/unit/paths.test.ts`、`tests/unit/attention-actions.test.ts`（冲突处理动作）、`tests/unit/native-cell.test.ts`（原位副本在所属范围的矩阵格为 `convert-native`、继承全局格为 `move`、受管副本为 `native-info`）、`tests/unit/native-stop.test.ts`（停用原位可见时一起停用的 Agent 名单、原位跨范围启用的影响面与副本读者）与 `tests/unit/scope-shelf.test.ts`（范围书架只收该范围有激活记录或至少一份副本仍原位留在该范围目录里的技能、跨范围摘要）。
- **集成**：`tests/integration/local-activation.test.ts` 用临时 home/Agent 目录验证发现、adoption、启停、undo、继承/遮蔽、工作区/自定义 Agent、本地目录与移除；`tests/integration/workspace-skills.test.ts` 覆盖工作区归属、同名多份目录、原位纳入管理与托管迁移/撤销/占用回滚/移除保留；`tests/integration/multi-copy.test.ts` 覆盖分副本停用与接回、共享目录一起停用与回执、全局共享根停用/撤销、多目录移除与整组恢复；`tests/integration/multi-scope.test.ts` 覆盖多范围独立、同 Agent 冲突拒绝与 `replaceConflicts` 一步迁移及撤销、原位技能跨范围先纳入管理、批量冲突/跨范围跳过回执、原位技能纳入并启用时保留/放弃其他读取者及整步回滚与撤销，以及跨范围移动的新范围失败恢复旧范围/二次失败报告实际状态与重试恢复；`tests/integration/unified-scope.test.ts`、`source-catalog-batch.test.ts` 与 `recycle-bin.test.ts` 覆盖统一书架、来源目录/批量操作、本地技能进回收站、恢复原位置与受管记录、占用/工作区移除拒绝、彻底删除/清空、回收站外路径与链接逃逸拒绝及旧忽略项迁移；`tests/integration/remote-refresh.test.ts` 用真实 `git` 的本地仓库夹具验证预览、安装、刷新、drift/conflict、缓存回退、无效更新、上游移除、拉取失败与移除保护。测试不得接触真实用户目录。
- **E2E**：`tests/e2e/*.spec.ts` 通过 Playwright `_electron` 启动真实 Electron、隔离环境、真实链接与 Git 夹具：`smoke`（首屏/启停/撤销/检查器、本地技能移除进回收站/恢复/彻底删除、原位技能跨范围纳入）、`catalog-flow`（完整来源目录补录、按来源分组库存与批量启停/移除）、`scope-flow`（顶部范围视图、工作区启用全局技能后的书架呈现与确认纳入、继承书签迁移与撤销、矩阵按范围独立启停、`adopt-stop` 与原位跨范围 `adopt-enable` 的影响面/保留选项/二次确认及撤销、跨范围移动恢复成功提示与恢复失败的持久对话框及重试、技能在全局与工作区分别启用时同时出现在两个书架）、`all-view`（未启用的技能只出现在「全部」页、行内无书签、在检查器矩阵里启用）、`agent-registry`（设置页 Agent 注册表默认单行折叠、按需展开说明与验证级别、生效时机、根目录或自定义目录，未探测提示，共用物化方式只在页脚说明一次，并覆盖添加自定义 Agent）、`settings-flow`（主题持久化、本地发现目录与自定义 Agent 闭环）、`interaction-flow`（键盘搜索、命令面板、窄窗检查器抽屉与 Esc）、`window-tray`（窗口控制与关闭到托盘偏好）、`desktop-flow`（工作区书架、全部视图与全技能选择器、纳入管理与回收站移除）、`remote-flow`（远端预览、安装、刷新、冲突、漂移保护与移除）、`large-shelf`（500 技能虚拟化、滚动、搜索与启停）、`adopt-upstream`（采用上游前弹确认框，取消保留本地改动，确认后覆盖并关闭 issue）。
- **打包冒烟**：`scripts/verify-packaged.mjs` 对 `release/win-unpacked/SkillShelf.exe` 或已安装的 `SkillShelf.exe` 运行隔离沙箱校验（`app.isPackaged`、首屏、真实链接、关闭到托盘）。
- **性能**：`scripts/benchmark.mjs` 用 500 技能/5 Agent 沙箱测启动与搜索；不进入 `npm run verify`，手动运行 `npm run benchmark`。

## 14. 扩展点

### 新增内置 Agent 适配器

在 `src/core/adapters.ts` 的 `BUILTIN_ADAPTERS` 中声明 id/name/description/verification/effectiveWhen/detectionPaths/globalRoots/projectRoots；在 `src/shared/contracts.ts` 的类型（若需要新验证级别）与 UI 图标映射处补充显示。记得更新 `docs/ADAPTERS.md`、`AGENTS.md` 的概览（如有影响）以及 `tests/integration/local-activation.test.ts` 的适配器覆盖。根优先级用 `rank` 表达，低值优先；不可物化根（只读共享）只参与有效状态，不用于创建投影。

### 新增 issue/action

1. 在 `contracts.ts` 扩展 `IssueKind`/`IssueActionId`（或复用已有通用 action）。
2. 在 `service.ts` 创建 issue 并加入 `resolveIssue` 的分支；保持 key 去重与自动 resolve 逻辑。
3. 在 `labels.ts` 与 `derive.ts` 添加中文标签/派生，在 `Inspector` 渲染，UI 自动按 `issue.actions` 生成按钮。
4. 添加集成测试覆盖“创建 → 解决 → 自动恢复/安静”；若动作是破坏性/覆盖本地改动，UI 必须走现有确认框模式。

### 修改 UI 流程

先读 `src/shared/contracts.ts` 与 `lib/derive.ts`；保持 toast 以 `ActivationResult`/`IpcResult` 为准、不编造成功；若改到列表/行结构，确保 `npm run benchmark` 通过并同步 `docs/PERFORMANCE.md`，同时同步 README 与架构文档。

## 15. 已知架构约束

- `src/core/service.ts` 仍然是较大的编排文件；它被 in-process 队列与真实文件系统副作用主导，当前不做进一步拆分以避免改变已验证的事务边界。
- 没有数据库；`config.json` 是唯一持久状态。规模上限按 500 技能设计，不是为万级库存或高并发设计。
- 刷新和本地扫描是协作式的：外部改动依赖周期扫描（8s）或 focus/refresh 被发现；不是 OS 级实时文件监听。
- `local-retained` 没有回到上游的状态迁移（见 README / 需求已知限制）；数据模型里已有 `localOverride`，后续可在 UI/契约层增加显式恢复动作，但不要把它伪装成自动更新。
- 真实 GitHub 凭据/私有仓库与 macOS/Linux 运行时未在本机验证；相关边界见 README 的验证与限制章节。
