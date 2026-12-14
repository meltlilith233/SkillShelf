# 变更日志

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 0.1.0 — 2026-12-15

第一个公开版本：一个独立、本地优先的多 Agent 技能控制面（Windows 优先验证）。

### 新增

- **技能库存**：本地默认目录 `~/Skills` 与自定义发现目录的自动发现；`SKILL.md` frontmatter 校验、名称约束、Manifest 哈希、重复副本与无效技能诊断；自动发现 Agent 根目录中的本地技能并原位置自动纳管（保留可用链接）；识别既有链接。
- **激活模型**：`技能 × Agent × 作用域` 关系；全局 / 工作区独立作用域与全局继承；书签式一步启停；多根 Agent（DSH）支持；原子目录链接（Windows junction / 其他平台 symlink）；回读验证后的 `active | inactive | partial | broken | blocked` 结果；toast 回执说明实际写入/移除位置与生效时机；内存撤销（最近 20 步）。
- **有效状态与检查器**：按真实根目录推导 `available | shadowed | blocked | inconsistent | not-visible` 及 `via`；激活矩阵；调用策略只读元数据；异常项与处理动作；路径/诊断的渐进披露。
- **工作区与 Agent**：工作区注册/移除（仅清理本应用创建的投影，保留既有链接、本体与未纳管文件）；自定义 Agent 声明（全局目录 + 工作区相对目录，`unverified`）；工作区移除的影响面说明与确认。
- **远端来源**：GitHub 引用（仓库、分支、标签/commit、子树）解析；系统 Git mirror 缓存；预览、按 commit 固定安装、追加安装、冲突阻止；默认启动时/每 30 分钟（可配 5–1440 分钟）刷新与手动刷新；每个来源的刷新回执。
- **漂移、冲突与回退**：基于已应用 Manifest 的本地改动检测；`drifted` / `conflict` 保护（保留本地、采用上游）；采用上游前的破坏性确认与断网缓存回退；非法更新保留上一可用版本并可重试；上游移除保留并标记、确认后安静、上游恢复自动同步；拉取失败不影响库存与激活；移除来源时的本地改动保护与二次确认。
- **刷新收件箱**：按严重程度分组的待处理问题与可执行动作；清洗后的刷新回执；静默状态；新上游技能仅提示、不自动安装；新出现未安装项的 receipt 只提示一次。
- **Quiet Library 界面**：React 19 + TypeScript + Radix primitives + cmdk + sonner；自托管 Newsreader / Manrope / Noto Serif SC / Noto Sans SC；浅色 / 深色 / 跟随系统，暖纸、墨色、克制的赤陶强调；命令面板（`Ctrl/Cmd+K`）、`/` 搜索、Esc 焦点归还、窄窗 Inspector 抽屉、键盘可达与 reduced-motion；toast 撤销与刷新结果摘要。
- **桌面运行模型**：Electron 40 + electron-vite 5；无边框窗口与自绘窗控（Windows/Linux）、macOS hiddenInset；托盘常驻与可配置的关闭行为；启动/定时/手动刷新与 8 秒周期扫描；单实例；托盘创建失败时的安全降级；`openPath` 白名单与受限外链。
- **数据与安全**：`config.json` 原子持久化、zod schema 校验、损坏自动备份恢复与诊断；路径/越界/链接安全校验；不执行技能内容；不保存 Git 凭据、不修改用户 Git 配置；CSP、sandbox、contextIsolation 与最小 preload API。
- **打包与发布**：electron-builder Windows NSIS 安装包（可选择安装目录、快捷方式、卸载保留用户数据）；macOS dmg/zip 与 Linux AppImage 配置；应用图标与托盘资源；GitHub Actions（Ubuntu/Windows 验证、三平台打包 artifact）；`scripts/verify-packaged.mjs` 隔离打包冒烟。
- **质量与文档**：95 个 Vitest 单元/集成测试；7 个真实 Electron E2E（含 500 技能虚拟化）；`npm run verify`；500 技能性能基线（[docs/PERFORMANCE.md](docs/PERFORMANCE.md)）；7 张真实应用截图；README、架构文档、适配器文档、贡献指南、本变更日志、`AGENTS.md` 操作简报与 MIT 许可证。

### 已知限制

- 保留本地后的 `local-retained` 状态没有直接恢复上游的 UI 入口；需移除来源后重新安装。
- 不提供技能创作、编辑、预览、执行、市场、账号、云同步或版本历史 UI；全局激活不能在单个工作区内屏蔽。
- 真实公网 GitHub 与私有仓库凭据流程未在本机验证（网络环境无法访问 GitHub Git 端点）；远端协议通过真实 `git` + 本地远端夹具验证。
- 除 DSH 外的内置 Agent 为公开目录约定；DSH 依据 0.3.0-rc.2 源码核对。自定义 Agent 为「未验证」。
- macOS / Linux 打包与运行时未在本次 Windows 主机实测；Windows 安装包未签名。
- 500+ 技能列表使用虚拟滚动；很长的列表快速拖到底部时，动态行高可能在第一下差最后一两行，再滚动一次即贴底。
