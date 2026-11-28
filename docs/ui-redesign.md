# pipa Web 界面重做方案

> 状态：提案，待定。落地前不产生任何代码改动。
> 范围：只动 `web/`（前端包）。`src/` 一行不动 —— 前端只经 HTTP / SSE 访问内核，
> `src/web/contract.ts` 是契约，这次不碰。AGENTS.md 的 11 条硬约束全部不受影响。

---

## 1. 诊断：现在的界面为什么不"高级"

不是配色不好看的问题，是**缺一层设计系统**。逐条都有落点：

| 现象 | 根因 | 证据 |
|---|---|---|
| 整体发灰、像未完成的后台模板 | 令牌全部是纯灰（chroma = 0）：`oklch(1 0 0)` / `oklch(0.145 0 0)` / `oklch(0.922 0 0)`。没有任何一个像素带色相。 | `web/src/styles.css:69-140` |
| 九个任务状态在视觉上只有三种 | `Pill` 只用 `badgeVariants` 的 5 个变体，`running`（实心）和 `ready`（次色）几乎同权，`review` 和 `ready` 完全同色 | `web/src/components/Pill.tsx:5-14` |
| 所有内容都是"卡片 + 1px 线"的同一层 | 只有 `--card` 与 `--background`，没有地面/卡片/浮层三级，没有投影刻度，卡片永远贴在灰底上 | `styles.css`、`routes/index.tsx`、`tasks.$id.tsx` |
| 字阶是手搓的 | `text-sm` / `text-xs` / `text-[11px]` 混用；标题和正文只差 2px；数字不齐（`toLocaleString` 落在比例字体里） | `TaskCard.tsx:10-14`、`tasks.$id.tsx:180` |
| 看板每天换个形状 | 只渲染有内容的列（`.filter((col) => col.items.length > 0)`），空列消失，位置天天变 | `routes/board.tsx:14-17` |
| 深色模式有个错的令牌 | `--sidebar-primary: oklch(0.488 0.243 264.376)` —— 单色系里唯一一抹蓝，且没人用 | `styles.css:118` |
| 图表/用量无法可视化 | `--chart-1..5` 也是灰度，等于全废 | `styles.css:87-91` |
| 页面度量不一致 | 今日/任务/设置 `max-w-4xl`，对话 `max-w-3xl`，看板无上限 | 各 route 根节点 |
| 侧栏塞了不该给人常看的东西 | vault 绝对路径以 11px 等宽字常驻页脚 | `AppShell.tsx:161-170` |

**结论**：`web/src/components/ui/` 里那 30 个组件文件本身质量不差（`message-scroller` / `trace` / `marker` / `bubble` 这套对话原语甚至相当好用）。真正缺的是**它们底下那层令牌、字阶和状态语义**。所以重做的重心不是"换个库"，而是"补一层设计系统"，库的选择只是顺带。

---

## 2. 目标

1. **有色相**：一条强调色 + 七个语义色。全站中性色带极轻的紫灰（chroma ≈ 0.006–0.012，hue 300），在日光下像纸，不像水泥。
2. **有层级**：地面（tinted）/ 卡片（白 + 1px 线 + 极浅投影）/ 浮层（更重投影 + 更大圆角）。三个层级，不多不少。
3. **有字阶**：5 级，全部走复合工具类，禁止 `text-sm font-medium leading-5` 这种手拼。数字一律等宽 tabular。
4. **状态靠形状和颜色说话**：色点 + 文字，不用色块药丸。九个状态九个颜色，扫一眼就能数。
5. **动效克制**：150ms 换色、120ms 淡入、按压变暗不缩放；无弹跳、无位移入场。尊重 `prefers-reduced-motion`。

---

## 3. 组件库选型

先给约束：**必须能在 Vite + TanStack Start SPA 下跑**（Hono 单进程托管 `web-dist/`，不能引入 Next.js / Node SSR），**Tailwind v4**，**React 19**。

