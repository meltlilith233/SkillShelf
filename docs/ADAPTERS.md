# Agent 适配器约定

> 本文说明 SkillShelf 如何把「技能 × Agent × 作用域」物化到不同 Agent 的目录中、如何推导有效状态，以及如何新增或自定义适配器。产品边界见 [REQUIREMENTS.md](../REQUIREMENTS.md)，整体实现见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 1. 适配器负责什么

每个 Agent 适配器声明：

- **探测路径**：决定该内置 Agent 在本机是否「已探测」；
- **全局根目录**与**工作区根目录**：真实路径、模板、标签、优先级 `rank`、是否可物化；
- **物化方式**：Windows 用 `junction`，其他平台用 `symlink`（由 `materializationForPlatform()` 决定）；
- **解析优先级**：同 Agent 内 `rank` 数字越小越优先；
- **生效时机**与**验证级别**：如实展示给用户，不假装知道运行时的实时行为。

适配器代码集中在 [`src/core/adapters.ts`](../src/core/adapters.ts)。核心服务只依赖 `AgentRuntime` 与根目录描述，不写死任何 Agent 名称；UI 只渲染 `AgentView` 的声明。

## 2. 内置 Agent 根目录

| Agent | id | 全局根目录（rank / 可物化） | 工作区根目录（rank / 可物化） | 验证级别 |
| --- | --- | --- | --- | --- |
| **DSH**（DeepSeek Harness） | `dsh` | `~/.dsh/skills`（400 / 是）；`~/.agents/skills`（500 / 共享只读） | `<工作区>/.dsh/skills`（100 / 是）；`<工作区>/.agents/skills`（200 / 只读） | `verified` |
| **Claude Code** | `claude-code` | `~/.claude/skills`（400 / 是） | `<工作区>/.claude/skills`（100 / 是） | `convention` |
| **Codex** | `codex` | `~/.codex/skills`（400 / 是）；`~/.agents/skills`（500 / 共享只读） | `<工作区>/.codex/skills`（100 / 是）；`<工作区>/.agents/skills`（200 / 只读） | `convention` |
| **WorkBuddy** | `workbuddy` | `~/.workbuddy/skills`（400 / 是） | `<工作区>/.workbuddy/skills`（100 / 是） | `convention` |
| **Cursor** | `cursor` | `~/.cursor/skills`（400 / 是） | `<工作区>/.cursor/skills`（100 / 是） | `convention` |

**探测规则**：对内置 Agent，任一 `detectionPaths` 目录存在即 `detected = true`：

- DSH：`~/.dsh`、`~/.agents`、任一工作区的 `.dsh` 或 `.agents`；
- 其余：`~/.<agent>`（`.claude` / `.codex` / `.workbuddy` / `.cursor`）或任一工作区对应 `.claude` 等。

**可启用条件**：`detected || !builtin`。未探测到的内置 Agent 仍出现在设置注册表和说明中，但不能被启用；添加自定义 Agent 后永远可启用。工作区根目录即使目录尚不存在也会被列为 context 的解析位置（启用时创建）。

**验证级别的含义**：

| 级别 | 含义 | 当前实现 |
| --- | --- | --- |
| `verified` | 已通过真实读取/源码核对确认目录、优先级与读取方式 | DSH：依据已安装 DSH 0.3.0-rc.2 的 `dsh-skill-filesystem` README/源码核对根目录、rank 与物化属性 |
| `convention` | 按 Agent 的公开目录约定接入，尚未在真实运行时逐项验证 | Claude Code、Codex、WorkBuddy、Cursor |
| `unverified` | 完全依据用户声明的目录与生效时机 | 所有自定义 Agent |

「已验证」只描述目录与优先级约定经过核对，不代表 SkillShelf 控制 Agent 何时读取目录，也不代表该 Agent 的所有版本都保持同一约定。修改内置约定时请同时更新本表、`adapters.ts` 与测试。

### DSH 的多根与优先级

DSH 会同时读取项目级与用户级的多个根，且共享根是只读的（由 DSH 自身物化/读取）。按 DSH 0.3.0-rc.2 的 rank：

1. `<工作区>/.dsh/skills` — rank 100，可物化；
2. `<工作区>/.agents/skills` — rank 200，只读共享；
3. `~/.dsh/skills` — rank 400，可物化；
4. `~/.agents/skills` — rank 500，只读共享。

因此：

- 在某个工作区启用 DSH 技能时，本应用在 `<工作区>/.dsh/skills/<name>` 创建链接（rank 100）。
- 在全局启用时，写入 `~/.dsh/skills/<name>`（rank 400）。
- 只读共享根（`.agents/skills`）不用于创建投影；如果那里已有同名技能，它可能按优先级遮蔽或产生 `shadowed`/`inconsistent`，有效状态会如实呈现。
- 多个根同时可见时以最低 rank 的条目为 winner；具体条目类型（本应用投影 / 原生目录 / 未纳管技能 / 占用物 / 坏链）由 `computeEffective` 判定。

