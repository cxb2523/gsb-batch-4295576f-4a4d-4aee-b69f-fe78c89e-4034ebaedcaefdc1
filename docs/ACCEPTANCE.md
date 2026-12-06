# PerceptaForge 训练监控画布 — 验收说明（ACCEPTANCE）

本文件说明如何在本地复现「图像分类训练监控视图」的全部行为，并把任务的 6 条验收项
（A1–A6）映射到具体操作、预期现象与自动化命令。全部代码零运行时第三方依赖。

- 页面入口：`index.html`（已替换原自解压外壳，直接是监控仪表盘）
- 核心模块：`src/sampleData.js`（确定性样例模型/内置流）、`src/metricsStore.js`
  （窗口淘汰 + 刻度推导）、`src/frameScheduler.js`（rAF 帧合并 + 定时器袋）、
  `src/matrixRenderer.js`（混淆矩阵热力图）、`src/curveChart.js`（双轴曲线）、
  `src/metricsStream.js`（HTTP NDJSON / JSONL 回放数据源）、`src/monitor.js`
  （控制器与生命周期）、`src/app.js`（DOM 接线）、`src/styles.css`
- 样例生成器 / 本地流服务：`tools/sample_generator.js`（Node，主路径）、
  `tools/sample_generator.py`（Python 标准库等价实现）
- 样例数据：`data/sample_metrics*.jsonl`（由生成器按固定 seed 产出，可重新生成）
- 自动化测试：`tests/renderer.test.js`（20 个 Node 测试，含 A2–A6 的纯逻辑/渲染断言）
- 浏览器端到端验收：`tools/verify-browser.mjs`（CDP 驱动本机 Chrome/Edge，13 项断言 + 截图）

---

## 1. 环境要求

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 18（开发机实测 v24） | 运行测试、Node 生成器/流服务、CDP 验收脚本 |
| Python | 3.10+（可选） | 仅当希望用 Python 生成器/服务时需要，只用标准库 |
| 浏览器 | Chrome/Edge ≥ 120（实测 Chrome 158 / Edge 158） | 打开页面与运行 CDP 验收 |

无需 `npm install`（仓库没有任何运行时依赖）。

---

## 2. 三种本地运行方式（任选其一）

### 方式 A：Node 样例流服务（推荐，完整贯通「本地数据流 → 画布」）

```bash
# 在仓库根目录
node tools/sample_generator.js serve --host 127.0.0.1 --port 8765
```

启动后打开 <http://127.0.0.1:8765/>。页面数据源保持「自动」即可：
自动模式会优先连接 `/api/stream`（服务端以「每轮一次突发 10 条微更新」的节奏推送
NDJSON，推送频率高于 60fps 渲染帧率，专门用于验证帧合并）。

可选查询参数（也可用页面工具栏切换）：

```
http://127.0.0.1:8765/?scenario=class-change&pace=burst&n=5
```

- `scenario=fixed|class-change|three|five|eight`：类别集合（class-change 为 3 类 → 5 类）
- `pace=slow|normal|burst`：推送节奏
- `n=12`：曲线窗口 N
- `source=auto|live|jsonl|builtin|manual`：数据源

服务端点：

- `GET /` 与静态资源（`src/`、`data/` 等，含路径穿越保护）
- `GET /api/health` → `{"ok":true,...}`
- `GET /api/stream?scenario=...&roundMs=...&microMs=...` → `application/x-ndjson` 实时流
- `GET /api/metrics?...` → 完整记录数组（快照）

### 方式 B：生成 JSONL 样例 + 任意静态服务器 + 页面回放

```bash
# 生成全部场景的确定性 JSONL（文件已随仓库提供，可重复生成覆盖）
node tools/sample_generator.js generate --out data/sample_metrics.jsonl
node tools/sample_generator.js generate --scenario class-change \
  --out data/sample_metrics_class-change.jsonl
# 任选静态服务器，例如：
node tools/sample_generator.js serve --port 8765     # 该服务同时托管 data/
# 或：python -m http.server 8000
```

打开页面后，在「本地数据流」下拉中选择 **JSONL 样例回放**；
「样例场景」选择「类别切换 3 类 → 5 类（A4）」时会自动加载
`data/sample_metrics_class-change.jsonl`。回放按可配置行间隔经定时器泵送，
同样会产生同帧多次更新。

Python 等价路径：

```bash
python tools/sample_generator.py generate --scenario class-change \
  --out data/sample_metrics_class-change.jsonl
python tools/sample_generator.py serve --port 8765
```

### 方式 C：直接双击 `index.html`（file://，零服务）

用浏览器直接打开仓库根的 `index.html`。自动模式检测到 `file:` 协议后会切换到
**页面内置确定性样例流**（`src/sampleData.js` 的定时器源），无需任何服务器或网络。
该路径已由 `tools/verify-browser.mjs` 的 Phase 4 实测通过。