| 方案 | 成熟度 | 契合度 | 迁移成本 | 结论 |
|---|---|---|---|---|
| **A. 全量换 BoardUI** | 较新（2026.11），源码归你所有 | 高：专为 dashboard + agentic 设计 | 高：`init` 写死给 Next.js，要手工铺 `theme.css` / `typography.css` / `cx.ts`；组件基于 `react-aria-components` + `@remixicon/react`，等于把 base-ui + lucide 全换掉（~30 个文件） | 不选 |
| **B. 保留现有底座，借用 BoardUI 的设计契约** | 最成熟 | 高：拿它的令牌规范、字阶规范、规则集，组件按需搬 | 低 | **推荐** |
| C. HeroUI v3 | 中（v3 刚出），Tailwind v4 + React Aria | 中：通用组件库，没有 agent 类组件 | 中 | 不选 |
| D. Mantine v8 | 很高 | 低：Emotion CSS-in-JS 与 Tailwind v4 打架 | 高 | 不选 |
| E. Ant Design / Radix Themes / Park UI | 很高 | 低—中 | 高 | 不选 |

**结论：方案 B。** 技术上不换底座（base-ui + Tailwind v4 + 现有对话原语全部保留），只做两件事：

1. **把 BoardUI 的设计契约抄进来**（免费、零依赖、纯规则）：语义令牌分层、复合字阶、禁止 `dark:` 覆写颜色、禁止手拼 `text-sm font-medium`。这套规则本身就是这个项目缺的那层设计系统。
2. **从免费档搬源码的只有 2–3 个**，按 spike 结果定：`status-dot`、`command-palette`、`agent-thinking`。其余自建 —— 自建成本比适配成本低。

### 为什么这次建议不买 Pro

Pro 的实际清单（`references/components.md` 的 `## Pro components` 段）逐个对照本项目：

| Pro 组件 | 对 pipa | 判断 |
|---|---|---|
| `questionnaire` | 映射到 `DecisionCard` —— 分步、多选、自由文本、动效。**唯一真痛点** | 有吸引力 |
| `composer` | 映射到 `ChatInput`（122 行）。但它带附件 / 语音 / `@` `/` 触发，Router 一个都用不上 | 过重 |
| `project-board` | 列是固定九个状态，任务源是 vault frontmatter，拖动必须走 API + 修订冲突判断（硬约束 5）。**搬进来要改 2000+ 行** | 负收益 |
| `multi-agent-chat` / `template-ai-chat` | 我们的 `mergeTranscript` + `TranscriptRow` memo 比它更贴合自家数据结构 | 不采用 |
| `task-list` / `agent-progress` | 是「步骤叙事」，我们的是「转录回放」，语义不同 | 不采用 |
| `agent-avatar` / `agent-creator` | 纸片人 + 会走动的眼睛 | 玩具 |
| `calendar` / `web-search` / `agent-limits-card` | 无对应场景 | 不需要 |
| 18 个 chart card | 只有「token 用量趋势」一处能用 | 暂不需要 |
| 11 个整页模板（财务 / HR / 医疗 / 营销…） | 零交集 | 不需要 |

**净收益约等于一张卡。** 而免费档已经含 `Status Dot`、`Command Palette`、`Kbd`、`Data Table`、`Stat Cards`、`Sidebar`、`Settings Modal`、`Notification Center`、`Agent Thinking`、`Composer Loader`、`Segmented Control`、`Progress`、`Meter` —— 覆盖本方案 90% 的界面。

为一张决策卡付一次性买断价不划算；自建约半天。**留后门**：阶段 5 若 `DecisionCard` 迭代三次仍不满意（分步动效 / 自由文本 / IME 处理这三处最容易翻车），再买 Pro 单独换那张卡。

---

## 4. 设计系统

### 4.1 色板：Dracula / Alucard

