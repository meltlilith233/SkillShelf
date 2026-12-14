# SkillShelf · 技能书架

> 一个安静、本地优先的多 Agent 技能控制面。
>
> 把散落在 DSH、Claude Code、Codex、WorkBuddy、Cursor 与项目目录里的技能，收拢成一个统一库存；以「技能 × Agent × 作用域」为核心，让启用、停用、刷新与异常处理都真实可验证、可撤销、不惊吓。

![SkillShelf 技能库存](docs/screenshots/inventory-light.png)

## 为什么是 SkillShelf

技能本身并不稀缺；难的是让同一批技能在多个 Agent、多个项目之间保持可治理。复制、手建链接、手工重命名和删除，会让「哪里是本体」「这个 Agent 到底能不能用」「上游更新了没有」逐渐变成猜测。

SkillShelf 是一个**独立桌面客户端**，不是浏览器管理端，也不是任何单一 Agent 的插件。它用一条简单的规则重建秩序：

- **每个技能只有一个本体（Home）**，Agent 看到的是指向本体的链接投影。
- **激活是一种关系**：`技能 × Agent × 作用域`，其中作用域是全局或某个已注册工作区。
- **有效状态从真实根目录推导**：只有回读验证生效，界面才说「已启用」；被同名项遮蔽、投影损坏或目标被占用，都会如实呈现。
- **异常驱动注意力**：干净的自动刷新只在收件箱留下一封回执；只有冲突、失败和待处理项才需要你决策。
- **本地优先**：库存、来源、激活、回执与缓存都在本机；没有账号、云同步或遥测。

产品需求基线见 [REQUIREMENTS.md](REQUIREMENTS.md)。

## 它做什么

| 能力 | 说明 |
| --- | --- |
| **技能库存** | 自动发现 `~/Skills`、自定义本地目录与已探测 Agent 根目录中的合法技能；名称、描述、来源、版本和激活摘要一眼可见。 |
| **远端来源** | 接入 GitHub 仓库、分支或子目录，先预览再勾选安装；后台在启动时、按间隔和手动触发时刷新，只更新唯一本体。 |
| **本地来源** | 本地技能一经发现即入库存，内容只读、不改写；既有的 Agent 链接被识别与尊重。 |
| **激活矩阵** | 在库存书签上一步启停；检查器中按 Agent × 作用域查看并操作完整矩阵，支持全局继承与工作区独立生效。 |
| **有效状态** | 生效、被遮蔽、被阻塞、不一致、不可见均有独立推导；调用策略只作为 `SKILL.md` 的只读元数据展示。 |
| **刷新收件箱** | 漂移保护、冲突解决（保留本地 / 采用上游）、失败重试、上游移除确认与每来源刷新回执。 |
| **工作区与自定义 Agent** | 注册项目根目录；声明尚未内置的 Agent 的全局目录与工作区相对目录，验证级别如实标为「未验证」。 |
| **桌面体验** | 全局热键搜索 `/`、命令面板 `Ctrl/Cmd+K`、窄窗 Inspector 抽屉、浅色/深色、托盘常驻、可撤销启停与破坏性操作确认。 |

它**不**创作、编辑、校验、预览或执行技能；不提供市场、云同步、团队协作、账号或浏览器管理端。完整边界见 [REQUIREMENTS.md](REQUIREMENTS.md) §5。

## 界面

Quiet Library / Calm Control Plane：暖中性纸面、墨色文字、克制的赤陶强调色；Agent 是书签式标记；排版、留白与克制动效建立秩序，而不是仪表盘。

<table>
  <tr>
    <td width="50%"><strong>检查器 · 激活矩阵与只读调用策略</strong><br/><img src="docs/screenshots/inspector-light.png" alt="frontend-design 的检查器与激活矩阵" /></td>
    <td width="50%"><strong>深色阅读模式</strong><br/><img src="docs/screenshots/inventory-dark.png" alt="深色模式下的技能库存" /></td>
  </tr>
  <tr>
    <td><strong>刷新收件箱 · 真实冲突与本地改动</strong><br/><img src="docs/screenshots/inbox.png" alt="收件箱中的冲突和本地改动" /></td>
    <td><strong>远端来源 · 版本、已安装与未安装</strong><br/><img src="docs/screenshots/sources.png" alt="远端来源页面" /></td>
  </tr>
  <tr>
    <td><strong>设置 · 外观、后台与本地发现</strong><br/><img src="docs/screenshots/settings.png" alt="设置页面" /></td>
    <td><strong>命令面板 · 搜索技能或执行命令</strong><br/><img src="docs/screenshots/command-palette.png" alt="命令面板搜索 design" /></td>
  </tr>
