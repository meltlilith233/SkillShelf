# 参与 SkillShelf

感谢你愿意一起把这间书架做得更安静、更可靠。开始之前请读 [REQUIREMENTS.md](REQUIREMENTS.md)（产品边界与不变量）与 [AGENTS.md](AGENTS.md)（仓库操作简报）。

## 环境

- Windows 10/11 x64（主要验证平台）；macOS / Linux 需要 Node.js 与可用的 Electron 桌面环境。
- **Node.js ≥ 22.12**、npm；远端来源功能需要 `PATH` 中有 **Git**。
- 安装依赖：

```powershell
npm ci
```

> **Windows 环境陷阱**：某些宿主（包括本次开发环境）设置了 `ELECTRON_RUN_AS_NODE=1`，这会让 Electron 以 Node 模式运行而不是打开窗口。`npm run dev`、E2E helper 与打包校验脚本会自动移除它；如果你手工启动 `node_modules\electron\dist\electron.exe .`，请先 `Remove-Item Env:ELECTRON_RUN_AS_NODE`。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发模式启动 Electron（当前构建） |
| `npm run build` | `electron-vite build` → `out/`（main/preload/renderer） |
| `npm run lint` | ESLint（源码、测试、脚本） |
| `npm run typecheck` | `tsc --noEmit`，含 renderer 与 E2E 类型 |
| `npm run test` | Vitest 单元 + 集成（95 个测试）；`npm run test:watch` 监听 |
| `npm run test:e2e` | 构建后用 Playwright `_electron` 跑真实 Electron E2E（默认不含截图 spec） |
| `npm run verify` | `lint → typecheck → test → test:e2e`；提交前的最小完整门禁 |
| `npm run screenshots` | 构建并在真实 Electron 中重拍 `docs/screenshots/`（不会进入 `test:e2e`） |
| `npm run benchmark` | 500 技能/5 Agent 的启动与搜索实测，输出 JSON |
| `npm run dist:win` | 构建 Windows NSIS 安装包 → `release/SkillShelf-Setup-0.1.0.exe` |
| `npm run verify:packaged` | 隔离沙箱冒烟 `release/win-unpacked/SkillShelf.exe`；可传任意 `SkillShelf.exe` 路径 |
| `npm run icons` | 从 `build/icon.svg` 重新生成图标/托盘资源 |

CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）在 Ubuntu 与 Windows 上运行 lint/typecheck/test/build/E2E；在 main/tag 推送与手动触发时额外构建 Windows、Linux、macOS 产物并上传 artifact。PR 默认只跑验证（不需要签名证书）。

## 代码地图与约定

先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。日常改动遵守这些约定：