> 若通过普通静态服务器（如 `python -m http.server`）打开但没有 `/api/stream`，
> 页面会在一次连接失败后**自动回退到内置样例流**，并在控制台下方黄色提示条说明原因。

---

## 3. 验收项与复现步骤（A1–A6）

| 编号 | 要求 | 触发方式 | 预期 |
| --- | --- | --- | --- |
| A1 | 正常路径：曲线 + 混淆矩阵渲染，标签与数据一致 | 启动方式 A/C，等待约 3 秒 | 左侧双轴曲线出现红色 Loss（左轴，带面积）与绿色虚线 Accuracy（右轴）及末端数值气泡；右侧热力图出现 K×K 方格、单元格计数、行列类别标签、0–max 颜色条；顶部状态为「实时训练中」；底部指标条与类别芯片同步 |
| A2 | 矩阵颜色按**当前矩阵最大值**归一化 | 让流推送最大值不同的矩阵（默认流计数随轮次增长；或用手动钩子） | 当前最大值单元格为最深色（深蓝 `rgb(9,44,102)`），其余按 `count/max` 沿浅蓝→深蓝渐变；新矩阵把 max 抬高后，同一计数的颜色立即变浅、新的最大格最深；颜色条右端显示 `max=<当前最大值>` |
| A3 | 窗口淘汰：只保留最近 N 轮，横轴刻度与剩余点一致 | 把 N 设为 3（滑块/数字框/URL `n=3`），等待超过 3 轮 | 曲线只画最近 3 个轮次；横轴刻度轮次与这 3 个点一一对应（如剩余 `[6,7,8]` 则刻度为 `6,7,8`）；淘汰的旧轮次不出现在刻度中 |
| A4 | 类别数变化时重建画布尺寸与坐标轴、无旧像素残留 | 工具栏「样例场景」选「类别切换 3 类 → 5 类」（方式 A/B/内置均可）；或控制台推送 3 类矩阵后再推 5 类 + `reset` | 热力图网格从 3×3 重建为 5×5，行/列标签同步变为 `cat/dog/bird/fish/rabbit`（手动序列为 `c1..c5`）；画布位图重新分配并每帧全量 `clearRect`，旧 3 类像素不可见；「画布重建」计数增加；曲线在 reset 后从新会话第 1 轮重新开窗 |
| A5 | 高频推送合并为单帧重绘 | 默认 `normal/burst` 节奏；或控制台一次性同步推入 5 条记录 | 顶部统计「收到更新」远大于「重绘帧」，「帧内合并」计数 > 0；程序化验证：同一 JS 任务内 `PFMonitor.ingest()` 5 次后只排队一个 rAF，下一帧 `stats.renders` 恰好 +1、`coalesced=4` |
| A6 | 暂停/关闭数据源后停止刷新并释放定时器与画布上下文 | 点击「⏸ 暂停」；点击「■ 关闭数据源」；或等待有限样例流自然结束 | 暂停后状态徽章变「已暂停」，画面停在最新一帧；「重绘帧」计数不再增长；`PFMonitor.lifecycle()` 显示 `rafPending=false, rafRunning=false, timerCount=0, contextsReleased=true`；停止/自然结束同理，且 fetch 被 abort、回放/内置定时器被清除、`ResizeObserver` 与监听在 `destroy()` 时移除；「↻ 重新开始」可完整重启 |

### 控制台手动钩子（任意页面，F12 → Console）

页面把控制器暴露为 `window.PFMonitor`，模块挂在 `window.PF`：

```js
PFMonitor.state                         // 'running' | 'paused' | 'ended' | 'stopped' | 'error'
PFMonitor.stats                         // {records, renders, coalesced, resets, errors, geometryRebuilds}
PFMonitor.lifecycle()                   // rAF / 定时器 / 上下文释放状态（A6 断言用）
PFMonitor.store.visiblePoints()         // 窗口淘汰后的剩余点（A3）
PFMonitor.curve.lastTickRounds          // 最近一帧横轴刻度对应的轮次（A3）
PFMonitor.setWindowN(3)                 // 改 N，立即淘汰 + 重建坐标轴（A3）
PFMonitor.pause(); PFMonitor.resume(); PFMonitor.stop(); PFMonitor.restart()
PFMonitor.ingest({                      // 手动推一条合法记录（A2/A4/A5）
  type:'metric', round:1, loss:0.9, accuracy:0.8,
  classes:['a','b','c'],
  confusion:[[10,2,1],[1,12,3],[2,1,14]],
  seq:1
});
PFMonitor.ingest({ type:'reset', classes:['c1','c2','c3','c4','c5'] }); // A4 类别切换
```