</table>

截图由 [screenshots.spec.ts](tests/e2e/screenshots.spec.ts) 在真实 Electron 中生成，不是界面稿；重新生成：`npm run screenshots`。

## 安装与启动

### Windows（优先验证）

仓库的本地构建产物为 **`release/SkillShelf-Setup-0.1.0.exe`**（Windows x64，NSIS 安装包；`release/` 不入库，按下方命令可复现）：

```powershell
npm ci
npm run dist:win
```

安装包默认按当前用户安装，可选择安装目录，创建开始菜单与桌面快捷方式；可在 Windows「应用与功能」中卸载。卸载不会删除你的技能与 `config.json`；需要彻底清理时请手动处理数据目录（见下文）。

> **签名说明**：当前构建没有代码签名证书。首次运行时 Windows SmartScreen 可能提示「未知发布者」；用于公开分发前应配置证书并对产物签名。发布前可核对安装包 SHA-256（见 `release/SHA256SUMS.txt`，本次交付生成）。

也可以直接运行 `npm run dev`（开发模式）或构建后运行 `npm run build`，再启动 `release/win-unpacked/SkillShelf.exe`（打包目录）。

### macOS / Linux

跨平台打包配置位于 [electron-builder.yml](electron-builder.yml)，CI 在对应 runner 上构建：

```bash
# 在 macOS 上
npm ci && npm run dist:mac     # release/SkillShelf-0.1.0-<arch>.dmg / .zip

# 在 Linux 上
npm ci && npm run dist:linux   # release/SkillShelf-0.1.0-x64.AppImage
```

