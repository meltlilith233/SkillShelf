# SkillShelf · 技能书架

[![CI](https://github.com/meltlilith233/SkillShelf/actions/workflows/ci.yml/badge.svg)](https://github.com/meltlilith233/SkillShelf/actions/workflows/ci.yml) [![Code of Conduct](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

> **English** — SkillShelf is a quiet, local-first desktop control plane for multi-agent skills. It brings skills from DSH, Claude Code, Codex, WorkBuddy, Cursor, and project folders into one inventory organized by **skill × agent × scope**, where every activation is checked against the real filesystem and can be undone. Download the Windows installer from [Releases](https://github.com/meltlilith233/SkillShelf/releases/latest); the documentation below is in Chinese.

> 一个安静、本地优先的多 Agent 技能控制面。
>
> 把散落在 DSH、Claude Code、Codex、WorkBuddy、Cursor 与项目目录里的技能，收拢成一个统一库存；以「技能 × Agent × 作用域」为核心，让启用、停用、刷新与异常处理都真实可验证、可撤销、不惊吓。

## 为什么是 SkillShelf

技能本身并不稀缺；难的是让同一批技能在多个 Agent、多个项目之间保持可治理。复制、手建链接、手工重命名和删除，会让「哪里是本体」「这个 Agent 到底能不能用」「上游更新了没有」逐渐变成猜测。

SkillShelf 是一个**独立桌面客户端**，不是浏览器管理端，也不是任何单一 Agent 的插件。它用一条简单的规则重建秩序：

- **每个技能只有一个本体（Home）**，Agent 看到的是指向本体的链接投影。
- **激活是一种关系**：`技能 × Agent × 作用域`，其中作用域是全局或某个已注册工作区。
- **有效状态从真实根目录推导**：只有回读验证生效，界面才说「已启用」；工作区技能在某个 Agent 的项目根里已有同名合法副本时，该 Agent 记为「自带」并视为可用；全局书库技能被同名副本遮蔽、或启用位置被占用都会如实呈现。外部消失的投影会在下次扫描时自动剔除并回到未启用，不留失效记录。
- **异常驱动注意力**：刷新默认手动触发，干净的刷新只给一条简短结果；冲突、失败与待处理项留在对应技能的检查器里等你决定。
- **本地优先**：库存、来源、激活记录与缓存都在本机；没有账号、云同步或遥测。

产品需求基线见 [REQUIREMENTS.md](REQUIREMENTS.md)。

## 它做什么

| 能力 | 说明 |
| --- | --- |
| **技能库存** | 顶部单选范围视图（全部 / 全局 / 各工作区，默认全局）：「全部」列出所有已收录技能并标出各自启用在哪些范围；全局与各工作区书架只列出真正在该范围的技能（在该范围有启用记录，或本体就在该范围的文件里），未启用的技能只出现在「全部」；统一按「来源 / 本地」分组；自动发现 `~/.agents/skills`、自定义本地目录、已探测 Agent 全局根与已注册工作区的 Agent 项目根；按分组折叠、搜索并按状态筛选。 |
| **远端来源** | 接入 GitHub 仓库后来源保管**完整仓库**并列出全部技能；添加时平铺展示整仓技能、默认不勾选，只把勾选的技能复制到书架，之后可在来源卡片展开仓库目录随时补录；启用统一在库存中完成；默认手动刷新，可在设置中开启按间隔自动检查，只更新副本。 |
| **本地来源** | 本地技能一经发现即入对应书架，内容只读、不改写；工作区项目目录里的技能默认原地读取，不搬移、不复制进全局书库。原位技能要停用原生可见或加入原位置以外的范围（其他工作区或全局）时，先确认并纳入受管库：工作区归属迁入 `<data>/library/workspaces/<工作区 ID>/<技能名>`，全局归属迁入 `<data>/library/local/<技能名>`，本体新旧位置写在确认框与提示条里，既有投影自动改指新本体，原位置不保留真实目录，操作可撤销；既有的 Agent 链接被识别与尊重。 |
| **激活矩阵** | 在库存书签上一步启停；检查器里按 Agent × 作用域查看并操作完整矩阵，每个范围各自管理自己的 Agent，标出当前视图列；同一个 Agent 对同一技能不能同时在全局和工作区生效，点击继承全局的格子或书签会确认把该 Agent 从全局移到当前工作区启用，可撤销；外部删掉的投影会在下次扫描时自动移除记录并回到未启用，被占用的位置保留“重试投影 / 移除记录”入口；图例、验证级别与生效时机收在「图例与说明」中。 |
| **批量操作** | 在库存中勾选多个技能（或整个来源/本地分组），再显式选择作用域与 Agent 后批量启用、停用或移除（Agent 默认不选，未选时启停按钮不可用）；每项独立执行并逐项回执，跳过和失败附原因（批量启用会跳过原生可见、自带同名副本、跨范围冲突与原位技能跨范围项）；有本地改动的远端技能默认不纳入移除，确认后才删除。 |
| **直接处理冲突** | 全局书库技能被同名副本遮蔽，或启用位置被无效内容占用时，「需要留意」写明是哪个副本、两条完整路径和要移走的文件夹，按钮直接打开该文件夹或 SkillShelf 里的本体，并可一键「重新检查」；回到窗口时自动重新核对。 |
| **有效状态** | 生效、原生、自带副本、被遮蔽、被阻塞、不一致、不可见均有独立推导；调用策略只作为 `SKILL.md` 的只读元数据展示。 |
| **漂移与冲突** | 漂移保护、冲突解决（保留本地 / 采用上游）、失败重试与上游移除确认直接出现在对应技能的检查器中。 |
| **工作区与自定义 Agent** | 注册项目根目录，只读索引项目 Agent 技能目录；任何技能都可以在全局或任意工作区启用，同一技能可同时在多个范围生效，各范围 Agent 独立启停；工作区可经「查看全部技能」从全部已收录技能中挑选并只为本项目启用；原位技能停用原生可见或跨范围启用时会先确认并纳入受管库（保留归属与技能 ID），之后按投影在各范围独立启停且可撤销；移除工作区只清理本应用创建的链接与记录，项目文件原样保留。声明尚未内置的 Agent 的全局目录与工作区相对目录，验证级别如实标为「未验证」。 |
| **桌面体验** | 全局热键搜索 `/`、命令面板 `Ctrl/Cmd+K`、窄窗 Inspector 抽屉、浅色/深色、托盘常驻、可撤销启停与破坏性操作确认。 |

它**不**创作、编辑、校验、预览或执行技能；不提供市场、云同步、团队协作、账号或浏览器管理端。完整边界见 [REQUIREMENTS.md](REQUIREMENTS.md) §5。

## 界面

Quiet Library / Calm Control Plane：暖中性纸面、墨色文字、克制的赤陶强调色；Agent 是书签式标记；排版、留白与克制动效建立秩序，而不是仪表盘。

全局书架与工作区书架都按来源与「本地」分组，技能直接挂在分组下；范围书架只列出真正在该范围的技能（在该范围有启用记录，或本体就在该范围的文件里），并在工作区顶部提示尚未显示在当前书架的全局启用关系。「全部」页列出所有已收录技能（含未启用的），每行标出启用范围，不带 Agent 书签，可勾选与移除；启用与停用在检查器矩阵里完成。技能库顶部单选切换范围视图（全部 / 全局 / 各工作区），默认停在全局；范围视图的行内 Agent 书签只操作当前范围。检查器承载按 Agent × 作用域排列的有效状态矩阵与需要留意的处理入口，每个范围列各自启停；来源页展开后是平铺的技能列表，命令面板搜索当前视图的技能。

### 界面预览

| 全局库存与激活矩阵 | 远端来源与仓库目录 |
| --- | --- |
| ![全局库存与检查器](docs/screenshots/inventory.png) | ![远端来源与仓库目录](docs/screenshots/sources.png) |

![工作区书架](docs/screenshots/workspace.png)

## 安装与启动

### Windows（优先验证）

最新 Windows 安装包与校验和可从 [GitHub Releases](https://github.com/meltlilith233/SkillShelf/releases/latest) 下载；也可以从源码构建：

仓库的本地构建产物为 **`release/SkillShelf-Setup-0.2.0.exe`**（Windows x64，NSIS 安装包；`release/` 不入库，按下方命令可复现）：

```powershell
npm ci
npm run dist:win
```

安装包默认按当前用户安装，可选择安装目录，创建开始菜单与桌面快捷方式；可在 Windows「应用与功能」中卸载。卸载不会删除你的技能与 `config.json`；需要彻底清理时请手动处理数据目录（见下文）。

> **签名说明**：当前构建没有代码签名证书。首次运行时 Windows SmartScreen 可能提示「未知发布者」；用于公开分发前应配置证书并对产物签名。发布前可核对安装包 SHA-256（见 `release/SHA256SUMS.txt`，本次交付生成）。

也可以直接运行 `npm run dev`（开发模式）或构建后运行 `npm run build`，再启动 `release/win-unpacked/SkillShelf.exe`（打包目录）。

### Linux / macOS

Linux 安装包由 CI 在 Ubuntu runner 上构建并随 Releases 发布；本地构建命令：

```bash
npm ci && npm run dist:linux   # release/SkillShelf-0.2.0-x64.AppImage
```

Linux AppImage 需 `chmod +x` 并具备 FUSE（或 `--appimage-extract-and-run`）。macOS 打包配置位于 [electron-builder.yml](electron-builder.yml)，保留本地构建命令 `npm ci && npm run dist:mac`（`release/SkillShelf-0.2.0-<arch>.dmg / .zip`），当前 CI 不构建 macOS 产物；macOS 产物未签名/未公证，Gatekeeper 可能需要右键打开或使用 `xattr` 放行。**当前只在 Windows 上验证，Linux 与 macOS 包尚未实测**；详见[已知限制](#已知限制)。

### 环境要求

- **运行应用**：Windows 10/11 x64（已验证）；Linux 提供 CI 构建的 AppImage；macOS 提供本地构建配置。远端来源需要系统 `PATH` 中可用的 **Git**；仅管理本地技能不依赖 Git。
- **从源码开发**：Node.js ≥ 22.12、npm、Git。`npm ci` 安装依赖；`npm run dev` 启动 Electron。

### 三分钟上手

1. 打开应用。没有向导：它会立即发现 `~/.agents/skills` 与已存在的 Agent 根目录中的技能。把自写技能放进 `~/.agents/skills/<name>/SKILL.md`，下一次扫描就会出现在库存里。
2. 在技能库顶部单选**全局**或某个**工作区**范围视图，点击技能行上的 Agent 书签即可为当前范围启用；操作回读文件系统验证成功后才显示为「已启用并验证生效」，并可在 toast 中撤销。同一技能可以同时在全局和多个工作区生效，各范围的 Agent 独立启停；同一个 Agent 对同一技能不能同时在全局和工作区生效，点击继承全局的书签或矩阵格会先确认，然后一步停用全局的该 Agent 并在当前工作区启用。范围视图只切换书架范围：每个范围只显示真正在该范围的技能（在该范围启用，或本体就在该范围的文件里）；没有启用的技能只在「全部」里。归属影响技能从哪里管理和移除。
3. 在**来源**页点击「添加远端来源」，粘贴 `owner/repo` 或 GitHub 链接，扫描整个仓库后平铺列出全部技能。默认不勾选；勾选要收录的技能后点击「收录 N 个技能」放进书架，或点击「仅添加来源」稍后再选。收录后的技能在库存里为 Agent 启用。来源卡片展开「仓库目录」能看到全部技能与收录状态，未收录的可随时补录。上游新增技能不会自动收录；刷新时只更新已收录的副本，已有链接自动指向新内容。
4. 如果上游与本地改动冲突，或只有本地改动，打开该技能的**检查器**，在「需要留意」里选择保留本地（暂停自动更新）或采用上游（覆盖前有明确确认）。
5. 如果某个 Agent 自己目录里已有同名技能：全局书库技能会被它盖过，检查器的「需要留意」会写明两个副本的路径，并给出「打开要移走的 … 文件夹」与「重新检查」；移走或改名后回到窗口会自动重新核对，也可以手动点「重新检查」。工作区技能则直接按该 Agent 的「自带」副本显示为可用，不计入需留意。
6. 原位技能（本体直接放在某个 Agent 的扫描目录里）在停用原生可见或加入原位置以外的范围时，会先弹出确认框并纳入受管库：确认后本体从原目录迁入 SkillShelf 受管库（工作区归属进 `<data>/library/workspaces/<工作区 ID>/<技能名>`，全局归属进 `<data>/library/local/<技能名>`），原位置不再保留真实目录，其他已启用 Agent 的链接改指新本体，随后在新范围启用或停用该 Agent；提示条里可撤销。之后该 Agent 与其他 Agent 一样在矩阵中按范围启停。
7. 在**设置**中切换外观、开启或关闭自动刷新、管理本地发现目录、查看 Agent 注册表与添加自定义 Agent。

## 支持的 Agent

内置适配器声明各自的根目录、优先级、物化方式与生效时机；只有探测到对应目录的内置 Agent 才会成为可启用目标。完整约定与扩展方法见 [docs/ADAPTERS.md](docs/ADAPTERS.md)。

| Agent | 全局根目录 | 工作区根目录 | 验证级别 |
| --- | --- | --- | --- |
| **DSH** | `~/.dsh/skills`（可物化，rank 400）；`~/.agents/skills`（共享只读，rank 500） | `<工作区>/.dsh/skills`（rank 100）；`<工作区>/.agents/skills`（只读，rank 200） | **已验证**：依据已安装 DSH 0.3.0-rc.2 的 `dsh-skill-filesystem` 源码核对 |
| **Claude Code** | `~/.claude/skills` | `<工作区>/.claude/skills` | 按约定* |
| **Codex** | `~/.codex/skills` | `<工作区>/.codex/skills` | 按约定* |
| **WorkBuddy** | `~/.workbuddy/skills` | `<工作区>/.workbuddy/skills` | 按约定* |
| **Cursor** | `~/.cursor/skills` | `<工作区>/.cursor/skills` | 按约定* |
| **自定义 Agent** | 你声明的绝对路径 | `<工作区>/<你声明的相对目录>` | **未验证** |

\* 「按约定」表示按该 Agent 公开的目录约定接入，但本版本没有在真实运行时上逐项验证其加载细节；「未验证」表示完全依据你填写的目录与生效时机。SkillShelf 只负责把链接放进声明的位置并如实回读，不接管 Agent 的加载逻辑。请在实际使用前确认对应版本的读取约定。

**可启用条件**：内置 Agent 的探测目录（如 `~/.claude` 或工作区 `.claude`）存在，或你添加了自定义 Agent。未探测到的内置 Agent 仍会显示在设置中，但不能作为激活目标。技能名必须符合 `kebab-case`（小写字母、数字、连字符）。

## 数据、安全与隐私

### 本地数据位置

应用数据目录默认为 `~/.skillshelf/data`（各平台一致）。默认本地发现目录为 `~/.agents/skills`。

可用环境变量 `SKILLSHELF_DATA_DIR` 覆盖数据目录（主要用于测试/便携场景）；`SKILLSHELF_HOME` 与 `SKILLSHELF_USER_DATA_DIR` 同理。它们**不是**面向普通用户的设置项。

```text
<data>/
  config.json                 # 原子写入；损坏时自动备份并恢复
  config.corrupt-<ts>.json    # 仅在检测到损坏时保留
  library/                    # 受管技能副本（可读目录名）
    local/<技能名>/           # 本地纳管副本，例如 local/first-principle/
    <owner>--<repo>/<技能名>/ # 远端副本，例如 mattpocock--skills/implement/
    workspaces/<工作区 ID>/<技能名>/ # 工作区原生技能托管后的本体
  cache/repos/<owner>--<repo>/ # 系统 Git 的整仓 mirror 缓存
```

- **库存与激活意图**保存在 `config.json`；健康状态、有效状态与矩阵每次从真实目录重新推导。
- **来源与技能副本分开**：镜像缓存保存完整仓库；`library/<owner>--<repo>/<技能名>` 只是从仓库某条子路径复制出的独立副本，记录来源、仓库内路径、提交与文件清单。同一仓库只对应一个来源，重复添加会合并。
- **本地发现目录**（默认 `~/.agents/skills` 与自定义目录）中的技能保留原位、只读托管，不搬移也不改写。
- **全局 Agent 根目录里的真实目录技能**会被自动纳管到 `<data>/library/local/<技能名>`（重名时追加 `-2`），原位留下目录链接（Windows：junction；其他平台：symlink），因此仍然可用；原本就在 Agent 根目录中的链接会被识别为既有激活。
- **工作区项目目录里的技能**原位读取为工作区技能：技能目录保持原样，不复制到书库、不改名、不建链接；在某个范围启用时在该范围的 Agent 根写入链接（工作区激活写项目根，全局激活写用户级根）。把全局书库技能启用为某个工作区时，链接写入项目根，技能本体仍在全局书库。扫描与常规启停不会改动项目目录；只有在用户确认纳入管理时（停用该 Agent 的原位可见、或把原位技能启用到原位置以外的范围），本体才从原位置迁入受管库：工作区归属进 `<data>/library/workspaces/<工作区 ID>/<技能名>`（`managedWorkspaceSkills`），全局归属进 `<data>/library/local/<技能名>`（`localSkills`），原位置不保留真实目录，既有投影改指新本体，技能归属保持不变；提示条可撤销，把本体与投影迁回原布局。
- **从书架移除技能**：远端技能删除受管副本与应用创建的链接，非应用创建的链接保留；本地技能只注销记录并保留磁盘目录，后续扫描不会再次自动纳管它；工作区技能只从该工作区书架隐藏，原位技能保留项目目录、受管本体保留受管库目录，后续扫描均不再纳入。
- 激活只增删链接；停用、移除工作区、移除自定义 Agent 都不会删除技能本体或未纳管文件。移除工作区只清理本应用创建的工作区链接与记录，项目目录与其中的技能文件原样保留，全局书库不受影响。
- **旧版纳管数据**：此前被自动收进 `library/local` 的工作区技能，在升级后的首次扫描中若只有一个工作区链接且无全局启用，会自动移回原项目位置；存在多个归属或全局启用等歧义时保留在全局书库，并在对应技能的「需要留意」里提供「还回…工作区 / 留在全局书库」。
- 问题记录保留最近 80 条（含最多 30 条已解决）。撤销令牌只在内存中保留最近 20 步，重启后失效。

### 安全模型

- 主进程启用 `contextIsolation`、`sandbox`，关闭 `nodeIntegration`；渲染器只通过 preload 暴露的类型化 IPC 访问服务。严格 CSP，禁止导航与新窗口，外链只允许 `https://github.com/`。
- 所有 IPC 入参经 zod 校验并返回 `IpcResult`；错误为面向用户的中文信息。文件系统路径经过 realpath/越界校验；链接操作不跟随到目录外，删除仅限本应用管理的 Home。`openPath` 只接受数据目录、已配置本地目录、技能本体、工作区，以及该技能已发现的冲突/占用/投影路径，并在文件管理器中定位；不接受任意路径。
- 不执行技能内容；不编译或运行 `SKILL.md` 中任何指令；不修改用户的 Git 全局配置、凭据或 Agent 其他配置。
- 远端访问使用系统 `git`（参数数组、无 shell、`GIT_TERMINAL_PROMPT=0`）；**不保存 Token**。私有仓库复用本机 Git 凭据（HTTPS 凭据助手或 SSH key）；Git 失败会分类并以可操作的中文提示呈现，不会破坏已有库存与激活。
- 除通过 Git 访问来源仓库外，应用不发起其他网络请求；没有账号、遥测、云同步或市场。

## 已实测与验证

在 Windows 10 x64 上完成：

- `npm run lint`、`npm run typecheck`、`npm run build` 通过。
- **142 个 Vitest 测试**全部通过：85 个单元测试（GitHub 解析、技能解析/Manifest、默认目录、允许打开的路径、冲突处理动作、原生矩阵格交互、范围书架与跨范围摘要派生）与 57 个集成测试（含本地/激活/多范围独立与冲突迁移、工作区归属、自定义 Agent、原位技能纳入管理与撤销、原生技能托管/撤销/回滚与旧数据归还，真实 Git 夹具下的远端刷新/冲突/回退/移除，以及完整来源目录、可读命名与批量启停/移除）。
- **8 条真实 Electron E2E 用例**（4 个 spec）：首装与书签启停/撤销/Inspector；行内移除保留原目录；原位技能跨范围启用前纳入受管库；完整来源目录补录与按来源分组库存的批量操作；范围视图与工作区启用全局技能、继承书签确认迁移与撤销、矩阵按范围独立启停；原位技能停用原生可见与跨范围启用的确认、本体迁移与撤销；技能在全局与工作区分别启用后同时出现在两个书架且归属不改变书架位置；未启用的技能只在「全部」页出现并从检查器矩阵启用。
- **Windows 安装包**：`npm run dist:win` 生成 `release/SkillShelf-Setup-0.2.0.exe`（约 99 MB）；静默安装到临时目录、运行已安装应用、验证 `app.isPackaged`、真实激活链接与关闭到托盘，再静默卸载并确认安装目录与快捷方式清理。
- **性能预算**（500 个本地技能、5 个 Agent，实测见 [docs/PERFORMANCE.md](docs/PERFORMANCE.md)）：冷启动 1.59 s（预算 ≤2.5 s）、热启动 1.46 s（预算 ≤1.5 s）；搜索得到 1/10/100/63 条结果分别耗时 19.1/18.5/30.3/69.0 ms，清空搜索 28.3 ms（预算 ≤100 ms）。

**尚未完成的验证**：验证环境无法访问 GitHub 的 Git 端点，因此没有对真实公网/私有 GitHub 仓库做在线接入测试；协议解析、镜像、刷新、冲突与失败处理全部通过**真实 `git` 命令 + 本地远端夹具**验证。私有仓库凭据逻辑完全委托给系统 Git，未用真实私有仓库验收。Linux 安装包与 macOS 本地打包未实测，真实 Agent 运行时加载也未逐项验证。这些是发布前需要在具备对应网络/平台/凭据的环境中补做的验收项。

## 已知限制

- **保留本地后没有直接「回到上游」按钮**：选择「保留本地」会把技能置为 `local-retained` 并暂停自动更新，问题会安静关闭；目前要恢复上游追踪，需要移除该来源并重新安装。后续版本可提供显式的恢复入口。
- **没有版本历史 / 回滚 UI**：`update-failed` 会保留上一可用版本并可重试；采用上游会覆盖本地改动且不可找回（因此有破坏性确认），但没有旧版本浏览或手工回滚面板。
- **全局激活不支持在单个工作区屏蔽**：全局激活对所有工作区生效，没有只对某个工作区关闭的开关；如果想让某个 Agent 只在某个工作区生效，可在该工作区的继承书签或矩阵格上确认把该 Agent 从全局移到该工作区启用（会移除全局投影，可撤销）。
- **除默认的 `~/.agents/skills` 共享目录外，自定义本地发现目录不能落在 Agent 根目录内**；自定义 Agent 的全局目录也不能与本地发现目录或数据目录重叠；这些限制在添加时会被明确拒绝，以免绕过激活模型。
- **真实 GitHub / 私有仓库**：见上节验证边界；需要可访问 GitHub 的网络环境与用户 Git 凭据补验。
- **Agent 约定**：只有 DSH 根目录/优先级对照已安装的 0.3.0-rc.2 源码核对；其余四项为公开约定。Agent 的生效时机由各运行时决定，UI 中的「生效时机」是声明值，不是实时探测结果。
- **平台验证**：Windows 安装/运行/卸载已实测；Linux AppImage 由 CI 构建但未实际运行验证；macOS 只有本地打包配置，未由 CI 构建也未真机验证。Windows 安装包未签名，公开分发前需要证书。macOS `titlebar` 的隐藏交通灯布局也未经真机验证。
- **远端边界**：Git 依赖本机 `git`；上游技能必须包含合法 YAML frontmatter 的 `SKILL.md`；符号链接、子模块、越界路径会被拒绝；单仓库扫描上限为 1000 个文件、50 MB 总量、`SKILL.md` ≤512 KB。`local-retained`、仅本地改动的技能与冲突技能在移除来源时需要显式确认；移除会删除该来源安装的受管 Home 与对应激活。
- **500+ 技能的列表**启用虚拟滚动（80 行以上）；不在视口内的行不会同时挂载到 DOM（键盘 Tab 逐行浏览仅覆盖当前窗口，滚动到该处后即可访问）。标准桌面与较大屏幕的滚动由浏览器原生滚动条与虚拟化层处理。
- **大型书架的底部落点**：动态行高在首次滚动到底部时由逐行测量修正，必要时再滚动一次即可贴到最后一行；常规滚轮/触控板浏览不受影响。
- **本地目录移除**：只是不再扫描该目录，不删除文件；曾从全局 Agent 根目录/既有链接纳管的本地技能会有持久记录，仍留在全局书库中。仅存在于自定义发现目录、尚未持久纳管的技能会从全局书库消失，相关激活记录走孤立清理并留下一条提示；已有本体与文件不会被删除。
- **工作区技能**：项目里的技能归属该工作区，与全局书库技能一样可在全局或任意工作区启用，同一技能可同时在多个范围生效；原位位于某个 Agent 扫描目录里的技能由该 Agent 直接读取（「原生」），首次停用该 Agent 的原位可见或把技能启用到原位置以外的范围时，会先确认并纳入受管库，本体迁入 `<data>/library/workspaces/<工作区 ID>/<技能名>`（全局归属则迁入 `<data>/library/local/<技能名>`），既有投影改指新本体，提示条可撤销；之后按投影在各范围独立启停。某个 Agent 的项目根里已有同名合法技能目录时，该技能对该 Agent 显示为「自带」并视为可用，不写入链接，也不计入需留意，该类自带副本不提供原生托管；同名位置被无效内容占用时仍会提示。旧版已收进全局书库、又无法确定唯一原位置的工作区技能会继续留在全局书库，直到在检查器中处理迁移提示或手动移除记录。
- **批量启用范围**：批量启用会跳过原生可见（技能本身就在该 Agent 扫描目录中）、项目自带同名副本、同一 Agent 已在该技能其他范围启用的冲突项（含全局覆盖工作区）以及跨范围的原位技能，并在结果中说明原因；停用只处理目标范围里已启用的关系。

## 开发与测试

```powershell
npm ci
npm run dev             # 启动开发模式 Electron（自动清理宿主 ELECTRON_RUN_AS_NODE）
npm run build           # electron-vite 构建到 out/
npm run lint
npm run typecheck
npm run test            # 142 个 Vitest 单元/集成测试
npm run test:e2e        # 构建 + 8 条真实 Electron E2E（约 20 秒）
npm run verify          # lint + typecheck + test + test:e2e
npm run benchmark       # 500 技能启动/搜索实测
npm run dist:win        # 生成 release/SkillShelf-Setup-0.2.0.exe
npm run verify:packaged # 用隔离沙箱冒烟 release/win-unpacked/SkillShelf.exe
```

测试与自动化不会触碰真实用户目录：E2E 使用临时沙箱并设置 `SKILLSHELF_HOME`、`SKILLSHELF_DATA_DIR`、`SKILLSHELF_USER_DATA_DIR`、`SKILLSHELF_DISABLE_AUTO=1`；远端测试通过 `SKILLSHELF_GIT_REMOTE_MAP` 将 `owner/repo` 映射到本地 Git 夹具。它们只用于测试/开发，不是用户功能。

更详细的贡献规范、约定、提交与发布检查见 [CONTRIBUTING.md](CONTRIBUTING.md)。在当前宿主 shell 中，`ELECTRON_RUN_AS_NODE=1` 会让 Electron 以 Node 模式运行；仓库脚本已处理，手工启动时请先移除该环境变量。

## 文档地图

- [REQUIREMENTS.md](REQUIREMENTS.md) — 产品需求基线（R1–R5、领域不变量、非目标、发布门禁）
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 进程/模块边界、领域模型、扫描与刷新状态机、存储与安全
- [docs/ADAPTERS.md](docs/ADAPTERS.md) — 内置 Agent 根目录/优先级、自定义 Agent、有效状态与扩展适配器
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) — 500 技能实测方法、结果与已知边界
- [CONTRIBUTING.md](CONTRIBUTING.md) — 环境、命令、编码/测试约定、提交与发布清单
- [CHANGELOG.md](CHANGELOG.md) — 未发布、0.2.0 与 0.1.0 变更记录
- [AGENTS.md](AGENTS.md) — 在本仓库工作的编码 Agent 操作简报
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — 社区行为准则（Contributor Covenant 2.1）
- [LICENSE](LICENSE) — MIT

## 许可证

[MIT](LICENSE) © 2026 SkillShelf contributors
