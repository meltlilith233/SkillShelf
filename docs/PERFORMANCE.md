# 性能基线

> 对应 REQUIREMENTS §4.3 的体验预算：冷启动 ≤2.5 s、热启动 ≤1.5 s、搜索响应 ≤100 ms（≤500 个技能，参考设备）。本文记录当前构建在参考设备上的实测结果。

## 测量环境

| 项 | 值 |
| --- | --- |
| 机器 | 桌面 x64 参考设备 |
| 系统 | Windows 10（10.0.19045） |
| 应用 | SkillShelf 0.3.0；Electron 40.10.6；生产构建（`npm run build`） |
| 数据 | 500 个本地技能（`~/.agents/skills/bench-skill-001`…`500`，各一个 `SKILL.md`），5 个已探测 Agent（DSH、Claude Code、Codex、WorkBuddy、Cursor） |
| 隔离 | 独立临时 home/data/userData；`SKILLSHELF_DISABLE_AUTO=1`（关闭启动后刷新/扫描计时器，只测首屏） |
| 驱动 | Playwright `_electron`（`scripts/benchmark.mjs`） |

## 结果

### 启动

测量从调用 `electron.launch` 前开始，到最后一个库存行可见且完成两次 `requestAnimationFrame` 为止；`DOM` 是行数满足与首个可交互时刻，`Inventory` 是布局/绘制完成时刻。含 Playwright 启动与调试通道的开销。

| 启动 | 定义 | 到 app shell | 库存 DOM 就绪 | 库存完成绘制 | 预算 | 结果 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **冷启动** | 全新进程 + 全新数据目录（未清空 OS 文件缓存） | 1594 ms | 1612 ms | **1624 ms** | ≤2500 ms | 通过 |
| **热启动** | 同环境第二次启动（配置与系统缓存已热） | 1525 ms | 1544 ms | **1553 ms** | ≤1500 ms | 超出 53 ms |

说明：

- 「冷启动」指新的应用进程与全新的数据目录，并非重启操作系统或清空 Windows 文件缓存；500 个夹具文件刚写入，文件系统缓存是热的。严格冷盘场景可能更慢。
- Playwright 的启动握手与调试连接也计入绝对时间；真实双击启动可能略有差异。
- 仅 500 个本地技能、无远端来源；有远端来源时启动 900 ms 后会开始后台刷新（不阻塞首屏），本测量关闭了自动计时器。

### 搜索

在首次启动并稳定 700 ms 后，以页面内 native input setter 触发一次受控输入事件，计时至 `aria-live` 结果计数更新为预期文本并再经过两帧绘制。这避免把 Playwright 的逐键输入延迟混入 UI 响应；`resultSeen` 是结果计数更新的时刻。

| 查询 | 匹配结果数 | 结果出现 | 完成绘制（elapsed） | 预算 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `bench-skill-417` | 1 | 8.9 ms | **22.5 ms** | ≤100 ms | 通过 |
| `bench-skill-41` | 10 | 12.3 ms | **19.9 ms** | ≤100 ms | 通过 |
| `bench-skill-4` | 100 | 28.9 ms | **45.9 ms** | ≤100 ms | 通过 |
| `review`（描述命中） | 63 | 49.1 ms | **67.2 ms** | ≤100 ms | 通过 |
| 清空搜索（回到 500 条） | 500 | 32.4 ms | **37.8 ms** | ≤100 ms | 通过 |

热启动后同样查询：`bench-skill-417` 25.3 ms、`bench-skill-41` 19.4 ms、`bench-skill-4` 39.6 ms、`review` 68.1 ms。数值随机器负载有波动；多次运行的量级与结论一致（最终结果见 `scripts/benchmark.mjs` 输出）。

## 实现要点

1. **中小型书架保持普通语义 DOM**：可见技能 ≤80 个时使用普通列表；技能行上 `content-visibility: auto` + `contain-intrinsic-size: auto 114px` 让屏外行跳过布局/绘制。
2. **大型书架窗口化**：可见技能 >80 个时，用 [`@tanstack/react-virtual`](https://tanstack.com/virtual)（v3.15）只挂载视口附近的行（overscan 6，行高估算 114 px，逐行动态测量），以 `scrollMargin` 对齐 `.app-main` 滚动容器。500 行时首屏同时挂载约 12 行而非 500 行，筛选/清空无需重新挂载 500 个组件及其 2500 个书签控件。
3. **筛选在输入事件内完成**：没有网络/主进程往返；`aria-live` 的精确计数仍然更新为 500 个技能的范围（例如 `显示 100 / 500 个技能`），即使 DOM 只挂载窗口内的 11 行。
4. **验证覆盖**：`scripts/benchmark.mjs` 在 500 个技能下测量首屏挂载行数、启动与搜索响应；范围切换、启停、原位纳入、继承迁移与批量操作由 `tests/e2e/smoke.spec.ts`、`tests/e2e/catalog-flow.spec.ts`、`tests/e2e/scope-flow.spec.ts` 与 `tests/e2e/all-view.spec.ts` 覆盖；500 技能虚拟化、滚动、搜索与启停由 `tests/e2e/large-shelf.spec.ts` 覆盖。

## 已知边界

- 动态行高的虚拟列表在**一次把滚动条拖到绝对底部**时，最后一行可能在逐行测量后仍差几十到几百像素；再滚动一次即贴底。日常滚轮/触控板/滚动条浏览不受影响。
- 虚拟列表只挂载当前窗口附近的行：屏幕阅读器/键盘 Tab 看到的是已挂载行，滚动到其他位置后才会出现其余行。500 行级别的精确可访问计数通过 `aria-live` 的结果计数提供。
- 500 是设计上限；万级库存、远端来源很多或每次刷新同时拉取大量仓库不在本基线内。
- 测量使用开发机，配置高于低端参考设备；低端或高 DPI/较小窗口下行高变化可能带来性能差异。

## 复现

```powershell
npm run benchmark
# 等价于：npm run build && node scripts/benchmark.mjs
# 可加参数： node scripts/benchmark.mjs --count=500
```

脚本会创建/清理独立临时沙箱，不会读写真实用户目录；输出的 JSON 包含环境、两次启动、各次搜索的 `syncMs`、`resultSeenMs`、`firstFrameMs`、`elapsedMs` 与 `rows`（实际挂载行数）。