`index.html` 底部的「🧪 验收 / 自动化钩子」折叠面板也列出了这些 API。

---

## 4. 自动化验收（推荐先跑这两条）

### 4.1 纯逻辑 / 渲染单元测试（无需浏览器，跨平台）

```bash
node --test tests/renderer.test.js
# 或：npm test
```

当前结果：**20/20 通过**，覆盖：

- 生成器确定性（同 seed 字节级一致）、schema、class-change 的 3→reset→5 序列与节奏延迟；
- `MetricsStore` 的 N 窗口淘汰、同轮微更新 upsert、reset/K 变化重建、max 统计；
- `buildCategoryAxis` 刻度只来自剩余点（含单点居中）；
- 颜色 ramp 亮度单调递减、`normalizeMatrix` 按当前 max 归一（max 变化后同值颜色变化、全零不产生 NaN）；
- `MatrixHeatmap` 用 mock 2D context 验证单元格 fillStyle 颜色、`clearRect` 全幅清除、
  K 3→5 时位图签名变化与几何重算；
- `CurveChart` 刻度轮次与窗口一致、N/序列变化触发坐标轴重建；
- `FrameScheduler` 10 次 request 合并为 1 个 rAF、stop 取消挂起帧；`TimerBag` 跟踪/清除；
- `Monitor` 集成：5 次同步 ingest → 1 次重绘 / 4 次合并；A4 重建；A6 pause/stop 的
  rAF、定时器、上下文释放；JSONL 回放源与 HTTP NDJSON 源（注入 fake fetch + ReadableStream）。

### 4.2 真实浏览器端到端验收（CDP + 像素采样 + 截图）

```bash
node tools/verify-browser.mjs \
  --shots ./acceptance-shots
```

脚本会：自动在本机选择空闲端口启动 `tools/sample_generator.js serve`；
用**独立临时用户目录**启动本机 Chrome（找不到 Chrome 时回退 Edge，也可用
`--browser "C:\path\to\chrome.exe"` 指定）；通过 DevTools Protocol 驱动页面，
执行 13 项断言并把截图与 `verify-report.json` 写入 `--shots` 目录。
当前实测结果（Windows + Chrome 158）：**13/13 通过**，关键证据：

```
PASS A1                       heatPx=111681 curvePx=155419 k=4 classes=cat/dog/bird/fish
PASS A5-natural               records=70 renders=66 coalesced=6
PASS A2-live-max-deepest      max cell(3,3) px=[9,44,102,255] ≈ rgb(9,44,102)
PASS A5                       pending=true renders=1 coalesced=4 records=5
PASS A3                       surviving rounds=[6,7,8] tick rounds=[6,7,8]
PASS A2-normalization         max(100)->[9,44,102]; mid(40/100=.4)->[128,171,224]
PASS A4                       k=5 rebuilds 1->2 clearRectCalls=1
PASS A6-pause                 rafPending=false rafRunning=false timers=0 ctxReleased=true renders 4->4
PASS A6-stop                  state=stopped timers=0 ctxReleased=true renders 4->4
PASS A6-source-close          state=ended timers=0 ctxReleased=true renders frozen
PASS JSONL-replay             k=5 records=362 renders=344
PASS file-open                kind=builtin k=4 curvePx=203269
PASS no-page-errors           无未捕获异常 / console.error
```

截图（`--shots` 目录）：`01-live-fixed.png`（A1/A2 主路径）、
`02-class-change-5.png`（A4）、`03-manual-stopped.png`（A6 停止后保留最后一帧）、
`04-builtin-ended.png`（自然结束）、`05-jsonl-class-change.png`（JSONL 3→5 回放）、
`06-file-builtin.png`（file:// 内置流）。

> **Windows 沙箱注意**：若在受沙箱限制的 shell 中运行该脚本，Chrome 可能报
> `DevTools remote debugging requires a non-default data directory` 并伴随
> `Failed to get path from PathService ... 试图引用不存在的令牌 (0x3F0)`，
> 这是沙箱令牌导致浏览器无法解析路径服务、CDP 初始化失败，**与页面代码无关**。
> 在非沙箱终端（或对该命令关闭沙箱）中重跑即可；`node --test` 不受影响。
> 脚本只结束自己 spawn 的服务与浏览器 PID 树（按记录的 PID + 独立 profile 清理），
> 不会按进程名全局结束任何浏览器/Node 进程。

---

## 5. 可复现性与数据契约

- 所有样例数据由 `mulberry32(seed=20261207)` 确定性生成；同一命令、同一 seed 产出
  逐字节相同的 JSONL（测试中有 `deepEqual` 断言）。
- 每条记录 schema（NDJSON 一行一个对象）：