### Codex 的双根与优先级

Codex 同时读取项目级与用户级的 `.codex/skills` 与 `.agents/skills`，优先级与 DSH 一致：

1. `<工作区>/.codex/skills` — rank 100，可物化；
2. `<工作区>/.agents/skills` — rank 200，只读共享；
3. `~/.codex/skills` — rank 400，可物化；
4. `~/.agents/skills` — rank 500，只读共享。

因此，启用 Codex 时只在 `.codex/skills` 创建链接，`.agents/skills` 里的同名技能参与有效状态但不写入投影。直接位于 `.agents/skills` 的原位技能对 Codex 原生可见，无需再为它启用 Codex。Codex 的探测仍只依据 `~/.codex` 或工作区 `.codex`，仅存在共享目录不会把 Codex 标为已探测。

### 生效时机（声明值）

| Agent | `effectiveWhen`（展示值） |
| --- | --- |
| DSH | 下一次技能目录读取或文件监听刷新时 |
| 其余内置 Agent | 新会话启动时 |
| 自定义 Agent | 用户填写的值；默认「新会话启动时」 |

这些是帮助用户理解影响面的说明，不是运行时探测结果。UI 在检查器的「图例与说明」与「技能详情」中展示，不把「已写入链接」夸大为「Agent 已加载」——激活结果中的「已验证生效」只表示实际根目录回读与有效状态推导通过。

## 3. 作用域与有效状态

### 根的顺序

`getRootsForContext(adapter, scopeKey, workspaces)`：

- `scopeKey === 'global'`：只取 `adapter.globalRoots`，按 `rank` 升序；
- `scopeKey` 为工作区：取该工作区的 `projectRoots` 与 `globalRoots` 合并，按 `rank` 升序；相同 rank 的排序规则由适配器定义顺序/实现保证。

`getPrimaryMaterializeRoot(adapter, scopeKey, workspaces)` 选择新投影写入的位置：

- 全局：可物化的全局根中 rank 最小者；
- 工作区：可物化的项目根中 rank 最小者；若无项目根，则回退到第一个可物化的全局根（代表「工作区关系实际物化在用户级目录」的 Agent；当前内置 Agent 均有项目根）。

### Effective 状态

`EffectiveCell.status` 取值：

| 状态 | 含义 |
| --- | --- |
| `available` | 在 context 中真实可见（由 winner 提供）；`via` 指示是 `workspace`、`global`、`native` 还是 `other` |
| `shadowed` | 本应用投影存在，但被更高优先级的同名项覆盖（不由本技能的副本提供） |
| `blocked` | 应为投影的位置被非本技能内容占用，或投影无法建立 |
| `inconsistent` | 同一根/多根解析出现冲突或来源不明，无法给出单一可信结果 |
| `not-visible` | 当前 context 没有可见条目 |

`via: 'global'` 只说明可见性来自全局继承；不代表 workspace 自身存在激活关系。`via: 'native'` 表示 Agent 直接读取该技能名下的某份原位目录（`presence.matchedCopyPath` 标出是哪一份），不写入链接、不计入需留意。同一项目不同 Agent 根下的同名合法目录都是该技能名的实体副本，各自对直接读取它的 Agent 原生可见。UI 的书签与矩阵据此区分「当前工作区已启用」「继承全局启用」「原生可见」与「未启用」。

同名遮蔽、根目录被占用属于**有效状态事实**，会进入书签异常态，并在检查器生效范围矩阵的对应格子显示警示与悬停提示（说明是哪个 Agent 的同名项或占用物及其路径）；检查器的「需要留意」只列出该技能持久化的 open issue。同名合法目录作为技能自身副本按 `native` 呈现，不进入需留意；全局书库技能被其他同名项盖过仍按遮蔽提示。启用操作不会覆盖占用物。投影链接缺失时，扫描会自动剔除该目标并在记录没有剩余目标时清理记录（`app` 创建的悬空链接一并移除），不进入「需要留意」。

## 4. 物化与删除