深色用 Dracula 本体，浅色用它的官方浅色版 Alucard —— 两套在 Hue 上同源，不是自己拍的。

**关键取舍：Dracula 是为「终端里小面积高饱和文字」设计的，dashboard 要大面积用色，不能 1:1 照搬。** 三条规则：

1. **表面层只用 Dracula 的中性阶**（`#21222c` / `#282a36` / `#343746` / `#44475a`），强调色只出现在 ≤120px² 的元素（点、图标、边框）或 ≤13% 透明度的底上。让彩色永远是点缀，面积永远在灰上。
2. **`#6272a4`（comment）不能当正文说明色**：它在 `#282a36` 上只有 **3.0:1** 对比，11.5px 的说明文字会糊。说明色抬到 `#8b93b8`（**4.7:1**，过 AA）；`#6272a4` 只用于编号、分隔、装饰性文字。
3. **浅色下不能直接用 Dracula**：`#ff79c6` 粉在白底上约 2.4:1，必须换 Alucard 的 `#a3144d`。同理绿 `#50fa7b` → `#14710a`、红 `#ff5555` → `#cb3a2a`。

```css
/* 深色 = Dracula；#21222c 是 spec 里的暗背景，正好当「地面」 */
.dark {
  --ground:#21222c; --surface:#282a36; --surface-2:#1e1f29; --surface-3:#343746;
  --line:#383b4d; --line-2:#44475a;
  --ink-1:#f8f8f2;   /* dracula fg */
  --ink-2:#c9ccdc;
  --ink-3:#8b93b8;   /* 抬亮的 comment：4.7:1，过 AA */
  --ink-4:#6272a4;   /* 原版 comment，只用于装饰 */

  --accent:#bd93f9;  --accent-ink:#d7bdfb;
  --accent-soft:rgb(189 147 249 / .13); --accent-line:rgb(189 147 249 / .34);
  --info:#8be9fd;  --ok:#50fa7b;  --warn:#ffb86c;
  --pink:#ff79c6;  --danger:#ff5555;  --teal:#6ee7d7;
}

/* 浅色 = Alucard */
:root {
  --ground:#f7f2e1; --surface:#fffdf4; --surface-2:#faf6e8; --surface-3:#efe9d3;
  --line:#e5dfc6;  --line-2:#d5cda9;
  --ink-1:#1f1f1f; --ink-2:#4a4636; --ink-3:#6c664b; --ink-4:#938c6c;

  --accent:#644ac9; --accent-ink:#523ab0;
  --accent-soft:#eee9fb; --accent-line:#d6cbf3;
  --info:#036a96;  --ok:#14710a;  --warn:#a34d14;
  --pink:#a3144d;  --danger:#cb3a2a;  --teal:#0d6f6a;
}
```

**代码块不跟随主题**：恒用 `#282a36` 深底 + Dracula 语法色。为什么：shiki 内置 `dracula` 但**没有 Alucard**（`shiki/dist/themes.mjs` 里只有 `dracula` / `dracula-soft`），硬凑一套浅色高亮会混。而浅色页面上嵌一块深色终端是成熟做法（Linear / Vercel 都这么干），且与本项目的终端味一致。

落地对照表（Dracula 官方值 → 本方案）：

| Dracula 变量 | Hex（深 / 浅） | 落在哪 |
|---|---|---|
| purple | `#bd93f9` / `#644ac9` | `--accent`：进行中、选中、主按钮、输入光标 |
| cyan | `#8be9fd` / `#036a96` | `--info`：待做 |
| pink | `#ff79c6` / `#a3144d` | `--pink`：待验收 |
| orange | `#ffb86c` / `#a34d14` | `--warn`：等回答、警告 |
| green | `#50fa7b` / `#14710a` | `--ok`：已完成 |
| red | `#ff5555` / `#cb3a2a` | `--danger`：失败、受阻 |
| comment | `#6272a4` / `#6c664b` | `--ink-4`：编号、装饰 |
| yellow | `#f1fa8c` / `#846e15` | **不用**。浅底上不可读，9 个状态用不上它 |