macOS 产物未签名/未公证，Gatekeeper 可能需要右键打开或使用 `xattr` 放行；Linux AppImage 需 `chmod +x` 并具备 FUSE（或 `--appimage-extract-and-run`）。**当前只在 Windows 上验证，macOS/Linux 包尚未实测**，只提供配置与 CI 构建；详见[已知限制](#已知限制)。

### 环境要求

- **运行应用**：Windows 10/11 x64（已验证）；macOS / Linux 为配置与 CI 路径。远端来源需要系统 `PATH` 中可用的 **Git**；仅管理本地技能不依赖 Git。
- **从源码开发**：Node.js ≥ 22.12、npm、Git。`npm ci` 安装依赖；`npm run dev` 启动 Electron。

### 三分钟上手

1. 打开应用。没有向导：它会立即发现 `~/Skills` 与已存在的 Agent 根目录中的技能。把自写技能放进 `~/Skills/<name>/SKILL.md`，下一次扫描就会出现在库存里。
2. 在**全局**或某个**工作区**作用域，点击技能行上的 Agent 书签即可启用；操作回读文件系统验证成功后才显示为「已启用并验证生效」，并可在 toast 中撤销。
3. 在**来源**页点击「添加远端来源」，粘贴 `owner/repo` 或 GitHub 链接，扫描、勾选并安装。上游新增技能不会自动安装；刷新时只更新本体，已有链接自动指向新内容。
4. 如果上游与本地改动冲突，或只有本地改动，打开**刷新收件箱**：选择保留本地（暂停自动更新）或采用上游（覆盖前有明确确认）。
5. 在**设置**中切换外观、调整刷新间隔、管理本地发现目录、查看 Agent 注册表与添加自定义 Agent。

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

应用数据目录默认为：

| 平台 | 数据目录 |
| --- | --- |
| Windows | `%APPDATA%\SkillShelf\data` |
| macOS | `~/Library/Application Support/SkillShelf/data` |
| Linux | `~/.config/SkillShelf/data` |

可用环境变量 `SKILLSHELF_DATA_DIR` 覆盖数据目录（主要用于测试/便携场景）；`SKILLSHELF_HOME` 与 `SKILLSHELF_USER_DATA_DIR` 同理。它们**不是**面向普通用户的设置项。

```text
<data>/
  config.json                 # 原子写入；损坏时自动备份并恢复
  config.corrupt-<ts>.json    # 仅在检测到损坏时保留
  library/                    # 唯一本体：local-<hash>/ 与 remote-<hex>/
  cache/git/                  # 系统 Git 的 mirror 缓存
```

- **库存与激活意图**保存在 `config.json`；健康状态、有效状态与矩阵每次从真实目录重新推导。
- **远端技能**的 Home 在 `<data>/library/remote-*`，由 Git mirror 中的文件清单安装；刷新只更新 Home。
- **本地发现目录**（默认 `~/Skills` 与自定义目录）中的技能保留原位、只读托管，不搬移也不改写。
- **Agent 根目录里的真实目录技能**会被自动纳管到 `<data>/library/local-*`，原位留下目录链接（Windows：junction；其他平台：symlink），因此仍然可用；原本就在 Agent 根目录中的链接会被识别为既有激活。
- 激活只增删链接；停用、移除工作区、移除自定义 Agent 都不会删除技能本体或未纳管文件。
- 回执保留最近 100 条；问题保留最近 80 条（含最多 30 条已解决）。撤销令牌只在内存中保留最近 20 步，重启后失效。

### 安全模型

- 主进程启用 `contextIsolation`、`sandbox`，关闭 `nodeIntegration`；渲染器只通过 preload 暴露的类型化 IPC 访问服务。严格 CSP，禁止导航与新窗口，外链只允许 `https://github.com/`。
- 所有 IPC 入参经 zod 校验并返回 `IpcResult`；错误为面向用户的中文信息。文件系统路径经过 realpath/越界校验；链接操作不跟随到目录外，删除仅限本应用管理的 Home。
- 不执行技能内容；不编译或运行 `SKILL.md` 中任何指令；不修改用户的 Git 全局配置、凭据或 Agent 其他配置。
- 远端访问使用系统 `git`（参数数组、无 shell、`GIT_TERMINAL_PROMPT=0`）；**不保存 Token**。私有仓库复用本机 Git 凭据（HTTPS 凭据助手或 SSH key）；Git 失败会分类并以可操作的中文提示呈现，不会破坏已有库存与激活。
- 除通过 Git 访问来源仓库外，应用不发起其他网络请求；没有账号、遥测、云同步或市场。

## 已实测与验证

截至 **0.1.0（2026-12-15）**，在 Windows 10 x64 上完成：

- `npm run lint`、`npm run typecheck`、`npm run build` 通过。
- **95 个 Vitest 测试**全部通过：34 个 GitHub/技能解析单元测试、34 个技能解析/Manifest 单元测试、15 个本地/激活/工作区/自定义 Agent 集成测试、12 个真实 Git 夹具下的远端刷新/冲突/回退/移除集成测试。
- **7 个真实 Electron E2E** 全部通过：首装与书签启停/撤销/Inspector；工作区作用域与继承；远端来源全生命周期（预览、安装、更新、冲突采用、漂移保留、强制移除）；设置、主题持久化、本地发现与自定义 Agent；键盘搜索、命令面板与窄窗抽屉；窗口控制/托盘关闭；500 技能虚拟化书架。
- **Windows 安装包**：`npm run dist:win` 生成 `release/SkillShelf-Setup-0.1.0.exe`（约 110 MB）；静默安装到临时目录、运行已安装应用、验证 `app.isPackaged`、真实激活链接与关闭到托盘，再静默卸载并确认安装目录与快捷方式清理。
- **性能预算**（500 个本地技能、5 个 Agent，实测见 [docs/PERFORMANCE.md](docs/PERFORMANCE.md)）：冷启动 1.36 s（预算 ≤2.5 s）、热启动 1.05 s（预算 ≤1.5 s）；搜索得到 1/10/100/63 条结果分别耗时 7.8/12.3/17.5/41.4 ms，清空搜索 24.0 ms（预算 ≤100 ms）。
- **截图**：7 张 README 截图均由真实 Electron 与真实 Git 夹具生成，见 [docs/screenshots](docs/screenshots)。

**尚未完成的验证**：验证环境无法访问 GitHub 的 Git 端点，因此没有对真实公网/私有 GitHub 仓库做在线接入测试；协议解析、镜像、刷新、冲突与失败处理全部通过**真实 `git` 命令 + 本地远端夹具**验证。私有仓库凭据逻辑完全委托给系统 Git，未用真实私有仓库验收。macOS/Linux 安装包与真实 Agent 运行时加载也未逐项验证。这些是发布前需要在具备对应网络/平台/凭据的环境中补做的验收项。

## 已知限制

- **保留本地后没有直接「回到上游」按钮**：选择「保留本地」会把技能置为 `local-retained` 并暂停自动更新，问题会安静关闭；目前要恢复上游追踪，需要移除该来源并重新安装。后续版本可提供显式的恢复入口。
- **没有版本历史 / 回滚 UI**：`update-failed` 会保留上一可用版本并可重试；采用上游会覆盖本地改动且不可找回（因此有破坏性确认），但没有旧版本浏览或手工回滚面板。
- **全局激活不支持在单个工作区屏蔽**：这是 Agent 之间缺少统一机制的产品非目标；工作区里会显示「全局」并跳到全局作用域操作。
- **本地发现目录不能落在 Agent 根目录内**，自定义 Agent 的全局目录也不能与本地发现目录或数据目录重叠；这些限制在添加时会被明确拒绝，以免绕过激活模型。
- **真实 GitHub / 私有仓库**：见上节验证边界；需要可访问 GitHub 的网络环境与用户 Git 凭据补验。
- **Agent 约定**：只有 DSH 根目录/优先级对照已安装的 0.3.0-rc.2 源码核对；其余四项为公开约定。Agent 的生效时机由各运行时决定，UI 中的「生效时机」是声明值，不是实时探测结果。
- **平台验证**：Windows 安装/运行/卸载已实测；macOS 与 Linux 只有构建配置与 CI 工作流，未实际执行。Windows 安装包未签名，公开分发前需要证书。macOS `titlebar` 的隐藏交通灯布局也未经真机验证。
- **远端边界**：Git 依赖本机 `git`；上游技能必须包含合法 YAML frontmatter 的 `SKILL.md`；符号链接、子模块、越界路径会被拒绝；单仓库扫描上限为 1000 个文件、50 MB 总量、`SKILL.md` ≤512 KB。`local-retained`、仅本地改动的技能与冲突技能在移除来源时需要显式确认；移除会删除该来源安装的受管 Home 与对应激活。
- **500+ 技能的列表**启用虚拟滚动（80 行以上）；不在视口内的行不会同时挂载到 DOM（键盘 Tab 逐行浏览仅覆盖当前窗口，滚动到该处后即可访问）。标准桌面与较大屏幕的滚动由浏览器原生滚动条与虚拟化层处理。
- **大型书架的底部落点**：动态行高在首次滚动到底部时由逐行测量修正，必要时再滚动一次即可贴到最后一行；常规滚轮/触控板浏览不受影响。
- **本地目录移除**：只是不再扫描该目录，不删除文件；曾从 Agent 根目录/既有链接纳管的本地技能会有持久记录，仍留在库存中。仅存在于自定义发现目录、尚未持久纳管的技能会从库存消失，相关激活记录走孤立清理并留下一条提示；已有本体与文件不会被删除。

## 开发与测试

```powershell
npm ci
npm run dev             # 启动开发模式 Electron（自动清理宿主 ELECTRON_RUN_AS_NODE）
npm run build           # electron-vite 构建到 out/
npm run lint
npm run typecheck
npm run test            # 95 个 Vitest 单元/集成测试
npm run test:e2e        # 构建 + 7 个真实 Electron E2E（约 25–30 秒）
npm run verify          # lint + typecheck + test + test:e2e
npm run screenshots     # 重新生成 docs/screenshots（默认不进入 test:e2e）
npm run benchmark       # 500 技能启动/搜索实测
npm run dist:win        # 生成 release/SkillShelf-Setup-0.1.0.exe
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
- [CHANGELOG.md](CHANGELOG.md) — 0.1.0 初始版本变更
- [AGENTS.md](AGENTS.md) — 在本仓库工作的编码 Agent 操作简报
- [LICENSE](LICENSE) — MIT

## 许可证

[MIT](LICENSE) © 2026 SkillShelf contributors
