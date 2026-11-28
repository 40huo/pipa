# pipa 前端改造方案 · 采用 UIArc 官方成品

> 实施状态：已全部落地。第一批（共用导航、任务看板、详情面板、新建任务）；第二批（今日、Router 对话、设置、审计、首次设置、通知、全量清理 shadcn/@base-ui）。验收记录见文末。

以 UIArc Pro 的 **Kanban Board** 定全站导航、页面密度和任务详情，以 **AI Chat** 定对话体验。今日页和设置页嵌入同一套导航。视觉评审直接对照下面的官方可交互示例，上一版概念稿退出评审。

## 先看三个官方示例

| 官方示例 | 在预览里看什么 | 在 pipa 中的位置 |
| --- | --- | --- |
| [Kanban Board](https://uiarc.dev/components/screens/kanban-board) | 点开一张卡片，看工具栏、状态列与右侧详情如何共存；缩窄窗口，看筛选栏如何换行。 | 全站共用这张 Screen 自带的 `ScreenShell`；任务看板直接用它的列、卡片和详情面板。 |
| [AI Chat](https://uiarc.dev/components/blocks/ai-chat) | 发送一条消息，观察输入区、流式正文、思考折叠和代码块。 | Router 采用整个对话 Block，使用它自带的输入框、滚动容器和模型菜单。 |
| [Agent Tasks](https://uiarc.dev/components/blocks/agent-tasks) | 切换任务筛选，展开某项读运行步骤。 | 今日页的任务列表沿用这套列表行、状态和展开交互，接入今日任务与 Worker 记录。 |

## 各页如何落地

| 页面 | 直接使用的部分 | 接入 pipa 的部分 |
| --- | --- | --- |
| 今日 `/` | `Agent Tasks` 的列表区；待决项由 Arc `card`、`checkbox`、`radio-group`、`textarea`、`button` 按默认样式组成。 | 首屏按「等你回答、今日任务」排列。晨报支持勾选多项，普通提问支持单选或文字回复。列表使用真实任务状态、角色和已有记录。新建任务用现有标题、说明、立即派工字段。源码里裁掉仓库、分支、PR、模拟运行等示例。 |
| 任务 `/board` | `Kanban Board` 整页，包括工具栏、横向看板、任务卡和详情面板。 | 通过 `columns` 传入九种任务状态，通过 `cards` 传入任务。筛选沿用实际字段。点卡片打开详情并更新地址，刷新同一地址可直接读任务。拖动涉及状态变更时走现有 API，以服务端回执更新卡片；移动端也可用详情里的状态选择器。 |
| 任务详情 `/tasks/$id` | 共用看板自带的详情面板。派工历史用 Arc `timeline`，停止确认用 `dialog`。 | 字段区显示状态、角色、来源与依赖；内容区显示笔记、产物下载、Worker 会话和派工记录。按任务状态接入派工、插话与停止。 |
| Router `/chat` | `AI Chat` 整块。直接沿用消息排版、Markdown、模型菜单、输入框和流式滚动。 | `initialMessages` 用于首次历史，随后用现有快照和 SSE 驱动消息与真实运行状态。接回轨迹、待回答问题、新建任务与模型切换。运行中允许补充消息，替换原件的 Stop 动作。禁用演示回复与当前接口未提供的会话、附件等操作。 |
| 设置 `/settings` | [Settings Page](https://uiarc.dev/components/blocks/settings-page) 的分区导航、内容区和表单行。 | 换成日程、采集来源、通知、系统四组。启停、立即运行和采集按操作逐项提交，反馈显示在对应行。 |
| 审计 `/audit` | [Sortable Data Table](https://uiarc.dev/components/sortable-data-table) 的表头、表体和空态。 | 按现有契约展示时间、操作者、动作、对象和脱敏细节，保留刷新。 |
| 首次设置 | Arc `input`、`button`、`alert` 的默认单列表单。 | 指定 vault 目录，提交时显示进行中状态，出错时保留输入，成功进入今日。 |

通知与主题切换使用 Arc 的 `notification-center` 和 `theme-switch`，挂在共用外壳上。

## 定制尺度

- **外观交给官方源码。** 根布局引入一次 `arc/foundation.css`，沿用组件自带的 CSS Modules、字体栈、颜色、圆角、间距、阴影、动效与浅深色切换。每个成品页沿用自己的响应式布局；宿主只负责给页面分配可用空间。
- **优先传数据和回调。** 页面负责把 HTTP 快照、SSE 和用户操作映射给组件。对于写在成品源码里的演示菜单或模拟计时器，在 Block 内做局部 JSX 或状态接入；原件已有的内部组件与样式一起复用。
- **少量组合留给 pipa 特有操作。** 晨报勾选、派工表单、运行中补充消息需要业务逻辑。控件直接取自 Arc。若长中文、输入法或软键盘确实造成裁切，按具体复现做局部调整。

## 实施与验收

1. **先交付任务看板。** 在 Web 包配置官方 registry，以 Bun 安装 foundation 与 `@uiarc-pro/kanban-board`，渲染实际 Screen。接九列、真实卡片和详情深链。拿桌面与手机截图和官方预览并排检查侧栏、卡片密度、面板及窄屏换行。这一页通过后作为后续页面的视觉基准。
2. **再交付 Router 与今日。** 安装 `ai-chat` 和 `agent-tasks`。验收一轮真实的「晨报选择 → 派工 → 查看 Worker → 给 Router 补充消息」。覆盖中文输入、长回复、断线重连和提交失败。
3. **最后统一设置、审计、首次设置和通知。** 在浅深色、键盘导航及移动端验证各页。移除零引用的旧组件与样式，运行 `bun check`、`bun test` 和 `bun run build:web`。

本方案已通过 UIArc MCP 核对上述主 Block 的源码清单和参数。当前交付为方案，应用接入、构建与运行验证属于实施阶段。

## 实施记录（第一批）

- 安装：`web/components.json` 配置官方与 Pro registry，经 shadcn CLI 安装 foundation 与 19 个 Arc 原件；Kanban Board、Screen Shell、Kbd 源码经 Pro 连接落盘到 `web/src/components/arc/`。Pro 凭据走本机 `ARC_PRO_TOKEN`，不入库。
- 页面：`/board` 与 `/tasks/:id` 合入一个路由布局；看板接九种真实状态，可按角色分组，拖动在放下时经既有接口提交状态；详情面板沿用原深链，含状态选择、派工、插话、停止、产物与派工时间线；新建任务改为 Arc Dialog。
- 外壳：今日、对话、设置、审计改用 ScreenShell 导航；主题切换换 Arc `ThemeSwitch`（沿用 `pipa-theme` 存储），断连提示与 Router 忙碌徽标保留。迁移中的旧页面改读独立旧主题变量，不覆盖 Arc 同名变量。
- 验收：`bun check`、`bun test`（166 通过）、`bun run build:web` 通过；本地假数据服务上实测——卡片深链刷新直达详情、拖动改状态成功落库、状态/派工失败回执就近显示且输入保留、Worker 插话与停止生效、新建任务后直达详情、深浅色与 1440/390 两档布局无横向溢出、控制台无错误。

## 实施记录（第二批，全站收尾）

- Router 对话：Pro `AI Chat` 整块采用。`respond` 桥接 SSE（thinking→reasoning、tool→工具行、delta→正文、error→错误态）；忙时发送走补充模式不另起一轮；历史在空闲时以服务端转录重建；模型菜单接 `/api/models` 与切换接口；附件入口不传即隐藏（已给原件加了可选参数）；可见文案已中文化。
- 今日：晨报多选、单选、文字回答全部用 Arc `checkbox`/`radio-group`/`input`/`button`；任务卡与运行行用 Arc 令牌布局；空态用 Arc `empty-state`；新建任务用 Arc `dialog`。
- 设置/审计：Pro `sortable-data-table` + Arc `card`；操作按钮直接接现有接口，回执走 Arc `toast-stack`（全站替换旧 toast）。
- 任务详情：Worker 会话换 Pro `tool-call` 行（输入/结果可展开），笔记用 AI Chat 自带的 Markdown 渲染器；时间线做了中文标签补丁（今天/昨天/条更新）。
- 清理：删除 `components/ui/`、`components/chat/`、Transcript/Markdown/Pill/StatusDot/TaskCard、`chat.css`、`typeset.css`、旧主题令牌；移除依赖 @base-ui/react、shadcn、cva、cn、tw-animate-css、react-markdown、remark-gfm、shiki、jetbrains-mono；`styles.css` 只剩 Tailwind 布局工具类 + 字体 + Arc foundation。
- Radix 版本适配：本机 Radix 尚无 `render` prop，card/tabs/hover-card/dialog 的 `render=` 用法改为 `asChild` 等价写法，视觉不变。
- `bun start` 不再自动打开浏览器（`openBrowser` 配置项一并移除）。
- 验收：`bun check`、`bun test`（166 通过）、`bun run build:web` 通过；假数据实测——晨报勾选提交、单选回答、对话历史渲染、发送后流式到达（思考→工具→正文）、模型菜单、设置表格与操作、审计中文化、任务详情工具行与时间线、六页控制台零错误。