### 4.2 状态映射（九个状态，七个色相）

色相只有 7 个但状态有 9 个 —— 多出来的两个用**形状**区分，不再加色：

| 状态 | 颜色 | 形状 |
|---|---|---|
| candidate 候选 | `--ink-4` | 空心环 |
| ready 待做 | `--info` 青 | 实心点 |
| running 进行中 | `--accent` 紫 | 实心点 + 呼吸 |
| review 待验收 | `--pink` 粉 | 实心点 |
| waiting 等回答 | `--warn` 橙 | 实心点 |
| done 已完成 | `--ok` 绿 | 实心点 |
| blocked 受阻 | `--danger` 红 | **空心环**（软的失败） |
| failed 失败 | `--danger` 红 | 实心点 |
| dropped 已取消 | `--ink-4` | 空心环 + 标题删除线 |

`Pill` 组件删除，换 `StatusDot`。`blocked` 是「等别的任务」而不是「坏了」，所以给空心环——扫一眼不会把它归进失败。

### 4.3 字阶

| 名称 | 规格 | 用途 |
|---|---|---|
| `display` | 26 / 1.2 / 600 / -0.02em | 设置页大标题、空态标题 |
| `title-1` | 15 / 1.35 / 600 / -0.01em | 页头、卡片主标题 |
| `title-2` | 14 / 1.45 / 600 | 区块标题、任务标题 |
| `body` | 13.5 / 1.7 / 400 | 正文、对话正文 |
| `caption` | 11.5 / 1.45 / 500 | 元信息、说明 |
| `micro` | 10 / 1.3 / 600 / 0.08em / uppercase | 列头、分组标签 |
| `mono` | 10.5 / 1.4 / 500 / tabular | 编号、时间、用量 |

正文 13.5 而不是 14：这个应用全是短句 + 编号 + 表头，14 会显松。

字体保留 **Geist / Geist Mono**（已装，`@fontsource-variable`），只把 Mono 全面用于编号、时间、token 用量、cron、路径。任务卡上现在 `id` 用 11px 比例字体、`角色` 用正文字体，就是发糊的原因之一。

### 4.4 间距与布局

- 一律 Tailwind 4px 刻度，兄弟元素用 `gap` 不用 margin。
- 侧栏 212px（现在 288 太宽，占了 1/5 屏宽又没内容）；折叠到 56px 图标栏。
- 内容度量统一 `max-w-[720px]`（对话与设置），任务详情 `max-w-[760px]`，看板满宽横向滚。
- 页头 44px 固定，标题 + 当天信息 + 右侧状态簇（Router 忙闲 / 通知 / 主题 / ⌘K）。
- 侧栏分组：工作台（今日 / 看板 / 对话）/ 等你（"等你决定"计数，而不是把它塞进主导航）/ 系统（设置 / 审计）。vault 路径从页脚移进设置页。

### 4.5 动效

```
换色 hover        150ms ease-out
路由/卡片入场     120ms fade + 2px 上移（不做 scale）
按压              brightness(0.96)，不缩放
折叠展开          grid-template-rows 180ms ease-out
running 呼吸点    1.8s 无限扩散，仅此一处
prefers-reduced-motion: 全部关闭
```

---

## 5. 逐页重做

### 今日（`routes/index.tsx`）
顺序即优先级，不换：**决策 → 当天任务 → 正在跑 → 新建**。
- 决策卡换 `--accent-soft` 标题条 + `--accent-line` 描边，选项从 `Button` 药丸改成整行可勾选（对多项筛选场景，药丸根本点不准）；底部一颗主按钮 + 一句"其余今天不做"。
- 任务卡：顶部状态点 + 编号右对齐，标题两行截断，底部一条发丝线隔开"角色 · 来源"。
- "正在跑"改紧凑行，带运行时长（SSE 已有 assignment 时间，前端算差）。
- 新建任务从底部常驻表单改成页头 `＋` 弹出的浮层 —— 这是个低频动作，不该占首屏。