```json
{"v":1,"type":"metric","seq":12,"session":0,"round":3,"micro":7,"burst":10,
 "loss":0.421,"accuracy":0.872,"classes":["cat","dog","bird","fish"],
 "confusion":[[38,4,1,0],[0,40,3,0],[4,5,32,9],[2,3,6,38]],"total":196}
```

  - `confusion[i][j]`：真实类别 `i`、预测类别 `j` 的计数；`classes` 长度 = 矩阵阶数 K。
  - 同一 `round` 会有 `burst` 条 `micro` 记录（批次累计计数逐步增长、loss/acc 收敛），
    控制器按 round upsert（最新微更新胜出），因此曲线每轮只有一个点，但推送频率远高于帧率。
  - 类别切换前发 `{"type":"reset","classes":[...新标签...]}`；流末发 `{"type":"done"}`。
- 重新生成全部夹具：

```bash
node tools/sample_generator.js generate --out data/sample_metrics.jsonl --scenario fixed
node tools/sample_generator.js generate --out data/sample_metrics_class-change.jsonl --scenario class-change
node tools/sample_generator.js generate --out data/sample_metrics_three.jsonl  --scenario three
node tools/sample_generator.js generate --out data/sample_metrics_five.jsonl    --scenario five
node tools/sample_generator.js generate --out data/sample_metrics_eight.jsonl   --scenario eight
```

---

## 6. 需求实现对照（代码定位）

| 需求 | 实现位置 |
| --- | --- |
| 读取本地样例流（损失/准确率/逐类计数） | `src/metricsStream.js`（HTTP NDJSON fetch 流 + JSONL 回放）、`src/sampleData.js`（内置源）、`tools/sample_generator.js` / `.py`（生成器+服务） |
| 损失/准确率曲线 + 混淆矩阵热力图 | `src/curveChart.js`、`src/matrixRenderer.js`（原生 Canvas 2D，DPR 适配） |
| 训练推进时增量刷新 | `src/monitor.js` `ingest()` → store 更新 → `FrameScheduler.request()`；每帧全量重绘当前状态（数据增量、渲染合并） |
| 颜色按当前矩阵最大值归一化 | `src/matrixRenderer.js` `heatColorAt(t)` / `normalizeMatrix()`，每帧用 `store.maxCount`（当前矩阵 max）计算 |
| 类别标签随矩阵同步 | 渲染器同一帧使用 `state.classes` 绘制行列标签与单元格；store 在 K/标签变化时重建 |
| 类别数/窗口变化重建画布尺寸与坐标轴、无残留像素 | 渲染器签名含 `宽×高@DPR#K#labels`（热力）与可见轮次序列+N（曲线）；签名变化即重设 `canvas.width/height`（位图清零）并重建几何；每帧 `clearRect` 全幅清除 |
| 曲线只保留最近 N 轮、刻度与剩余点一致 | `src/metricsStore.js` 窗口淘汰 + `buildCategoryAxis()` 仅从剩余点选刻度 |
| 高频推送合并同一帧多次更新 | `src/frameScheduler.js`（rAF 单挂起标志）+ monitor 的 `coalesced` 统计；统计面板可见 |
| 暂停/数据源关闭停止刷新并释放定时器与画布上下文 | `src/monitor.js` `pause()/stop()/handleSourceEnd()/destroy()`：取消 rAF、abort fetch、清除 TimerBag、`ResizeObserver.disconnect()`、移除监听、释放 chart ctx 引用；`lifecycle()` 可观测 |
| 可本地运行的生成器与验收说明 | `tools/sample_generator.js`、`tools/sample_generator.py`、本文件、`tests/renderer.test.js`、`tools/verify-browser.mjs` |

---

## 7. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面提示「未检测到 /api/stream，已切换内置样例流」 | 你用静态服务器打开但没启动流服务；属预期自动回退。需要真实 HTTP 流请运行 `node tools/sample_generator.js serve` |
| 8765/端口被占用 | 加 `--port 其它端口`；CDP 验收脚本使用随机空闲端口，不受影响 |
| 浏览器里画布空白 | 确认用现代 Chrome/Edge；若直接 `file://` 且脚本被拦截，请改用方式 A/B（本实现全部为经典脚本，file:// 下内置源可用） |
| `verify-browser.mjs` 卡在 DevToolsActivePort | 见 §4.2 的 Windows 沙箱说明，在非沙箱终端运行 |
| 想调整保留轮数 | 工具栏 N 滑块/数字框（1–200），或 URL `?n=20`，或控制台 `PFMonitor.setWindowN(20)` |
| 想验证 8 类矩阵 | 场景下拉选「固定 8 类」（内置/live 重启生效；JSONL 模式加载 `data/sample_metrics_eight.jsonl`） |