1. **契约先改**：跨进程类型、请求/响应、`IPC_CHANNELS`、`SkillshelfApi` 只在 `src/shared/contracts.ts` 定义。新增 IPC 要同时改 preload、`src/main/ipc.ts`（zod 校验）、UI 调用与测试。
2. **领域逻辑在 `src/core`**：不要为了 UI 方便把文件系统/业务判断搬进 renderer；renderer 不导入 Node 模块。UI 的派生规则集中在 `src/renderer/src/lib/derive.ts`，标签在 `labels.ts`。
3. **适配器隔离**：Agent 的名称、目录、优先级、物化方式只在 `src/core/adapters.ts`；核心/UI 不写死 Agent。新增约定同步 [docs/ADAPTERS.md](docs/ADAPTERS.md)。
4. **错误与文案**：服务层抛 `AppError`（稳定 code + 面向用户的中文 message）；IPC handler 捕获为 `IpcResult`。不要向渲染器泄漏堆栈/敏感路径。UI 文案说人话、动词明确；破坏性确认写清影响面。
5. **真实状态优先**：激活/撤销后必须回读；toast 和状态以 `ActivationResult`/快照为准，不做“先显示成功、失败再回滚”的假乐观。异常通过 issue/attention 可解释，不吞错。
6. **文件系统安全**：写入只在 `<data>`、适配器声明根、用户确认的受管 Home；原子写入/临时链接 + rename；不覆盖占用物、不删除未纳管文件、不跟随符号链接越界。路径比较用 `pathKey`/`samePath`，比较前 realpath（Windows 8.3 短路径）。
7. **持久化**：改 `ConfigState` 时同步 zod schema、`defaultState`、迁移/兼容读取（旧字段可选）与损坏恢复测试；不要只手改类型。
8. **TS/React**：strict TS，`noUnusedLocals`；React 19 函数组件；不引入新 UI 框架/大依赖前先讨论；样式在现有 CSS 文件与 token 体系内；保持浅/深色与 reduced-motion。
9. **测试隔离**：测试与脚本不得读写真实用户 home/data。集成测试用 `tests/helpers/fixtures.ts` 的 `createSandbox`；E2E 用 `tests/e2e/helpers/app.ts` 的 `createE2EEnvironment` / `launchApp`；快捷命令不要绕过这些 helper。
10. **提交与记录**：Conventional Commits 风格（`feat:`、`fix:`、`test:`、`docs:`、`chore:`、`refactor:`）；一个提交只做一件事；用户可见行为变化更新 `CHANGELOG.md` 与相关文档/截图。

### 测试环境变量（仅测试/自动化）

这些变量在 `src/main/index.ts` 中读取；不是产品功能，不要写入普通用户操作步骤：

| 变量 | 作用 |
| --- | --- |
| `SKILLSHELF_HOME` | 替代系统 home（默认本地发现目录、Agent 全局根与沙箱数据都隔离） |
| `SKILLSHELF_DATA_DIR` | 替代 `<userData>/data`（`config.json`、`library/`、`cache/git/`） |
| `SKILLSHELF_USER_DATA_DIR` | 替代 Chromium userData/单实例锁目录（E2E 必须） |
| `SKILLSHELF_DISABLE_AUTO=1` | 关闭启动刷新、每 8s 扫描、每 30s 定时 tick（E2E 确定性） |
| `SKILLSHELF_GIT_REMOTE_MAP` | JSON `{"owner/repo":"<本地 Git 仓库路径或 URL>"}`；远端夹具/离线镜像用 |
| `SKILLSHELF_E2E_NO_SANDBOX=1` | E2E 启动参数加 `--no-sandbox`（仅无 setuid sandbox 的 Linux CI 使用） |

`SKILLSHELF_GIT_REMOTE_MAP` 的注意点：mirror 的 `origin` 在首次 `clone --mirror` 时固定，之后改 map 不会改已有 mirror 的 fetch 目标；模拟断网/失败请移走或重命名原仓库路径。`remoteMap` 是 **clone/fetch 地址**，`SourceView.repoUrl` 仍保留规范化后的 GitHub URL。

### 测试分层

- **单元**（`tests/unit`）：解析/校验/哈希等纯逻辑；改动这些模块时优先补单元测试。
- **集成**（`tests/integration`）：真实临时目录、真实 `git` 与本地夹具；覆盖状态机/竞态/回滚/保留语义。至少覆盖成功、失败保留旧状态、以及重试恢复路径。
- **E2E**（`tests/e2e`）：真实 Electron + preload/IPC + 真实磁盘；断言真实链接、真实刷新结果、键盘路径与无 console/pageerror。UI 改动请跑 `tests/e2e` 全量，而不只运行单个 spec。
- **打包冒烟**：改动 main/preload/资源/electron-builder 后运行 `npm run dist:win`，再用 `node scripts/verify-packaged.mjs <安装后的 SkillShelf.exe>` 验证 `app.isPackaged`、图标资源、真实激活与关闭到托盘。
- **性能**：改列表渲染、扫描或搜索时跑 `npm run benchmark` 并更新 [docs/PERFORMANCE.md](docs/PERFORMANCE.md) 的结果与日期；`large-shelf.spec.ts` 必须继续通过。