### 看板（`routes/board.tsx`）
- **九列常驻**，空列给虚线占位（"没有失败"），位置稳定。
- **候选列常驻，列内纵向滚动**：列宽固定 178px，列高 `max-height: 392px` + `overflow-y:auto`，滚动条细，列头 sticky。**采集会持续往里加，所以列宽绝不能随条数变**——否则每来一条候选，整个看板横向位移一次。
- 候选列头部加 `+3 今日` 徽标（按 `created` 当天计数），晨报筛选时先看这里。
- 候选卡只留标题 + 来源，不显示角色/依赖（它们本来就还没有），卡片更低，同样高度能多放两条。
- 已取消列折叠成计数入口（`4 条 · 折叠`）—— 已取消的任务没有再看一眼的必要，但九列常驻要求它占位。
- 卡片带派工进度条（有 assignment 时）。
- 列头 `micro` 字阶 + 该列语义色 + 计数。
- 键盘：`j/k` 上下、`h/l` 左右、`Enter` 进详情、`d` 派工。

### 任务详情（`routes/tasks.$id.tsx`）
- 顶部一张"摘要卡"：标题 + 状态点 + 来源/角色/依赖 + 用量（等宽 tabular）+ 操作簇。
- 状态从 `Select` 九选一改成状态点下拉（带颜色预览），否则选错两次才知道 `waiting` 和 `blocked` 的区别。
- 正文、产物、Worker 会话、派工记录四个区块统一 `title-2` 小标题 + 发丝线分隔，不要四张独立卡片套娃；Worker 会话区不套卡片（内容本身有层级）。
- 派工记录表：时间列等宽、用量列右对齐 tabular、`status` 用状态点而非裸字符串。

### 对话（`routes/chat.tsx` + `Transcript.tsx`）
**这套渲染机制（`mergeTranscript` 合并 toolCall → 行、`TranscriptRow` memo、`MessageScroller` 只跟底）是这个前端最好的部分，不要动逻辑，只换皮。**
- 助手正文**不套卡片壳**，直接落在地面上 —— 卡片壳是当前"像聊天记录截图"而不是"像 ChatGPT/Claude"的主因。
- 工具调用收成一条左侧 2px 竖线的活动带：`mono` 工具名 + 参数摘要 + 状态，全部默认一行，点开看参数/结果。
- 唤醒消息用中线分隔（`晨报 —— 08:45`），不当消息气泡。
- 用户气泡 `--accent-soft` 底 + 右下角小圆角，无边框。
- 输入区：浮层三级（`--shadow-2`），底栏 chips 显示模型 / 思考档位 / steer-or-queue，右侧发送键。
- 流式增量路径与 `memo` 边界保持原样；新增样式全部走 class，不加运行时计算。

### 设置（`routes/settings.tsx`）
- 日程 / 采集来源 / 通知 / 审计四处从裸 `Table` 改成"卡片 + 行"列表：id 等宽、状态点代替"正常/失败"字符串、操作按钮 hover 才显形。
- cron 表达式加人话解释（"工作日 08:45"），保留原文在 `mono` 小字里。
- 审计日志（`AuditLog.tsx`）升级成时间轴：左侧时间 `mono`，右侧事件，按天分组折叠。
- 新增"关于"区：vault 路径、模型、pi 版本、token 用量趋势（这里终于能用上 `--chart-*`）。

### 全局
- `⌘K` 命令面板（切页 + 搜任务 + 发消息），本地应用不给键盘入口说不过去。
- 空态、骨架、错误三件套统一（现在 `Empty` 用了但样式单薄，`Skeleton` 只在两处）。
- 断线提示保留，但从 `Alert` 横幅改成页头状态点变红 + tooltip，横幅抢占视线。