- **创建**：在目标可物化根下创建 `<root>/<skill.name>` 的目录链接，原子发布（临时链接 + rename）。Windows 用目录 junction，因此普通用户即可创建；其他平台用 symlink。
- **已有链接**：若目标已是指向当前 Home 的链接，启用会采纳它（`createdBy: 'existing'`），不会重建。
- **多 target**：一个关系可记录来自多个根的既有链接（例如 DSH 的 `.dsh` 与 `.agents` 里原本就有指向同一副本的链接）；停用时只移除指向该技能任一副本的链接，不删除占用物。
- **原生目录**：Agent 根目录里真实的技能目录在扫描时原位只读索引，不搬移、不复制、不建链接、不写入受管记录；同名合法目录都是同一条技能记录下的实体副本，位于各自 Agent 根的直接原生可见。只有用户确认停用某 Agent 的原生可见或把技能启用到原位置以外的范围时，才经 `adoptSkill` 把该 Agent 直接读取的那份副本纳入管理：全局副本迁入 `<data>/library/local/<技能名>`（主份）或 `<技能名>--<来源>`（其余副本，`localSkills`），工作区副本迁入 `<data>/library/workspaces/<workspaceId>/<技能名>` 或 `<技能名>--<来源>`（其余副本，`managedWorkspaceSkills`），原位置不留真实目录，既有投影改指新 Home；同一目录被多个 Agent 共读时它们一起停用。
- **停用**：不删除 Home；只解除本应用投影/记录。如果目标本身是 Home 实体（原生目录），拒绝删除并说明。
- **移除工作区/自定义 Agent**：只清理本应用创建的投影与记录；`existing` 链接保留，未纳管文件与 Home 保持不动。

## 5. 自定义 Agent

通过 `addCustomAgent`（设置页的「添加自定义 Agent」）声明：

| 字段 | 约束 |
| --- | --- |
| `name` | 1–40 字符；不能含控制字符；不能与已有 Agent 重名（大小写不敏感） |
| `globalDir` | 绝对路径；不能是磁盘根；不能位于应用数据目录内；不能是用户主目录、默认本地发现目录或其父/子目录；不能与任何本地技能发现目录重叠 |
| `projectSubdir` | 必须是工作区内相对路径（POSIX `/` 或由 UI 规范化的 `\`），不能是绝对路径/盘符/`~` 开头，不能含 `..`、空段、`.git`、控制字符；Windows 保留名/禁用字符会被拒绝 |
| `effectiveWhen` | 可选的展示说明，最多 120 字符；默认「新会话启动时」 |

注册后：

- 该 Agent 的 `id` 为生成的 `custom_*`；`builtin: false`，`detected: true`，`verification: 'unverified'`；`builtin` 的自定义 Agent 永远可启用。
- 全局根：`globalDir`（rank 400，可物化）；项目根：`<workspace>/<projectSubdir>`（rank 100，可物化；为每个已注册工作区生成）。
- 全局目录不必已存在（启用时创建）；建议填入一个独立的目录，如 `~/.myagent/skills`。
- 移除自定义 Agent：清理本应用创建的投影与激活记录、解决相关激活 issues、取消注册；保留 existing 链接、技能 Home 与未纳管文件。

默认路径约定之外的 Agent 应先按该 Agent 的真实文档确认其目录与优先级；SkillShelf 不会猜测或修改该 Agent 的其他配置。

## 6. 添加内置适配器

1. 在 `src/core/adapters.ts` 的 `BUILTINS` 数组中声明新 `BuiltinSpec`：
   - `id`、`name`、`description`、`verification`、`effectiveWhen`；
   - `detectionPaths(homeDir, workspacePaths)`；
   - `globalRoots(homeDir)` 与 `projectRoots()`：`relative`、`template`、`label`、`rank`、`materialize`。
2. 若 UI 需要专用图标，在 `src/renderer/src/components/ui.tsx` 的 `AgentGlyph`/映射添加；未知 id 会回退为通用图标。
3. 在 `tests/integration/local-activation.test.ts` 增加或多跑该适配器的启停、有效状态、优先级与现有链接测试；`tests/e2e` 的默认测试环境中可创建对应探测目录来让所有已声明 Agent 可目标。
4. 更新本文件的内置表、验证依据与生效时机；更新 `README.md` 的 Agent 表（若用户可见行为变化）。
5. 保持不可物化根 `materialize: false`（只读共享），不要把投影写入只读位置；若 Agent 不跟随符号链接，需要在该适配器层提供降级物化策略并说明，而不是在核心中特判。

设计新适配器时的检查清单：

- 全局根与项目根是否都明确？是否遵守该 Agent 的真实读取优先级？
- 哪些根可写、哪些只读？是否会与其他 Agent 或本地发现目录重叠？
- 存在多个根时，`enabled` 与 `effective` 是否可能分离？UI 是否能解释（shadowed/native/blocked）？
- 构建后是否仍能探测和物化？新增加载约定需要什么验证才配得上 `verified`？

## 7. 适配器边界与验证缺口

- **只有 DSH** 的根目录、rank 与读取约定经过了源码级核对；其余四项是公开约定，未在真实运行时上逐项验证其加载行为。
- Agent 的生效时机、热加载/监听能力由运行时决定；本应用无法保证链接写入后 Agent 立即识别。
- 自定义 Agent 的 `unverified` 是如实的信任标记：SkillShelf 验证「链接已按声明写入并回读」，不验证该 Agent 是否真正读取该位置。
- 未来若上游 Agent 改变根目录或优先级，需要更新适配器、表、测试与（必要时）迁移说明；不要通过修改 `rank` 暗中改变现有用户的有效状态。