### 调试小贴士

- E2E 失败时的截图、trace 在 `test-results/`（已忽略）；`npx playwright show-trace <trace.zip>` 查看。
- `tests/e2e/screenshots.spec.ts` 默认被 `playwright.config.ts` 的 `testIgnore` 排除；仅 `npm run screenshots`（或设置 `SKILLSHELF_CAPTURE_SCREENSHOTS=1` 后显式指定该 spec）会运行。它会用真实 Git 夹具与真实 UI 生成 7 张 1440×900 截图。
- `tests/e2e/large-shelf.spec.ts` 会写 500 个小技能再启动 Electron，约 4 秒；它验证 >80 行虚拟化窗口与精确计数。
- 手工检查打包应用：`release/win-unpacked/SkillShelf.exe` 可直接运行；无隔离环境时会使用真实用户数据，调试沙箱请用 `node scripts/verify-packaged.mjs` 或在临时 shell 中设置上面的 `SKILLSHELF_*` 变量。

## 修改前后检查清单

提交前：

- [ ] 改动符合 [REQUIREMENTS.md](REQUIREMENTS.md) 的范围；没有新增技能创作/编辑/预览/执行或浏览器管理端入口。
- [ ] 与不变量 I1–I8 一致；需要破坏性/覆盖本地改动的动作有确认，常规激活可撤销。
- [ ] 新增/修改的行为有对应测试；测试不触碰真实用户目录；`npm run verify` 全绿。
- [ ] UI 变化已检查浅色、深色、键盘焦点、Esc/焦点归还、窄窗与 reduced-motion；必要时更新截图。
- [ ] `README.md`、`docs/ARCHITECTURE.md`、`docs/ADAPTERS.md`、`docs/PERFORMANCE.md`、`CHANGELOG.md` 与 `AGENTS.md` 中受影响的描述已更新。
- [ ] 没有个人路径、token、密钥、调试输出、TODO 残留或未忽略的构建产物；`git status` 干净（`out/`、`release/`、`test-results/` 已忽略）。

## 提交、PR 与发布

1. 从 `main` 切分支，小步提交；提交信息说明“为什么/改变了什么”，不要只写 “fix”。
2. PR 描述包含：问题/动机、行为变化、验证命令与结果、已知限制/后续。UI 改动附前后截图或说明已重拍。
3. 合并前 CI 必须通过；维护者至少检查一次真实 Electron 流程（或 E2E 全量 + 手动/打包冒烟）。
4. 发布：
   - 更新 `package.json` 版本（SemVer）与 `CHANGELOG.md`，核对 README 的版本/验证数字。
   - `npm ci && npm run verify`；`npm run screenshots` 确认截图仍准确；`npm run benchmark` 如需更新性能数据。
   - `npm run dist:win` → 生成 `release/SkillShelf-Setup-<version>.exe` 与 `release/SHA256SUMS.txt`；用真实安装/卸载路径做一次冒烟（`verify:packaged` 可传已安装 exe 路径）；确认没有遗留快捷方式/安装目录。
   - 打 `v<version>` tag，按 CI artifact 或 Release 上传安装包与校验和；同步发布说明。
   - 发布前请确保有网络/凭据的环境补验真实 GitHub（含私有仓库）与对应 macOS/Linux 包。

## 问题与边界

- 产品非目标（REQUIREMENTS §5）不在本仓库实现，请不要以“顺手”为由加入；特别是技能编辑/执行/市场/云同步。
- 不要修改用户的全局 Git 配置、凭据或 Agent 其他配置；不要为了通过测试而绕过隔离环境。
- 本版本已知限制（含 `local-retained` 无恢复入口、真实 GitHub/macOS/Linux 未在本机实测）见 [README.md](README.md#已知限制) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；修复其中一项时请同步文档与测试。