---

## 6. 组件落点

| 组件 | 来源 |
|---|---|
| button / input / select / checkbox / dialog / sheet / toast / tooltip / table / tabs / command | 库 |
| sidebar / app-shell | 库（BoardUI `sidebar`）或改现有 |
| `StatusDot` | 自建（27 行，九个状态映射） |
| `TaskCard` | 自建（17 行） |
| `DecisionCard` | 自建（现 133 行，重排版） |
| `Transcript` / `TraceRow` / `WakeDivider` | 自建（保留 `mergeTranscript`） |
| `AuditTimeline` | 自建 |
| `EmptyState` / `Skeleton` | 库或现有 |

**四个自建组件是业务语义，任何库都不会有，这是重做的主要工作量。**

---

## 7. 迁移路径

| 阶段 | 内容 | 预估 |
|---|---|---|
| 0 | spike：BoardUI 在 Vite/TanStack Start 下能否编译；不通过则转方案 B | 0.5 天 |
| 1 | 令牌 + 字阶 + 应用壳（侧栏 / 页头 / 三级层次 / 深色） | 0.5 天 |
| 2 | 基础组件层换皮：button / input / select / badge→StatusDot / card / dialog / table / toast | 1 天 |
| 3 | 今日 + 看板（含键盘） | 1 天 |
| 4 | 任务详情 | 0.5 天 |
| 5 | 对话（只换皮，逻辑零改动） | 1 天 |
| 6 | 设置 + 审计时间轴 + 空态骨架 + 动效收敛 | 1 天 |
| 7 | `⌘K` 命令面板 | 0.5 天 |
| | **合计** | **≈ 6 天** |

阶段 1–2 完成后就能看到 70% 的观感提升，后面每阶段都是独立可交付、可回滚的。

---

## 8. 风险与红线

| 风险 | 应对 |
|---|---|
| 换库导致 base-ui 与 react-aria 双份依赖 | 二选一，不许混用；spike 时先 `bun pm ls` 确认没并存 |
| 对话页流式渲染性能退化 | `TranscriptRow` 的 `memo` 边界与 `mergeTranscript` 的按 items 缓存一个字不改；只改 class |
| 前端体积变大影响 `bun start` 单进程托管 | 构建后对比 `web-dist/` 大小，超过 +40% 就回退 Pro 组件 |
| 深色模式闪白 | 保留 `__root.tsx` 的首帧脚本，只改 `localStorage` key 与 class 名 |
| 前端无自动化测试，改坏了没人报 | 交付前跑 `bun check` + `bun run build:web` + `bun start` 手测清单（见下） |
| 硬约束被破坏 | 本次不动 `src/`；`web/server.ts` 的 token / Host / Origin / 路径越界用例保持通过 |

**手测清单**：冷启动首屏无闪白；九列看板；点进任务看产物下载；派工 + 插话 + 中止；对话流式 + 工具折叠 + 唤醒标记；断线重连；深色下全部页面；窄屏 380px；`prefers-reduced-motion`。

---

## 9. 已定 / 待定

**已定**

1. 组件库：方案 B（保留底座，借用 BoardUI 的设计契约 + 搬 2–3 个免费组件源码）。**不买 Pro**，留「阶段 5 再说」的后门。
2. 配色：Dracula（深色）/ Alucard（浅色）。
3. 看板：九列常驻，候选列常驻 + 列内滚动。

**待定**

1. `⌘K` 命令面板用 BoardUI 免费的 `command-palette`（会引入 `react-aria-components`），还是等 base-ui 的 Combobox 自己封（零新依赖）。这个等到阶段 7 再定，不影响前面。
2. Alucard 的暖奶油底（`#fffdf4`）你看着是否舒服 —— 它比纯白更有纸感，也和 Obsidian 的浅色主题接近；若嫌黄，把 `--ground` / `--surface` 往 `#faf8f0` 收一档即可，其余不动。
